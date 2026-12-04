/**
 * hub.ts — the Control Relay's MESSAGE BUS.
 *
 * The Hub is the beating heart of the relay: it owns the live ROUTING between
 * the two peer populations that never talk to each other directly —
 *
 *   • RUNNERS  dial OUT and hold one gateway socket each. The relay pushes
 *     commands / permission decisions / interrupts DOWN to them, and they push
 *     {@link RunnerEvent}s (and command acknowledgements) UP.
 *   • CLIENTS  subscribe to a project's live event stream and issue commands /
 *     decisions / interrupts, which the Hub forwards to that project's runner.
 *
 * TRANSPORT-AGNOSTIC BY DESIGN. The Hub never touches a WebSocket. Callers hand
 * it plain SEND CALLBACKS ({@link SendToRunner} / {@link SendToClient}) and, in
 * return, get back small `unregister` / `unsubscribe` closures. This keeps the
 * Hub trivially unit-testable (drive it with array-pushing stubs — no sockets,
 * no timers you can't control) and lets the gateway layer own all the ws lifecycle
 * concerns (auth handshake, ping/pong liveness, close codes).
 *
 * HORIZONTAL SCALE. Multiple relay instances can share one Postgres + Redis. A
 * client attached to instance B may watch and command a runner whose gateway
 * socket is held by instance A. The Hub reaches its siblings through an injected
 * {@link Broadcaster}: it re-publishes locally-ingested events for THEIR
 * subscribers, forwards client actions to the OWNING instance, and replies back
 * across the bus. The default {@link InMemoryBroadcaster} makes all of that a
 * no-op, so a single-instance relay behaves exactly as before.
 *
 * State it owns (all process-local; durable truth lives in the injected
 * {@link ProjectRegistry} / {@link EventStore} / {@link PermissionTracker}):
 *
 *   runners      Map<runnerId, SendToRunner>       — the online send-map.
 *   subscribers  Map<projectId, Set<Subscriber>>   — client fan-out targets.
 *   pending      Map<commandId, PendingCommand>     — in-flight command awaits
 *                                                     (local AND cross-instance).
 *
 * The command correlation flow this module implements end-to-end:
 *
 *   client POST ─▶ sendCommand() assigns a commandId, sends {type:"command",…}
 *              ─▶ runner runs, replies {type:"command.accepted", commandId,…}
 *              ─▶ onRunnerFrame() matches the commandId, resolves the promise
 *              ─▶ sendCommand()'s awaiter returns → the client's POST responds.
 */

import { randomUUID } from "node:crypto";

import type { ProjectRegistry, ProjectSummaryWithPresence } from "./registry.js";
import type { ProjectRecord } from "./db.js";
import type { EventStore } from "./eventstore.js";
import type { PermissionTracker } from "./permissions.js";
import {
  InMemoryBroadcaster,
  type Broadcaster,
  type RoutedFrame,
  type RoutedReply,
} from "./broadcaster.js";
import {
  PROTOCOL_VERSION,
  PermissionResolvedEventSchema,
  StatusEventSchema,
  type AppAction,
  type AppServerStatus,
  type CommandAccepted,
  type CommandInput,
  type CreateOrRegisterProjectInput,
  type PermissionDecision,
  type ProjectSummary,
  type RelayToRunnerFrame,
  type RunnerEvent,
  type RunnerToRelayFrame,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Send-callback + collaborator types                                         */
/* -------------------------------------------------------------------------- */

/** Push one relay→runner frame down a runner's gateway socket. */
export type SendToRunner = (frame: RelayToRunnerFrame) => void;

/** Push one event down a subscribed client's socket. */
export type SendToClient = (event: RunnerEvent) => void;

/**
 * Resolve a project's SECRETS as a decrypted `{ name: value }` map, or
 * `undefined`/empty when the project has none. Server-side only: the composition
 * root ({@link server.ts}) builds this from `storage.getSecretsCiphertext` +
 * `SecretsCrypto.decrypt`, so the Hub never touches ciphertext or the key. It is
 * invoked ONLY on the instance that owns the runner, IMMEDIATELY before a
 * `command` frame is written to the local socket — so plaintext secrets never
 * cross the cross-instance bus and are never logged.
 */
export type SecretsResolver = (
  projectId: string,
) => Promise<Record<string, string> | undefined>;

/* -------------------------------------------------------------------------- */
/*  Errors                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A typed Hub failure. `code` is a stable, machine-readable slug the caller
 * (REST handler / client gateway) can map to an HTTP status or a client-facing
 * error frame:
 *
 *   project_unknown  — no such project (nothing owns it).
 *   runner_offline   — the owning runner is not currently connected.
 *   command_timeout  — the runner never acknowledged the command in time.
 *   command_rejected — the runner replied but could not start the run.
 *   send_failed      — the transport send callback threw.
 *   no_runner        — no online runner is available for the team (createProject).
 *   create_timeout   — the runner never replied to a project.create in time.
 *   create_rejected  — the runner replied but could not create/register the project.
 */
export class HubError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "HubError";
  }
}

/* -------------------------------------------------------------------------- */
/*  Internal record shapes                                                     */
/* -------------------------------------------------------------------------- */

/** One client following one project's event stream. */
interface Subscriber {
  clientId: string;
  sendFn: SendToClient;
}

/** An in-flight {@link Hub.sendCommand} awaiting the runner's `command.accepted`. */
interface PendingCommand {
  resolve: (value: CommandAccepted) => void;
  reject: (reason: HubError) => void;
  /** Timeout that rejects the await if no ack arrives; cleared on settle. */
  timer: NodeJS.Timeout;
}

/** An in-flight `createProject` awaiting the runner's `project.created` reply. */
interface PendingCreate {
  resolve: (value: ProjectSummaryWithPresence) => void;
  reject: (reason: HubError) => void;
  timer: NodeJS.Timeout;
  /** The runner we asked to create it (to bind the new project to on success). */
  runnerId: string;
}

/** An in-flight `controlApp` awaiting the runner's `app.result` reply. */
interface PendingAppControl {
  resolve: (value: AppServerStatus) => void;
  reject: (reason: HubError) => void;
  timer: NodeJS.Timeout;
}

/* -------------------------------------------------------------------------- */
/*  Options                                                                     */
/* -------------------------------------------------------------------------- */

