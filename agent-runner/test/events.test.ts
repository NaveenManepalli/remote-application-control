/**
 * events.test.ts — unit tests for the pure event mapper (src/events.ts).
 *
 * These build hand-crafted `SDKMessage` fixtures and assert the exact protocol
 * events `mapSdkMessage` derives. No live SDK, no network, no clock — the mapper
 * is a pure function, so every case is deterministic.
 *
 * Fixtures are cast through `unknown` to `SDKMessage`: the SDK's message
 * `content` types resolve to `any` in this workspace (uninstalled peer dep), and
 * the mapper only reads a handful of fields, so a partial fixture is faithful to
 * what the runner sees on the wire.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mapSdkMessage, readBlockText, extractTextDelta } from "../src/events.js";

const SESSION = "sess-abc-123";

/** Cast a plain fixture object to `SDKMessage` for the mapper under test. */
function asSdk(fixture: unknown): SDKMessage {
  return fixture as unknown as SDKMessage;
}

/* -------------------------------------------------------------------------- */
/*  system/init -> run.started                                               */
/* -------------------------------------------------------------------------- */

test("system/init maps to a single run.started with session hint", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "system",
      subtype: "init",
      session_id: SESSION,
      cwd: "/work/project",
      model: "claude-opus-4",
      tools: ["Read", "Write", "Bash"],
      permissionMode: "default",
      apiKeySource: "oauth",
      mcp_servers: [],
      slash_commands: [],
    }),
  );

  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.type, "run.started");
  assert.equal(ev.sessionId, SESSION);
  assert.deepEqual(ev, {
    type: "run.started",
    cwd: "/work/project",
    model: "claude-opus-4",
    tools: ["Read", "Write", "Bash"],
    permissionMode: "default",
    sessionId: SESSION,
  });
});

test("a non-init system message (e.g. status) maps to nothing", () => {
  const events = mapSdkMessage(
    asSdk({ type: "system", subtype: "status", status: null, session_id: SESSION }),
  );
  assert.deepEqual(events, []);
});

test("an out-of-range permissionMode degrades to 'default'", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "system",
      subtype: "init",
      session_id: SESSION,
      cwd: "/w",
      model: "m",
      tools: [],
      permissionMode: "some-future-mode",
    }),
  );
  assert.equal(events[0]?.type, "run.started");
  assert.equal(
    (events[0] as { permissionMode: string }).permissionMode,
    "default",
  );
});

/* -------------------------------------------------------------------------- */
/*  assistant -> text + tool_use (+ derived file.edit / command.run)          */
/* -------------------------------------------------------------------------- */

test("assistant message: text + Write tool_use + Bash tool_use", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "assistant",
      session_id: SESSION,
      parent_tool_use_id: null,
      uuid: "u1",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Editing the config now." },
          {
            type: "tool_use",
            id: "tool-write-1",
            name: "Write",
            input: { file_path: "src/config.ts", content: "export const x=1;" },
          },
          {
            type: "tool_use",
            id: "tool-bash-1",
            name: "Bash",
            input: { command: "npm test" },
          },
        ],
      },
    }),
  );

  // Order: assistant.message, tool.use(Write), file.edit, tool.use(Bash), command.run
  assert.deepEqual(
    events.map((e) => e.type),
    ["assistant.message", "tool.use", "file.edit", "tool.use", "command.run"],
  );

  assert.deepEqual(events[0], {
    type: "assistant.message",
    text: "Editing the config now.",
    sessionId: SESSION,
  });

  assert.deepEqual(events[1], {
    type: "tool.use",
    toolUseId: "tool-write-1",
    name: "Write",
    input: { file_path: "src/config.ts", content: "export const x=1;" },
    sessionId: SESSION,
  });

  assert.deepEqual(events[2], {
    type: "file.edit",
    toolUseId: "tool-write-1",
    path: "src/config.ts",
    kind: "write",
    sessionId: SESSION,
  });

  assert.deepEqual(events[3], {
    type: "tool.use",
    toolUseId: "tool-bash-1",
    name: "Bash",
    input: { command: "npm test" },
    sessionId: SESSION,
  });

  assert.deepEqual(events[4], {
    type: "command.run",
    toolUseId: "tool-bash-1",
    command: "npm test",
    sessionId: SESSION,
  });
});

