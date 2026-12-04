/**
 * store.ts — the app's single zustand store, wrapping the pure reducer.
 *
 * Holds connection config, the project list, and one {@link ProjectView} per
 * project. The live {@link RelayClient} and the map of {@link ProjectStream}s
 * live OUTSIDE the store state (they are not serialisable and must not trigger
 * re-renders); the store only keeps plain data.
 */

import { create } from "zustand";
import {
  ProjectStream,
  RelayClient,
  RelayError,
  type StreamStatus,
} from "../relay/client";
import { decodeEmailFromIdToken, resolveRelayUrl } from "../relay/finder";
import type {
  AppServerStatus,
  CommandInput,
  PermissionBehavior,
  PermissionMode,
  ProjectSummary,
} from "../relay/protocol";
import {
  emptyProjectView,
  ingestEvent,
  type ProjectView,
} from "./reducer";
import type { SentPrompt } from "../chat/feed";
import { clearChat, clearConn, loadChat, loadConn, saveChat, saveConn } from "./persist";
import { registerForPush, unregisterPush } from "../push/notifications";

/* -------------------------------------------------------------------------- */
/*  Types                                                                     */
/* -------------------------------------------------------------------------- */

export type ConnStatus = "disconnected" | "connecting" | "connected" | "error";

export interface ConnState {
  baseUrl: string;
  token: string;
  adminToken?: string;
  status: ConnStatus;
  error?: string;
  /** The signed-in Google email (Google sign-in only), for the Profile screen. */
  email?: string;
}

/** Options passed to {@link AppState.connect}. */
export interface ConnectOptions {
  baseUrl: string;
  /** A pre-minted client token … */
  token?: string;
  /** … or an admin token to mint one from. One of these is required. */
  adminToken?: string;
  /** Optional label for a freshly minted client token. */
  label?: string;
}

/** Extra per-command options surfaced to the UI. */
export interface SendCommandOptions {
  model?: string;
  permissionMode?: PermissionMode;
  resume?: string;
}

/** Extra options when answering a permission prompt. */
export interface DecideOptions {
  updatedInput?: Record<string, unknown>;
  message?: string;
}

export interface AppState {
  hydrated: boolean;
  conn: ConnState;
  projects: ProjectSummary[];
  views: Record<string, ProjectView>;
  /** The user's own sent prompts, per project, keyed by the runId each started. */
  sentPrompts: Record<string, Record<string, SentPrompt>>;
  /** Live WebSocket lifecycle per open project (connecting/open/reconnecting/closed). */
  streamStatus: Record<string, StreamStatus>;
  activeProjectId?: string;
  /**
   * A Google sign-in awaiting its 2FA device-pairing code (in-memory only; never
   * persisted). Set when the relay answers `pairing_required`; cleared on success/cancel.
   */
  pendingGoogle?: { idToken: string; relayUrl: string; email?: string };

  hydrate: () => Promise<void>;
  connect: (opts: ConnectOptions) => Promise<void>;
  /**
   * Sign in with a Google ID token: resolve the account's relay URL from the finder
   * (no URL typed), then exchange the token for the account's client token + connect.
   * Returns `"needsPairingCode"` when the relay requires the 2FA device code (the UI
   * then prompts for it and calls {@link submitPairingCode}); `"connected"` otherwise.
   */
  signInWithGoogle: (idToken: string) => Promise<"connected" | "needsPairingCode">;
  /**
   * Complete a Google sign-in that needs the 2FA device-pairing code (shown on the
   * machine). Throws `RelayError` with `code:"pairing_invalid"` on a wrong/expired code
   * so the UI can let the user retry. On success it connects and clears the pending auth.
   */
  submitPairingCode: (code: string) => Promise<void>;
  /** Abandon a pending pairing-code step (e.g. the user backs out). */
  cancelPairing: () => void;
  disconnect: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  /** Rename a project (a display-name override; blank reverts to the runner name). */
  renameProject: (id: string, name: string) => Promise<void>;
  openProject: (id: string) => void;
  closeProject: (id: string) => void;
  sendCommand: (
    id: string,
    text: string,
    opts?: SendCommandOptions,
  ) => Promise<void>;
  decide: (
    id: string,
    runId: string,
    requestId: string,
    behavior: PermissionBehavior,
    opts?: DecideOptions,
  ) => Promise<void>;
  interrupt: (id: string, runId: string) => Promise<void>;
  /** Dev-server control: status / start (optional command) / stop for a project. */
  appServerStatus: (id: string) => Promise<AppServerStatus>;
  appServerStart: (id: string, command?: string) => Promise<AppServerStatus>;
  appServerStop: (id: string) => Promise<AppServerStatus>;
  /** User-initiated delete of a project's local chat history + echoed prompts. */
  clearProjectChat: (id: string) => void;
}