export interface HubOptions {
  /**
   * How long {@link Hub.sendCommand} waits for the runner's `command.accepted`
   * before rejecting with `command_timeout`. Default 30_000 ms. The same window
   * bounds a command routed to (and awaiting a reply from) a SIBLING instance.
   */
  commandTimeoutMs?: number;
  /**
   * How long {@link Hub.createProject} waits for the runner's `project.created`
   * before rejecting with `create_timeout`. Default 60_000 ms — deliberately
   * decoupled from (and more generous than) the command window, because a create
   * runs the Setup Engine (filesystem scaffold + `git init`) on the runner, which
   * can legitimately take longer than a command ack. Kept ABOVE the bridge's own
   * scaffold-POST abort so the client sees a deterministic `create_rejected`
   * rather than a relay-side timeout in the common slow case.
   */
  createTimeoutMs?: number;
  /**
   * Stable id of THIS relay instance. Compared against a project's
   * {@link ProjectRegistry.ownerInstance} to decide LOCAL vs. cross-instance
   * routing. Defaults to the injected {@link Broadcaster}'s `instanceId`.
   */
  instanceId?: string;
  /**
   * Cross-instance fan-out transport. Defaults to an {@link InMemoryBroadcaster}
   * (single-instance: publishing is a no-op and no remote message is ever
   * delivered, so the Hub behaves exactly as it did before this seam existed).
   * Inject a {@link RedisBroadcaster} to share a runner across relay instances.
   */
  broadcaster?: Broadcaster;
  /**
   * Resolve a project's decrypted secrets to inject into its `command` frames
   * (see {@link SecretsResolver}). When omitted no secrets are injected (the
   * `secrets` field is simply never set) — so a Hub built without it behaves
   * exactly as before.
   */
  secrets?: SecretsResolver;
  /**
   * Fire-and-forget hook called for every LOCALLY-ingested runner event (i.e. on
   * the instance that OWNS the runner), AFTER it is stored + fanned out — used to
   * dispatch push notifications exactly once. Deliberately NOT called for events
   * received from a sibling instance (that instance already dispatched). Must not
   * throw; a slow/failing hook never blocks or affects the event stream.
   */
  onNotifiableEvent?: (event: RunnerEvent) => void;
  /**
   * Grace window (ms) between a runner going OFFLINE and the relay TERMINATING
   * its still-active runs (see {@link Hub.scheduleRunnerReconcile}). A run left
   * mid-flight — most painfully, one blocked on a `permission.request` — would
   * otherwise stay `needs-approval`/`running` forever after the runner dies, and
   * a reconnecting client would replay that dead prompt endlessly (it can never
   * be resolved: the runner that asked is gone). The grace lets a brief blip /
   * relay-restart reconnect (same runnerId) resume cleanly before we give up.
   * Default 45_000. `0` reconciles immediately (mainly for tests).
   */
  orphanGraceMs?: number;
}

/** Default command-acknowledgement window (30 s). */
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/** Default project-create window (60 s) — scaffolding is slower than an ack. */
const DEFAULT_CREATE_TIMEOUT_MS = 60_000;

/**
 * Default grace before a disconnected runner's in-flight runs are terminated
 * (45 s) — comfortably longer than a normal gateway reconnect, short enough that
 * a client isn't stuck on a dead prompt for long after a real runner death.
 */
const DEFAULT_ORPHAN_GRACE_MS = 45_000;

/* -------------------------------------------------------------------------- */
/*  Hub                                                                        */
/* -------------------------------------------------------------------------- */

export class Hub {
  /** Online runners: runnerId → its send callback. Presence's source of truth. */
  private readonly runners = new Map<string, SendToRunner>();

  /** Fan-out targets: projectId → the set of clients following that project. */
  private readonly subscribers = new Map<string, Set<Subscriber>>();

  /**
   * A client follows at most ONE project at a time. This tracks each client's
   * current subscription so a re-subscribe cleanly MOVES the client (and so a
   * stale `unsubscribe` closure can no-op after the client moved).
   */
  private readonly clientSubscription = new Map<
    string,
    { projectId: string; sub: Subscriber }
  >();

  /** In-flight commands awaiting their `command.accepted`, keyed by commandId. */
  private readonly pending = new Map<string, PendingCommand>();

  /** In-flight createProject calls awaiting `project.created`, keyed by createId. */
  private readonly pendingCreates = new Map<string, PendingCreate>();

  /** In-flight controlApp calls awaiting `app.result`, keyed by requestId. */
  private readonly pendingAppControls = new Map<string, PendingAppControl>();

  /**
   * Per-runner grace timers armed when a runner goes offline: runnerId → the
   * timer that will TERMINATE its still-active runs if it hasn't reconnected by
   * the time it fires. A reconnect (same runnerId) cancels the timer in
   * {@link registerRunner}; a fire runs {@link reconcileRunner}.
   */
  private readonly reconcileTimers = new Map<string, NodeJS.Timeout>();

  private readonly commandTimeoutMs: number;
  private readonly createTimeoutMs: number;
  private readonly orphanGraceMs: number;
  /**
   * Whether orphaned-run reconciliation is active. Enabled ONLY single-instance
   * (an {@link InMemoryBroadcaster}), where local presence (`isRunnerConnected`)
   * is authoritative for "is this runner's runs alive?". In a MULTI-instance
   * cluster it is disabled: a runner may be owned by a SIBLING instance, and this
   * instance's local presence would then wrongly read it as dead — the startup
   * sweep in particular scans the SHARED store and would terminate sibling-owned
   * live runs (silent seq-collision event loss + spurious run.error). Correct
   * cross-instance reconciliation needs a shared liveness signal and is a
   * documented follow-up; until then multi-instance keeps the prior behaviour.
   */
  private readonly reconcileOrphans: boolean;

  /**
   * Stable id of this relay instance. Consulted on every outbound action to
   * decide whether the owning runner is LOCAL (route directly) or held by a
   * SIBLING instance (route over {@link broadcaster}).
   */
  private readonly instanceId: string;

  /** Cross-instance fan-out transport (see {@link HubOptions.broadcaster}). */
  private readonly broadcaster: Broadcaster;

  /** Optional per-project secret resolver (see {@link HubOptions.secrets}). */
  private readonly secrets?: SecretsResolver;

  /** Optional push-notification hook (see {@link HubOptions.onNotifiableEvent}). */
  private readonly onNotifiableEvent?: (event: RunnerEvent) => void;

