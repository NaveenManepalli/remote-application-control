/**
 * chat/feed.ts — PURE projection of a project's event log into renderable items.
 *
 * Two views over the SAME event log (React-Native-free, so unit-testable):
 *
 *   • {@link buildLogFeed}  — the FULL technical stream (assistant prose, thinking,
 *     every tool call / file edit / command + its output, permission req/resolved,
 *     run results/errors). Feeds the **Technical Log** screen.
 *
 *   • {@link buildChatFeed} — the FRIENDLY chat: only the assistant's plain-English
 *     prose (long messages split into WhatsApp-style bubbles), the user's own
 *     messages, inline permission approvals, and the run summary — plus a "typing"
 *     indicator while the agent works. All raw technical detail is dropped (it lives
 *     on the log screen).
 *
 * Every {@link FeedItem} carries its `runId` so the chat view can group a run's
 * output under the user prompt that started it.
 */

import { isEvent, type RunnerEvent } from "../relay/protocol";
import type {
  PermissionBehavior,
  PermissionRequestEvent,
  RunErrorEvent,
  RunResultEvent,
  ToolInput,
} from "../relay/protocol";

/** Chip colour tones (mirrors `components/ui` `ChipTone`, kept RN-free here). */
export type ChipTone = "default" | "accent" | "success" | "warning" | "danger";

/** One renderable row. `runId` groups items produced by the same run. */
export type FeedItem =
  | { key: string; runId: string; kind: "user"; text: string }
  | { key: string; runId: string; kind: "assistant"; text: string }
  | { key: string; runId: string; kind: "streaming"; text: string }
  | { key: string; runId: string; kind: "typing" }
  | { key: string; runId: string; kind: "thinking"; text: string }
  | { key: string; runId: string; kind: "activity"; glyph: string; label: string; tone: ChipTone }
  | { key: string; runId: string; kind: "result"; ok: boolean; content: string }
  | {
      key: string;
      runId: string;
      kind: "permission";
      event: PermissionRequestEvent;
      resolved?: PermissionBehavior;
    }
  | {
      key: string;
      runId: string;
      kind: "runResult";
      event: RunResultEvent;
      /** In the friendly chat, hide the result text when it just repeats the last
       *  assistant bubble (avoid showing the final reply twice). */
      hideText?: boolean;
    }
  | { key: string; runId: string; kind: "runError"; event: RunErrorEvent };

interface PendingStream {
  kind: "assistant" | "thinking";
  runId: string;
  key: string;
  text: string;
}

/* -------------------------------------------------------------------------- */
/*  buildLogFeed — the full technical stream                                   */
/* -------------------------------------------------------------------------- */

/**
 * Fold the raw event log into an ordered list of feed items (the FULL view).
 *
 *  - consecutive `assistant.delta`s (same run) coalesce into one growing bubble;
 *    a trailing, un-closed group renders as a live "streaming" bubble.
 *  - an `assistant.message` supersedes the deltas it finalises (no duplication).
 *  - `file.edit` / `command.run` render as chips and suppress the raw `tool.use`
 *    that produced them; `command.output` suppresses the raw `tool.result`.
 *  - `permission.request`s carry their resolved behaviour (from a later
 *    `permission.resolved`) so the card can show a decided state.
 */