/* -------------------------------------------------------------------------- */
/*  Non-serialisable singletons (kept outside store state)                    */
/* -------------------------------------------------------------------------- */

let client: RelayClient | null = null;
const streams = new Map<string, ProjectStream>();
/** This device's registered push token (native only), for unregister on disconnect. */
let pushToken: string | null = null;

/** Register this device for push against the live client (best-effort, native only). */
function registerPush(): void {
  if (!client) return;
  void registerForPush(client).then((token) => {
    pushToken = token;
  });
}

function requireClient(): RelayClient {
  if (!client) {
    throw new RelayError("not connected to a relay", { code: "no_client" });
  }
  return client;
}

const DISCONNECTED_CONN: ConnState = {
  baseUrl: "",
  token: "",
  status: "disconnected",
};

/** Shared frozen fallback so `useProjectView` returns a stable reference. */
const EMPTY_VIEW: ProjectView = emptyProjectView();

/** Pending debounced chat-history write (see the persistence subscriber below). */
let chatSaveTimer: ReturnType<typeof setTimeout> | null = null;
/** Cancel a pending chat save — called on disconnect so it can't resurrect cleared data. */
function cancelChatSave(): void {
  if (chatSaveTimer) {
    clearTimeout(chatSaveTimer);
    chatSaveTimer = null;
  }
}

/* -------------------------------------------------------------------------- */
/*  Store                                                                     */
/* -------------------------------------------------------------------------- */