  constructor(
    private readonly registry: ProjectRegistry,
    private readonly eventstore: EventStore,
    private readonly permissions: PermissionTracker,
    options: HubOptions = {},
  ) {
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.createTimeoutMs =
      options.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS;
    this.orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
    this.secrets = options.secrets;
    this.onNotifiableEvent = options.onNotifiableEvent;
    this.broadcaster =
      options.broadcaster ?? new InMemoryBroadcaster(options.instanceId ?? "");
    this.instanceId = options.instanceId ?? this.broadcaster.instanceId;
    // Single-instance ⇒ local presence is the whole truth, so reconciliation is
    // safe. Multi-instance (a real broadcaster) ⇒ off (see the field doc).
    this.reconcileOrphans = this.broadcaster instanceof InMemoryBroadcaster;

    // Wire the cross-instance subscriptions. With an InMemoryBroadcaster these
    // handlers are registered but never invoked, so single-instance behaviour is
    // unchanged. With a RedisBroadcaster they deliver sibling traffic:
    //   • onRemoteEvent → fan a sibling's event out to LOCAL subscribers only.
    //   • onRouted      → this instance OWNS the runner: drive it locally.
    //   • onReply       → settle a command we routed to a sibling.
    this.broadcaster.onRemoteEvent((event) => this.handleRemoteEvent(event));
    this.broadcaster.onRouted((frame) => {
      void this.handleRouted(frame).catch((err) => {
        console.error("[control-relay] routed frame handling failed:", err);
      });
    });
    this.broadcaster.onReply((reply) => this.handleReply(reply));
  }

  /* ---- runner lifecycle ------------------------------------------------- */

  /**
   * Mark a runner ONLINE and register its send callback. The gateway calls this
   * once its auth handshake (`enroll`/`hello`) has succeeded, handing in a
   * callback that writes a frame to the runner's socket.
   *
   * Returns an `unregister()` to call when the socket closes; it marks the
   * runner offline. `unregister()` is IDENTITY-GUARDED against the reconnect
   * race: if the runner has since re-dialed and registered a NEW callback, the
   * stale close's `unregister()` is a no-op (it won't yank the fresh, live
   * connection offline).
   */
  registerRunner(runnerId: string, sendToRunner: SendToRunner): () => void {
    this.runners.set(runnerId, sendToRunner);
    this.registry.setRunnerOnline(runnerId, true);
    // The runner is back (a fresh connect, or a reconnect after a blip). Cancel
    // any pending orphan-run termination for it — its runs are alive again.
    this.cancelReconcile(runnerId);

    return () => {
      // Only tear down if THIS callback is still the registered one. A newer
      // connection would have overwritten the map entry (see above).
      if (this.runners.get(runnerId) === sendToRunner) {
        this.runners.delete(runnerId);
        this.registry.setRunnerOnline(runnerId, false);
      }
    };
  }

  /** Whether a runner currently holds a registered gateway connection. */
  isRunnerConnected(runnerId: string): boolean {
    return this.runners.has(runnerId);
  }

  /** Count of runners currently connected (best-effort, for `/health`). */
  runnersOnline(): number {
    return this.runners.size;
  }

  /* ---- orphaned-run reconciliation -------------------------------------- */

  /**
   * Arm the grace timer that TERMINATES a runner's still-active runs if it does
   * not reconnect. Called by the runner gateway when a runner's socket closes
   * (and at startup, via {@link reconcileOrphanedRuns}, for runs left active by a
   * runner that isn't connected). Idempotent per runnerId — a second call while a
   * timer is already armed is a no-op, so overlapping disconnect/startup triggers
   * collapse to one termination pass.
   *
   * Why a grace (not immediate): a gateway blip or a relay restart reconnects the
   * SAME runnerId within seconds and the run legitimately continues; terminating
   * instantly would kill live runs. Only a runner that stays gone past the grace
   * is treated as dead. See {@link HubOptions.orphanGraceMs}.
   */
  scheduleRunnerReconcile(runnerId: string): void {
    if (!this.reconcileOrphans) return; // multi-instance: disabled (see field doc)
    if (this.isRunnerConnected(runnerId)) return; // already back — nothing to do
    if (this.reconcileTimers.has(runnerId)) return; // already armed
    const timer = setTimeout(() => {
      this.reconcileTimers.delete(runnerId);
      void this.reconcileRunner(runnerId).catch((err) => {
        console.error(
          `[control-relay] orphan reconcile for runner ${runnerId} failed:`,
          err,
        );
      });
    }, this.orphanGraceMs);
    // A pending reconcile must never keep the process alive on its own.
    if (typeof timer.unref === "function") timer.unref();
    this.reconcileTimers.set(runnerId, timer);
  }

  /** Cancel a pending orphan-reconcile for a runner (it reconnected). */
  private cancelReconcile(runnerId: string): void {
    const timer = this.reconcileTimers.get(runnerId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.reconcileTimers.delete(runnerId);
    }
  }

  /** Clear every pending reconcile timer (relay shutdown). */
  stopReconcilers(): void {
    for (const timer of this.reconcileTimers.values()) clearTimeout(timer);
    this.reconcileTimers.clear();
  }

  /**
   * At startup, sweep for runs left ACTIVE by a runner that is not currently
   * connected here, and arm the grace timer for each such runner. This catches
   * the common case a client hits after a full restart: the relay's durable store
   * still holds the previous process's in-flight run (often blocked on a
   * permission), but the runner that owned it either never comes back or
   * re-enrolls under a NEW id — so the old run is orphaned. The grace still
   * applies, so a runner that reconnects promptly (same id) is spared.
   *
   * "Active" = a non-idle status dot OR a run still carrying a durable pending
   * prompt — the SAME criterion {@link reconcileRunner} terminates on, so a
   * project whose `status` event was lost before its runner died (idle dot, but a
   * `permission.request` persisted) is not missed by the sweep.
   */
  async reconcileOrphanedRuns(): Promise<void> {
    if (!this.reconcileOrphans) return; // multi-instance: disabled (see field doc)
    let projects: ProjectRecord[];
    try {
      projects = await this.registry.allProjectRecords();
    } catch (err) {
      console.error("[control-relay] startup orphan sweep failed:", err);
      return;
    }
    const runnerIds = new Set<string>();
    for (const p of projects) {
      if (runnerIds.has(p.runnerId)) continue; // this runner is already scheduled
      let active = p.status !== "idle";
      if (!active) {
        // Idle dot, but a dangling pending prompt still orphans the run — check.
        const runId = p.lastRunId ?? (await this.eventstore.latestRunId(p.id));
        if (runId !== undefined) {
          active = (await this.permissions.listPendingByRun(runId)).length > 0;
        }
      }
      if (active) runnerIds.add(p.runnerId);
    }
    for (const runnerId of runnerIds) this.scheduleRunnerReconcile(runnerId);
  }

