#!/usr/bin/env node
// @ts-check
/**
 * scripts/dev.mjs — ONE-COMMAND dev runner for the Remote Application Control
 * backend loop.
 *
 * Boots, in order, with health-gated waits between each step, the four-process
 * localhost loop a human normally wires up by hand:
 *
 *   1. control-relay   `npm start`      (broker REST+WS on :4700)
 *   2. agent-runner    `npm start`      (runner REST+WS on :4600)
 *   3. register a project on the runner  (POST :4600/projects {name,path})
 *   4. mint a runner enrollment token    (POST :4700/admin/enrollment-tokens)
 *   5. agent-runner    `npm run bridge`  (dials the relay, enrolls, announces)
 *   6. wait until the project shows online:true on the relay, then print a
 *      READY banner with the exact next steps to connect a client.
 *
 * It then KEEPS RUNNING and streams every child's stdout/stderr (prefixed by
 * [relay]/[runner]/[bridge]). On Ctrl-C (SIGINT/SIGTERM) — or if any child dies
 * early — it gracefully tears down every spawned process tree and exits.
 *
 * ZERO external dependencies. Uses only node: builtins + the global fetch.
 * Cross-platform: Windows (spawns npm via shell + kills trees with taskkill) and
 * POSIX (detached process groups + process.kill(-pgid)).
 *
 * The mobile app is deliberately NOT launched — it is interactive
 * (`npx expo start`) and is left for the developer to run in their own terminal.
 *
 * Usage:  node scripts/dev.mjs [flags]      (see --help)
 */

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve, basename } from "node:path";
import { existsSync, rmSync } from "node:fs";

/* -------------------------------------------------------------------------- */
/*  Paths                                                                      */
/* -------------------------------------------------------------------------- */

const IS_WIN = process.platform === "win32";
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const RELAY_DIR = resolve(ROOT, "control-relay");
const RUNNER_DIR = resolve(ROOT, "agent-runner");
const SETUP_ENGINE_DIR = resolve(ROOT, "setup-engine");
const BRIDGE_STATE_FILE = resolve(RUNNER_DIR, ".runner-data", "relay-bridge.json");

