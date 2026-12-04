/**
 * push.ts — PUSH NOTIFICATION dispatch for the Control Relay.
 *
 * When a runner emits a notification-worthy event (a permission prompt, or a run
 * finishing), the relay fans a push out to every device registered for that
 * project's team — so a user who isn't watching the thread still gets pinged.
 *
 * Shape:
 *   • {@link buildNotification} — PURE mapper: RunnerEvent → {title, body, data}
 *     (or `undefined` for a non-notifiable event). Trivially unit-testable.
 *   • {@link PushProvider} — the transport. {@link ExpoPushProvider} POSTs to the
 *     Expo Push API (which fronts FCM + APNs); {@link NoopPushProvider} is the
 *     default when push is disabled. A `send()` reports back any tokens the
 *     provider says are dead (e.g. Expo `DeviceNotRegistered`) so we can prune them.
 *   • {@link PushDispatcher} — wires them together: resolve the event's team +
 *     devices, format per-device messages, send, prune dead tokens. Fire-and-forget
 *     from the hub (a push failure never affects the event stream).
 *
 * SECURITY: device push tokens are opaque routing handles, not secrets — they are
 * team-scoped and only ever leave the relay toward the push PROVIDER, never toward
 * another client. The relay dispatches on the instance that OWNS the runner, so a
 * push fires exactly once even in a multi-instance cluster.
 */

import type { RunnerEvent } from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Notification content (pure)                                               */
/* -------------------------------------------------------------------------- */

/** The provider-agnostic content of one notification. */
export interface Notification {
  /** Short category line, e.g. "Approval needed". The dispatcher prefixes the
   *  project name → "Acme Notes · Approval needed". */
  title: string;
  /** One-line detail. */
  body: string;
  /** Deep-link payload the app reads on tap (always gets `projectId` added). */
  data: Record<string, unknown>;
}

/**
 * Map a runner event to a notification, or `undefined` when it isn't worth a
 * push. Only three event types notify: a permission prompt (needs the human) and
 * the two terminal outcomes (the run finished / errored).
 */