  /**
   * Terminate every still-active run owned by a runner that has stayed offline
   * past the grace window. For each of the runner's non-idle projects it ends the
   * current run (see {@link terminateRun}), which resolves any dangling
   * permission prompts and unlocks the client. A late reconnect between arming
   * and firing is handled by the `isRunnerConnected` short-circuit.
   */
  private async reconcileRunner(runnerId: string): Promise<void> {
    // Raced with a reconnect after the timer fired but before we ran — bail.
    if (this.isRunnerConnected(runnerId)) return;

    let projects: ProjectRecord[];
    try {
      projects = await this.registry.ownedProjectRecords(runnerId);
    } catch (err) {
      console.error(
        `[control-relay] reconcile: listing projects for ${runnerId} failed:`,
        err,
      );
      return;
    }

    for (const p of projects) {
      // Isolate per-project failures so one bad project can't skip the rest.
      try {
        // Re-check on each iteration: the runner may have reconnected between the
        // top-level guard and now (a same-id reconnect AFTER the timer fired can't
        // be cancelled), in which case its runs are alive again — do not touch them.
        if (this.isRunnerConnected(runnerId)) return;

        const runId = p.lastRunId ?? (await this.eventstore.latestRunId(p.id));
        if (runId === undefined) {
          // No run to end. Clear a stuck non-idle status dot so the project does
          // not read as "working" forever.
          if (p.status !== "idle") await this.registry.setProjectStatus(p.id, "idle");
          continue;
        }
        // Already ended (e.g. the adopt path terminated it, or it finished) — skip
        // so a late grace timer can't append a second, duplicate run.error.
        if (await this.isRunTerminated(runId)) continue;
        // Read pending prompts from DURABLE storage (the in-memory open index is
        // empty after a restart). Terminate when the project is non-idle OR a
        // prompt is still dangling — either means the client is stuck on a dead run.
        const pending = await this.permissions.listPendingByRun(runId);
        if (p.status === "idle" && pending.length === 0) continue; // healthy — leave it
        // FINAL TOCTOU guard: bail if the runner reconnected during the reads above
        // (a same-id reconnect after the timer fired) — its run is alive again.
        if (this.isRunnerConnected(runnerId)) return;
        await this.terminateRun(p.id, runId, pending);
      } catch (err) {
        console.error(
          `[control-relay] reconcile: terminating a run for project ${p.id} failed:`,
          err,
        );
      }
    }
  }

  /**
   * When a runner announces its project set, terminate any in-flight run left on
   * those projects by a DIFFERENT (now-gone) runner. A fresh enroll mints a NEW
   * runnerId, so `existing.runnerId !== runnerId` means the process that owned the
   * prior run is gone and this runner has adopted the project — the prior run is
   * orphaned (the new runner has no such run in memory; a decision routed to it
   * would 404 `not_found`, stranding the client forever on the pending card). A
   * same-process reconnect uses `hello` and keeps its id, so `existing.runnerId ===
   * runnerId` and its live run is left untouched. Only NON-terminal runs are ended
   * (a project whose last run already finished has nothing to reconcile).
   */
  private async reconcileAdoptedRuns(
    runnerId: string,
    projects: ProjectSummary[],
  ): Promise<void> {
    if (!this.reconcileOrphans) return; // single-instance only (see field doc)
    for (const p of projects) {
      try {
        const existing = await this.registry.projectRecord(p.id);
        if (existing === undefined) continue; // brand-new project — nothing prior
        if (existing.runnerId === runnerId) continue; // same runner (hello) — run alive
        // The prior owner must be GONE for its run to be orphaned. A different
        // runnerId is not proof on its own — two distinct runners can briefly own
        // the same project id (a second bridge on one agent-runner, or a re-enroll
        // before the old socket's heartbeat reaps it). If the prior owner is still
        // connected, leave its live run alone; the disconnect sweep is the backstop.
        if (this.isRunnerConnected(existing.runnerId)) continue;
        const runId = existing.lastRunId;
        if (runId === undefined) continue; // no prior run to orphan
        if (await this.isRunTerminated(runId)) continue; // already finished cleanly
        const pending = await this.permissions.listPendingByRun(runId);
        await this.terminateRun(existing.id, runId, pending);
      } catch (err) {
        console.error(
          `[control-relay] adopt-reconcile: ending the prior run for project ${p.id} failed:`,
          err,
        );
      }
    }
  }

  /**
   * Whether a run has nothing left to reconcile: its most recent stored event is
   * terminal (`run.result`/`run.error`), OR it has NO stored events at all (a
   * `lastRunId` the store never saw — terminating it would emit a stray `run.error`
   * at seq 0 for a run no client ever saw). Both mean "leave it alone".
   */
  private async isRunTerminated(runId: string): Promise<boolean> {
    const page = await this.eventstore.readRun(runId);
    if (page.events.length === 0) return true; // nothing stored — nothing to end
    const last = page.events[page.events.length - 1];
    return last.type === "run.result" || last.type === "run.error";
  }

  /**
   * End one run whose runner is gone: append synthetic tail events so BOTH live
   * subscribers and any later replay converge on a terminated, unlocked view —
   *   1. a `permission.resolved` (deny) for each still-open prompt (clears the
   *      pending approval card that would otherwise loop forever), then
   *   2. a `run.error` with a plain-English message (the reducer folds this to
   *      `idle`, unlocking the composer and showing why in the chat).
   * Finally the project's status dot is set idle (a `run.error` alone does not
   * drive `setProjectStatus`). Synthetic events flow through {@link handleEvent},
   * so they are durably stored, permission-tracked, fanned out, and cross-instance
   * broadcast exactly like real events. Seqs continue the run's tail (the dead
   * runner emits nothing more, so there is no collision).
   *
   * `pending` is the durable set of still-open prompts for this run (passed in by
   * the caller, which already read it from storage). Each append is best-effort:
   * a failed `permission.resolved` must not stop the run-ending `run.error` (which
   * is what actually unlocks the composer), so a partial failure can never leave a
   * thread stuck in a non-terminal state.
   *
   * The caller owns the "is this run really orphaned?" decision (the dead-runner
   * grace, or a rebind to a different runner) — this method just performs the
   * termination unconditionally.
   */
  private async terminateRun(
    projectId: string,
    runId: string,
    pending: { requestId: string }[],
  ): Promise<void> {
    const page = await this.eventstore.readRun(runId);
    let nextSeq =
      page.events.length > 0
        ? page.events[page.events.length - 1].seq + 1
        : 0;

    const envelope = (): { v: typeof PROTOCOL_VERSION; ts: string; projectId: string; runId: string } => ({
      v: PROTOCOL_VERSION,
      ts: new Date().toISOString(),
      projectId,
      runId,
    });
    // Best-effort single append: swallow (and log) a storage error so one failure
    // can't abort the rest of the termination. The seq is consumed either way (a
    // rare gap on failure is benign — these are terminal tail events).
    const emit = async (
      type: string,
      extra: Record<string, unknown>,
    ): Promise<void> => {
      const seq = nextSeq++;
      try {
        await this.handleEvent({ ...envelope(), seq, type, ...extra });
      } catch (err) {
        console.error(
          `[control-relay] terminateRun: append (${type} seq ${seq}) failed:`,
          err,
        );
      }
    };

    // 1. Deny any prompt still waiting on this dead run (clears the approval card
    //    that would otherwise loop forever on a reconnecting client).
    for (const req of pending) {
      await emit("permission.resolved", {
        requestId: req.requestId,
        behavior: "deny",
      });
    }

    // 2. End the run with a human-readable reason (ALWAYS attempted, even if a
    //    deny above failed — this is the event that returns the thread to idle).
    await emit("run.error", {
      message:
        "The runner disconnected, so this run was ended. Send your task again to continue.",
    });

    // 3. Settle the project's status dot (run.error does not, on its own).
    try {
      await this.registry.setProjectStatus(projectId, "idle", runId);
    } catch (err) {
      console.error(
        `[control-relay] terminateRun: settling status for ${projectId} failed:`,
        err,
      );
    }
  }

