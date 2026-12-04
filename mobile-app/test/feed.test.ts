/**
 * feed.test.ts — the pure chat/log feed projection (src/chat/feed.ts).
 *
 * Locks down the two-tier split: the FRIENDLY chat shows only the user's
 * messages, the assistant's prose (long replies split into bubbles), approvals,
 * and the run summary — while the FULL log keeps every technical event. Also
 * covers the typing indicator + paragraph chunking.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildChatFeed,
  buildLogFeed,
  splitParagraphs,
} from "../src/chat/feed";
import { PROTOCOL_VERSION, type RunnerEvent } from "../src/relay/protocol";

const RUN = "run-1";
let seq = 0;
/** Build a well-enveloped event of `type` with extra payload fields. */
function ev(type: string, extra: Record<string, unknown> = {}): RunnerEvent {
  return {
    v: PROTOCOL_VERSION,
    seq: seq++,
    ts: `2026-07-15T10:00:${String(seq).padStart(2, "0")}.000Z`,
    projectId: "p1",
    runId: RUN,
    type,
    ...extra,
  } as RunnerEvent;
}

/** A representative stream: prose (2 paragraphs), a file edit + command + its
 *  output, a permission request, and a run summary. */
function sampleEvents(): RunnerEvent[] {
  seq = 0;
  return [
    ev("run.started", { sessionId: "s1", cwd: "/w", model: "m", tools: [], permissionMode: "default" }),
    ev("assistant.message", { text: "First, I'll look at the files.\n\nThen I'll make the change." }),
    ev("tool.use", { toolUseId: "t1", name: "Read", input: { file_path: "/w/a.ts" } }),
    ev("file.edit", { toolUseId: "t2", kind: "write", path: "/w/a.ts", summary: "add x" }),
    ev("command.run", { toolUseId: "t3", command: "npm test" }),
    ev("command.output", { toolUseId: "t3", ok: true, output: "2 passed" }),
    ev("permission.request", { requestId: "r1", toolUseId: "t4", toolName: "Bash", input: { command: "rm x" } }),
    ev("run.result", { subtype: "success", isError: false, result: "done", numTurns: 3, totalCostUsd: 0.5, durationMs: 4200 }),
  ];
}

test("splitParagraphs: splits on blank lines; single/empty yield one chunk", () => {
  assert.deepEqual(splitParagraphs("a\n\nb\n\nc"), ["a", "b", "c"]);
  assert.deepEqual(splitParagraphs("just one line"), ["just one line"]);
  assert.deepEqual(splitParagraphs("no\nblank\nlines"), ["no\nblank\nlines"]);
});

test("buildLogFeed keeps the FULL technical stream (activity + result + prose)", () => {
  const items = buildLogFeed(sampleEvents());
  const kinds = items.map((i) => i.kind);
  assert.ok(kinds.includes("activity"), "file edit / command render as activity");
  assert.ok(kinds.includes("result"), "command output renders as a result");
  assert.ok(kinds.includes("assistant"), "prose is present");
  assert.ok(kinds.includes("permission"), "permission request is present");
  assert.ok(kinds.includes("runResult"), "run summary is present");
});

test("buildChatFeed DROPS technical detail (no activity/result/thinking)", () => {
  const items = buildChatFeed(sampleEvents());
  const kinds = new Set(items.map((i) => i.kind));
  assert.ok(!kinds.has("activity"), "no tool/command chips in the friendly chat");
  assert.ok(!kinds.has("result"), "no raw tool output in the friendly chat");
  assert.ok(!kinds.has("thinking"), "no thinking in the friendly chat");
  // …but keeps prose, approvals, and the summary.
  assert.ok(kinds.has("assistant"));
  assert.ok(kinds.has("permission"));
  assert.ok(kinds.has("runResult"));
});

test("buildChatFeed chunks a multi-paragraph reply into separate bubbles", () => {
  const items = buildChatFeed(sampleEvents());
  const bubbles = items.filter((i) => i.kind === "assistant");
  assert.equal(bubbles.length, 2, "the 2-paragraph message becomes 2 bubbles");
  assert.equal((bubbles[0] as { text: string }).text, "First, I'll look at the files.");
  assert.equal((bubbles[1] as { text: string }).text, "Then I'll make the change.");
});

test("buildChatFeed echoes the user's own message before the run, from sentPrompts", () => {
  const items = buildChatFeed(sampleEvents(), {
    sentPrompts: { [RUN]: { text: "please do the thing", ts: "2026-07-15T09:59:00.000Z" } },
  });
  assert.equal(items[0].kind, "user", "the user bubble leads the run");
  assert.equal((items[0] as { text: string }).text, "please do the thing");
});

test("buildChatFeed appends a typing indicator while running (and only then)", () => {
  const withTyping = buildChatFeed(sampleEvents(), { isRunning: true });
  assert.equal(withTyping[withTyping.length - 1].kind, "typing");

  const noTyping = buildChatFeed(sampleEvents(), { isRunning: false });
  assert.ok(noTyping.every((i) => i.kind !== "typing"));
});

test("buildChatFeed hides the run-summary text when it repeats the last reply", () => {
  const answer = "There are 8 TypeScript files under src.";
  const rs = (result: string): RunnerEvent[] => {
    seq = 0;
    return [
      ev("run.started", { sessionId: "s", cwd: "/w", model: "m", tools: [], permissionMode: "default" }),
      ev("assistant.message", { text: answer }),
      ev("run.result", { subtype: "success", isError: false, result, numTurns: 2, totalCostUsd: 0.1, durationMs: 900 }),
    ];
  };
  // Same text → hidden (no double-show of the final reply).
  const dup = buildChatFeed(rs(answer)).find((i) => i.kind === "runResult");
  assert.equal((dup as { hideText?: boolean }).hideText, true);
  // Different summary → kept.
  const diff = buildChatFeed(rs("A different closing summary.")).find((i) => i.kind === "runResult");
  assert.equal((diff as { hideText?: boolean }).hideText, false);
});

test("buildChatFeed shows a user bubble even for a run with no chat output yet", () => {
  // Only a prompt was sent; no events have arrived for that run.
  const items = buildChatFeed([], {
    sentPrompts: { "run-x": { text: "kick off", ts: "2026-07-15T10:00:00.000Z" } },
    isRunning: true,
  });
  assert.equal(items[0].kind, "user");
  assert.equal((items[0] as { text: string }).text, "kick off");
  assert.equal(items[items.length - 1].kind, "typing");
});
