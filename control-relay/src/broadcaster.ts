/**
 * broadcaster.ts — the Control Relay's CROSS-INSTANCE fan-out seam (Phase 5).
 *
 * A single relay process routes clients ↔ runners entirely in-memory (see
 * {@link Hub}). To scale HORIZONTALLY — multiple relay instances behind one
 * shared Postgres + Redis, where a client attached to instance B can watch and
 * command a runner whose gateway socket is held by instance A — the Hub needs a
 * way to reach its SIBLINGS. That is the {@link Broadcaster}: a tiny publish /
 * subscribe abstraction over three logical channels.
 *
 *   • EVENTS  ("relay:events") — the instance that OWNS a runner re-broadcasts
 *     every {@link RunnerEvent} it ingests so sibling instances can fan it out to
 *     THEIR locally-subscribed clients. Best-effort, one-to-many.
 *
 *   • ROUTE   ("relay:route")  — an instance that received a client action
 *     (command / permission decision / interrupt) for a runner it does NOT hold
 *     forwards a {@link RoutedFrame} to the OWNING instance, which drives the
 *     runner locally. One-to-one (addressed by `targetInstanceId`).
 *
 *   • REPLY   ("relay:reply")  — the owning instance sends a {@link RoutedReply}
 *     back to the ORIGINATING instance so its awaiting `sendCommand` promise can
 *     settle (a routed `command` is request/response; decisions + interrupts are
 *     fire-and-forget). One-to-one (addressed by `targetInstanceId`).
 *
 * Every message is JSON tagged with the SENDER's instanceId (events) or the
 * TARGET's instanceId (route / reply). A receiver IGNORES messages it published
 * itself, and route / reply messages not addressed to it — so all instances may
 * safely subscribe to the same channels.
 *
 * Two implementations:
 *   • {@link InMemoryBroadcaster} — the single-instance default: publishing is a
 *     no-op and no remote message is ever delivered, so the Hub behaves EXACTLY
 *     as it did before this seam existed (the local Hub already handles local
 *     delivery). Zero external dependencies.
 *   • {@link RedisBroadcaster}   — node-redis v4 pub/sub with a dedicated
 *     publisher client and a dedicated subscriber client (v4 forbids issuing
 *     ordinary commands on a client that is in subscriber mode).
 */

import { createClient } from "redis";