/* -------------------------------------------------------------------------- */
/*  Colored logging                                                           */
/* -------------------------------------------------------------------------- */

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const C = {
  reset: USE_COLOR ? "\x1b[0m" : "",
  bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[2m" : "",
  red: USE_COLOR ? "\x1b[31m" : "",
  green: USE_COLOR ? "\x1b[32m" : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  blue: USE_COLOR ? "\x1b[34m" : "",
  magenta: USE_COLOR ? "\x1b[35m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "",
  gray: USE_COLOR ? "\x1b[90m" : "",
};

/** Orchestrator-level status line (distinct from child output). */
function step(msg) {
  process.stdout.write(`${C.bold}${C.cyan}▶ dev${C.reset} ${msg}\n`);
}
function ok(msg) {
  process.stdout.write(`${C.bold}${C.green}✓ dev${C.reset} ${msg}\n`);
}
function warn(msg) {
  process.stdout.write(`${C.bold}${C.yellow}! dev${C.reset} ${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`${C.bold}${C.red}✗ dev${C.reset} ${msg}\n`);
}

/** Per-service color for the streamed child output prefix. */
const SERVICE_COLOR = {
  relay: C.magenta,
  runner: C.blue,
  bridge: C.cyan,
};

/* -------------------------------------------------------------------------- */
/*  CLI flags                                                                  */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const opts = {
    postgres: false,
    adminToken: "dev-admin-local",
    project: SETUP_ENGINE_DIR,
    relayPort: 4700,
    runnerPort: 4600,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--postgres":
        opts.postgres = true;
        break;
      case "--admin-token":
        opts.adminToken = req(argv, ++i, a);
        break;
      case "--project":
        opts.project = resolve(req(argv, ++i, a));
        break;
      case "--relay-port":
        opts.relayPort = num(req(argv, ++i, a), a);
        break;
      case "--runner-port":
        opts.runnerPort = num(req(argv, ++i, a), a);
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        fail(`unknown flag: ${a}`);
        printHelp();
        process.exit(2);
    }
  }
  return opts;
}

function req(argv, i, flag) {
  const v = argv[i];
  if (v === undefined) {
    fail(`flag ${flag} requires a value`);
    process.exit(2);
  }
  return v;
}
function num(v, flag) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) {
    fail(`flag ${flag} needs a valid port (1-65535), got: ${v}`);
    process.exit(2);
  }
  return n;
}

function printHelp() {
  process.stdout.write(`
${C.bold}dev.mjs${C.reset} — boot the whole Remote Application Control backend loop with one command.

${C.bold}Usage${C.reset}
  node scripts/dev.mjs [flags]

${C.bold}Flags${C.reset}
  --postgres            Run the relay on Postgres + Redis instead of the default
                        embedded SQLite + in-memory broadcast. Sets:
                          RELAY_STORAGE=postgres
                          DATABASE_URL=postgres://relay:relay@127.0.0.1:55432/relay
                          RELAY_BROADCAST=redis
                          REDIS_URL=redis://127.0.0.1:6380
                        You must have those services running yourself
                        (e.g. deploy/docker-compose). Default: sqlite, no Docker.
  --admin-token <t>     Relay admin bearer token. Default: "dev-admin-local".
  --project <path>      Project directory to register on the runner.
                        Default: ${SETUP_ENGINE_DIR}
  --relay-port <n>      Control-relay port. Default: 4700.
  --runner-port <n>     Agent-runner port. Default: 4600.
  -h, --help            Show this help.

The mobile app is NOT started (it is interactive); run it yourself with
  cd mobile-app && npx expo start
`);
}

/* -------------------------------------------------------------------------- */
/*  Small async helpers                                                        */
/* -------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll an HTTP endpoint until `validate(response)` resolves truthy or the
 * timeout elapses. Connection-refused / fetch errors are treated as "not ready
 * yet" and retried (the server is still coming up).
 */
async function waitFor(label, fn, { timeoutMs, intervalMs = 500 }) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error("shutting down");
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const detail = lastErr ? ` (last error: ${String(lastErr.message ?? lastErr)})` : "";
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}

/** GET <url> and return true iff it responds 200 with `{ ok: true }`. */
async function healthOk(url) {
  const res = await fetch(url, { method: "GET" });
  if (!res.ok) return false;
  const body = await res.json().catch(() => ({}));
  return body && body.ok === true;
}

/** JSON HTTP request helper. Throws on non-2xx with the server's error body. */
async function httpJson(method, url, { headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const msg = json && json.error ? json.error : text || `HTTP ${res.status}`;
    const e = new Error(`${method} ${url} -> ${res.status}: ${msg}`);
    e.status = res.status;
    e.body = json;
    throw e;
  }
  return json;
}

/* -------------------------------------------------------------------------- */
/*  Child process management                                                   */
/* -------------------------------------------------------------------------- */

/** @type {{ name: string, child: import("node:child_process").ChildProcess }[]} */
const children = [];
let shuttingDown = false;

/**
 * Spawn a long-running service (`npm <args>`) in `cwd`, stream its output with a
 * colored [name] prefix, and register it for teardown.
 *
 * Windows: spawn through the shell so `npm` resolves to `npm.cmd`; the whole tree
 * is later killed with `taskkill /T /F` from the shell pid.
 * POSIX:  spawn detached so the child becomes its own process-group leader; the
 * whole group is later killed with `process.kill(-pid)`.
 */
function spawnService(name, cwd, args, extraEnv) {
  const color = SERVICE_COLOR[name] ?? C.gray;
  const env = { ...process.env, ...extraEnv };
  // Coax child tools into emitting ANSI color when we ourselves are on a color
  // TTY — but never override the user's explicit NO_COLOR preference.
  if (USE_COLOR && process.env.FORCE_COLOR === undefined && !process.env.NO_COLOR) {
    env.FORCE_COLOR = "1";
  }

  const child = spawn("npm", args, {
    cwd,
    env,
    shell: IS_WIN, // needed on Windows so `npm` -> `npm.cmd` resolves
    detached: !IS_WIN, // POSIX: own process group so we can signal the whole tree
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const prefix = `${color}[${name}]${C.reset} `;
  linePrefix(child.stdout, prefix, process.stdout);
  linePrefix(child.stderr, prefix, process.stderr);

  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    // A child died on its own — that is fatal for the whole loop.
    fail(
      `[${name}] exited unexpectedly (code=${code ?? "null"} signal=${signal ?? "null"}). ` +
        `Shutting the rest of the stack down.`,
    );
    void shutdown(1);
  });
  child.on("error", (err) => {
    fail(`[${name}] failed to spawn: ${err.message}`);
    if (!shuttingDown) void shutdown(1);
  });

  children.push({ name, child });
  return child;
}

/** Pipe a readable stream to `out`, prefixing every line with `prefix`. */
function linePrefix(stream, prefix, out) {
  if (!stream) return;
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      out.write(`${prefix}${line}\n`);
      buf = buf.slice(idx + 1);
    }
  });
  stream.on("end", () => {
    if (buf.length) out.write(`${prefix}${buf}\n`);
    buf = "";
  });
}

/** Kill one child's whole process tree, per platform. */
function killTree(name, child) {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null) return;
  try {
    if (IS_WIN) {
      // /T = tree, /F = force. Kill cmd.exe + npm + node descendants.
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      // Negative pid targets the whole process group (child is group leader
      // because it was spawned detached).
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        process.kill(pid, "SIGTERM");
      }
    }
  } catch (err) {
    warn(`could not stop [${name}] (pid ${pid}): ${String(err.message ?? err)}`);
  }
}

/** Gracefully tear every child down, then exit with `code`. */
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write("\n");
  step("shutting down — stopping all child processes…");

  // Reverse order (bridge, runner, relay) so dependents stop before deps.
  for (const { name, child } of [...children].reverse()) killTree(name, child);

  if (!IS_WIN) {
    // Give POSIX children a moment to exit on SIGTERM, then SIGKILL the group.
    await sleep(1500);
    for (const { name, child } of [...children].reverse()) {
      const pid = child.pid;
      if (pid === undefined || child.exitCode !== null) continue;
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      void name;
    }
  }

  ok("all child processes stopped. Bye.");
  process.exit(code);
}

/* -------------------------------------------------------------------------- */
/*  Main orchestration                                                         */
/* -------------------------------------------------------------------------- */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (typeof fetch !== "function") {
    fail("global fetch is unavailable — please run with Node 18 or newer.");
    process.exit(1);
  }

  // Sanity-check the monorepo layout so failures are legible.
  for (const [label, dir] of [
    ["control-relay", RELAY_DIR],
    ["agent-runner", RUNNER_DIR],
  ]) {
    if (!existsSync(resolve(dir, "package.json"))) {
      fail(`expected ${label} at ${dir} but found no package.json there.`);
      process.exit(1);
    }
  }
  if (!existsSync(opts.project)) {
    fail(`--project path does not exist: ${opts.project}`);
    process.exit(1);
  }

  const relayHttp = `http://127.0.0.1:${opts.relayPort}`;
  const relayWs = `ws://127.0.0.1:${opts.relayPort}`;
  const runnerHttp = `http://127.0.0.1:${opts.runnerPort}`;
  const projectName = basename(opts.project);

  // ---- config banner ----
  process.stdout.write("\n");
  step(`${C.bold}Remote Application Control — dev loop${C.reset}`);
  process.stdout.write(
    `${C.dim}   storage    ${opts.postgres ? "postgres + redis" : "sqlite + memory (no Docker)"}\n` +
      `   relay      ${relayHttp}\n` +
      `   runner     ${runnerHttp}\n` +
      `   admin tok  ${opts.adminToken}\n` +
      `   project    ${projectName}  (${opts.project})${C.reset}\n\n`,
  );
  if (opts.postgres) {
    warn(
      "postgres mode: make sure Postgres (127.0.0.1:55432) and Redis " +
        "(127.0.0.1:6380) are running (e.g. deploy/docker-compose) before continuing.",
    );
  }

  // Relay env: admin token + port (+ postgres/redis when requested).
  const relayEnv = {
    PORT: String(opts.relayPort),
    RELAY_ADMIN_TOKEN: opts.adminToken,
  };
  if (opts.postgres) {
    relayEnv.RELAY_STORAGE = "postgres";
    relayEnv.DATABASE_URL = "postgres://relay:relay@127.0.0.1:55432/relay";
    relayEnv.RELAY_BROADCAST = "redis";
    relayEnv.REDIS_URL = "redis://127.0.0.1:6380";
  }

  // ---- (b) control-relay ----
  step("starting control-relay (npm start)…");
  spawnService("relay", RELAY_DIR, ["start"], relayEnv);
  await waitFor(`relay health @ ${relayHttp}/health`, () => healthOk(`${relayHttp}/health`), {
    timeoutMs: 30_000,
  });
  ok(`control-relay is up @ ${relayHttp}`);

  // ---- (c) agent-runner ----
  step("starting agent-runner (npm start)…");
  spawnService("runner", RUNNER_DIR, ["start"], { PORT: String(opts.runnerPort) });
  await waitFor(`runner health @ ${runnerHttp}/health`, () => healthOk(`${runnerHttp}/health`), {
    timeoutMs: 30_000,
  });
  ok(`agent-runner is up @ ${runnerHttp}`);

  // ---- (d) register the project on the runner (idempotent by path) ----
  step(`registering project "${projectName}" on the runner…`);
  const project = await httpJson("POST", `${runnerHttp}/projects`, {
    body: { name: projectName, path: opts.project },
  });
  ok(`project registered: ${project.name}  (id ${project.id})`);

  // ---- (e) mint an enrollment token; force a fresh enroll ----
  if (existsSync(BRIDGE_STATE_FILE)) {
    rmSync(BRIDGE_STATE_FILE, { force: true });
    step(`removed stale bridge state (${BRIDGE_STATE_FILE}) to force a fresh enroll`);
  }
  step("minting a runner enrollment token on the relay…");
  const enroll = await httpJson("POST", `${relayHttp}/admin/enrollment-tokens`, {
    headers: { authorization: `Bearer ${opts.adminToken}` },
    body: { name: "dev-runner" },
  });
  const enrollmentToken = enroll.enrollmentToken;
  if (!enrollmentToken) throw new Error("relay did not return an enrollmentToken");
  ok("enrollment token minted");

  // ---- (f) start the bridge; wait for the project to show online on the relay ----
  step("starting the relay bridge (npm run bridge)…");
  spawnService("bridge", RUNNER_DIR, ["run", "bridge"], {
    RELAY_URL: relayWs,
    RUNNER_API: runnerHttp,
    RUNNER_ENROLLMENT_TOKEN: enrollmentToken,
    RUNNER_NAME: "dev-runner",
  });

  // Mint a client token so we can read the relay's authenticated /projects list.
  const clientTok = await httpJson("POST", `${relayHttp}/admin/client-tokens`, {
    headers: { authorization: `Bearer ${opts.adminToken}` },
    body: { label: "dev-cli" },
  });
  const clientToken = clientTok.token;
  if (!clientToken) throw new Error("relay did not return a client token");

  step("waiting for the project to come online on the relay…");
  await waitFor(
    "project online on relay",
    async () => {
      const list = await httpJson("GET", `${relayHttp}/projects`, {
        headers: { authorization: `Bearer ${clientToken}` },
      });
      const rows = Array.isArray(list.projects) ? list.projects : [];
      const mine = rows.find((p) => p.id === project.id || p.path === project.path);
      return mine && mine.online === true ? mine : null;
    },
    { timeoutMs: 20_000, intervalMs: 500 },
  );
  ok("project is online on the relay — the full loop is live.");

  // ---- (g) READY banner ----
  printReadyBanner({
    relayHttp,
    adminToken: opts.adminToken,
    project,
    relayPort: opts.relayPort,
  });

  // ---- (h) keep running until interrupted ----
  process.stdout.write(`${C.dim}(streaming child logs — press Ctrl-C to stop everything)${C.reset}\n\n`);
  // Idle forever; child output keeps the process alive, but add a keepalive so
  // we never exit even if all streams go quiet.
  setInterval(() => {}, 1 << 30);
}

function printReadyBanner({ relayHttp, adminToken, project, relayPort }) {
  const line = "─".repeat(72);
  process.stdout.write(
    `\n${C.green}${line}${C.reset}\n` +
      `${C.bold}${C.green}  READY — Remote Application Control backend loop is live${C.reset}\n` +
      `${C.green}${line}${C.reset}\n\n` +
      `  ${C.bold}Relay URL${C.reset}     ${relayHttp}\n` +
      `  ${C.bold}Admin token${C.reset}   ${adminToken}\n` +
      `  ${C.bold}Project${C.reset}       ${project.name}\n` +
      `  ${C.bold}Project id${C.reset}    ${project.id}\n\n` +
      `  ${C.bold}Connect a client:${C.reset}\n\n` +
      `  ${C.cyan}Mobile app${C.reset}\n` +
      `     cd mobile-app && npx expo start\n` +
      `     then Connect to ${C.bold}http://<your-LAN-ip>:${relayPort}${C.reset} with the admin\n` +
      `     token above (Admin token mode).\n\n` +
      `  ${C.cyan}Browser test client${C.reset}\n` +
      `     cd control-relay && ADMIN_TOKEN=${adminToken} RELAY_URL=${relayHttp} npm run web-client\n\n` +
      `${C.green}${line}${C.reset}\n\n`,
  );
}

/* -------------------------------------------------------------------------- */
/*  Signal wiring + entry                                                      */
/* -------------------------------------------------------------------------- */

process.on("SIGINT", () => {
  void shutdown(0);
});
process.on("SIGTERM", () => {
  void shutdown(0);
});

main().catch((err) => {
  fail(String(err && err.stack ? err.stack : err));
  void shutdown(1);
});