export function buildLogFeed(events: readonly RunnerEvent[]): FeedItem[] {
  const resolvedById = new Map<string, PermissionBehavior>();
  const semanticToolUseIds = new Set<string>();
  const outputToolUseIds = new Set<string>();
  for (const e of events) {
    if (isEvent(e, "permission.resolved")) resolvedById.set(e.requestId, e.behavior);
    else if (isEvent(e, "file.edit")) semanticToolUseIds.add(e.toolUseId);
    else if (isEvent(e, "command.run")) semanticToolUseIds.add(e.toolUseId);
    else if (isEvent(e, "command.output")) outputToolUseIds.add(e.toolUseId);
  }

  const items: FeedItem[] = [];
  let pending: PendingStream | null = null;

  const flush = (live: boolean): void => {
    if (!pending) return;
    const p = pending;
    pending = null;
    if (p.text.trim().length === 0) return;
    if (p.kind === "assistant") {
      items.push({
        key: p.key,
        runId: p.runId,
        kind: live ? "streaming" : "assistant",
        text: p.text,
      });
    } else {
      items.push({ key: p.key, runId: p.runId, kind: "thinking", text: p.text });
    }
  };

  for (const e of events) {
    const key = `${e.runId}:${e.seq}`;

    if (isEvent(e, "assistant.delta")) {
      if (pending && pending.kind === "assistant" && pending.runId === e.runId) {
        pending.text += e.text;
      } else {
        flush(false);
        pending = { kind: "assistant", runId: e.runId, key, text: e.text };
      }
      continue;
    }

    if (isEvent(e, "thinking.delta")) {
      if (pending && pending.kind === "thinking" && pending.runId === e.runId) {
        pending.text += e.text;
      } else {
        flush(false);
        pending = { kind: "thinking", runId: e.runId, key, text: e.text };
      }
      continue;
    }

    if (isEvent(e, "assistant.message")) {
      if (pending && pending.kind === "assistant" && pending.runId === e.runId) {
        pending = null;
      } else {
        flush(false);
      }
      if (e.text.trim().length > 0) {
        items.push({ key, runId: e.runId, kind: "assistant", text: e.text });
      }
      continue;
    }

    if (isEvent(e, "file.edit")) {
      flush(false);
      const verb = e.kind === "write" ? "Write" : e.kind === "multiedit" ? "MultiEdit" : "Edit";
      const label = e.summary ? `${verb}  ${e.path} — ${e.summary}` : `${verb}  ${e.path}`;
      items.push({ key, runId: e.runId, kind: "activity", glyph: "✎", label, tone: "accent" });
      continue;
    }

    if (isEvent(e, "command.run")) {
      flush(false);
      items.push({ key, runId: e.runId, kind: "activity", glyph: "⌘", label: e.command, tone: "default" });
      continue;
    }

    if (isEvent(e, "tool.use")) {
      if (semanticToolUseIds.has(e.toolUseId)) continue;
      flush(false);
      const hint = toolInputHint(e.input);
      items.push({
        key,
        runId: e.runId,
        kind: "activity",
        glyph: "🔧",
        label: hint ? `${e.name}  ${hint}` : e.name,
        tone: "default",
      });
      continue;
    }

    if (isEvent(e, "command.output")) {
      flush(false);
      items.push({ key, runId: e.runId, kind: "result", ok: e.ok, content: e.output });
      continue;
    }

    if (isEvent(e, "tool.result")) {
      if (outputToolUseIds.has(e.toolUseId)) continue;
      flush(false);
      items.push({ key, runId: e.runId, kind: "result", ok: e.ok, content: contentToText(e.content) });
      continue;
    }

    if (isEvent(e, "permission.request")) {
      flush(false);
      items.push({
        key,
        runId: e.runId,
        kind: "permission",
        event: e,
        resolved: resolvedById.get(e.requestId),
      });
      continue;
    }

    if (isEvent(e, "run.result")) {
      flush(false);
      items.push({ key, runId: e.runId, kind: "runResult", event: e });
      continue;
    }

    if (isEvent(e, "run.error")) {
      flush(false);
      items.push({ key, runId: e.runId, kind: "runError", event: e });
      continue;
    }

    // run.started, status, permission.resolved, unknown: no feed item.
  }

  flush(true);
  return items;
}

/* -------------------------------------------------------------------------- */
/*  buildChatFeed — the friendly, plain-English chat                           */
/* -------------------------------------------------------------------------- */

/** A user's own sent prompt, keyed by the runId it started. */
export interface SentPrompt {
  text: string;
  ts: string;
}

export interface ChatFeedOptions {
  /** runId -> the user prompt that started that run (renders a "you" bubble). */
  sentPrompts?: Record<string, SentPrompt>;
  /** True while the run is actively working (renders a typing indicator). */
  isRunning?: boolean;
}

/** Kinds that belong in the FRIENDLY chat (everything else is log-only). */
const CHAT_KINDS = new Set<FeedItem["kind"]>([
  "assistant",
  "streaming",
  "permission",
  "runResult",
  "runError",
]);