/** Read a string field off the loosely-typed event payload, else a fallback. */
function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function buildNotification(event: RunnerEvent): Notification | undefined {
  // The wire validates only the ENVELOPE, so payload fields are `unknown` here —
  // read them defensively. `type` + `runId` are envelope-typed strings.
  const runId = event.runId;
  switch (event.type) {
    case "permission.request":
      return {
        title: "Approval needed",
        body: `${str(event.toolName, "A tool")} wants to run — approve or deny`,
        data: {
          type: "permission.request",
          runId,
          requestId: str(event.requestId),
        },
      };
    case "run.result":
      return event.isError === true
        ? {
            title: "Run failed",
            body: "The run finished with an error",
            data: { type: "run.result", runId, isError: true },
          }
        : {
            title: "Run finished",
            body: "The run completed successfully",
            data: { type: "run.result", runId, isError: false },
          };
    case "run.error":
      // Deliberately GENERIC: the runner-supplied error text can contain paths /
      // internal detail, and a notification body transits a third-party push
      // service AND renders on the lock screen. Keep specifics out of the push;
      // the app shows the real error from the (authenticated) event stream on tap.
      return {
        title: "Run error",
        body: "The run stopped with an error",
        data: { type: "run.error", runId },
      };
    default:
      return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/*  Provider transport                                                        */
/* -------------------------------------------------------------------------- */

/** One fully-addressed push message. */
export interface PushMessage {
  /** Destination device token (opaque; e.g. an ExpoPushToken). */
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

/** Outcome of a send: which tokens the provider reported as permanently dead. */
export interface PushSendResult {
  /** Tokens to prune from the registry (unregistered / invalid). */
  invalidTokens: string[];
}

/** The push transport. */
export interface PushProvider {
  send(messages: PushMessage[]): Promise<PushSendResult>;
}

/** No-op provider (push disabled): device registration still works, no dispatch. */
export class NoopPushProvider implements PushProvider {
  async send(): Promise<PushSendResult> {
    return { invalidTokens: [] };
  }
}

/**
 * Expo Push provider — POSTs a batch to the Expo Push API and reads the immediate
 * TICKET array (index-aligned with the request) to find tokens Expo reports as
 * `DeviceNotRegistered`, so the dispatcher can prune them. (Note: the definitive
 * dead-token signal for an uninstalled app arrives later via the receipts
 * endpoint — polling that is a documented follow-up; here we prune the immediate
 * ticket-level errors only.)
 */
export class ExpoPushProvider implements PushProvider {
  constructor(
    private readonly url: string,
    private readonly accessToken?: string,
  ) {}

  async send(messages: PushMessage[]): Promise<PushSendResult> {
    if (messages.length === 0) return { invalidTokens: [] };

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (this.accessToken !== undefined) {
      headers.authorization = `Bearer ${this.accessToken}`;
    }

    // Expo accepts sound/priority hints; keep them modest + notification-friendly.
    const body = JSON.stringify(
      messages.map((m) => ({
        to: m.to,
        title: m.title,
        body: m.body,
        data: m.data,
        sound: "default",
        priority: "high",
      })),
    );

    const res = await fetch(this.url, { method: "POST", headers, body });
    if (!res.ok) {
      throw new Error(`Expo push HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ status?: string; details?: { error?: string } }>;
    };

    // The receipt array is index-aligned with the request batch.
    const invalidTokens: string[] = [];
    const tickets = Array.isArray(json.data) ? json.data : [];
    for (let i = 0; i < tickets.length; i++) {
      const t = tickets[i];
      if (t?.status === "error" && t.details?.error === "DeviceNotRegistered") {
        const msg = messages[i];
        if (msg !== undefined) invalidTokens.push(msg.to);
      }
    }
    return { invalidTokens };
  }
}

/* -------------------------------------------------------------------------- */
/*  Dispatcher                                                                */
/* -------------------------------------------------------------------------- */

/** Collaborators the dispatcher needs (all injected — keeps it testable). */
export interface PushDispatcherDeps {
  provider: PushProvider;
  /** The team that owns a project (dispatch fan-out scope), or undefined. */
  projectTeamId: (projectId: string) => Promise<string | undefined>;
  /** A project's display name (for the notification title), or undefined. */
  projectName: (projectId: string) => Promise<string | undefined>;
  /** The device tokens registered for a team. */
  listDevices: (teamId: string) => Promise<Array<{ token: string }>>;
  /** Prune a dead token from the registry. */
  removeDevice: (token: string) => Promise<void>;
  /** Optional logger (count/level only — never token values). */
  log?: (message: string) => void;
}

export class PushDispatcher {
  constructor(private readonly deps: PushDispatcherDeps) {}

  /**
   * Fire-and-forget notify for one event. Non-notifiable events are ignored; any
   * dispatch error is swallowed (logged) so push NEVER affects the event stream.
   */
  notify(event: RunnerEvent): void {
    const note = buildNotification(event);
    if (note === undefined) return;
    void this.dispatch(event.projectId, note).catch((err) => {
      this.deps.log?.(
        `push dispatch failed for ${event.projectId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private async dispatch(projectId: string, note: Notification): Promise<void> {
    const teamId = await this.deps.projectTeamId(projectId);
    if (teamId === undefined) return;
    const devices = await this.deps.listDevices(teamId);
    if (devices.length === 0) return;

    const name = (await this.deps.projectName(projectId)) ?? "Project";
    const messages: PushMessage[] = devices.map((d) => ({
      to: d.token,
      title: `${name} · ${note.title}`,
      body: note.body,
      data: { ...note.data, projectId },
    }));

    const { invalidTokens } = await this.deps.provider.send(messages);
    if (invalidTokens.length > 0) {
      this.deps.log?.(`pruning ${invalidTokens.length} dead push token(s)`);
      for (const token of invalidTokens) await this.deps.removeDevice(token);
    }
  }
}
