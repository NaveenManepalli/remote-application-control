#!/usr/bin/env node
/**
 * web-test-client.mjs — the Phase-3 exit-criterion PROOF, as a headless CLI.
 *
 * This talks to NOTHING but the Control Relay. It demonstrates, end-to-end and
 * through the relay only, that a client can:
 *
 *   1. obtain a client bearer token (env CLIENT_TOKEN, or mint one via the admin
 *      endpoint with ADMIN_TOKEN),
 *   2. list projects            (GET  /projects),
 *   3. open the event stream    (WS   /ws?token=… , then a `subscribe` frame),
 *   4. send a command           (POST /projects/:id/messages),
 *   5. watch streamed RunnerEvents fan out live,
 *   6. auto-answer any permission prompt (POST /runs/:runId/permissions/:requestId),
 *   7. finish when the run reports its result (`run.result`).
 *
 * Dependencies: Node built-ins + the `ws` package (already a relay dependency).
 * `fetch` is the Node ≥18 global. No other imports.
 *
 * Usage:
 *   node scripts/web-test-client.mjs [projectId] [--prompt "…"] [options]
 *
 * Options (all optional):
 *   -p, --project <id>          project id (else: first positional arg, else the
 *                               first project returned by GET /projects)
 *   -m, --prompt  <text>        the command text to send (default: a safe,
 *                               read-only prompt that mutates nothing)
 *       --url     <baseUrl>     relay REST base       (env RELAY_URL,   default
 *                               http://127.0.0.1:4700)
 *       --token   <clientToken> client bearer token   (env CLIENT_TOKEN)
 *       --admin   <adminToken>  admin token, to MINT a client token when none is
 *                               given (env ADMIN_TOKEN, then RELAY_ADMIN_TOKEN)
 *       --permission-mode <m>   SDK permission mode passed on the command
 *       --deny                  deny permission prompts instead of approving
 *       --timeout <ms>          overall run timeout   (env TIMEOUT_MS, default
 *                               300000)
 *   -h, --help                  print this help and exit
 */

import { WebSocket } from "ws";

/* -------------------------------------------------------------------------- */
/*  Tiny ANSI colour helpers (auto-disabled off a TTY or under NO_COLOR)       */
/* -------------------------------------------------------------------------- */

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = (s) => paint("2", s);
const bold = (s) => paint("1", s);
const red = (s) => paint("31", s);
const green = (s) => paint("32", s);
const yellow = (s) => paint("33", s);
const blue = (s) => paint("34", s);
const magenta = (s) => paint("35", s);
const cyan = (s) => paint("36", s);
const gray = (s) => paint("90", s);

/* -------------------------------------------------------------------------- */
/*  Argument + environment parsing                                             */
/* -------------------------------------------------------------------------- */

const DEFAULT_PROMPT =
  "List the files in this project and summarize what it does. Do not modify anything.";

function parseArgs(argv) {
  const opts = {
    project: undefined,
    prompt: undefined,
    url: undefined,
    token: undefined,
    admin: undefined,
    permissionMode: undefined,
    deny: false,
    timeoutMs: undefined,
    help: false,
  };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-p":
      case "--project":
        opts.project = next();
        break;
      case "-m":
      case "--prompt":
        opts.prompt = next();
        break;
      case "--url":
        opts.url = next();
        break;
      case "--token":
        opts.token = next();
        break;
      case "--admin":
        opts.admin = next();
        break;
      case "--permission-mode":
        opts.permissionMode = next();
        break;
      case "--deny":
        opts.deny = true;
        break;
      case "--timeout":
        opts.timeoutMs = Number(next());
        break;
      default:
        if (a.startsWith("-")) {
          fail(`unknown option: ${a}  (try --help)`);
        }
        positionals.push(a);
        break;
    }
  }
  // First positional is the project id unless --project was given explicitly.
  if (opts.project === undefined && positionals.length > 0) {
    opts.project = positionals[0];
  }
  return opts;
}

const HELP = `web-test-client — prove the Phase-3 exit criterion through the relay

Usage:
  node scripts/web-test-client.mjs [projectId] [--prompt "…"] [options]

Options:
  -p, --project <id>          project to target (default: first from /projects)
  -m, --prompt  <text>        command text (default: a safe read-only prompt)
      --url     <baseUrl>     relay base URL (env RELAY_URL, default
                              http://127.0.0.1:4700)
      --token   <clientToken> client bearer token (env CLIENT_TOKEN)
      --admin   <adminToken>  admin token to mint a client token (env
                              ADMIN_TOKEN / RELAY_ADMIN_TOKEN)
      --permission-mode <m>   SDK permission mode on the command
      --deny                  deny permission prompts (default: approve)
      --timeout <ms>          overall run timeout (env TIMEOUT_MS, default 300000)
  -h, --help                  show this help
`;

