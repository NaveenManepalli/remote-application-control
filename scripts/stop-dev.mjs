#!/usr/bin/env node
// @ts-check
/**
 * scripts/stop-dev.mjs — free the dev ports and kill any lingering relay bridge.
 *
 * A companion to dev.mjs for when a run was killed uncleanly (e.g. the terminal
 * closed) and left the relay/runner/bridge holding their ports. It:
 *
 *   1. finds whatever is LISTENING on the app ports (default 4600 + 4700; pass
 *      --ports 4600,4700,… to override) and kills those PIDs;
 *   2. kills any lingering `relay-bridge` node process it can find.
 *
 * It deliberately leaves Docker containers (postgres/redis) alone.
 *
 * ZERO external dependencies — node: builtins only.
 * Windows: `netstat -ano` + `taskkill /PID x /F`.
 * POSIX:   `lsof -ti tcp:<port> -sTCP:LISTEN` + `kill -9`, with an `fuser`
 *          fallback when `lsof` is missing.
 *
 * Usage:  node scripts/stop-dev.mjs [--ports 4600,4700] [-h|--help]
 */

import { spawnSync } from "node:child_process";

const IS_WIN = process.platform === "win32";

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const c = (code, s) => (USE_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const info = (s) => process.stdout.write(`${c("36", "▶ stop-dev")} ${s}\n`);
const ok = (s) => process.stdout.write(`${c("32", "✓ stop-dev")} ${s}\n`);
const warn = (s) => process.stdout.write(`${c("33", "! stop-dev")} ${s}\n`);

/* ---- args ---------------------------------------------------------------- */

function parseArgs(argv) {
  const opts = { ports: [4600, 4700], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--ports") {
      const v = argv[++i];
      if (!v) {
        warn("--ports requires a value, e.g. --ports 4600,4700");
        process.exit(2);
      }
      opts.ports = v
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
      if (opts.ports.length === 0) {
        warn(`no valid ports parsed from: ${v}`);
        process.exit(2);
      }
    } else {
      warn(`unknown arg: ${a}`);
      opts.help = true;
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(`
stop-dev.mjs — free the dev ports and kill any lingering relay bridge.

Usage
  node scripts/stop-dev.mjs [--ports 4600,4700]

Flags
  --ports <list>   Comma-separated ports to free. Default: 4600,4700.
  -h, --help       Show this help.

Leaves Docker containers (postgres/redis) untouched.
`);
}

/* ---- helpers ------------------------------------------------------------- */

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return {
    ok: r.status === 0,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    error: r.error,
  };
}

/** PIDs (numbers) currently LISTENING on `port`, per platform. */
function listenerPids(port) {
  const pids = new Set();
  if (IS_WIN) {
    // netstat -ano lists every connection; keep LISTENING rows for :<port>.
    const r = run("netstat", ["-ano", "-p", "TCP"]);
    for (const raw of r.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (!/LISTENING/i.test(line)) continue;
      const cols = line.split(/\s+/);
      // cols: Proto  Local  Foreign  State  PID
      const local = cols[1] ?? "";
      const pid = Number(cols[cols.length - 1]);
      // Match ":<port>" at the end of the local address (IPv4 and IPv6).
      if (local.endsWith(`:${port}`) && Number.isInteger(pid) && pid > 0) {
        pids.add(pid);
      }
    }
  } else {
    // Prefer lsof; fall back to fuser.
    const l = run("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"]);
    if (l.ok || l.stdout.trim()) {
      for (const p of l.stdout.split(/\s+/)) {
        const pid = Number(p.trim());
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
    } else {
      const f = run("fuser", [`${port}/tcp`]);
      for (const p of (f.stdout + " " + f.stderr).split(/\s+/)) {
        const pid = Number(p.trim());
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
    }
  }
  return [...pids];
}

/** Kill a single PID (whole tree on Windows), swallowing "already gone". */
function killPid(pid) {
  if (IS_WIN) {
    run("taskkill", ["/PID", String(pid), "/T", "/F"]);
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Find + kill any lingering relay-bridge node process (best effort). */
function killLingeringBridge() {
  const killed = [];
  if (IS_WIN) {
    // Query full command lines via WMIC/CIM; match the bridge entrypoint.
    const r = run("powershell", [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | " +
        "Where-Object { $_.CommandLine -match 'relay-bridge' } | " +
        "Select-Object -ExpandProperty ProcessId",
    ]);
    for (const p of r.stdout.split(/\r?\n/)) {
      const pid = Number(p.trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        killPid(pid);
        killed.push(pid);
      }
    }
  } else {
    const r = run("pgrep", ["-f", "relay-bridge"]);
    for (const p of r.stdout.split(/\s+/)) {
      const pid = Number(p.trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        killPid(pid);
        killed.push(pid);
      }
    }
  }
  return killed;
}

/* ---- main ---------------------------------------------------------------- */

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  let stoppedAnything = false;

  for (const port of opts.ports) {
    const pids = listenerPids(port);
    if (pids.length === 0) {
      info(`port ${port}: nothing listening`);
      continue;
    }
    for (const pid of pids) {
      killPid(pid);
      ok(`port ${port}: killed listener pid ${pid}`);
      stoppedAnything = true;
    }
  }

  const bridgePids = killLingeringBridge();
  if (bridgePids.length) {
    ok(`killed lingering relay-bridge process(es): ${bridgePids.join(", ")}`);
    stoppedAnything = true;
  } else {
    info("no lingering relay-bridge process found");
  }

  if (!stoppedAnything) {
    ok("nothing to stop — the dev ports are already free.");
  } else {
    ok("done. Docker containers (if any) were left untouched.");
  }
}

main();
