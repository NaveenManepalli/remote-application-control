/**
 * persist.ts — durable storage of the relay connection, via AsyncStorage.
 *
 * Only the two fields needed to reconnect are persisted: `{ baseUrl, token }`.
 * The admin token is intentionally NOT stored — it is only used momentarily to
 * mint a client token during Connect.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";

import type { ProjectView } from "./reducer";
import type { SentPrompt } from "../chat/feed";

/** Namespaced storage key (versioned so the shape can evolve later). */
export const CONN_STORAGE_KEY = "rac.conn.v1";

/** Namespaced storage key for the persisted chat history. */
export const CHAT_STORAGE_KEY = "rac.chat.v1";

/**
 * Per-project event cap for the PERSISTED copy (the in-memory view is untouched).
 * A single AsyncStorage item has a size limit, so an unbounded history would make
 * the whole save fail silently — worse than keeping the most recent slice. The live
 * "hydrate on open" restores the current run from the server regardless of this cap.
 */
const MAX_PERSISTED_EVENTS_PER_PROJECT = 1500;

/** The persisted connection shape. */
export interface PersistedConn {
  baseUrl: string;
  token: string;
  /** Signed-in Google email (Google sign-in only) — display-only, for the Profile screen. */
  email?: string;
}

/** Load the saved connection, or `null` if none / unreadable. */
export async function loadConn(): Promise<PersistedConn | null> {
  try {
    const raw = await AsyncStorage.getItem(CONN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedConn>;
    if (
      parsed &&
      typeof parsed.baseUrl === "string" &&
      parsed.baseUrl.length > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return {
        baseUrl: parsed.baseUrl,
        token: parsed.token,
        ...(typeof parsed.email === "string" ? { email: parsed.email } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Persist the connection. */
export async function saveConn(conn: PersistedConn): Promise<void> {
  try {
    await AsyncStorage.setItem(CONN_STORAGE_KEY, JSON.stringify(conn));
  } catch {
    // Non-fatal: the app still works this session, just won't auto-reconnect.
  }
}

/** Remove the persisted connection (on disconnect). */
export async function clearConn(): Promise<void> {
  try {
    await AsyncStorage.removeItem(CONN_STORAGE_KEY);
  } catch {
    // Non-fatal.
  }
}

/* -------------------------------------------------------------------------- */
/*  Chat history (views + the user's own sent prompts)                         */
/* -------------------------------------------------------------------------- */

/** The persisted chat shape: folded views + the user's own message prompts. */
export interface PersistedChat {
  views: Record<string, ProjectView>;
  sentPrompts: Record<string, Record<string, SentPrompt>>;
}

/** Load the saved chat history, or `null` if none / unreadable. */
export async function loadChat(): Promise<PersistedChat | null> {
  try {
    const raw = await AsyncStorage.getItem(CHAT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedChat>;
    if (parsed && typeof parsed === "object") {
      return {
        views: (parsed.views ?? {}) as Record<string, ProjectView>,
        sentPrompts: (parsed.sentPrompts ?? {}) as Record<string, Record<string, SentPrompt>>,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persist the chat history. Each project's event log is trimmed to its most recent
 * {@link MAX_PERSISTED_EVENTS_PER_PROJECT} events so one long project can't push the
 * item past AsyncStorage's size limit and abort the whole save. The in-memory views
 * are NOT modified.
 */
export async function saveChat(chat: PersistedChat): Promise<void> {
  try {
    const views: Record<string, ProjectView> = {};
    for (const [id, view] of Object.entries(chat.views)) {
      views[id] =
        view.events.length > MAX_PERSISTED_EVENTS_PER_PROJECT
          ? { ...view, events: view.events.slice(-MAX_PERSISTED_EVENTS_PER_PROJECT) }
          : view;
    }
    await AsyncStorage.setItem(
      CHAT_STORAGE_KEY,
      JSON.stringify({ views, sentPrompts: chat.sentPrompts }),
    );
  } catch {
    // Non-fatal: history just won't survive a restart this time; hydrate-on-open
    // still restores the current run from the server.
  }
}

/** Remove all persisted chat history (on disconnect / clear-all). */
export async function clearChat(): Promise<void> {
  try {
    await AsyncStorage.removeItem(CHAT_STORAGE_KEY);
  } catch {
    // Non-fatal.
  }
}