/**
 * Project the event log into the friendly chat: the user's messages, the
 * assistant's prose (long replies split into multiple bubbles), inline permission
 * approvals, and the run summary — grouped so each run's output follows the prompt
 * that started it. A "typing" indicator is appended while the agent is working and
 * not actively streaming text.
 */
export function buildChatFeed(
  events: readonly RunnerEvent[],
  options: ChatFeedOptions = {},
): FeedItem[] {
  const sentPrompts = options.sentPrompts ?? {};
  const full = buildLogFeed(events);

  // Group the full feed by run, preserving first-seen run order.
  const byRun = new Map<string, FeedItem[]>();
  const runOrder: string[] = [];
  for (const it of full) {
    let bucket = byRun.get(it.runId);
    if (bucket === undefined) {
      bucket = [];
      byRun.set(it.runId, bucket);
      runOrder.push(it.runId);
    }
    bucket.push(it);
  }
  // Runs whose prompt was just sent but which have no events yet — append newest-last.
  for (const runId of Object.keys(sentPrompts).sort((a, b) =>
    sentPrompts[a].ts.localeCompare(sentPrompts[b].ts),
  )) {
    if (!byRun.has(runId)) runOrder.push(runId);
  }

  const out: FeedItem[] = [];
  for (const runId of runOrder) {
    const prompt = sentPrompts[runId];
    if (prompt !== undefined) {
      out.push({ key: `${runId}:user`, runId, kind: "user", text: prompt.text });
    }
    // Track the run's last prose so the "Run complete" card can avoid repeating it.
    let lastAssistantText = "";
    for (const it of byRun.get(runId) ?? []) {
      if (!CHAT_KINDS.has(it.kind)) continue;
      if (it.kind === "assistant" || it.kind === "streaming") {
        lastAssistantText = it.text;
      }
      if (it.kind === "assistant") {
        // WhatsApp-style: split a long reply on blank lines into separate bubbles.
        const paras = splitParagraphs(it.text);
        paras.forEach((text, i) => {
          out.push({ key: `${it.key}#${i}`, runId, kind: "assistant", text });
        });
      } else if (it.kind === "runResult") {
        const resultText = (it.event.result ?? "").trim();
        const hideText = resultText.length > 0 && resultText === lastAssistantText.trim();
        out.push({ ...it, hideText });
      } else {
        out.push(it);
      }
    }
  }

  // Typing indicator: the agent is working but not currently streaming prose
  // (e.g. it's running tools). A live streaming bubble already conveys activity.
  if (options.isRunning) {
    const last = out[out.length - 1];
    if (last === undefined || last.kind !== "streaming") {
      const runId = runOrder[runOrder.length - 1] ?? "";
      out.push({ key: `${runId}:typing`, runId, kind: "typing" });
    }
  }

  return out;
}

/** Split text into paragraph chunks on blank lines; always at least one chunk. */
export function splitParagraphs(text: string): string[] {
  const parts = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts : [text.trim()];
}

/* -------------------------------------------------------------------------- */
/*  Formatting helpers (shared)                                                */
/* -------------------------------------------------------------------------- */

const INPUT_HINT_KEYS = ["command", "file_path", "path", "pattern", "url", "query", "description"];

/** Pull the most human-meaningful string field out of an opaque tool input. */
export function toolInputHint(input: ToolInput): string {
  for (const k of INPUT_HINT_KEYS) {
    const v = input[k];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return "";
}

/** A compact view of a permission's opaque input. */
export function permissionInputText(input: ToolInput): string {
  const hint = toolInputHint(input);
  if (hint) return hint;
  try {
    const json = JSON.stringify(input);
    return json && json !== "{}" ? json : "(no input)";
  } catch {
    return "(uninspectable input)";
  }
}

/** Flatten a `tool.result` content (string or content blocks) into text. */
export function contentToText(content: string | unknown[]): string {
  if (typeof content === "string") return content;
  try {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c && typeof c === "object") {
          const t = (c as { text?: unknown }).text;
          if (typeof t === "string") return t;
          return JSON.stringify(c);
        }
        return String(c);
      })
      .join("\n");
  } catch {
    return String(content);
  }
}
