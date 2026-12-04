#!/usr/bin/env node
/**
 * demo-client.mjs — a self-contained, non-interactive demo client that proves the
 * Phase-2 exit criteria against a *running* Agent Runner.
 *
 * It exercises the full frozen wire protocol (see ../PROTOCOL.md and
 * ../src/protocol.ts) end-to-end:
 *
 *   1. GET  /health                              — liveness + version handshake
 *   2. POST /projects                            — REGISTER an existing dir by path
 *   3. WS   /ws  + { type:"subscribe", ... }     — bind to the project's live stream
 *   4. POST /projects/:id/messages               — send a safe, read-only prompt
 *   5. pretty-print the streamed RunnerEvents     — assistant text, tool.use,
 *                                                   tool.result, permission.request,
 *                                                   run.result, and everything else
 *   6. POST /runs/:runId/permissions/:requestId  — AUTO-APPROVE any permission
 *                                                   prompt so the demo never blocks
 *   7. exit when `run.result` arrives             — (or run.error / timeout)
 *
 * Dependencies: Node built-ins (global `fetch`, `node:*`) + `ws`. Nothing else.
 *
 * Usage:
 *   node scripts/demo-client.mjs [projectPath] [prompt]
 *   npm run demo -- [projectPath] [prompt]
 *
 *   argv[2]  projectPath  directory to register  (default: ../setup-engine)
 *   argv[3]  prompt       prompt to send          (default: safe read-only prompt)
 *
 * Env overrides:
 *   RUNNER_URL   full base URL       (default derived from HOST/PORT)
 *   HOST         runner host         (default 127.0.0.1)
 *   PORT         runner port         (default 4600)
 *   DEMO_TIMEOUT_MS  inactivity watchdog in ms   (default 120000)
 *   NO_COLOR     set to disable ANSI colors
 */