import type { Config } from "./config.js";
import type {
  CommandInput,
  PermissionBehavior,
  RunnerEvent,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Routed frame / reply shapes                                                */
/* -------------------------------------------------------------------------- */

/**
 * A client action forwarded to the instance that OWNS the target runner. The
 * three variants mirror the Hub's three outbound actions; `command` additionally
 * carries `replyTo` (the ORIGINATING instanceId) so the owner knows where to send
 * the correlated {@link RoutedReply}.
 */
export type RoutedFrame =
  | {
      kind: "command";
      commandId: string;
      projectId: string;
      input: CommandInput;
      /** Instance to route the resulting {@link RoutedReply} back to. */
      replyTo: string;
    }
  | {
      kind: "decision";
      projectId: string;
      runId: string;
      requestId: string;
      behavior: PermissionBehavior;
      updatedInput?: Record<string, unknown>;
      message?: string;
    }
  | {
      kind: "interrupt";
      projectId: string;
      runId: string;
    };

/**
 * The owning instance's response to a routed `command`, correlated by
 * `commandId`. Shaped identically to a runner's `command.accepted` so the Hub can
 * settle a remote await through the very same code path as a local one.
 */
export interface RoutedReply {
  commandId: string;
  runId?: string;
  sessionId?: string;
  error?: string;
}

/* -------------------------------------------------------------------------- */
/*  Broadcaster interface                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Cross-instance publish/subscribe seam used by the {@link Hub}. All `publish*` /
 * `routeToOwner` / `sendReply` methods are FIRE-AND-FORGET (fan-out is
 * best-effort); the `on*` methods register a single handler each (last one wins).
 */
export interface Broadcaster {
  /** Stable id of THIS relay instance (matches {@link Config.instanceId}). */
  readonly instanceId: string;

  /** Connect transports + begin delivering remote messages. */
  start(): Promise<void>;
  /** Stop delivering + tear down transports. */
  close(): Promise<void>;

  /** Re-broadcast a locally-ingested runner event to sibling instances. */
  publishEvent(event: RunnerEvent): void;
  /** Register the handler for events published by OTHER instances. */
  onRemoteEvent(cb: (event: RunnerEvent) => void): void;

  /** Forward a client action to the instance that owns the target runner. */
  routeToOwner(targetInstanceId: string, frame: RoutedFrame): void;
  /** Register the handler for frames routed to THIS instance. */
  onRouted(cb: (frame: RoutedFrame) => void): void;

  /** Send a routed-command reply back to the originating instance. */
  sendReply(targetInstanceId: string, reply: RoutedReply): void;
  /** Register the handler for replies addressed to THIS instance. */
  onReply(cb: (reply: RoutedReply) => void): void;
}

/* -------------------------------------------------------------------------- */
/*  InMemoryBroadcaster — single-instance no-op                                */
/* -------------------------------------------------------------------------- */

/**
 * The single-instance default. It never carries a message across a process
 * boundary: `publishEvent` / `routeToOwner` / `sendReply` are no-ops and the
 * registered handlers are never invoked. With this broadcaster the Hub's
 * behaviour is byte-for-byte what it was before the cross-instance seam existed —
 * the local Hub already performs all local delivery.
 */
export class InMemoryBroadcaster implements Broadcaster {
  constructor(readonly instanceId: string) {}

  async start(): Promise<void> {
    /* nothing to connect */
  }

  async close(): Promise<void> {
    /* nothing to tear down */
  }

  publishEvent(_event: RunnerEvent): void {
    /* no siblings to notify */
  }

  onRemoteEvent(_cb: (event: RunnerEvent) => void): void {
    /* no remote events are ever delivered */
  }

  routeToOwner(_targetInstanceId: string, _frame: RoutedFrame): void {
    /* no siblings to route to */
  }

  onRouted(_cb: (frame: RoutedFrame) => void): void {
    /* no routed frames are ever delivered */
  }

  sendReply(_targetInstanceId: string, _reply: RoutedReply): void {
    /* no siblings to reply to */
  }

  onReply(_cb: (reply: RoutedReply) => void): void {
    /* no replies are ever delivered */
  }
}

/* -------------------------------------------------------------------------- */
/*  RedisBroadcaster — node-redis v4 pub/sub                                   */
/* -------------------------------------------------------------------------- */

/** The three pub/sub channels the relay fabric uses. */
const CH_EVENTS = "relay:events";
const CH_ROUTE = "relay:route";
const CH_REPLY = "relay:reply";

/** `{ originInstanceId, event }` — the wire shape on {@link CH_EVENTS}. */
interface EventMessage {
  originInstanceId: string;
  event: RunnerEvent;
}

/** `{ targetInstanceId, frame }` — the wire shape on {@link CH_ROUTE}. */
interface RouteMessage {
  targetInstanceId: string;
  frame: RoutedFrame;
}

/** `{ targetInstanceId, reply }` — the wire shape on {@link CH_REPLY}. */
interface ReplyMessage {
  targetInstanceId: string;
  reply: RoutedReply;
}

/** The concrete client type node-redis' `createClient` returns (default generics). */
type RedisClient = ReturnType<typeof createClient>;

/**
 * Redis pub/sub {@link Broadcaster}. Uses TWO clients — a publisher and a
 * dedicated subscriber (`publisher.duplicate()`), because node-redis v4 puts a
 * client into an exclusive subscriber mode once it `subscribe`s and will not
 * accept ordinary commands (like `publish`) on it.
 *
 * All three channels are subscribed on the one subscriber; messages are demuxed
 * by channel and then filtered by the embedded instanceId so an instance never
 * acts on its own broadcasts or on route/reply traffic meant for a sibling.
 */
export class RedisBroadcaster implements Broadcaster {
  private readonly publisher: RedisClient;
  private readonly subscriber: RedisClient;

  private remoteEventCb: ((event: RunnerEvent) => void) | undefined;
  private routedCb: ((frame: RoutedFrame) => void) | undefined;
  private replyCb: ((reply: RoutedReply) => void) | undefined;

  constructor(
    redisUrl: string,
    readonly instanceId: string,
  ) {
    this.publisher = createClient({ url: redisUrl });
    // A dedicated subscriber client (same connection options), as v4 requires.
    this.subscriber = this.publisher.duplicate();

    // Never let a transport-level error become an unhandled 'error' event (which
    // node-redis would otherwise throw). Reconnection is handled by the client.
    this.publisher.on("error", (err: unknown) => {
      console.error("[control-relay] redis publisher error:", err);
    });
    this.subscriber.on("error", (err: unknown) => {
      console.error("[control-relay] redis subscriber error:", err);
    });
  }

  /* ---- lifecycle -------------------------------------------------------- */

  async start(): Promise<void> {
    await Promise.all([this.publisher.connect(), this.subscriber.connect()]);
    await this.subscriber.subscribe(CH_EVENTS, (message: string) => {
      this.onEventMessage(message);
    });
    await this.subscriber.subscribe(CH_ROUTE, (message: string) => {
      this.onRouteMessage(message);
    });
    await this.subscriber.subscribe(CH_REPLY, (message: string) => {
      this.onReplyMessage(message);
    });
  }

  async close(): Promise<void> {
    // Graceful quit of both; allSettled so one failing quit can't mask the other
    // (either may reject if it was never connected).
    await Promise.allSettled([this.publisher.quit(), this.subscriber.quit()]);
  }

  /* ---- publish (fire-and-forget) --------------------------------------- */

  publishEvent(event: RunnerEvent): void {
    const message: EventMessage = { originInstanceId: this.instanceId, event };
    this.publish(CH_EVENTS, message);
  }

  routeToOwner(targetInstanceId: string, frame: RoutedFrame): void {
    const message: RouteMessage = { targetInstanceId, frame };
    this.publish(CH_ROUTE, message);
  }

  sendReply(targetInstanceId: string, reply: RoutedReply): void {
    const message: ReplyMessage = { targetInstanceId, reply };
    this.publish(CH_REPLY, message);
  }

  /* ---- subscribe -------------------------------------------------------- */

  onRemoteEvent(cb: (event: RunnerEvent) => void): void {
    this.remoteEventCb = cb;
  }

  onRouted(cb: (frame: RoutedFrame) => void): void {
    this.routedCb = cb;
  }

  onReply(cb: (reply: RoutedReply) => void): void {
    this.replyCb = cb;
  }

  /* ---- internal --------------------------------------------------------- */

  /** Serialize + publish, swallowing (logging) any transport failure. */
  private publish(channel: string, payload: unknown): void {
    this.publisher.publish(channel, JSON.stringify(payload)).catch((err) => {
      console.error(
        `[control-relay] broadcast publish to ${channel} failed:`,
        err,
      );
    });
  }

  /** CH_EVENTS handler — deliver events published by OTHER instances. */
  private onEventMessage(message: string): void {
    const parsed = parseJson(message);
    if (!isRecord(parsed)) return;
    const originInstanceId = parsed.originInstanceId;
    // Ignore our own broadcast (we already fanned it out + stored it locally).
    if (typeof originInstanceId !== "string" || originInstanceId === this.instanceId) {
      return;
    }
    if (!isRecord(parsed.event)) return;
    this.remoteEventCb?.(parsed.event as unknown as RunnerEvent);
  }

  /** CH_ROUTE handler — deliver frames addressed to THIS instance. */
  private onRouteMessage(message: string): void {
    const parsed = parseJson(message);
    if (!isRecord(parsed)) return;
    if (parsed.targetInstanceId !== this.instanceId) return;
    const frame = parsed.frame;
    if (!isRecord(frame) || typeof frame.kind !== "string") return;
    this.routedCb?.(frame as unknown as RoutedFrame);
  }

  /** CH_REPLY handler — deliver replies addressed to THIS instance. */
  private onReplyMessage(message: string): void {
    const parsed = parseJson(message);
    if (!isRecord(parsed)) return;
    if (parsed.targetInstanceId !== this.instanceId) return;
    const reply = parsed.reply;
    if (!isRecord(reply) || typeof reply.commandId !== "string") return;
    this.replyCb?.(reply as unknown as RoutedReply);
  }
}

/* -------------------------------------------------------------------------- */
/*  Factory                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Build the {@link Broadcaster} selected by {@link Config.broadcast}.
 *
 * - `"memory"` → {@link InMemoryBroadcaster} (single-instance; no cross-instance
 *   hops — behaviour identical to a relay with no broadcast layer at all).
 * - `"redis"`  → {@link RedisBroadcaster} over {@link Config.redisUrl} (throws if
 *   `REDIS_URL` is unset).
 *
 * The returned broadcaster is NOT started — the caller owns its lifecycle
 * (`await broadcaster.start()` at boot, `await broadcaster.close()` at shutdown).
 */
export function createBroadcaster(config: Config): Broadcaster {
  if (config.broadcast === "redis") {
    if (config.redisUrl === undefined) {
      throw new Error(
        "Broadcast is set to 'redis' but REDIS_URL is not set. " +
          "Set REDIS_URL (e.g. redis://host:port) or use RELAY_BROADCAST=memory.",
      );
    }
    return new RedisBroadcaster(config.redisUrl, config.instanceId);
  }
  return new InMemoryBroadcaster(config.instanceId);
}

/* -------------------------------------------------------------------------- */
/*  Small guards                                                                */
/* -------------------------------------------------------------------------- */

/** JSON.parse that returns `undefined` instead of throwing on malformed input. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Narrow an unknown to a plain object (record) for safe field access. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