  /* ---- inbound: runner → relay frames ----------------------------------- */

  /**
   * Route one frame a runner sent up its gateway socket. The gateway is expected
   * to have already zod-validated the frame ({@link RunnerToRelayFrameSchema})
   * and authenticated the socket before calling this.
   *
   * Handshake frames (`enroll` / `hello`) are consumed by the gateway BEFORE the
   * runner is registered here, so if one reaches the Hub it is simply ignored.
   */
  async onRunnerFrame(
    runnerId: string,
    frame: RunnerToRelayFrame,
  ): Promise<void> {
    switch (frame.type) {
      case "projects":
        // BEFORE rebinding: a freshly-enrolled runner (new id) adopting a project
        // orphans any in-flight run the PREVIOUS runner left — this runner doesn't
        // have it. Terminate those first (else the rebind resets the status to idle
        // and hides the dead run from the disconnect sweep, stranding the client on
        // an undeliverable prompt). Then (re)bind the announced set to this runner.
        await this.reconcileAdoptedRuns(runnerId, frame.projects);
        await this.registry.bindRunnerProjects(runnerId, frame.projects);
        break;

      case "event":
        await this.handleEvent(frame.event);
        break;

      case "command.accepted":
        this.handleCommandAccepted(frame);
        break;

      case "project.created":
        await this.handleProjectCreated(frame);
        break;

      case "app.result":
        this.handleAppResult(frame);
        break;

      case "pong":
        // Heartbeat reply. Liveness is tracked by the gateway (which owns the
        // ping/pong timers); nothing for the Hub to do.
        break;

      case "enroll":
      case "hello":
        // Auth handshake — handled by the gateway before registerRunner().
        break;

      default: {
        // Exhaustiveness guard: adding a new runner→relay frame without handling
        // it here becomes a compile error.
        const _exhaustive: never = frame;
        void _exhaustive;
      }
    }
  }

  /**
   * Ingest one runner event: durably STORE it, update derived state (permission
   * lifecycle + project status), then FAN OUT to every client subscribed to the
   * event's project.
   */
  private async handleEvent(event: RunnerEvent): Promise<void> {
    // 1. Durable append (idempotent on (runId, seq) — a re-sent event after a
    //    reconnect is de-duped by the store, not duplicated to clients below…
    //    note: fan-out still forwards it; clients de-dupe on seq). `inserted` is
    //    false for a re-sent event — used to fire push exactly once (step 5).
    const inserted = await this.eventstore.append(event);

    // 2. Track the permission-request lifecycle so status/replay stay accurate.
    if (event.type === "permission.request") {
      // recordRequest() re-validates internally and ignores non-requests.
      await this.permissions.recordRequest(event);
    } else if (event.type === "permission.resolved") {
      const parsed = PermissionResolvedEventSchema.safeParse(event);
      if (parsed.success) {
        await this.permissions.resolve(
          parsed.data.requestId,
          parsed.data.behavior,
        );
      }
    }

    // 3. Reflect coarse run-state onto the project's status dot.
    if (event.type === "status") {
      const parsed = StatusEventSchema.safeParse(event);
      if (parsed.success) {
        await this.registry.setProjectStatus(
          event.projectId,
          parsed.data.state,
          event.runId,
        );
      }
    }

    // 4. Live fan-out to subscribers of this project.
    this.fanOut(event.projectId, event);

    // 5. Push-notify (fire-and-forget) on the OWNING instance only — so a push
    //    fires exactly once even in a cluster. Never on the remote-event path, and
    //    only for a NEWLY-stored event so a re-sent duplicate can't double-push.
    if (inserted) this.onNotifiableEvent?.(event);

    // 6. Re-broadcast to sibling instances so clients subscribed THERE (to a
    //    runner we own) also see it. No-op under an InMemoryBroadcaster.
    this.broadcaster.publishEvent(event);
  }

  /**
   * Fan out an event a SIBLING instance ingested (it owns the runner) to THIS
   * instance's local subscribers. Deliberately does NOT store or re-publish: the
   * origin instance already appended it to the durable store and published it, so
   * doing either here would double-store / loop the event.
   */
  private handleRemoteEvent(event: RunnerEvent): void {
    this.fanOut(event.projectId, event);
  }

  /**
   * Correlate a runner's `command.accepted` back to the awaiting
   * {@link sendCommand}. An unknown / late / already-timed-out commandId is
   * ignored. An `error` (or a missing `runId`) rejects the await; otherwise it
   * resolves with the started run's id (+ sessionId when known).
   */
  private handleCommandAccepted(frame: {
    commandId: string;
    runId?: string;
    sessionId?: string;
    error?: string;
  }): void {
    const pending = this.pending.get(frame.commandId);
    if (pending === undefined) return; // late/unknown — nothing awaiting.

    this.pending.delete(frame.commandId);
    clearTimeout(pending.timer);

    if (frame.error !== undefined || frame.runId === undefined) {
      pending.reject(
        new HubError(
          frame.error ?? "runner did not start a run",
          "command_rejected",
        ),
      );
      return;
    }

    const accepted: CommandAccepted = { runId: frame.runId };
    if (frame.sessionId !== undefined) accepted.sessionId = frame.sessionId;
    pending.resolve(accepted);
  }

