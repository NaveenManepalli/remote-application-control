#!/usr/bin/env node
// @ts-check
/**
 * scripts/personal-beta.mjs — ONE-COMMAND personal beta for a SINGLE user who
 * drives their own machine from their phone over a private Tailscale mesh.
 *
 * It is the personal-use sibling of `dev.mjs`. Differences that matter:
 *
 *   • STRONG, PERSISTENT secrets. On first run it generates a strong
 *     RELAY_ADMIN_TOKEN (24 random bytes) + RELAY_SECRETS_KEY (32 random bytes)
 *     and saves them to `scripts/.personal-beta.json`. Every later run REUSES
 *     them — so the admin token you paste into the phone app stays stable across
 *     reboots. (dev.mjs uses a throwaway "dev-admin-local" — fine on localhost,
 *     wrong for a routable bind.)
 *
 *   • ROUTABLE bind for the phone. The relay binds HOST=0.0.0.0 so your phone can
 *     reach it across the Tailscale mesh, and satisfies the exposure gate with
 *     RELAY_ALLOW_INSECURE=1 — LEGITIMATE here because WireGuard already encrypts
 *     the whole link end to end (nothing is exposed to the public internet). The
 *     runner + bridge stay on loopback; only the relay rides the mesh.
 *
 *   • Tailscale-aware banner. It detects your tailnet address and prints the exact
 *     Connect URL + admin token to type into the app, plus the phone-load command.
 *
 * Everything else mirrors dev.mjs: health-gated boot of relay → runner → (optional
 * project register) → enroll → bridge, streamed child logs, clean Ctrl-C teardown.
 * ZERO external dependencies (node: builtins + global fetch only). Cross-platform.
 *
 * Usage:  node scripts/personal-beta.mjs [flags]   (see --help)
 */

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve, basename } from "node:path";
import { existsSync, rmSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";

/* -------------------------------------------------------------------------- */
/*  Paths                                                                      */
/* -------------------------------------------------------------------------- */

const IS_WIN = process.platform === "win32";
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const RELAY_DIR = resolve(ROOT, "control-relay");
const RUNNER_DIR = resolve(ROOT, "agent-runner");
const BRIDGE_STATE_FILE = resolve(RUNNER_DIR, ".runner-data", "relay-bridge.json");
/** Persisted strong credentials (stable across reboots). Holds secrets — keep private. */
const CREDS_FILE = resolve(__dirname, ".personal-beta.json");

/* -------------------------------------------------------------------------- */
/*  Colored logging                                                           */
/* -------------------------------------------------------------------------- */

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const C = {
  reset: USE_COLOR ? "\x1b[0m" : "", bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[2m" : "", red: USE_COLOR ? "\x1b[31m" : "",
  green: USE_COLOR ? "\x1b[32m" : "", yellow: USE_COLOR ? "\x1b[33m" : "",
  blue: USE_COLOR ? "\x1b[34m" : "", magenta: USE_COLOR ? "\x1b[35m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "", gray: USE_COLOR ? "\x1b[90m" : "",
};
const step = (m) => process.stdout.write(`${C.bold}${C.cyan}▶ beta${C.reset} ${m}\n`);
const ok = (m) => process.stdout.write(`${C.bold}${C.green}✓ beta${C.reset} ${m}\n`);
const warn = (m) => process.stdout.write(`${C.bold}${C.yellow}! beta${C.reset} ${m}\n`);
const fail = (m) => process.stderr.write(`${C.bold}${C.red}✗ beta${C.reset} ${m}\n`);
const SERVICE_COLOR = { relay: C.magenta, runner: C.blue, bridge: C.cyan };

/* -------------------------------------------------------------------------- */
/*  CLI flags                                                                  */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const opts = { project: undefined, relayPort: 4700, runnerPort: 4600, regenerate: false, host: undefined, lan: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--project": opts.project = resolve(req(argv, ++i, a)); break;
      case "--relay-port": opts.relayPort = num(req(argv, ++i, a), a); break;
      case "--runner-port": opts.runnerPort = num(req(argv, ++i, a), a); break;
      case "--regenerate-token": opts.regenerate = true; break;
      case "--host": opts.host = req(argv, ++i, a); break;
      case "--lan": opts.lan = true; break;
      case "-h": case "--help": opts.help = true; break;
      default: fail(`unknown flag: ${a}`); printHelp(); process.exit(2);
    }
  }
  return opts;
}
function req(argv, i, flag) { const v = argv[i]; if (v === undefined) { fail(`flag ${flag} requires a value`); process.exit(2); } return v; }
function num(v, flag) { const n = Number(v); if (!Number.isInteger(n) || n <= 0 || n > 65535) { fail(`flag ${flag} needs a port 1-65535, got: ${v}`); process.exit(2); } return n; }

function printHelp() {
  process.stdout.write(`
${C.bold}personal-beta.mjs${C.reset} — run your own machine as a personal beta, driven from your phone over Tailscale.

${C.bold}Usage${C.reset}
  node scripts/personal-beta.mjs [flags]

${C.bold}Flags${C.reset}
  --project <path>       Also register an existing project dir on the runner at boot.
                         (Optional — you can create projects from the phone with "+".)
  --relay-port <n>       Control-relay port. Default: 4700.
  --runner-port <n>      Agent-runner port. Default: 4600.
  --regenerate-token     Mint a FRESH admin token + secrets key (invalidates the old
                         ones; you'll re-paste the token in the app). Default: reuse.
  --host <addr>          Force the relay bind address. Default: your Tailscale IP when
                         detected (so the relay listens ONLY on the mesh), else loopback.
  --lan                  Bind the relay to 0.0.0.0 (reachable by ANY device on your
                         current LAN, cleartext). Use only on a fully-trusted network.
  -h, --help             Show this help.

${C.bold}First run${C.reset} generates a strong admin token + secrets key into
  ${CREDS_FILE}
and reuses them every run after (so the phone's saved token keeps working).

${C.bold}Prereq${C.reset}: Tailscale installed + logged in on BOTH this machine and your phone
(same tailnet). See deploy/PERSONAL-BETA-TAILSCALE.md.
`);
}

/* -------------------------------------------------------------------------- */
/*  Credentials (persistent, strong)                                           */
/* -------------------------------------------------------------------------- */

/** Load persisted creds, or generate+save strong ones on first run / --regenerate-token. */
function loadOrCreateCreds(regenerate) {
  if (!regenerate && existsSync(CREDS_FILE)) {
    try {
      const c = JSON.parse(readFileSync(CREDS_FILE, "utf8"));
      if (typeof c.adminToken === "string" && typeof c.secretsKey === "string" &&
          c.adminToken.length >= 16 && /^[0-9a-fA-F]{64}$/.test(c.secretsKey)) {
        return { adminToken: c.adminToken, secretsKey: c.secretsKey, fresh: false };
      }
      warn(`${CREDS_FILE} is malformed — regenerating credentials.`);
    } catch {
      warn(`could not read ${CREDS_FILE} — regenerating credentials.`);
    }
  }
  const creds = {
    adminToken: randomBytes(24).toString("hex"), // 192-bit bearer
    secretsKey: randomBytes(32).toString("hex"), // 32-byte AES-256 key (64 hex)
  };
  mkdirSync(dirname(CREDS_FILE), { recursive: true });
  // Owner-only (0600): this file holds the admin bearer + the AES-256 master key.
  // `mode` in writeFileSync is IGNORED when the file already exists (the
  // --regenerate-token overwrite), so chmod explicitly afterward too. (No-op on
  // Windows, where NTFS ACLs govern instead — this protects the POSIX path.)
  writeFileSync(CREDS_FILE, `${JSON.stringify(creds, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(CREDS_FILE, 0o600); } catch { /* best-effort on platforms without POSIX modes */ }
  return { ...creds, fresh: true };
}

/* -------------------------------------------------------------------------- */
/*  Tailscale detection                                                        */
/* -------------------------------------------------------------------------- */

/** Resolve `{ dnsName?, ip? }` for THIS machine on the tailnet, or {} if unavailable. */
function detectTailscale() {
  const candidates = IS_WIN
    ? ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"]
    : ["tailscale", "/usr/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ["status", "--json"], { encoding: "utf8", timeout: 5000, shell: false });
      if (r.status !== 0 || !r.stdout) continue;
      const j = JSON.parse(r.stdout);
      const self = j.Self ?? {};
      const ip = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.find((x) => /^100\./.test(x)) : undefined;
      let dnsName = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : undefined;
      // DNSName is only reachable when MagicDNS is enabled on the tailnet.
      const magicDns = j.CurrentTailnet?.MagicDNSEnabled === true;
      if (!magicDns) dnsName = undefined;
      const online = self.Online === true;
      return { dnsName, ip, online };
    } catch { /* try the next candidate */ }
  }
  return {};
}

/**
 * On Windows, check whether the inbound firewall rule that lets a phone reach the
 * relay/Metro over Tailscale exists. Returns true on non-Windows or if the check
 * can't run (never block boot on it). Read-only; needs no elevation.
 */
function windowsFirewallOpen() {
  if (!IS_WIN) return true;
  try {
    const r = spawnSync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      "if (Get-NetFirewallRule -DisplayName 'RAC Personal Beta (Tailscale inbound)' -ErrorAction SilentlyContinue) { 'YES' } else { 'NO' }",
    ], { encoding: "utf8", timeout: 6000, shell: false });
    return (r.stdout ?? "").includes("YES");
  } catch {
    return true; // can't tell -> don't nag
  }
}

/* -------------------------------------------------------------------------- */
/*  Small async helpers (mirrors dev.mjs)                                       */
/* -------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label, fn, { timeoutMs, intervalMs = 500 }) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error("shutting down");
    try { const result = await fn(); if (result) return result; }
    catch (err) { lastErr = err; }
    await sleep(intervalMs);
  }
  const detail = lastErr ? ` (last error: ${String(lastErr.message ?? lastErr)})` : "";
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}
async function healthOk(url) {
  const res = await fetch(url, { method: "GET" });
  if (!res.ok) return false;
  const body = await res.json().catch(() => ({}));
  return body && body.ok === true;
}
async function httpJson(method, url, { headers = {}, body } = {}) {
  const res = await fetch(url, {
    method, headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) {
    const msg = json && json.error ? json.error : text || `HTTP ${res.status}`;
    const e = new Error(`${method} ${url} -> ${res.status}: ${msg}`); e.status = res.status; e.body = json; throw e;
  }
  return json;
}

/* -------------------------------------------------------------------------- */
/*  Child process management (mirrors dev.mjs)                                  */
/* -------------------------------------------------------------------------- */

const children = [];
let shuttingDown = false;

function spawnService(name, cwd, args, extraEnv) {
  const color = SERVICE_COLOR[name] ?? C.gray;
  const env = { ...process.env, ...extraEnv };
  if (USE_COLOR && process.env.FORCE_COLOR === undefined && !process.env.NO_COLOR) env.FORCE_COLOR = "1";
  const child = spawn("npm", args, {
    cwd, env, shell: IS_WIN, detached: !IS_WIN,
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const prefix = `${color}[${name}]${C.reset} `;
  linePrefix(child.stdout, prefix, process.stdout);
  linePrefix(child.stderr, prefix, process.stderr);
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    fail(`[${name}] exited unexpectedly (code=${code ?? "null"} signal=${signal ?? "null"}). Shutting down.`);
    void shutdown(1);
  });
  child.on("error", (err) => { fail(`[${name}] failed to spawn: ${err.message}`); if (!shuttingDown) void shutdown(1); });
  children.push({ name, child });
  return child;
}
function linePrefix(stream, prefix, out) {
  if (!stream) return;
  let buf = ""; stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk; let idx;
    while ((idx = buf.indexOf("\n")) >= 0) { out.write(`${prefix}${buf.slice(0, idx).replace(/\r$/, "")}\n`); buf = buf.slice(idx + 1); }
  });
  stream.on("end", () => { if (buf.length) out.write(`${prefix}${buf}\n`); buf = ""; });
}
function killTree(name, child) {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null) return;
  try {
    if (IS_WIN) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else { try { process.kill(-pid, "SIGTERM"); } catch { process.kill(pid, "SIGTERM"); } }
  } catch (err) { warn(`could not stop [${name}] (pid ${pid}): ${String(err.message ?? err)}`); }
}
async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write("\n"); step("shutting down — stopping all child processes…");
  for (const { name, child } of [...children].reverse()) killTree(name, child);
  if (!IS_WIN) {
    await sleep(1500);
    for (const { name, child } of [...children].reverse()) {
      const pid = child.pid; if (pid === undefined || child.exitCode !== null) continue;
      try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
      void name;
    }
  }
  ok("all child processes stopped. Bye."); process.exit(code);
}

/* -------------------------------------------------------------------------- */
/*  Main orchestration                                                         */
/* -------------------------------------------------------------------------- */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  if (typeof fetch !== "function") { fail("global fetch unavailable — run with Node 18+."); process.exit(1); }

  for (const [label, dir] of [["control-relay", RELAY_DIR], ["agent-runner", RUNNER_DIR]]) {
    if (!existsSync(resolve(dir, "package.json"))) { fail(`expected ${label} at ${dir} — no package.json.`); process.exit(1); }
  }
  if (opts.project && !existsSync(opts.project)) { fail(`--project path does not exist: ${opts.project}`); process.exit(1); }

  const creds = loadOrCreateCreds(opts.regenerate);
  const ts = detectTailscale();

  // Resolve the relay BIND address. Preference: explicit --host > --lan (0.0.0.0) >
  // the detected Tailscale IP (so the relay listens ONLY on the mesh interface, not
  // the LAN/public) > loopback (phone can't connect until Tailscale is up). This is
  // the security-meaningful choice: binding the tailnet IP keeps the cleartext,
  // gate-relaxed relay off every other network. `selfHost` is what THIS process uses
  // to reach its own relay (0.0.0.0 isn't a valid connect target → use loopback).
  const bindHost = opts.host ?? (opts.lan ? "0.0.0.0" : (ts.ip ?? "127.0.0.1"));
  const isLoopbackBind = bindHost === "127.0.0.1" || bindHost === "::1";
  const selfHost = bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost;
  // What the phone types in. An explicit --host wins (e.g. a hotspot/LAN IP); else
  // prefer the tailnet name/IP. A loopback-only bind means no off-box reach yet.
  const connectHost = isLoopbackBind
    ? undefined
    : (opts.host ?? ts.dnsName ?? ts.ip ?? bindHost);

  const relayHttp = `http://${selfHost}:${opts.relayPort}`;
  const relayWs = `ws://${selfHost}:${opts.relayPort}`;
  const runnerHttp = `http://127.0.0.1:${opts.runnerPort}`;

  // ---- config banner ----
  const bindLabel = isLoopbackBind
    ? `${bindHost}:${opts.relayPort}  (loopback only — start Tailscale for phone access)`
    : bindHost === "0.0.0.0"
      ? `0.0.0.0:${opts.relayPort}  (LAN-exposed — --lan; use only on a trusted network)`
      : `${bindHost}:${opts.relayPort}  (tailnet interface only — off-mesh unreachable)`;
  process.stdout.write("\n");
  step(`${C.bold}Remote Application Control — personal beta (Tailscale)${C.reset}`);
  process.stdout.write(
    `${C.dim}   creds      ${creds.fresh ? "generated (first run)" : "reused"}  ->  ${CREDS_FILE}\n` +
      `   relay      binds ${bindLabel}\n` +
      `   runner     ${runnerHttp}  (loopback)\n` +
      `   tailscale  ${ts.dnsName ?? ts.ip ?? "not detected (see the guide)"}${ts.online === false ? "  [OFFLINE - run: tailscale up]" : ""}${C.reset}\n\n`,
  );
  if (creds.fresh) warn(`${CREDS_FILE} now holds your admin token + secrets key — keep it private (it is machine-local, mode 600).`);
  if (isLoopbackBind && (ts.ip === undefined)) {
    warn("Tailscale not detected — the relay is bound to LOOPBACK only, so your phone can't reach it yet.");
    warn("Install Tailscale + run `tailscale up`, then re-run this script (it will bind your tailnet IP).");
  }
  // On Windows with a phone-reachable bind, the Windows Firewall blocks inbound by
  // default — the phone can't reach :4700 (relay) or :8081 (Expo Metro) without an
  // allow rule. Warn + point at the one-time opener so this isn't a silent failure.
  if (IS_WIN && !isLoopbackBind && !windowsFirewallOpen()) {
    warn("Windows Firewall is NOT open for your tailnet — your phone likely can't reach the relay/Metro yet.");
    warn("Run once (approve the UAC prompt):  powershell -ExecutionPolicy Bypass -File scripts\\open-firewall.ps1");
  }

  // Relay env: bind host + strong creds. RELAY_ALLOW_INSECURE only matters on a
  // routable (non-loopback) bind — harmless on loopback (the gate no-ops there).
  const relayEnv = {
    PORT: String(opts.relayPort),
    HOST: bindHost,
    RELAY_ADMIN_TOKEN: creds.adminToken,
    RELAY_SECRETS_KEY: creds.secretsKey,
    RELAY_ALLOW_INSECURE: "1",
  };

  // ---- control-relay ----
  step("starting control-relay…");
  spawnService("relay", RELAY_DIR, ["start"], relayEnv);
  await waitFor(`relay health @ ${relayHttp}/health`, () => healthOk(`${relayHttp}/health`), { timeoutMs: 30_000 });
  ok(`control-relay is up (also reachable across your tailnet on :${opts.relayPort})`);

  // ---- agent-runner ----
  step("starting agent-runner…");
  spawnService("runner", RUNNER_DIR, ["start"], {
    PORT: String(opts.runnerPort),
    // Personal beta: WAIT INDEFINITELY for a permission decision (0 = no timeout).
    // A single human on a flaky mobile link may take a while to approve; the default
    // 30-min auto-deny would expire prompts before you can answer them (and Claude
    // would then retry the denied step in a loop). Interrupt a run to abandon it.
    PERMISSION_TIMEOUT_MS: "0",
    // Default to the SDK's "auto" classifier: safe work (file reads/writes, routine
    // commands) runs without prompting; only genuinely risky steps ask for approval.
    // Building an app from a phone shouldn't mean 100+ approvals. The mobile app also
    // defaults to "auto"; this covers any client that doesn't specify a mode.
    DEFAULT_PERMISSION_MODE: "auto",
  });
  await waitFor(`runner health @ ${runnerHttp}/health`, () => healthOk(`${runnerHttp}/health`), { timeoutMs: 30_000 });
  ok(`agent-runner is up @ ${runnerHttp}`);

  // ---- optional: register a project (you can also create projects from the phone) ----
  let project;
  if (opts.project) {
    const projectName = basename(opts.project);
    step(`registering project "${projectName}" on the runner…`);
    project = await httpJson("POST", `${runnerHttp}/projects`, { body: { name: projectName, path: opts.project } });
    ok(`project registered: ${project.name} (id ${project.id})`);
  }

  // ---- enroll + bridge ----
  if (existsSync(BRIDGE_STATE_FILE)) { rmSync(BRIDGE_STATE_FILE, { force: true }); step("cleared stale bridge state → fresh enroll"); }
  step("minting a runner enrollment token…");
  const enroll = await httpJson("POST", `${relayHttp}/admin/enrollment-tokens`, {
    headers: { authorization: `Bearer ${creds.adminToken}` }, body: { name: "personal-runner" },
  });
  if (!enroll.enrollmentToken) throw new Error("relay did not return an enrollmentToken");
  ok("enrollment token minted");

  step("starting the relay bridge…");
  spawnService("bridge", RUNNER_DIR, ["run", "bridge"], {
    RELAY_URL: relayWs, RUNNER_API: runnerHttp,
    RUNNER_ENROLLMENT_TOKEN: enroll.enrollmentToken, RUNNER_NAME: "personal-runner",
  });
  await waitFor("runner online at the relay",
    async () => (await httpJson("GET", `${relayHttp}/health`)).runnersOnline >= 1,
    { timeoutMs: 20_000 });
  ok("runner is online at the relay — the loop is live.");

  printReadyBanner({ creds, ts, opts, project, connectHost, bindHost, isLoopbackBind });

  process.stdout.write(`${C.dim}(streaming child logs — press Ctrl-C to stop everything)${C.reset}\n\n`);
  setInterval(() => {}, 1 << 30);
}

function printReadyBanner({ creds, ts, opts, project, connectHost, bindHost, isLoopbackBind }) {
  const line = "-".repeat(74);
  const connectUrl = connectHost ? `http://${connectHost}:${opts.relayPort}` : `http://<your-tailscale-host>:${opts.relayPort}`;
  const pkgHost = ts.ip ?? ts.dnsName ?? "<your-tailscale-ip>";
  // The admin token is a full-command-execution bearer. Print its VALUE only to an
  // interactive TTY (you copy it once). Under the autostart Scheduled Task stdout is
  // NOT a TTY and is redirected to a log file — there, print a pointer, never the
  // value, so the token never lands in scripts/personal-beta.log. (SEC review fix.)
  const tokenLine = process.stdout.isTTY
    ? `      Admin token ${C.bold}${C.cyan}${creds.adminToken}${C.reset}\n`
    : `      Admin token ${C.dim}(hidden in non-interactive output — see ${CREDS_FILE})${C.reset}\n`;

  let out =
    `\n${C.green}${line}${C.reset}\n` +
    `${C.bold}${C.green}  READY — personal beta is live; drive it from your phone over Tailscale${C.reset}\n` +
    `${C.green}${line}${C.reset}\n\n` +
    `  ${C.bold}(1) In the app's Connect screen (Admin token mode), enter:${C.reset}\n\n` +
    `      Relay URL   ${C.bold}${C.cyan}${connectUrl}${C.reset}\n` +
    tokenLine + `\n`;

  if (isLoopbackBind) {
    out += `      ${C.yellow}The relay is bound to LOOPBACK only${C.reset} (Tailscale not detected). Install +\n` +
      `      run ${C.bold}tailscale up${C.reset}, then re-run this script — it will bind your tailnet IP\n` +
      `      and print the real Connect URL. (See the guide.)\n\n`;
  } else if (!connectHost) {
    out += `      ${C.yellow}Set your tailnet host in the URL above${C.reset} (see the guide).\n\n`;
  } else if (ts.online === false) {
    out += `      ${C.yellow}Tailscale is installed but this machine reads OFFLINE on the tailnet.${C.reset} Run ${C.bold}tailscale up${C.reset}.\n\n`;
  }

  out +=
    `  ${C.bold}(2) Load the app on your phone (Expo Go, same tailnet) — in another terminal:${C.reset}\n\n` +
    `      cd mobile-app\n` +
    `      ${C.gray}# PowerShell:${C.reset} $env:REACT_NATIVE_PACKAGER_HOSTNAME="${pkgHost}"; npx expo start\n` +
    `      ${C.gray}# cmd.exe:${C.reset}    set "REACT_NATIVE_PACKAGER_HOSTNAME=${pkgHost}" && npx expo start\n` +
    `      ${C.gray}# any shell (simplest, no env var): npx expo start --tunnel${C.reset}\n\n` +
    `     ${C.dim}Note: the $env: form is PowerShell-ONLY — in cmd use the "set" line above.${C.reset}\n` +
    `     Scan the QR that ${C.bold}expo start${C.reset} prints with Expo Go, then use the Connect info from (1).\n\n`;

  if (project) out += `  ${C.dim}Registered project: ${project.name} (${project.id}) — or tap "+" in the app to make one.${C.reset}\n\n`;
  else out += `  ${C.dim}No project registered — tap "+" in the app to scaffold one, or pass --project <path>.${C.reset}\n\n`;

  // Security wording that reflects the ACTUAL bind (no over-claiming).
  let sec;
  if (bindHost === "0.0.0.0") {
    sec = `${C.yellow}Bound to 0.0.0.0 (--lan): reachable by ANY device on your current network,${C.reset}\n` +
      `  cleartext, guarded only by the admin token. Use only on a fully-trusted LAN; the\n` +
      `  default (tailnet-only) bind is safer. Your home NAT still blocks the public internet.`;
  } else if (isLoopbackBind) {
    sec = `Bound to loopback — reachable only from this machine until Tailscale is up.`;
  } else {
    sec = `The relay listens ONLY on your Tailscale interface (${bindHost}) — no other network,\n` +
      `  LAN or public, can reach it. The link is WireGuard-encrypted; the admin token authenticates you.`;
  }
  out +=
    `  ${C.bold}Security${C.reset}: ${sec}\n` +
    `  Full guide: ${C.bold}deploy/PERSONAL-BETA-TAILSCALE.md${C.reset}\n\n` +
    `${C.green}${line}${C.reset}\n\n`;
  process.stdout.write(out);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

main().catch((err) => { fail(String(err && err.stack ? err.stack : err)); void shutdown(1); });