test("Edit and MultiEdit produce the right file.edit kinds", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "assistant",
      session_id: SESSION,
      parent_tool_use_id: null,
      uuid: "u2",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t-edit", name: "Edit", input: { file_path: "a.ts" } },
          {
            type: "tool_use",
            id: "t-multi",
            name: "MultiEdit",
            input: { file_path: "b.ts", edits: [] },
          },
        ],
      },
    }),
  );

  const fileEdits = events.filter((e) => e.type === "file.edit");
  assert.deepEqual(
    fileEdits.map((e) => (e as { kind: string }).kind),
    ["edit", "multiedit"],
  );
});

test("assistant thinking block maps to thinking.delta", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "assistant",
      session_id: SESSION,
      parent_tool_use_id: null,
      uuid: "u3",
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Let me reason about this." }],
      },
    }),
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: "thinking.delta",
    text: "Let me reason about this.",
    sessionId: SESSION,
  });
});

test("a tool_use whose edit tool lacks file_path emits tool.use but no file.edit", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "assistant",
      session_id: SESSION,
      parent_tool_use_id: null,
      uuid: "u4",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "t", name: "Write", input: {} }],
      },
    }),
  );
  assert.deepEqual(
    events.map((e) => e.type),
    ["tool.use"],
  );
});

test("unrecognised assistant block types are ignored", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "assistant",
      session_id: SESSION,
      parent_tool_use_id: null,
      uuid: "u5",
      message: {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "opaque" },
          { type: "text", text: "hi" },
        ],
      },
    }),
  );
  assert.deepEqual(
    events.map((e) => e.type),
    ["assistant.message"],
  );
});

/* -------------------------------------------------------------------------- */
/*  user -> tool_result                                                       */
/* -------------------------------------------------------------------------- */

test("user tool_result (success, string content) maps to tool.result ok=true", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "user",
      session_id: SESSION,
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool-bash-1",
            content: "PASS 12 tests",
          },
        ],
      },
    }),
  );

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: "tool.result",
    toolUseId: "tool-bash-1",
    ok: true,
    content: "PASS 12 tests",
    sessionId: SESSION,
  });
});

test("user tool_result with is_error maps to ok=false, array content passes through", () => {
  const blocks = [{ type: "text", text: "boom" }];
  const events = mapSdkMessage(
    asSdk({
      type: "user",
      session_id: SESSION,
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t-err",
            is_error: true,
            content: blocks,
          },
        ],
      },
    }),
  );

  assert.equal(events.length, 1);
  const ev = events[0] as { type: string; ok: boolean; content: unknown };
  assert.equal(ev.type, "tool.result");
  assert.equal(ev.ok, false);
  assert.deepEqual(ev.content, blocks);
});

test("user message with a plain string content yields no events", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "user",
      session_id: SESSION,
      parent_tool_use_id: null,
      message: { role: "user", content: "just a prompt, no tool results" },
    }),
  );
  assert.deepEqual(events, []);
});

/* -------------------------------------------------------------------------- */
/*  stream_event -> assistant.delta                                          */
/* -------------------------------------------------------------------------- */

test("a text_delta stream event maps to assistant.delta", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "stream_event",
      session_id: SESSION,
      parent_tool_use_id: null,
      uuid: "s1",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hel" },
      },
    }),
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: "assistant.delta",
    text: "Hel",
    sessionId: SESSION,
  });
});