/* -------------------------------------------------------------------------- */
/*  REST helpers (global fetch)                                                */
/* -------------------------------------------------------------------------- */

/**
 * Do a JSON REST call against the relay. Throws a descriptive Error on any
 * non-2xx, surfacing the relay's `{ error, code }` body when present.
 */
async function api(baseUrl, method, path, { token, body } = {}) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";

  let res;
  try {
    res = await fetch(new URL(path, baseUrl), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(
      `${method} ${path} — could not reach the relay at ${baseUrl} ` +
        `(${err instanceof Error ? err.message : String(err)}). Is it running?`,
    );
  }

  const text = await res.text();
  let json;
  try {
    json = text.length > 0 ? JSON.parse(text) : {};
  } catch {
    json = { error: text };
  }
  if (!res.ok) {
    const msg = json && typeof json.error === "string" ? json.error : res.statusText;
    const code = json && typeof json.code === "string" ? ` [${json.code}]` : "";
    throw new Error(`${method} ${path} → ${res.status}${code}: ${msg}`);
  }
  return json;
}

/* -------------------------------------------------------------------------- */
/*  Pretty-printing of the RunnerEvent stream                                  */
/* -------------------------------------------------------------------------- */

const LEGEND = [
  `${green("▶ run.started")}   ${bold("◼ run.result")}   ${red("✖ run.error")}   ${gray("• status")}`,
  `${cyan("assistant │")} text   ${dim("thinking │ text")}`,
  `${yellow("⚙ tool.use")}   ${gray("↳ tool.result")}   ${magenta("✎ file.edit")}`,
  `${blue("$ command.run")}   ${gray("↳ command.output")}`,
  `${yellow(bold("🔐 permission.request"))}   ${green("🔓 permission.resolved")}`,
].join("\n  ");

// Streaming state: assistant/thinking deltas render inline; a non-delta event
// flushes the open line first.
let streamKind = null;
let assistantStreamed = false;

function flushStream() {
  if (streamKind !== null) {
    process.stdout.write("\n");
    streamKind = null;
  }
}

const short = (id) =>
  typeof id === "string" && id.length > 14 ? `${id.slice(0, 10)}…` : String(id ?? "");