import WebSocket from "ws";
import { basename, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/* -------------------------------------------------------------------------- */
/*  Configuration                                                             */
/* -------------------------------------------------------------------------- */

const HOST = process.env.HOST?.trim() || "127.0.0.1";
const PORT = process.env.PORT?.trim() || "4600";
const BASE = (process.env.RUNNER_URL?.trim() || `http://${HOST}:${PORT}`).replace(/\/+$/, "");
const WS_URL = BASE.replace(/^http/, "ws") + "/ws";

const DEFAULT_PROJECT_PATH = fileURLToPath(new URL("../../setup-engine", import.meta.url));
const DEFAULT_PROMPT =
  "List the files in this project and summarize what it does. Do not modify anything.";

const PROJECT_PATH = resolve(process.argv[2] || DEFAULT_PROJECT_PATH);
const PROMPT = process.argv[3] || DEFAULT_PROMPT;
const PROJECT_NAME = basename(PROJECT_PATH) || "demo-project";

// Inactivity watchdog — how long we tolerate WS silence before giving up.
const TIMEOUT_MS = Number(process.env.DEMO_TIMEOUT_MS) > 0 ? Number(process.env.DEMO_TIMEOUT_MS) : 120_000;
// Brief settle delay so the server binds our `subscribe` before we POST the prompt.
const SUBSCRIBE_SETTLE_MS = Number(process.env.SUBSCRIBE_SETTLE_MS) > 0 ? Number(process.env.SUBSCRIBE_SETTLE_MS) : 400;

/* -------------------------------------------------------------------------- */
/*  Tiny ANSI color helpers (no deps)                                         */
/* -------------------------------------------------------------------------- */

const USE_COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (USE_COLOR ? (s) => `\x1b[${code}m${s}\x1b[0m` : (s) => `${s}`);
const bold = paint("1");
const dim = paint("2");
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const blue = paint("34");
const magenta = paint("35");
const cyan = paint("36");
const gray = paint("90");

/* -------------------------------------------------------------------------- */
/*  Presentation helpers                                                      */
/* -------------------------------------------------------------------------- */

const TAG_WIDTH = 19;

/** Collapse whitespace and hard-truncate a string for one-line previews. */
function truncate(str, n = 200) {
  const s = String(str).replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** Compact JSON preview for tool inputs / structured content. */
function compact(value, n = 220) {
  let s;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    s = String(value);
  }
  return truncate(s, n);
}

/** Render a tool.result / command content union (string | block[]). */
function renderContent(content) {
  if (typeof content === "string") return truncate(content);
  return compact(content);
}

/** dim `#seq` prefix, right-padded so lines align. */
function seqTag(seq) {
  return dim(`#${String(seq).padStart(3, " ")}`);
}

/* -------------------------------------------------------------------------- */
/*  Streaming-line manager (for token-level assistant.delta / thinking.delta) */
/* -------------------------------------------------------------------------- */

let streamKind = null; // "assistant" | "thinking" | null
let assistantStreamedLen = 0; // chars streamed since the last assistant.message

/** Close any open streaming line with a newline. */
function endStream() {
  if (streamKind !== null) {
    process.stdout.write("\n");
    streamKind = null;
  }
}

/** Append a delta to the current streaming line, opening a fresh one if needed. */
function streamDelta(kind, seq, text, colorFn, tag) {
  if (streamKind !== kind) {
    endStream();
    process.stdout.write(`${seqTag(seq)} ${colorFn(tag.padEnd(TAG_WIDTH))} `);
    streamKind = kind;
  }
  process.stdout.write(colorFn(text));
}

/* -------------------------------------------------------------------------- */
/*  A single, aligned event line (for non-streamed events).                   */
/* -------------------------------------------------------------------------- */

function line(seq, colorFn, tag, detail) {
  endStream(); // never interleave a discrete line into an open stream
  console.log(`${seqTag(seq)} ${colorFn(bold(tag.padEnd(TAG_WIDTH)))} ${detail}`);
}

/* -------------------------------------------------------------------------- */
/*  Legend + banners                                                          */
/* -------------------------------------------------------------------------- */

function hr() {
  console.log(gray("─".repeat(72)));
}

function printLegend() {
  console.log(bold("\nEvent legend  ") + dim("(RunnerEvent.type → what it means)"));
  hr();
  const rows = [
    [cyan(bold("run.started")), "run began; SDK session, model, tools, cwd"],
    [gray(bold("status")), "coarse state: idle / running / needs-approval"],
    [magenta(bold("thinking.delta")), "streamed extended-thinking text"],
    [green(bold("assistant")), "assistant text (streamed deltas + final message)"],
    [blue(bold("tool.use")), "the agent invoked a tool"],
    [blue(bold("tool.result")), "a tool returned (ok = !is_error)"],
    [yellow(bold("file.edit")), "Write/Edit/MultiEdit — semantic file change"],
    [yellow(bold("command.run")), "Bash — the command line"],
    [yellow(bold("command.output")), "Bash — the command result"],
    [red(bold("permission.request")), "prompt — THIS DEMO AUTO-APPROVES it"],
    [green(bold("permission.resolved")), "a permission prompt was decided"],
    [bold("run.result"), "end-of-turn summary — the demo exits here"],
    [red(bold("run.error")), "run failed outside the normal result path"],
  ];
  for (const [tag, meaning] of rows) {
    console.log(`  ${tag.padEnd(USE_COLOR ? 34 : 20)} ${dim(meaning)}`);
  }
  hr();
}

/* -------------------------------------------------------------------------- */
/*  Step / progress logging (proves the exit-criteria checklist).             */
/* -------------------------------------------------------------------------- */

function step(msg) {
  console.log(`${green(bold("✓"))} ${msg}`);
}
function info(msg) {
  console.log(`${cyan(bold("•"))} ${msg}`);
}
function fail(msg) {
  console.log(`${red(bold("✗"))} ${msg}`);
}

/* -------------------------------------------------------------------------- */
/*  Minimal REST helpers over global fetch.                                   */
/* -------------------------------------------------------------------------- */

async function request(method, path, body) {
  const url = BASE + path;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(`${method} ${path} — network error: ${err?.message || err}`);
  }
  const text = await res.text();
  let json;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { ok: res.ok, status: res.status, json, text };
}