test("a thinking_delta stream event is not mapped (avoids duplicating the block)", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "stream_event",
      session_id: SESSION,
      parent_tool_use_id: null,
      uuid: "s2",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "hmm" },
      },
    }),
  );
  assert.deepEqual(events, []);
});

/* -------------------------------------------------------------------------- */
/*  result -> run.result                                                      */
/* -------------------------------------------------------------------------- */

test("a success result maps to run.result with the result text", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "result",
      subtype: "success",
      session_id: SESSION,
      is_error: false,
      result: "All done.",
      num_turns: 3,
      total_cost_usd: 0.0421,
      duration_ms: 8123,
      duration_api_ms: 7000,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      stop_reason: "end_turn",
    }),
  );

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: "run.result",
    subtype: "success",
    isError: false,
    result: "All done.",
    numTurns: 3,
    totalCostUsd: 0.0421,
    durationMs: 8123,
    sessionId: SESSION,
  });
});

test("a result with usage sums input+output+cache into totalTokens", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "result",
      subtype: "success",
      session_id: SESSION,
      is_error: false,
      result: "Done.",
      num_turns: 5,
      total_cost_usd: 0.12,
      duration_ms: 9000,
      duration_api_ms: 8000,
      usage: {
        input_tokens: 1200,
        output_tokens: 800,
        cache_creation_input_tokens: 300,
        cache_read_input_tokens: 5000,
        // A non-numeric field must be ignored, not crash the sum.
        service_tier: "standard",
      },
      modelUsage: {},
      permission_denials: [],
      stop_reason: "end_turn",
    }),
  );

  const ev = events[0] as Record<string, unknown>;
  assert.equal(ev.type, "run.result");
  assert.equal(ev.totalTokens, 1200 + 800 + 300 + 5000, "sums every numeric token field");
});

test("an error result maps to run.result without a result field", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "result",
      subtype: "error_max_turns",
      session_id: SESSION,
      is_error: true,
      num_turns: 25,
      total_cost_usd: 0.5,
      duration_ms: 60000,
      duration_api_ms: 55000,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      errors: ["max turns"],
      stop_reason: null,
    }),
  );

  assert.equal(events.length, 1);
  const ev = events[0] as Record<string, unknown>;
  assert.equal(ev.type, "run.result");
  assert.equal(ev.subtype, "error_max_turns");
  assert.equal(ev.isError, true);
  assert.equal("result" in ev, false);
});

/* -------------------------------------------------------------------------- */
/*  unknown / graceful default                                               */
/* -------------------------------------------------------------------------- */

test("an unmodelled SDK message type maps to nothing", () => {
  const events = mapSdkMessage(
    asSdk({ type: "compact_boundary", session_id: SESSION }),
  );
  assert.deepEqual(events, []);
});

test("a message with no session_id omits the sessionId hint", () => {
  const events = mapSdkMessage(
    asSdk({
      type: "assistant",
      parent_tool_use_id: null,
      uuid: "u6",
      message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
    }),
  );
  assert.equal(events.length, 1);
  assert.equal("sessionId" in events[0], false);
});

/* -------------------------------------------------------------------------- */
/*  exported helpers                                                          */
/* -------------------------------------------------------------------------- */

test("readBlockText reads text and thinking blocks", () => {
  assert.equal(readBlockText({ type: "text", text: "a" }), "a");
  assert.equal(readBlockText({ type: "thinking", thinking: "b" }), "b");
  assert.equal(readBlockText({ type: "tool_use", id: "x" }), undefined);
  assert.equal(readBlockText(null), undefined);
});

test("extractTextDelta pulls text only from text_delta content_block_delta", () => {
  assert.equal(
    extractTextDelta({
      type: "content_block_delta",
      delta: { type: "text_delta", text: "z" },
    }),
    "z",
  );
  assert.equal(
    extractTextDelta({ type: "message_start", message: {} }),
    undefined,
  );
  assert.equal(extractTextDelta(undefined), undefined);
});