  /** Settle a pending {@link createProject} from the runner's `project.created`. */
  private async handleProjectCreated(frame: {
    createId: string;
    project?: ProjectSummary;
    error?: string;
  }): Promise<void> {
    const pending = this.pendingCreates.get(frame.createId);
    if (pending === undefined) return; // late/unknown — nothing awaiting.

    this.pendingCreates.delete(frame.createId);
    clearTimeout(pending.timer);

    if (frame.error !== undefined || frame.project === undefined) {
      pending.reject(
        new HubError(
          frame.error ?? "runner did not create the project",
          "create_rejected",
        ),
      );
      return;
    }

    // Register the new project immediately (bind it to the runner + its team) so
    // it appears in the team's list without waiting for the next announce.
    try {
      await this.registry.bindRunnerProjects(pending.runnerId, [frame.project]);
    } catch (err) {
      pending.reject(this.wrap(err));
      return;
    }
    // Resolve with the RELAY-authoritative, presence-annotated summary (resolved
    // teamId + computed `online`) — the same shape GET /projects/:id returns — not
    // the runner's raw ProjectSummary (which lacks `online` and carries a
    // runner-supplied teamId). Falls back to the raw frame only in the impossible
    // case that the row vanished between bind and read.
    const summary = await this.registry.getProject(frame.project.id);
    pending.resolve(summary ?? { ...frame.project, online: true });
  }