async function requestOrThrow(method, path, body) {
  const res = await request(method, path, body);
  if (!res.ok) {
    const detail = res.json?.error ? `${res.json.error}${res.json.code ? ` (${res.json.code})` : ""}` : truncate(res.text || "");
    throw new Error(`${method} ${path} → HTTP ${res.status}: ${detail}`);
  }
  return res.json;
}

/** Normalize a path for cross-platform equality (Windows: case-insensitive). */
function normPath(p) {
  return resolve(String(p)).replace(/\\/g, "/").toLowerCase();
}

/* -------------------------------------------------------------------------- */
/*  Step 2 — register (idempotent: falls back to lookup if already present).  */
/* -------------------------------------------------------------------------- */

async function registerProject(name, path) {
  const res = await request("POST", "/projects", { name, path });
  if (res.ok && res.json?.id) return res.json; // 201 ProjectSummary

  // Maybe it's already registered — look it up by path so the demo re-runs cleanly.
  const list = await request("GET", "/projects");
  const match = list.ok && Array.isArray(list.json?.projects)
    ? list.json.projects.find((p) => normPath(p.path) === normPath(path))
    : undefined;
  if (match) {
    info(`project already registered — reusing ${dim(match.id)}`);
    return match;
  }

  const detail = res.json?.error ? `${res.json.error}${res.json.code ? ` (${res.json.code})` : ""}` : truncate(res.text || "");
  throw new Error(`register failed → HTTP ${res.status}: ${detail}`);
}

/* -------------------------------------------------------------------------- */
/*  Run state + graceful shutdown.                                            */
/* -------------------------------------------------------------------------- */

const state = {
  projectId: null,
  runId: null,
  sessionId: null,
  finished: false,
  approvals: 0,
};

let ws = null;
let watchdog = null;

function bumpWatchdog() {
  clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    endStream();
    fail(`no events for ${TIMEOUT_MS} ms — giving up (is a run actually in flight?)`);
    finish(1);
  }, TIMEOUT_MS);
}

function finish(code) {
  if (state.finished) return;
  state.finished = true;
  clearTimeout(watchdog);
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  // Give stdout a tick to flush, then exit.
  setTimeout(() => process.exit(code), 30);
}

/* -------------------------------------------------------------------------- */
/*  Step 6 — auto-approve a permission prompt via REST.                       */
/* -------------------------------------------------------------------------- */

async function autoApprove(evt) {
  const path = `/runs/${encodeURIComponent(evt.runId)}/permissions/${encodeURIComponent(evt.requestId)}`;
  const body = { requestId: evt.requestId, behavior: "allow" };
  try {
    await requestOrThrow("POST", path, body);
    state.approvals += 1;
    console.log(
      `    ${green(bold("↳ auto-approved"))} ${dim(`POST ${path}`)} ${green("behavior=allow")} ` +
        dim(`(tool=${evt.toolName})`)
    );
  } catch (err) {
    fail(`auto-approve failed: ${err?.message || err}`);
  }
}

/* -------------------------------------------------------------------------- */
/*  Step 5 — pretty-print each RunnerEvent as it arrives.                      */
/* -------------------------------------------------------------------------- */