export const useAppStore = create<AppState>()((set, get) => ({
  hydrated: false,
  conn: DISCONNECTED_CONN,
  projects: [],
  views: {},
  sentPrompts: {},
  streamStatus: {},
  activeProjectId: undefined,

  async hydrate() {
    // Restore any saved chat history first, so the thread isn't empty on relaunch
    // (the live hydrate-on-open then tops it up with the current run from the server).
    const savedChat = await loadChat();
    if (savedChat) {
      set({ views: savedChat.views, sentPrompts: savedChat.sentPrompts });
    }
    const persisted = await loadConn();
    if (persisted) {
      client = new RelayClient(persisted);
      set({
        conn: {
          baseUrl: persisted.baseUrl,
          token: persisted.token,
          email: persisted.email,
          status: "connected",
        },
        hydrated: true,
      });
      // Best-effort refresh; failures leave the persisted conn in place so the
      // user lands on the project list and can retry.
      void get().refreshProjects();
      registerPush();
    } else {
      set({ hydrated: true });
    }
  },

  async connect(opts) {
    const baseUrl = opts.baseUrl.trim();
    set({
      conn: { ...get().conn, baseUrl, status: "connecting", error: undefined },
    });
    try {
      let token = opts.token?.trim();
      if (!token) {
        if (!opts.adminToken) {
          throw new RelayError("a client token or admin token is required", {
            code: "no_token",
          });
        }
        const minter = new RelayClient({ baseUrl, token: "" });
        const res = await minter.mintClientToken(opts.adminToken.trim(), opts.label);
        token = res.token;
      }

      const next = new RelayClient({ baseUrl, token });
      await next.health();
      client = next;

      set({
        conn: {
          baseUrl,
          token,
          adminToken: opts.adminToken,
          status: "connected",
          error: undefined,
        },
      });
      await saveConn({ baseUrl, token });
      await get().refreshProjects();
      registerPush();
    } catch (err) {
      const message =
        err instanceof RelayError ? err.message : (err as Error)?.message ?? "connection failed";
      client = null;
      set({
        conn: { ...get().conn, baseUrl, status: "error", error: message },
      });
      throw err;
    }
  },

  async signInWithGoogle(idToken) {
    // No URL typed: the finder maps this Google account → its machine's current relay
    // URL. Then exchange the ID token for the account's client token + connect.
    const relayUrl = await resolveRelayUrl(idToken);
    const email = decodeEmailFromIdToken(idToken);
    const minter = new RelayClient({ baseUrl: relayUrl, token: "" });
    try {
      const res = await minter.googleSignIn(idToken);
      await get().connect({ baseUrl: relayUrl, token: res.token, label: "My phone (Google)" });
      if (email) {
        set((s) => ({ conn: { ...s.conn, email } }));
        await saveConn({ baseUrl: relayUrl, token: res.token, email });
      }
      return "connected";
    } catch (err) {
      // The relay wants the 2FA device code — stash the context and let the UI prompt.
      if (err instanceof RelayError && err.code === "pairing_required") {
        set({ pendingGoogle: { idToken, relayUrl, email } });
        return "needsPairingCode";
      }
      throw err;
    }
  },

  async submitPairingCode(code) {
    const pending = get().pendingGoogle;
    if (!pending) throw new RelayError("no sign-in is awaiting a code", { code: "no_pending" });
    const minter = new RelayClient({ baseUrl: pending.relayUrl, token: "" });
    // Throws RelayError code:"pairing_invalid" on a wrong/expired code — surfaced to the UI.
    const res = await minter.googleSignIn(pending.idToken, code.trim());
    await get().connect({ baseUrl: pending.relayUrl, token: res.token, label: "My phone (Google)" });
    if (pending.email) {
      set((s) => ({ conn: { ...s.conn, email: pending.email } }));
      await saveConn({ baseUrl: pending.relayUrl, token: res.token, email: pending.email });
    }
    set({ pendingGoogle: undefined });
  },

  cancelPairing() {
    set({ pendingGoogle: undefined });
  },

  async disconnect() {
    // Cancel any pending debounced chat save FIRST — otherwise it could fire during
    // the awaits below (state still populated) and re-write storage AFTER clearChat,
    // resurrecting the chat into the next session / a different account.
    cancelChatSave();
    // Best-effort push unregister BEFORE dropping the client.
    if (client && pushToken) void unregisterPush(client, pushToken);
    pushToken = null;
    for (const stream of streams.values()) stream.close();
    streams.clear();
    client = null;
    // Empty the in-memory state BEFORE clearing storage, so no observer can re-save.
    set({
      conn: DISCONNECTED_CONN,
      projects: [],
      views: {},
      sentPrompts: {},
      streamStatus: {},
      activeProjectId: undefined,
    });
    await clearConn();
    await clearChat();
  },

  clearProjectChat(id) {
    // User-initiated delete: empty this project's thread + echoed prompts. Critically,
    // KEEP the per-run seq cursor (lastSeqByRun) — the relay replays the current run on
    // (re)subscribe, so without the cursor the cleared history would immediately
    // repopulate. New events (seq beyond the cursor) still stream in as normal.
    set((state) => {
      const sentPrompts = { ...state.sentPrompts };
      delete sentPrompts[id];
      const prev = state.views[id];
      if (!prev) {
        const views = { ...state.views };
        delete views[id];
        return { views, sentPrompts };
      }
      return {
        views: {
          ...state.views,
          [id]: { ...emptyProjectView(), lastSeqByRun: prev.lastSeqByRun },
        },
        sentPrompts,
      };
    });
  },

  async refreshProjects() {
    const projects = await requireClient().listProjects();
    set({ projects });
  },

  async renameProject(id, name) {
    const updated = await requireClient().renameProject(id, name);
    // Patch the row in place so the list reflects the new name immediately.
    set((state) => ({
      projects: state.projects.map((p) => (p.id === id ? updated : p)),
    }));
  },

  openProject(id) {
    set((state) => ({
      activeProjectId: id,
      views: state.views[id] ? state.views : { ...state.views, [id]: emptyProjectView() },
    }));

    if (streams.has(id)) return;

    const stream = requireClient().stream();
    streams.set(id, stream);
    stream.open(id, {
      onEvent: (event) => {
        set((state) => {
          const prev = state.views[id] ?? emptyProjectView();
          return { views: { ...state.views, [id]: ingestEvent(prev, event) } };
        });
      },
      onStatus: (status) => {
        set((state) => ({ streamStatus: { ...state.streamStatus, [id]: status } }));
      },
    });
    // NOTE: the relay replays the current run on subscribe (see RELAY-PROTOCOL.md),
    // so a fresh open restores the live conversation + any pending permission from
    // the server; the reducer is idempotent, so that overlaps a restored persisted
    // view without duplicating. No client-side hydrate needed here.
  },

  closeProject(id) {
    const stream = streams.get(id);
    if (stream) {
      stream.close();
      streams.delete(id);
    }
    set((state) => {
      const streamStatus = { ...state.streamStatus };
      delete streamStatus[id];
      return {
        streamStatus,
        activeProjectId: state.activeProjectId === id ? undefined : state.activeProjectId,
      };
    });
  },

  async sendCommand(id, text, opts) {
    const input: CommandInput = {
      text,
      model: opts?.model,
      permissionMode: opts?.permissionMode,
      resume: opts?.resume,
    };
    const accepted = await requireClient().sendCommand(id, input);
    // Make sure a reconnect can replay this run even before its first live event.
    streams.get(id)?.trackRun(accepted.runId);
    set((state) => {
      const prev = state.views[id] ?? emptyProjectView();
      // Record the user's own message against the run it started, so the chat can
      // show it as a "you" bubble (echoed locally — it is not in the event stream).
      const projectPrompts = state.sentPrompts[id] ?? {};
      return {
        views: {
          ...state.views,
          [id]: { ...prev, currentRunId: accepted.runId, status: "running" },
        },
        sentPrompts: {
          ...state.sentPrompts,
          [id]: {
            ...projectPrompts,
            [accepted.runId]: { text, ts: new Date().toISOString() },
          },
        },
      };
    });
  },

  async decide(id, runId, requestId, behavior, opts) {
    await requireClient().decide(runId, requestId, {
      requestId,
      behavior,
      updatedInput: opts?.updatedInput,
      message: opts?.message,
    });
    // Optimistically drop the pending prompt; the resolved event confirms it.
    set((state) => {
      const prev = state.views[id];
      if (!prev) return {};
      return {
        views: {
          ...state.views,
          [id]: {
            ...prev,
            pendingPermissions: prev.pendingPermissions.filter(
              (p) => p.requestId !== requestId,
            ),
          },
        },
      };
    });
  },

  async interrupt(id, runId) {
    await requireClient().interrupt(runId);
  },

  appServerStatus(id) {
    return requireClient().appStatus(id);
  },
  appServerStart(id, command) {
    return requireClient().appStart(id, command);
  },
  appServerStop(id) {
    return requireClient().appStop(id);
  },
}));