  /**
   * Start / stop / report a project's managed dev server on its runner, and await
   * the runner's {@link AppServerStatus}. Rejects with a {@link HubError} if the
   * project is unknown (`project_unknown`), its runner is offline
   * (`runner_offline`), the runner reports a failure (`app_failed`), or no reply
   * arrives within `commandTimeoutMs` (`app_timeout`). Local-instance only — like
   * {@link createProject}, cross-instance routing is a documented follow-up.
   */
  async controlApp(
    projectId: string,
    action: AppAction,
    command?: string,
  ): Promise<AppServerStatus> {
    const send = await this.runnerFor(projectId);
    return new Promise<AppServerStatus>((resolve, reject) => {
      const requestId = `app_${randomUUID()}`;
      const timer = setTimeout(() => {
        const pending = this.pendingAppControls.get(requestId);
        if (pending === undefined) return;
        this.pendingAppControls.delete(requestId);
        pending.reject(
          new HubError(
            `app.${action} for project '${projectId}' timed out`,
            "app_timeout",
          ),
        );
      }, this.commandTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      this.pendingAppControls.set(requestId, { resolve, reject, timer });
      try {
        send({
          type: "app.control",
          requestId,
          projectId,
          action,
          ...(command !== undefined ? { command } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingAppControls.delete(requestId);
        reject(this.wrap(err));
      }
    });
  }

  /** Settle a pending {@link controlApp} from the runner's `app.result`. */
  private handleAppResult(frame: {
    requestId: string;
    status?: AppServerStatus;
    error?: string;
  }): void {
    const pending = this.pendingAppControls.get(frame.requestId);
    if (pending === undefined) return; // late / unknown — nothing awaiting.
    this.pendingAppControls.delete(frame.requestId);
    clearTimeout(pending.timer);
    if (frame.error !== undefined || frame.status === undefined) {
      pending.reject(
        new HubError(frame.error ?? "app control failed", "app_failed"),
      );
      return;
    }
    pending.resolve(frame.status);
  }

  /* ---- client subscriptions --------------------------------------------- */

  /**
   * Subscribe a client to a project's live event stream. A client follows at
   * most ONE project at a time: subscribing again (same `clientId`) transparently
   * moves it off any previous project first.
   *
   * Returns an `unsubscribe()` closure. It is identity-guarded — if the client
   * has since re-subscribed elsewhere, the stale closure is a no-op. Note that
   * catch-up/replay of stored events is the caller's concern (via
   * {@link EventStore}); this method only wires up LIVE fan-out.
   */
  subscribeClient(
    projectId: string,
    clientId: string,
    sendToClient: SendToClient,
  ): () => void {
    // Enforce one-project-at-a-time: drop any prior subscription for this client.
    this.removeClientSubscription(clientId);

    const sub: Subscriber = { clientId, sendFn: sendToClient };
    let set = this.subscribers.get(projectId);
    if (set === undefined) {
      set = new Set<Subscriber>();
      this.subscribers.set(projectId, set);
    }
    set.add(sub);
    this.clientSubscription.set(clientId, { projectId, sub });

    return () => {
      const current = this.clientSubscription.get(clientId);
      // Only unsubscribe if this exact subscription is still the active one.
      if (current !== undefined && current.sub === sub) {
        this.removeClientSubscription(clientId);
      }
    };
  }

  /** Remove a client's current subscription (if any) from all indexes. */
  private removeClientSubscription(clientId: string): void {
    const current = this.clientSubscription.get(clientId);
    if (current === undefined) return;
    this.clientSubscription.delete(clientId);

    const set = this.subscribers.get(current.projectId);
    if (set === undefined) return;
    set.delete(current.sub);
    if (set.size === 0) this.subscribers.delete(current.projectId);
  }

  /** Deliver one event to every client subscribed to `projectId`. */
  private fanOut(projectId: string, event: RunnerEvent): void {
    const set = this.subscribers.get(projectId);
    if (set === undefined) return;
    for (const sub of set) {
      try {
        sub.sendFn(event);
      } catch {
        // A single dead/broken client socket must not break fan-out to the rest.
        // The gateway will drop that client and call its unsubscribe() on close.
      }
    }
  }

  /* ---- outbound: relay → runner actions --------------------------------- */

  /**
   * Send a command to a project's runner and await its acknowledgement.
   *
   * Resolves with the started run's {@link CommandAccepted} when the runner
   * replies `command.accepted`. Rejects with a {@link HubError} if the project
   * is unknown (`project_unknown`), its runner is offline (`runner_offline`), the
   * transport send throws (`send_failed`), the runner reports it could not start
   * (`command_rejected`), or no ack arrives within `commandTimeoutMs`
   * (`command_timeout`).
   */
  async sendCommand(
    projectId: string,
    input: CommandInput,
  ): Promise<CommandAccepted> {
    // Decide LOCAL vs. cross-instance from the runner's durable owner instance.
    // A non-null owner that ISN'T us means a SIBLING holds the runner's gateway
    // socket: route the command over the bus and await the reply it sends back.
    // Otherwise (we own it, or nobody does) fall through to the local path —
    // runnerFor throws project_unknown / runner_offline exactly as before.
    const owner = await this.registry.ownerInstance(projectId);
    if (owner !== null && owner !== this.instanceId) {
      return this.sendCommandRemote(owner, projectId, input);
    }

    // Resolve the owning runner's send callback first (may hit the store). A
    // HubError (project_unknown / runner_offline) propagates as-is; anything
    // else becomes send_failed — matching the previous synchronous behaviour.
    let send: SendToRunner;
    try {
      send = await this.runnerFor(projectId);
    } catch (err) {
      throw err instanceof HubError ? err : this.wrap(err);
    }

    // WE own the runner: decrypt + attach the project's secrets right here, so
    // plaintext never leaves this instance (mirrors the routed-owner path).
    let frame: RelayToRunnerFrame & { type: "command" };
    try {
      frame = await this.commandFrame(projectId, "", input); // commandId set below
    } catch (err) {
      throw this.wrap(err);
    }

    return new Promise<CommandAccepted>((resolve, reject) => {
      const commandId = `cmd_${randomUUID()}`;
      const timer = this.startCommandTimeout(commandId, projectId);

      // Register BEFORE sending so a (theoretically) immediate ack still matches.
      this.pending.set(commandId, { resolve, reject, timer });

      try {
        send({ ...frame, commandId });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(commandId);
        reject(this.wrap(err));
      }
    });
  }

  /**
   * Create (or register) a project on a runner that belongs to `teamId`, then
   * bind the returned {@link ProjectSummary} to that team so it shows up in the
   * team's project list. Picks the first online runner on THIS instance whose
   * team matches; throws `no_runner` when the team has none connected here.
   *
   * Cross-instance create (routing to a runner attached to a sibling relay) is a
   * documented follow-up — today only runners on the handling instance are
   * eligible, so the client-gateway must be reached on the instance the runner
   * dialed into (single-node deployments, and the common multi-node case where a
   * team's runner and its clients share an instance, are unaffected).
   */
  async createProject(
    teamId: string,
    input: CreateOrRegisterProjectInput,
  ): Promise<ProjectSummaryWithPresence> {
    // Pick an online runner for this team (first match wins). We resolve each
    // candidate's team from the durable store, exactly as bindRunnerProjects
    // does, so the new project inherits the same team it was created under.
    let runnerId: string | undefined;
    for (const candidate of this.runners.keys()) {
      if ((await this.registry.runnerTeamId(candidate)) === teamId) {
        runnerId = candidate;
        break;
      }
    }
    if (runnerId === undefined) {
      throw new HubError(
        `no online runner is available for team '${teamId}'`,
        "no_runner",
      );
    }
    const send = this.runners.get(runnerId);
    if (send === undefined) {
      // Raced with a disconnect between selection and send.
      throw new HubError(
        `runner '${runnerId}' went offline before the project could be created`,
        "no_runner",
      );
    }

    return new Promise<ProjectSummaryWithPresence>((resolve, reject) => {
      const createId = `crt_${randomUUID()}`;
      const timer = setTimeout(() => {
        const pending = this.pendingCreates.get(createId);
        if (pending === undefined) return;
        this.pendingCreates.delete(createId);
        pending.reject(
          new HubError(
            `create ${createId} for team '${teamId}' timed out`,
            "create_timeout",
          ),
        );
      }, this.createTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      // Register BEFORE sending so an immediate reply still matches.
      this.pendingCreates.set(createId, { resolve, reject, timer, runnerId });

      try {
        send({ type: "project.create", createId, input });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCreates.delete(createId);
        reject(this.wrap(err));
      }
    });
  }

  /**
   * Build the `command` frame for a LOCAL send, attaching the project's decrypted
   * secrets when a {@link SecretsResolver} is configured and the project has any.
   * The `commandId` is filled in by the caller (the id is minted inside the
   * pending-registration critical section). Never logs the secret values.
   */
  private async commandFrame(
    projectId: string,
    commandId: string,
    input: CommandInput,
  ): Promise<RelayToRunnerFrame & { type: "command" }> {
    const frame: RelayToRunnerFrame & { type: "command" } = {
      type: "command",
      commandId,
      projectId,
      input,
    };
    if (this.secrets !== undefined) {
      const secrets = await this.secrets(projectId);
      // Omit the field entirely when the project has no secrets.
      if (secrets !== undefined && Object.keys(secrets).length > 0) {
        frame.secrets = secrets;
      }
    }
    return frame;
  }

  /**
   * Route a command to the SIBLING instance that owns the runner and await the
   * {@link RoutedReply} it sends back. The reply arrives over the bus
   * ({@link Broadcaster.onReply} → {@link handleReply}) and settles this pending
   * entry by `commandId` through the SAME correlation path as a local ack, so the
   * timeout / resolve / reject semantics are identical to a local command.
   */
  private sendCommandRemote(
    ownerInstanceId: string,
    projectId: string,
    input: CommandInput,
  ): Promise<CommandAccepted> {
    return new Promise<CommandAccepted>((resolve, reject) => {
      const commandId = `cmd_${randomUUID()}`;
      const timer = this.startCommandTimeout(commandId, projectId);
      this.pending.set(commandId, { resolve, reject, timer });

      try {
        this.broadcaster.routeToOwner(ownerInstanceId, {
          kind: "command",
          commandId,
          projectId,
          input,
          replyTo: this.instanceId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(commandId);
        reject(this.wrap(err));
      }
    });
  }

  /**
   * Arm the ack-timeout for a pending command. On expiry it drops the pending
   * entry and invokes its `reject` with `command_timeout` — which, depending on
   * how the entry was registered, either fails the local await or emits an error
   * {@link RoutedReply} back to an originating instance.
   */
  private startCommandTimeout(
    commandId: string,
    projectId: string,
  ): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const pending = this.pending.get(commandId);
      if (pending === undefined) return;
      this.pending.delete(commandId);
      pending.reject(
        new HubError(
          `command ${commandId} for project '${projectId}' timed out`,
          "command_timeout",
        ),
      );
    }, this.commandTimeoutMs);
    // Don't let a pending command keep the process alive.
    timer.unref();
    return timer;
  }

  /**
   * Route a client's permission decision to the owning runner and reflect it in
   * the {@link PermissionTracker}. The runner will also emit a
   * `permission.resolved` event; `resolve()` is idempotent, so the double
   * bookkeeping is harmless. Throws a {@link HubError} if the project is unknown
   * or its runner is offline.
   */
  async decide(
    projectId: string,
    runId: string,
    decision: PermissionDecision,
  ): Promise<void> {
    // Cross-instance: a SIBLING owns the runner. Route the decision to it
    // (fire-and-forget) and still mark the request resolved in the shared tracker
    // (idempotent) so this instance's bookkeeping matches the local path.
    const owner = await this.registry.ownerInstance(projectId);
    if (owner !== null && owner !== this.instanceId) {
      this.broadcaster.routeToOwner(owner, {
        kind: "decision",
        projectId,
        runId,
        requestId: decision.requestId,
        behavior: decision.behavior,
        ...(decision.updatedInput !== undefined
          ? { updatedInput: decision.updatedInput }
          : {}),
        ...(decision.message !== undefined ? { message: decision.message } : {}),
      });
      await this.permissions.resolve(decision.requestId, decision.behavior);
      return;
    }

    const send = await this.runnerFor(projectId);

    const frame: RelayToRunnerFrame = {
      type: "permission.decision",
      projectId,
      runId,
      requestId: decision.requestId,
      behavior: decision.behavior,
      ...(decision.updatedInput !== undefined
        ? { updatedInput: decision.updatedInput }
        : {}),
      ...(decision.message !== undefined ? { message: decision.message } : {}),
    };
    send(frame);

    // Optimistically mark the request resolved locally (idempotent).
    await this.permissions.resolve(decision.requestId, decision.behavior);
  }

  /**
   * Ask the owning runner to abort an in-flight run. Throws a {@link HubError}
   * if the project is unknown or its runner is offline. When a SIBLING owns the
   * runner the interrupt is routed to it (fire-and-forget) over the bus.
   */
  async interrupt(projectId: string, runId: string): Promise<void> {
    const owner = await this.registry.ownerInstance(projectId);
    if (owner !== null && owner !== this.instanceId) {
      this.broadcaster.routeToOwner(owner, { kind: "interrupt", projectId, runId });
      return;
    }
    const send = await this.runnerFor(projectId);
    send({ type: "interrupt", projectId, runId });
  }

  /* ---- inbound: sibling instance → this instance (cross-instance) -------- */

  /**
   * Handle a frame a SIBLING routed to us because WE own the target runner:
   *   • command  → drive the local runner, then reply with its command.accepted.
   *   • decision → forward the permission decision to the local runner.
   *   • interrupt→ forward the interrupt to the local runner.
   *
   * A runnerFor miss here means we were named owner but the runner just went
   * offline (a rare race). For `command` we reply with the error so the origin's
   * await rejects; decisions / interrupts are fire-and-forget so the throw simply
   * propagates to the onRouted error logger.
   */
  private async handleRouted(frame: RoutedFrame): Promise<void> {
    switch (frame.kind) {
      case "command":
        await this.handleRoutedCommand(frame);
        break;

      case "decision": {
        const send = await this.runnerFor(frame.projectId);
        send({
          type: "permission.decision",
          projectId: frame.projectId,
          runId: frame.runId,
          requestId: frame.requestId,
          behavior: frame.behavior,
          ...(frame.updatedInput !== undefined
            ? { updatedInput: frame.updatedInput }
            : {}),
          ...(frame.message !== undefined ? { message: frame.message } : {}),
        });
        break;
      }

      case "interrupt": {
        const send = await this.runnerFor(frame.projectId);
        send({
          type: "interrupt",
          projectId: frame.projectId,
          runId: frame.runId,
        });
        break;
      }

      default: {
        // Exhaustiveness guard over RoutedFrame's `kind`.
        const _exhaustive: never = frame;
        void _exhaustive;
      }
    }
  }

  /**
   * Drive a routed `command` against our LOCAL runner and relay its
   * command.accepted back to the originating instance. The pending entry is keyed
   * by the origin's `commandId`; when the runner acks, {@link handleCommandAccepted}
   * calls this entry's resolve/reject, which emit a {@link RoutedReply} over the
   * bus (instead of settling a local Promise).
   */
  private async handleRoutedCommand(
    frame: Extract<RoutedFrame, { kind: "command" }>,
  ): Promise<void> {
    const { commandId, replyTo, projectId, input } = frame;

    let send: SendToRunner;
    let commandFrame: RelayToRunnerFrame & { type: "command" };
    try {
      send = await this.runnerFor(projectId);
      // We are the OWNER instance for this runner: decrypt + attach secrets here,
      // so the requesting sibling never handled plaintext (they crossed the bus
      // as ciphertext-in-the-DB only, decrypted just before this local send).
      commandFrame = await this.commandFrame(projectId, commandId, input);
    } catch (err) {
      this.broadcaster.sendReply(replyTo, {
        commandId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = this.startCommandTimeout(commandId, projectId);
    this.pending.set(commandId, {
      resolve: (accepted) => {
        this.broadcaster.sendReply(replyTo, {
          commandId,
          runId: accepted.runId,
          ...(accepted.sessionId !== undefined
            ? { sessionId: accepted.sessionId }
            : {}),
        });
      },
      reject: (err) => {
        this.broadcaster.sendReply(replyTo, { commandId, error: err.message });
      },
      timer,
    });

    try {
      send(commandFrame);
    } catch (err) {
      clearTimeout(timer);
      this.pending.delete(commandId);
      this.broadcaster.sendReply(replyTo, {
        commandId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Settle a command we routed to a sibling. The {@link RoutedReply} is shaped
   * exactly like a runner's `command.accepted`, so it flows through the same
   * correlation path (match `commandId` → resolve/reject the awaiting
   * {@link sendCommand}). An unknown / late commandId is ignored.
   */
  private handleReply(reply: RoutedReply): void {
    this.handleCommandAccepted(reply);
  }

  /* ---- internal --------------------------------------------------------- */

  /**
   * Resolve the online send callback for a project's owning runner. Throws
   * `project_unknown` if nothing owns the project, or `runner_offline` if the
   * owner is not currently connected.
   */
  private async runnerFor(projectId: string): Promise<SendToRunner> {
    const runnerId = await this.registry.ownerRunnerId(projectId);
    if (runnerId === undefined) {
      throw new HubError(`unknown project '${projectId}'`, "project_unknown");
    }
    // LOCAL resolver: this instance must hold the runner's gateway socket.
    const send = this.runners.get(runnerId);
    if (send === undefined) {
      // Not connected HERE. Cross-instance routing already ran upstream (in
      // sendCommand / decide / interrupt): a SIBLING owner would have been
      // forwarded to over the bus BEFORE reaching runnerFor. So reaching this
      // point means no instance owns the runner — it is genuinely offline.
      throw new HubError(
        `runner for project '${projectId}' is offline`,
        "runner_offline",
      );
    }
    return send;
  }

  /** Wrap an unknown thrown value as a `send_failed` {@link HubError}. */
  private wrap(err: unknown): HubError {
    const message = err instanceof Error ? err.message : String(err);
    return new HubError(`send failed: ${message}`, "send_failed");
  }
}