function printEvent(evt) {
  const seq = typeof evt.seq === "number" ? evt.seq : "?";

  switch (evt.type) {
    case "run.started": {
      line(seq, cyan, "run.started",
        `${bold(evt.model)}  ${dim("mode=")}${evt.permissionMode}  ${dim("cwd=")}${evt.cwd}\n` +
        `                     ${dim("tools=")}[${(evt.tools || []).join(", ")}]  ${dim("session=")}${evt.sessionId}`);
      break;
    }
    case "status": {
      const stateColor = evt.state === "needs-approval" ? red : evt.state === "running" ? yellow : gray;
      line(seq, gray, "status", stateColor(evt.state) + (evt.note ? dim(` — ${evt.note}`) : ""));
      break;
    }
    case "thinking.delta": {
      streamDelta("thinking", seq, evt.text, magenta, "thinking.delta");
      break;
    }
    case "assistant.delta": {
      assistantStreamedLen += evt.text.length;
      streamDelta("assistant", seq, evt.text, green, "assistant");
      break;
    }
    case "assistant.message": {
      // If we already streamed this text via deltas, just close the line — don't
      // double-print. If no deltas were seen, this is the only carrier, so print it.
      if (assistantStreamedLen > 0) {
        endStream();
      } else {
        line(seq, green, "assistant", evt.text);
      }
      assistantStreamedLen = 0;
      break;
    }
    case "tool.use": {
      line(seq, blue, "tool.use", `${bold(evt.name)} ${dim(compact(evt.input))}  ${dim(`(${evt.toolUseId})`)}`);
      break;
    }
    case "tool.result": {
      const status = evt.ok ? green("ok") : red("ERROR");
      line(seq, blue, "tool.result", `${status} ${dim(renderContent(evt.content))}  ${dim(`(${evt.toolUseId})`)}`);
      break;
    }
    case "file.edit": {
      line(seq, yellow, "file.edit", `${bold(evt.kind)} ${evt.path}${evt.summary ? dim(` — ${evt.summary}`) : ""}`);
      break;
    }
    case "command.run": {
      line(seq, yellow, "command.run", `${bold("$")} ${evt.command}`);
      break;
    }
    case "command.output": {
      const status = evt.ok ? green("ok") : red("ERROR");
      line(seq, yellow, "command.output", `${status} ${dim(truncate(evt.output))}`);
      break;
    }
    case "permission.request": {
      line(seq, red, "permission.request",
        `${bold(evt.toolName)} ${dim(compact(evt.input))}  ${dim(`requestId=${evt.requestId}`)}`);
      break;
    }
    case "permission.resolved": {
      const b = evt.behavior === "allow" ? green(evt.behavior) : red(evt.behavior);
      line(seq, green, "permission.resolved", `${b}  ${dim(`requestId=${evt.requestId}`)}`);
      break;
    }
    case "run.result": {
      const ok = !evt.isError;
      const head = ok ? green(bold("run.result")) : red(bold("run.result"));
      endStream();
      console.log(`${seqTag(seq)} ${head.padEnd(TAG_WIDTH)}`);
      console.log(`    ${dim("subtype   ")} ${ok ? green(evt.subtype) : red(evt.subtype)}`);
      console.log(`    ${dim("isError   ")} ${evt.isError}`);
      console.log(`    ${dim("numTurns  ")} ${evt.numTurns}`);
      console.log(`    ${dim("cost (USD)")} ${evt.totalCostUsd}`);
      console.log(`    ${dim("duration  ")} ${evt.durationMs} ms`);
      if (evt.result) console.log(`    ${dim("result    ")} ${evt.result}`);
      break;
    }
    case "run.error": {
      line(seq, red, "run.error", red(evt.message));
      break;
    }
    default: {
      // Forward-compat: unknown event types are shown but never fatal.
      line(seq, gray, String(evt.type || "unknown"), dim(compact(evt)));
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Event dispatch.                                                           */
/* -------------------------------------------------------------------------- */

function onEvent(evt) {
  bumpWatchdog();

  if (evt.runId && !state.runId) state.runId = evt.runId;
  if (evt.sessionId && !state.sessionId) state.sessionId = evt.sessionId;

  printEvent(evt);

  if (evt.type === "permission.request") {
    // Fire-and-forget REST approval so the run un-blocks without any human.
    autoApprove(evt);
    return;
  }

  if (evt.type === "run.result") {
    endStream();
    hr();
    step(`run finished — ${evt.isError ? red("isError=true") : green("success")}, ${state.approvals} permission(s) auto-approved`);
    console.log(bold(green("\n✅ Phase-2 exit criteria demonstrated end-to-end.\n")));
    finish(evt.isError ? 1 : 0);
    return;
  }

  if (evt.type === "run.error") {
    endStream();
    hr();
    fail(`run errored: ${evt.message}`);
    finish(1);
  }
}

/* -------------------------------------------------------------------------- */
/*  WebSocket lifecycle (step 3) + prompt send (step 4).                      */
/* -------------------------------------------------------------------------- */

function connectAndRun(projectId) {
  return new Promise((resolveConn, rejectConn) => {
    info(`connecting WebSocket → ${dim(WS_URL)}`);
    ws = new WebSocket(WS_URL);

    ws.on("open", async () => {
      step(`WebSocket open`);
      // 3. subscribe to the project's live event stream.
      ws.send(JSON.stringify({ type: "subscribe", projectId }));
      step(`subscribed → ${dim(`{ type:"subscribe", projectId:"${projectId}" }`)}`);
      resolveConn();

      // Let the server bind the subscription before we kick off a run, so we
      // don't race the first events. (Events are replayable, but this keeps the
      // live tail complete for the demo.)
      await new Promise((r) => setTimeout(r, SUBSCRIBE_SETTLE_MS));
      if (state.finished) return;

      try {
        info(`sending prompt → ${dim(`"${truncate(PROMPT, 80)}"`)}`);
        const accepted = await requestOrThrow("POST", `/projects/${encodeURIComponent(projectId)}/messages`, {
          text: PROMPT,
        });
        state.runId = accepted.runId;
        if (accepted.sessionId) state.sessionId = accepted.sessionId;
        step(`command accepted → ${dim(`runId=${accepted.runId}${accepted.sessionId ? ` sessionId=${accepted.sessionId}` : ""}`)}`);
        bumpWatchdog();
        hr();
        console.log(bold("Live event stream") + dim("  (auto-approving any permission prompt)"));
        hr();
      } catch (err) {
        fail(`failed to send prompt: ${err?.message || err}`);
        finish(1);
      }
    });

    ws.on("message", (data) => {
      const raw = data.toString();
      let evt;
      try {
        evt = JSON.parse(raw);
      } catch {
        console.log(dim(`(non-JSON WS frame) ${truncate(raw)}`));
        return;
      }
      onEvent(evt);
    });

    ws.on("error", (err) => {
      if (state.finished) return;
      fail(`WebSocket error: ${err?.message || err}`);
      rejectConn(err);
      finish(1);
    });

    ws.on("close", (code, reason) => {
      if (state.finished) return;
      endStream();
      fail(`WebSocket closed before run.result (code=${code}${reason?.length ? `, reason=${reason}` : ""})`);
      finish(1);
    });
  });
}

/* -------------------------------------------------------------------------- */
/*  main                                                                      */
/* -------------------------------------------------------------------------- */

async function main() {
  console.log(bold("\n╔══════════════════════════════════════════════════════════════════╗"));
  console.log(bold("║  Agent Runner — Phase-2 demo client") + dim("  (REST + WebSocket, protocol v1)") + bold("  ║"));
  console.log(bold("╚══════════════════════════════════════════════════════════════════╝"));
  console.log(`${dim("runner   ")} ${BASE}   ${dim("ws")} ${WS_URL}`);
  console.log(`${dim("project  ")} ${PROJECT_NAME}  ${dim(PROJECT_PATH)}`);
  console.log(`${dim("prompt   ")} "${truncate(PROMPT, 90)}"`);
  console.log(`${dim("mode     ")} non-interactive — permission prompts are AUTO-APPROVED`);

  printLegend();

  // 1. Health handshake.
  info("GET /health");
  const health = await requestOrThrow("GET", "/health");
  step(`healthy → ${dim(`${health.name} v${health.version}, protocol v${health.protocolVersion}, up ${Math.round((health.uptimeMs || 0) / 1000)}s`)}`);

  // 2. Register the existing directory as a project.
  info(`POST /projects  ${dim(`(register "${PROJECT_NAME}")`)}`);
  const project = await registerProject(PROJECT_NAME, PROJECT_PATH);
  state.projectId = project.id;
  step(`project registered → ${dim(`id=${project.id} status=${project.status}`)}`);

  // 3 + 4. Subscribe over WS, then send the prompt.
  await connectAndRun(project.id);

  // 5/6/7 happen in the WS message handler until run.result -> finish().
}

process.on("SIGINT", () => {
  endStream();
  console.log(dim("\n(interrupted)"));
  finish(130);
});

main().catch((err) => {
  endStream();
  fail(err?.message || String(err));
  console.log(dim(`\nIs the Agent Runner running at ${BASE}?  Start it with:  npm start`));
  finish(1);
});