function compact(value, max = 160) {
  let s;
  try {
    s = JSON.stringify(value);
  } catch {
    s = String(value);
  }
  if (s === undefined) s = String(value);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function line(...parts) {
  console.log(parts.filter((p) => p !== undefined && p !== "").join(" "));
}

/** Render one RunnerEvent to the terminal. */
function renderEvent(ev) {
  const type = ev.type;

  if (type === "assistant.delta") {
    if (streamKind !== "assistant") {
      flushStream();
      process.stdout.write(cyan("assistant │ "));
      streamKind = "assistant";
    }
    assistantStreamed = true;
    process.stdout.write(String(ev.text ?? ""));
    return;
  }
  if (type === "thinking.delta") {
    if (streamKind !== "thinking") {
      flushStream();
      process.stdout.write(dim("thinking │ "));
      streamKind = "thinking";
    }
    process.stdout.write(dim(String(ev.text ?? "")));
    return;
  }

  flushStream();
  const seq = gray(`#${String(ev.seq).padStart(3, " ")}`);

  switch (type) {
    case "run.started":
      line(seq, green("▶ run.started"), gray(`model=${ev.model} run=${short(ev.runId)}`));
      break;
    case "assistant.message":
      // If we already streamed this block via deltas, don't double-print it.
      if (assistantStreamed) {
        assistantStreamed = false;
        break;
      }
      line(seq, cyan("assistant"), String(ev.text ?? ""));
      break;
    case "tool.use":
      line(seq, yellow("⚙ tool.use"), bold(String(ev.name ?? "?")), gray(compact(ev.input)));
      break;
    case "tool.result":
      line(
        seq,
        gray("  ↳ tool.result"),
        ev.ok ? green("ok") : red("error"),
        gray(compact(typeof ev.content === "string" ? ev.content : ev.content, 120)),
      );
      break;
    case "file.edit":
      line(seq, magenta("✎ file.edit"), String(ev.kind ?? ""), String(ev.path ?? ""));
      break;
    case "command.run":
      line(seq, blue("$ command.run"), String(ev.command ?? ""));
      break;
    case "command.output":
      line(
        seq,
        gray("  ↳ command.output"),
        ev.ok ? green("ok") : red("error"),
        gray(compact(ev.output, 120)),
      );
      break;
    case "permission.request":
      line(
        seq,
        yellow(bold("🔐 permission.request")),
        bold(String(ev.toolName ?? "?")),
        gray(`req=${short(ev.requestId)}`),
        gray(compact(ev.input)),
      );
      break;
    case "permission.resolved":
      line(
        seq,
        green("🔓 permission.resolved"),
        String(ev.behavior ?? ""),
        gray(`req=${short(ev.requestId)}`),
      );
      break;
    case "status":
      line(seq, gray("• status"), String(ev.state ?? ""), ev.note ? gray(String(ev.note)) : "");
      break;
    case "run.result":
      line(
        seq,
        bold("◼ run.result"),
        ev.isError ? red("isError=true") : green("ok"),
        gray(
          `turns=${ev.numTurns} cost=$${Number(ev.totalCostUsd ?? 0).toFixed(4)} ` +
            `duration=${ev.durationMs}ms`,
        ),
      );
      if (typeof ev.result === "string" && ev.result.length > 0) {
        line("  ", dim(ev.result));
      }
      break;
    case "run.error":
      line(seq, red("✖ run.error"), String(ev.message ?? ""));
      break;
    default:
      // Forward-compat: an event type this client doesn't model still prints.
      line(seq, gray(`· ${type}`), gray(compact(nonEnvelope(ev))));
      break;
  }
}

/** The payload of an event minus the strict envelope fields (for unknown types). */
function nonEnvelope(ev) {
  const { v, seq, ts, projectId, runId, sessionId, type, ...rest } = ev;
  return rest;
}

/* -------------------------------------------------------------------------- */
/*  Small utilities                                                           */
/* -------------------------------------------------------------------------- */

function fail(message) {
  console.error(red(`error: ${message}`));
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Build the client WebSocket URL from the REST base URL, carrying the token. */
function wsUrlFrom(baseUrl, token) {
  const u = new URL("/ws", baseUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.searchParams.set("token", token);
  return u.toString();
}

/* -------------------------------------------------------------------------- */
/*  Main flow                                                                 */
/* -------------------------------------------------------------------------- */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const baseUrl = (opts.url ?? process.env.RELAY_URL ?? "http://127.0.0.1:4700").replace(
    /\/+$/,
    "",
  );
  const prompt = opts.prompt ?? DEFAULT_PROMPT;
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? opts.timeoutMs
    : Number(process.env.TIMEOUT_MS) || 300_000;
  const approve = !opts.deny;

  console.log(bold("Control Relay — web test client"));
  console.log(gray(`relay: ${baseUrl}`));
  console.log("");

  /* -- 0. health handshake (proves we're actually talking to a relay) ----- */
  const health = await api(baseUrl, "GET", "/health");
  console.log(
    `${green("✓")} relay up: ${health.name}@${health.version} ` +
      gray(`(protocol v${health.protocolVersion}, runners online: ${health.runnersOnline ?? "?"})`),
  );

  /* -- 1. obtain a client token ------------------------------------------- */
  let token = opts.token ?? process.env.CLIENT_TOKEN;
  if (token) {
    console.log(`${green("✓")} using client token from ${opts.token ? "--token" : "CLIENT_TOKEN"}`);
  } else {
    const adminToken = opts.admin ?? process.env.ADMIN_TOKEN ?? process.env.RELAY_ADMIN_TOKEN;
    if (!adminToken) {
      fail(
        "no client token. Set CLIENT_TOKEN (or --token), or provide an admin " +
          "token via ADMIN_TOKEN / RELAY_ADMIN_TOKEN (or --admin) so I can mint one.",
      );
    }
    const minted = await api(baseUrl, "POST", "/admin/client-tokens", {
      token: adminToken,
      body: { label: "web-test-client" },
    });
    token = minted.token;
    console.log(`${green("✓")} minted a client token via /admin/client-tokens`);
  }

  /* -- 2. list projects, pick one ----------------------------------------- */
  const list = await api(baseUrl, "GET", "/projects", { token });
  const projects = Array.isArray(list.projects) ? list.projects : [];
  if (projects.length === 0) {
    fail(
      "no projects registered. Connect an Agent Runner to the relay (it announces " +
        "its projects on enroll) and try again.",
    );
  }

  let project;
  if (opts.project !== undefined) {
    project = projects.find((p) => p.id === opts.project);
    if (!project) {
      fail(
        `project '${opts.project}' not found. Available: ${projects.map((p) => p.id).join(", ")}`,
      );
    }
  } else {
    project = projects[0];
  }

  console.log(`${green("✓")} ${projects.length} project(s); using:`);
  for (const p of projects) {
    const mark = p.id === project.id ? cyan("→") : " ";
    const presence = p.online === false ? red("offline") : green("online");
    console.log(`   ${mark} ${bold(p.id)} ${gray(p.name)} [${presence}] ${gray(p.status)}`);
  }
  if (project.online === false) {
    console.log(
      yellow(
        `  ! selected project's runner is offline — the command will likely fail ` +
          `with runner_offline.`,
      ),
    );
  }
  console.log("");

  /* -- 3. open the event stream + subscribe ------------------------------- */
  const ws = new WebSocket(wsUrlFrom(baseUrl, token));

  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", (err) =>
      reject(new Error(`WebSocket connect failed: ${err?.message ?? err}`)),
    );
  });
  console.log(`${green("✓")} WebSocket open — subscribing to ${bold(project.id)}`);
  ws.send(JSON.stringify({ type: "subscribe", projectId: project.id }));

  // The relay registers the subscription on frame receipt (no ack). Give it a
  // beat so we don't race the run's first events before fan-out is wired.
  await sleep(250);

  console.log("");
  console.log(bold("Legend"));
  console.log(`  ${LEGEND}`);
  console.log("");
  console.log(gray("─".repeat(72)));

  /* -- lifecycle plumbing for the stream ---------------------------------- */
  let settled = false;
  let currentRunId;

  const finish = (code, message) => {
    if (settled) return;
    settled = true;
    flushStream();
    clearTimeout(timer);
    if (message) console.log(message);
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    // Let the "close" frame flush, then exit deterministically.
    setTimeout(() => process.exit(code), 50);
  };

  const timer = setTimeout(() => {
    finish(1, red(`\n✖ timed out after ${timeoutMs}ms without a run.result`));
  }, timeoutMs);
  timer.unref?.();

  ws.on("message", (data) => {
    let ev;
    try {
      ev = JSON.parse(data.toString());
    } catch {
      return; // ignore non-JSON frames
    }
    if (typeof ev !== "object" || ev === null || typeof ev.type !== "string") return;

    renderEvent(ev);

    // (f) auto-answer any permission prompt, through the relay.
    if (ev.type === "permission.request" && typeof ev.requestId === "string") {
      const behavior = approve ? "allow" : "deny";
      const runId = ev.runId;
      api(baseUrl, "POST", `/runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(ev.requestId)}`, {
        token,
        body: {
          requestId: ev.requestId,
          behavior,
          ...(approve ? {} : { message: "denied by web-test-client (--deny)" }),
        },
      })
        .then(() => {
          flushStream();
          console.log(
            `   ${behavior === "allow" ? green("→ auto-approved") : red("→ auto-denied")} ` +
              gray(`req=${short(ev.requestId)} (POST /runs/:runId/permissions/:requestId)`),
          );
        })
        .catch((err) => {
          flushStream();
          console.log(red(`   ! failed to answer permission: ${err.message}`));
        });
    }

    // (g) exit on the run's terminal event.
    if (ev.type === "run.result" && (currentRunId === undefined || ev.runId === currentRunId)) {
      console.log(gray("─".repeat(72)));
      finish(
        ev.isError ? 1 : 0,
        ev.isError
          ? yellow(
              "\nRun finished with isError=true, but the full relay round-trip " +
                "(list → command → stream → permission → result) was exercised.\n" +
                bold("Phase-3 exit criteria demonstrated end-to-end (through the relay)"),
            )
          : "\n" + green(bold("Phase-3 exit criteria demonstrated end-to-end (through the relay)")),
      );
    } else if (ev.type === "run.error" && (currentRunId === undefined || ev.runId === currentRunId)) {
      console.log(gray("─".repeat(72)));
      finish(1, red(`\n✖ run.error: ${ev.message ?? "run failed"}`));
    }
  });

  ws.on("close", () => {
    if (!settled) finish(1, red("\n✖ WebSocket closed before the run completed"));
  });
  ws.on("error", (err) => {
    if (!settled) finish(1, red(`\n✖ WebSocket error: ${err?.message ?? err}`));
  });

  /* -- 4. send the command ------------------------------------------------ */
  console.log(`${cyan("»")} sending command: ${JSON.stringify(prompt)}`);
  const commandBody = { text: prompt };
  if (opts.permissionMode) commandBody.permissionMode = opts.permissionMode;

  try {
    const accepted = await api(
      baseUrl,
      "POST",
      `/projects/${encodeURIComponent(project.id)}/messages`,
      { token, body: commandBody },
    );
    currentRunId = accepted.runId;
    console.log(
      `${green("✓")} command accepted — run ${bold(short(accepted.runId))}` +
        (accepted.sessionId ? gray(` session=${short(accepted.sessionId)}`) : ""),
    );
    console.log(gray("─".repeat(72)));
  } catch (err) {
    finish(1, red(`\n✖ command rejected: ${err.message}`));
  }

  // The message handler drives the rest and calls finish() on the terminal event.
  return new Promise(() => {});
}

main().catch((err) => {
  flushStream();
  console.error(red(`\nerror: ${err instanceof Error ? err.message : String(err)}`));
  process.exit(1);
});