/* -------------------------------------------------------------------------- */
/*  Typed selector hooks                                                      */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/*  Chat-history persistence (debounced)                                       */
/* -------------------------------------------------------------------------- */

// Persist views + sentPrompts to AsyncStorage whenever they change, debounced so a
// burst of streamed events writes at most once per window. Best-effort (saveChat
// swallows failures). Cleared explicitly on disconnect via cancelChatSave()+clearChat().
useAppStore.subscribe((state, prev) => {
  if (state.views === prev.views && state.sentPrompts === prev.sentPrompts) return;
  // Don't re-persist an empty state (e.g. right after a disconnect clear).
  if (Object.keys(state.views).length === 0 && Object.keys(state.sentPrompts).length === 0) {
    return;
  }
  if (chatSaveTimer) clearTimeout(chatSaveTimer);
  chatSaveTimer = setTimeout(() => {
    chatSaveTimer = null;
    // Read the LATEST state at fire time (more events may have landed since).
    const s = useAppStore.getState();
    void saveChat({ views: s.views, sentPrompts: s.sentPrompts });
  }, 1200);
});

/** The connection slice. */
export const useConn = (): ConnState => useAppStore((s) => s.conn);

/** The project list. */
export const useProjects = (): ProjectSummary[] => useAppStore((s) => s.projects);

/** One project's folded view (a stable empty view until events arrive). */
export const useProjectView = (id: string): ProjectView =>
  useAppStore((s) => s.views[id] ?? EMPTY_VIEW);

/** A stable empty map so `useSentPrompts` doesn't churn for untouched projects. */
const EMPTY_PROMPTS: Record<string, SentPrompt> = {};

/** The user's own sent prompts for a project (runId -> prompt), for chat echo. */
export const useSentPrompts = (id: string): Record<string, SentPrompt> =>
  useAppStore((s) => s.sentPrompts[id] ?? EMPTY_PROMPTS);

/** The live WebSocket status for an open project (undefined until it opens). */
export const useStreamStatus = (id: string): StreamStatus | undefined =>
  useAppStore((s) => s.streamStatus[id]);

/** Whether the app is hydrated from persisted storage yet. */
export const useHydrated = (): boolean => useAppStore((s) => s.hydrated);

/** True when a usable connection exists (persisted or freshly connected). */
export const useIsConnected = (): boolean =>
  useAppStore((s) => s.conn.status === "connected" && s.conn.token.length > 0);
