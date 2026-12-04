#!/usr/bin/env node
// @ts-check
/**
 * scripts/personal-beta-cloudflare.mjs — ONE-COMMAND personal beta for a single
 * user who drives their own machine from their phone over a FREE Cloudflare
 * Tunnel (no credit card, no Cloudflare account needed, works from ANYWHERE —
 * home Wi-Fi or mobile data).
 *
 * It is the Cloudflare sibling of `personal-beta.mjs` (which uses Tailscale).
 * Same guarantees, different transport:
 *
 *   • STRONG, PERSISTENT secrets. Reuses the SAME `scripts/.personal-beta.json`
 *     as the Tailscale script (first run generates a 24-byte RELAY_ADMIN_TOKEN +
 *     32-byte RELAY_SECRETS_KEY; every later run reuses them) so the token you
 *     paste into the phone stays stable — and is identical whichever transport
 *     you launch with.
 *
 *   • LOOPBACK relay + public tunnel. The relay binds 127.0.0.1 (so the exposure
 *     gate is a no-op) and `cloudflared` publishes it at a public
 *     `https://<random>.trycloudflare.com` URL with TLS terminated at Cloudflare's
 *     edge. CRITICAL: because the tunnel makes the relay PUBLIC even though it
 *     binds loopback, this script ALWAYS sets a real admin token + secrets key —
 *     the gate can't see the tunnel, so it can't enforce them for us.
 *
 *   • Auto-installs cloudflared. If it isn't on PATH, the script downloads the
 *     official Cloudflare release binary into `scripts/.bin/` (Windows/Linux); on
 *     macOS it points you at `brew install cloudflared`.
 *
 * Everything else mirrors personal-beta.mjs: health-gated boot of relay → runner →
 * (optional project register) → enroll → bridge → tunnel, streamed child logs,
 * clean Ctrl-C teardown. ZERO npm dependencies (node: builtins + global fetch).
 *
 * Usage:  node scripts/personal-beta-cloudflare.mjs [flags]   (see --help)
 */

import { spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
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
/** Persisted strong credentials — SHARED with personal-beta.mjs (Tailscale). Keep private. */
const CREDS_FILE = resolve(__dirname, ".personal-beta.json");
/** Local Google OAuth config (P-B) — its client IDs enable the relay's /auth/google endpoints. */
const GOOGLE_OAUTH_FILE = resolve(__dirname, ".google-oauth.json");
/** Where an auto-downloaded cloudflared binary lands. */
const BIN_DIR = resolve(__dirname, ".bin");
/** The account's fixed Cloudflare "finder" Worker — we publish this machine's CURRENT url here on every start. */
const FINDER_URL = process.env.RAC_FINDER_URL || "https://rac-finder.YOUR-SUBDOMAIN.workers.dev";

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
const SERVICE_COLOR = { relay: C.magenta, runner: C.blue, bridge: C.cyan, tunnel: C.yellow };

/* -------------------------------------------------------------------------- */
/*  CLI flags                                                                  */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const opts = { project: undefined, relayPort: 4700, runnerPort: 4600, regenerate: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--project": opts.project = resolve(req(argv, ++i, a)); break;
      case "--relay-port": opts.relayPort = num(req(argv, ++i, a), a); break;
      case "--runner-port": opts.runnerPort = num(req(argv, ++i, a), a); break;
      case "--regenerate-token": opts.regenerate = true; break;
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
${C.bold}personal-beta-cloudflare.mjs${C.reset} — run your machine as a personal beta, driven from your phone over a FREE Cloudflare Tunnel (no card, no account, works anywhere).

${C.bold}Usage${C.reset}
  node scripts/personal-beta-cloudflare.mjs [flags]

${C.bold}Flags${C.reset}
  --project <path>       Also register an existing project dir on the runner at boot.
                         (Optional — you can create projects from the phone with "+".)
  --relay-port <n>       Control-relay port. Default: 4700.
  --runner-port <n>      Agent-runner port. Default: 4600.
  --regenerate-token     Mint a FRESH admin token + secrets key (invalidates the old
                         ones; you'll re-paste the token in the app). Default: reuse.
  -h, --help             Show this help.

${C.bold}First run${C.reset} generates a strong admin token + secrets key into
  ${CREDS_FILE}
(shared with the Tailscale launcher) and reuses them every run after. cloudflared is
auto-downloaded into scripts/.bin/ if it isn't already installed.

${C.bold}Note${C.reset}: a quick tunnel's URL CHANGES each run. For a permanent URL, create a free
Cloudflare account + a named tunnel — see deploy/PERSONAL-BETA-CLOUDFLARE.md.
`);
}

/* -------------------------------------------------------------------------- */
/*  Credentials (persistent, strong) — shared with personal-beta.mjs           */
/* -------------------------------------------------------------------------- */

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
    adminToken: randomBytes(24).toString("hex"),
    secretsKey: randomBytes(32).toString("hex"),
  };
  mkdirSync(dirname(CREDS_FILE), { recursive: true });
  writeFileSync(CREDS_FILE, `${JSON.stringify(creds, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(CREDS_FILE, 0o600); } catch { /* best-effort on non-POSIX */ }
  return { ...creds, fresh: true };
}

/**
 * Read the Google OAuth client IDs from scripts/.google-oauth.json (P-B). Returns a
 * comma-separated `RELAY_GOOGLE_CLIENT_IDS` value (web + desktop client IDs), or
 * undefined when the file is absent / not filled in. Enables the relay's /auth/google.
 */
function loadGoogleClientIds() {
  if (!existsSync(GOOGLE_OAUTH_FILE)) return undefined;
  try {
    const c = JSON.parse(readFileSync(GOOGLE_OAUTH_FILE, "utf8"));
    const ids = [c.webClientId, c.desktopClientId].filter(
      (s) => typeof s === "string" && s.endsWith(".apps.googleusercontent.com"),
    );
    return ids.length > 0 ? ids.join(",") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the DESKTOP OAuth client (id + secret) from scripts/.google-oauth.json — needed to
 * refresh a stored Google login silently (persistent login: `RAC_GOOGLE_REFRESH_TOKEN`).
 * Returns undefined when absent / not filled in.
 */
function loadGoogleDesktopConfig() {
  if (!existsSync(GOOGLE_OAUTH_FILE)) return undefined;
  try {
    const c = JSON.parse(readFileSync(GOOGLE_OAUTH_FILE, "utf8"));
    if (
      typeof c.desktopClientId === "string" &&
      typeof c.desktopClientSecret === "string" &&
      c.desktopClientSecret.length > 0 &&
      !c.desktopClientSecret.startsWith("PASTE_")
    ) {
      return { desktopClientId: c.desktopClientId, desktopClientSecret: c.desktopClientSecret };
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

/**
 * Silently mint a FRESH Google ID token from a stored refresh token — no browser.
 * This is what makes the PC login "remembered": the VS Code extension stores the refresh
 * token once (first Sign in with Google) and passes it here as RAC_GOOGLE_REFRESH_TOKEN on
 * every start, so on/off never re-prompts. Throws if the refresh token is revoked/expired.
 */
async function refreshGoogleIdToken(desktop, refreshToken) {
  const body = new URLSearchParams({
    client_id: desktop.desktopClientId,
    client_secret: desktop.desktopClientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || typeof json.id_token !== "string") {
    throw new Error(json.error_description || json.error || `HTTP ${res.status}`);
  }
  return json.id_token;
}

/* -------------------------------------------------------------------------- */
/*  cloudflared: detect / auto-download                                        */
/* -------------------------------------------------------------------------- */

/** Resolve a runnable cloudflared path (PATH, common install dirs, or scripts/.bin), or undefined. */
function detectCloudflared() {
  const candidates = IS_WIN
    ? ["cloudflared.exe", "cloudflared", resolve(BIN_DIR, "cloudflared.exe"),
       "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
       "C:\\Program Files\\cloudflared\\cloudflared.exe"]
    : ["cloudflared", "/usr/local/bin/cloudflared", "/usr/bin/cloudflared",
       "/opt/homebrew/bin/cloudflared", resolve(BIN_DIR, "cloudflared")];
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000, shell: false });
      if (r.status === 0 && r.stdout) return bin;
    } catch { /* try next */ }
  }
  return undefined;
}

/** Manual-install hint when auto-download isn't possible/failed. */
function printCloudflaredInstall() {
  fail("cloudflared is required but not installed, and could not be auto-downloaded.");
  if (IS_WIN) {
    warn("Install it once with either:");
    warn("   winget install --id Cloudflare.cloudflared");
    warn("   — or download cloudflared-windows-amd64.exe and put it on your PATH:");
    warn("     https://github.com/cloudflare/cloudflared/releases/latest");
  } else if (process.platform === "darwin") {
    warn("Install it once with:  brew install cloudflared");
  } else {
    warn("Install it from your package manager or:");
    warn("   https://github.com/cloudflare/cloudflared/releases/latest");
  }
  warn("Then re-run this script.");
}

/** Download the official cloudflared release binary for this platform into scripts/.bin/. */
async function downloadCloudflared() {
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  let assetName, outName;
  if (IS_WIN) { assetName = `cloudflared-windows-${arch}.exe`; outName = "cloudflared.exe"; }
  else if (process.platform === "linux") { assetName = `cloudflared-linux-${arch}`; outName = "cloudflared"; }
  else return undefined; // macOS ships a .tgz — instruct brew instead
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${assetName}`;
  mkdirSync(BIN_DIR, { recursive: true });
  const outPath = resolve(BIN_DIR, outName);
  step(`cloudflared not found — downloading the official release from GitHub…`);
  process.stdout.write(`${C.dim}   ${url}${C.reset}\n`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1_000_000) throw new Error(`downloaded file is suspiciously small (${buf.length} bytes)`);
  writeFileSync(outPath, buf);
  if (!IS_WIN) { try { chmodSync(outPath, 0o755); } catch { /* best-effort */ } }
  // Sanity-check it runs.
  const check = spawnSync(outPath, ["--version"], { encoding: "utf8", timeout: 5000, shell: false });
  if (check.status !== 0) throw new Error("downloaded cloudflared did not run (--version failed)");
  ok(`cloudflared downloaded (${(buf.length / 1e6).toFixed(1)} MB) → ${outPath}`);
  // M3: this binary is fetched from Cloudflare's OFFICIAL release over HTTPS and
  // sanity-checked (size + `--version`), but it is NOT checksum-verified. For a
  // hash-verified install (recommended on shared/enterprise machines), install once
  // via a package manager instead and delete scripts/.bin/ — the launcher will use it.
  if (IS_WIN) warn(`tip: for a hash-verified install, run once: winget install --id Cloudflare.cloudflared`);
  else if (process.platform === "linux") warn(`tip: for a hash-verified install, use your package manager (e.g. the cloudflared apt/rpm repo).`);
  return outPath;
}

/* -------------------------------------------------------------------------- */
/*  Small async helpers (mirror personal-beta.mjs)                             */
/* -------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Is something already listening on 127.0.0.1:port? A successful connect => in use.
 * ECONNREFUSED (or any error) => free. Used to REFUSE to start when a relay/runner
 * (or a stale process) already holds our ports — otherwise the relay health check
 * could pass against a FOREIGN relay and we'd tunnel THAT (H1: a relay we didn't
 * configure, possibly with the source-derivable dev-default admin token).
 */
function portInUse(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    let done = false;
    const finish = (inUse) => { if (done) return; done = true; try { sock.destroy(); } catch { /* ignore */ } resolve(inUse); };
    const sock = createConnection({ port, host });
    sock.setTimeout(1000);
    sock.on("connect", () => finish(true));
    sock.on("timeout", () => finish(false));
    sock.on("error", () => finish(false)); // ECONNREFUSED = nothing there = free
  });
}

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
/*  Child process management (mirrors personal-beta.mjs)                       */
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

/**
 * Spawn cloudflared directly (not via npm) with a quick tunnel to the local relay,
 * prefix-log its output, and resolve `urlPromise` with the first trycloudflare URL
 * it prints (URL appears on stderr in cloudflared's INF banner).
 */
function startCloudflared(bin, relayPort) {
  const args = ["tunnel", "--url", `http://127.0.0.1:${relayPort}`, "--no-autoupdate"];
  const child = spawn(bin, args, { env: { ...process.env }, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const prefix = `${SERVICE_COLOR.tunnel}[tunnel]${C.reset} `;
  let resolved = false;
  let resolveUrl, rejectUrl;
  const urlPromise = new Promise((res, rej) => { resolveUrl = res; rejectUrl = rej; });
  // Attach an early no-op handler so a reject BEFORE the Promise.race consumer is
  // wired (cloudflared dying during runner/enroll/bridge start) can't surface as an
  // unhandled rejection (L5). The real handling is the try/catch around the race.
  urlPromise.catch(() => { /* handled at the race site */ });
  const scan = (text) => {
    if (resolved) return;
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (m) { resolved = true; resolveUrl(m[0]); }
  };
  for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    if (!stream) continue;
    let buf = ""; stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buf += chunk;
      // Scan the ACCUMULATED buffer, not the raw chunk (M2): the URL line stays in
      // buf until its trailing newline, so a URL split across two chunk reads is
      // still matched once both have arrived.
      scan(buf);
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) { out.write(`${prefix}${buf.slice(0, idx).replace(/\r$/, "")}\n`); buf = buf.slice(idx + 1); }
    });
    stream.on("end", () => { if (buf.length) out.write(`${prefix}${buf}\n`); buf = ""; });
  }
  child.on("exit", (code, signal) => {
    if (!resolved) { resolved = true; rejectUrl(new Error(`cloudflared exited before a tunnel URL appeared (code=${code ?? "null"} signal=${signal ?? "null"})`)); }
    if (shuttingDown) return;
    fail(`[tunnel] exited unexpectedly (code=${code ?? "null"} signal=${signal ?? "null"}). Shutting down.`);
    void shutdown(1);
  });
  child.on("error", (err) => {
    if (!resolved) { resolved = true; rejectUrl(err); }
    fail(`[tunnel] failed to spawn: ${err.message}`); if (!shuttingDown) void shutdown(1);
  });
  children.push({ name: "tunnel", child });
  return { child, urlPromise };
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
  ok("all child processes stopped (including the tunnel — its public URL is now dead). Bye."); process.exit(code);
}

/* -------------------------------------------------------------------------- */
/*  Main orchestration                                                         */
/* -------------------------------------------------------------------------- */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  if (typeof fetch !== "function") { fail("global fetch unavailable — run with Node 18+."); process.exit(1); }

  // SECURITY (H1): capture the persistent-login refresh token + any one-time enrollment
  // token, then REMOVE them from the environment so they are NOT inherited by the
  // relay/runner/bridge/cloudflared children. The runner runs Claude Code with auto-
  // approve; an inherited long-lived secret could be dumped into the event store + model
  // (e.g. a phone prompt "run env"). Only main() itself uses these, below.
  const googleRefreshToken = process.env.RAC_GOOGLE_REFRESH_TOKEN;
  const suppliedEnrollmentToken = process.env.RAC_ENROLLMENT_TOKEN;
  delete process.env.RAC_GOOGLE_REFRESH_TOKEN;
  delete process.env.RAC_ENROLLMENT_TOKEN;

  for (const [label, dir] of [["control-relay", RELAY_DIR], ["agent-runner", RUNNER_DIR]]) {
    if (!existsSync(resolve(dir, "package.json"))) { fail(`expected ${label} at ${dir} — no package.json.`); process.exit(1); }
  }
  if (opts.project && !existsSync(opts.project)) { fail(`--project path does not exist: ${opts.project}`); process.exit(1); }

  // PORT PREFLIGHT (H1): refuse to start if our ports are already taken, so the relay
  // health check can only ever pass against the relay WE spawn (with strong creds) —
  // never a stale/foreign relay that we'd then tunnel publicly.
  for (const [label, p] of [["relay", opts.relayPort], ["runner", opts.runnerPort]]) {
    if (await portInUse(p)) {
      fail(`port ${p} (${label}) is already in use on 127.0.0.1.`);
      fail(`Another launcher (personal-beta / dev.mjs) or a stale process is likely running.`);
      fail(`Stop it (Ctrl-C its terminal) or free the port, then re-run. Refusing to start so we`);
      fail(`never publish a relay we didn't configure with your strong admin token.`);
      process.exit(1);
    }
  }

  const creds = loadOrCreateCreds(opts.regenerate);

  // Resolve cloudflared (auto-download if missing).
  let cloudflaredBin = detectCloudflared();
  if (!cloudflaredBin) {
    if (process.platform === "darwin") { printCloudflaredInstall(); process.exit(1); }
    try { cloudflaredBin = await downloadCloudflared(); }
    catch (err) { fail(`cloudflared auto-download failed: ${String(err.message ?? err)}`); printCloudflaredInstall(); process.exit(1); }
    if (!cloudflaredBin) { printCloudflaredInstall(); process.exit(1); }
  } else {
    ok(`cloudflared found: ${cloudflaredBin}`);
  }

  const relayHttp = `http://127.0.0.1:${opts.relayPort}`;
  const relayWs = `ws://127.0.0.1:${opts.relayPort}`;
  const runnerHttp = `http://127.0.0.1:${opts.runnerPort}`;

  // ---- config banner ----
  process.stdout.write("\n");
  step(`${C.bold}Remote Application Control — personal beta (Cloudflare Tunnel)${C.reset}`);
  process.stdout.write(
    `${C.dim}   creds      ${creds.fresh ? "generated (first run)" : "reused"}  ->  ${CREDS_FILE}\n` +
      `   relay      binds 127.0.0.1:${opts.relayPort}  (loopback — published via the tunnel)\n` +
      `   runner     ${runnerHttp}  (loopback)\n` +
      `   tunnel     cloudflared quick tunnel (free, no account)${C.reset}\n\n`,
  );
  if (creds.fresh) warn(`${CREDS_FILE} now holds your admin token + secrets key — keep it private (machine-local, mode 600).`);

  // Relay env: LOOPBACK bind + strong creds. The exposure gate no-ops on loopback,
  // but the tunnel makes the relay PUBLIC — so setting real creds here is mandatory.
  const googleClientIds = loadGoogleClientIds();
  const relayEnv = {
    PORT: String(opts.relayPort),
    HOST: "127.0.0.1",
    RELAY_ADMIN_TOKEN: creds.adminToken,
    RELAY_SECRETS_KEY: creds.secretsKey,
    // When scripts/.google-oauth.json is filled in, enable "Sign in with Google"
    // (relay POST /auth/google*). Absent → the endpoints stay disabled (501).
    ...(googleClientIds ? { RELAY_GOOGLE_CLIENT_IDS: googleClientIds } : {}),
  };
  if (googleClientIds) ok("Google sign-in enabled on the relay (RELAY_GOOGLE_CLIENT_IDS set)");

  // ---- control-relay ----
  step("starting control-relay…");
  spawnService("relay", RELAY_DIR, ["start"], relayEnv);
  await waitFor(`relay health @ ${relayHttp}/health`, () => healthOk(`${relayHttp}/health`), { timeoutMs: 30_000 });
  ok("control-relay is up (loopback)");

  // ---- cloudflared tunnel (needs only the relay; start it now, await the URL later) ----
  step("opening the Cloudflare tunnel…");
  const tunnel = startCloudflared(cloudflaredBin, opts.relayPort);

  // ---- agent-runner ----
  step("starting agent-runner…");
  spawnService("runner", RUNNER_DIR, ["start"], {
    PORT: String(opts.runnerPort),
    PERMISSION_TIMEOUT_MS: "0",       // wait indefinitely for a human decision (flaky mobile link)
    DEFAULT_PERMISSION_MODE: "auto",  // safe work auto-approves; only risky steps ask
  });
  await waitFor(`runner health @ ${runnerHttp}/health`, () => healthOk(`${runnerHttp}/health`), { timeoutMs: 30_000 });
  ok(`agent-runner is up @ ${runnerHttp}`);

  // ---- optional: register a project ----
  let project;
  if (opts.project) {
    const projectName = basename(opts.project);
    step(`registering project "${projectName}" on the runner…`);
    project = await httpJson("POST", `${runnerHttp}/projects`, { body: { name: projectName, path: opts.project } });
    ok(`project registered: ${project.name} (id ${project.id})`);
  }

  // ---- enroll + bridge ----
  if (existsSync(BRIDGE_STATE_FILE)) { rmSync(BRIDGE_STATE_FILE, { force: true }); step("cleared stale bridge state → fresh enroll"); }
  // How the runner enrolls, in priority order:
  //   1. PERSISTENT GOOGLE LOGIN (RAC_GOOGLE_REFRESH_TOKEN): the extension stored a Google
  //      refresh token once; refresh it silently → enroll the runner under that account.
  //      We also remember the fresh ID token to PUBLISH this machine's current URL below.
  //   2. One-shot Google enrollment token (RAC_ENROLLMENT_TOKEN) — legacy browser sign-in.
  //   3. Admin-minted default-team token — no Google login.
  let enrollmentToken;
  let googleIdToken; // set in path 1 → used to publish the machine to the finder
  // Use the captured locals (H1: these were read + DELETED from process.env at the top of
  // main() so they don't leak into the relay/runner/cloudflared child environments).
  const desktopCfg = loadGoogleDesktopConfig();
  if (googleRefreshToken && desktopCfg) {
    step("signing this machine in with your stored Google login…");
    try {
      googleIdToken = await refreshGoogleIdToken(desktopCfg, googleRefreshToken);
      // Enroll under the account. The enroll endpoint requires the ADMIN token (M1): the
      // machine holds it, but a remote holder of just the owner's Gmail does not — so they
      // can't mint a runner-enrollment token over the public tunnel with an ID token alone.
      const g = await httpJson("POST", `${relayHttp}/auth/google/enroll`, {
        headers: { authorization: `Bearer ${creds.adminToken}` },
        body: { idToken: googleIdToken },
      });
      if (!g.enrollmentToken) throw new Error("relay did not return an enrollmentToken");
      enrollmentToken = g.enrollmentToken;
      ok("signed in with your stored Google login — runner → your account (no browser needed)");
      // Machine-readable marker so the VS Code extension can reflect the TRUE state
      // (runner really is under the account) rather than "a refresh token exists".
      process.stdout.write("RAC-EVENT account-connected\n");
    } catch (err) {
      warn(`stored Google login failed (${String(err.message ?? err)}) — falling back to admin enrollment.`);
      warn(`If this persists, Sign in with Google again in the VS Code extension to refresh it.`);
      googleIdToken = undefined;
      enrollmentToken = undefined;
      process.stdout.write("RAC-EVENT account-fallback\n"); // login lapsed → NOT under the account
    }
  }
  if (!enrollmentToken && suppliedEnrollmentToken) {
    enrollmentToken = suppliedEnrollmentToken;
    ok("using the supplied Google-account enrollment token (runner → your account)");
  }
  if (!enrollmentToken) {
    step("minting a runner enrollment token…");
    const enroll = await httpJson("POST", `${relayHttp}/admin/enrollment-tokens`, {
      headers: { authorization: `Bearer ${creds.adminToken}` }, body: { name: "personal-runner" },
    });
    if (!enroll.enrollmentToken) throw new Error("relay did not return an enrollmentToken");
    enrollmentToken = enroll.enrollmentToken;
    ok("enrollment token minted");
  }

  step("starting the relay bridge…");
  spawnService("bridge", RUNNER_DIR, ["run", "bridge"], {
    RELAY_URL: relayWs, RUNNER_API: runnerHttp,
    RUNNER_ENROLLMENT_TOKEN: enrollmentToken, RUNNER_NAME: "personal-runner",
  });
  await waitFor("runner online at the relay",
    async () => (await httpJson("GET", `${relayHttp}/health`)).runnersOnline >= 1,
    { timeoutMs: 20_000 });
  ok("runner is online at the relay — the loop is live.");

  // ---- wait for the public tunnel URL ----
  step("waiting for the public tunnel URL…");
  let tunnelUrl;
  try {
    tunnelUrl = await Promise.race([
      tunnel.urlPromise,
      sleep(45_000).then(() => { throw new Error("timed out after 45s waiting for a trycloudflare URL"); }),
    ]);
  } catch (err) {
    fail(`could not obtain a tunnel URL: ${String(err.message ?? err)}`);
    await shutdown(1); return;
  }
  ok(`tunnel is live: ${tunnelUrl}`);

  // PERSISTENT-LOGIN staleness fix: if we're under a Google account, publish this start's
  // CURRENT url to the finder so the phone (Sign in with Google) always resolves the live
  // address — even though the quick-tunnel url changes every restart.
  if (googleIdToken) {
    step("publishing this machine's URL to the finder (so your phone finds it automatically)…");
    try {
      await httpJson("POST", `${FINDER_URL}/publish`, { body: { idToken: googleIdToken, relayUrl: tunnelUrl } });
      ok("published to the finder — open the app and Sign in with Google (no URL to type)");
      process.stdout.write("RAC-EVENT publish-ok\n");
    } catch (err) {
      warn(`could not publish to the finder: ${String(err.message ?? err)} — you can still paste the URL below.`);
      process.stdout.write("RAC-EVENT publish-failed\n");
    }
  }

  // M3: when pairing is required (Google configured), surface the current 2FA code here too,
  // so a CLI-only start (no VS Code extension polling /admin/pairing-code) can still complete
  // "Sign in with Google" on the phone. Best-effort; the extension shows a LIVE, rotating one.
  let pairingCode;
  try {
    const pc = await httpJson("POST", `${relayHttp}/admin/pairing-code`, {
      headers: { authorization: `Bearer ${creds.adminToken}` }, body: {},
    });
    if (pc && pc.enabled && typeof pc.code === "string") pairingCode = pc.code;
  } catch { /* non-fatal — the VS Code panel can still surface the code */ }

  printReadyBanner({ creds, opts, project, tunnelUrl, pairingCode });

  process.stdout.write(`${C.dim}(streaming child logs — press Ctrl-C to stop everything, including the tunnel)${C.reset}\n\n`);
  setInterval(() => {}, 1 << 30);
}

function printReadyBanner({ creds, opts, project, tunnelUrl, pairingCode }) {
  const line = "-".repeat(74);
  const tokenLine = process.stdout.isTTY
    ? `      Admin token ${C.bold}${C.cyan}${creds.adminToken}${C.reset}\n`
    : `      Admin token ${C.dim}(hidden in non-interactive output — see ${CREDS_FILE})${C.reset}\n`;

  let out =
    `\n${C.green}${line}${C.reset}\n` +
    `${C.bold}${C.green}  READY — personal beta is live; drive it from your phone over Cloudflare${C.reset}\n` +
    `${C.green}${line}${C.reset}\n\n` +
    `  ${C.bold}(1) In the app's Connect screen (Admin token mode), enter:${C.reset}\n\n` +
    `      Relay URL   ${C.bold}${C.cyan}${tunnelUrl}${C.reset}\n` +
    tokenLine +
    `\n      ${C.yellow}This URL is a QUICK tunnel — it CHANGES every time you restart this script.${C.reset}\n` +
    `      Re-paste it in the app after a restart. (For a PERMANENT URL, use a free\n` +
    `      Cloudflare account + a named tunnel — see the guide.)\n\n`;

  out +=
    `  ${C.bold}(2) Load the app on your phone (Expo Go) — in another terminal:${C.reset}\n\n` +
    `      cd mobile-app\n` +
    `      npx expo start --tunnel\n\n` +
    `     Scan the QR that ${C.bold}expo start${C.reset} prints with Expo Go, then use the Connect info from (1).\n` +
    `     ${C.dim}(--tunnel lets the app bundle load from anywhere too, not just your Wi-Fi.)${C.reset}\n\n`;

  if (pairingCode) {
    out +=
      `  ${C.bold}2-step code (enter on the phone after "Sign in with Google"):${C.reset} ` +
      `${C.bold}${C.cyan}${pairingCode}${C.reset}\n` +
      `      ${C.dim}This code ROTATES every few minutes (and after each connect). For a live,\n` +
      `      always-current code, use the VS Code “Connect” panel, or restart to mint a new one.${C.reset}\n\n`;
  }

  if (project) out += `  ${C.dim}Registered project: ${project.name} (${project.id}) — or tap "+" in the app to make one.${C.reset}\n\n`;
  else out += `  ${C.dim}No project registered — tap "+" in the app to scaffold one, or pass --project <path>.${C.reset}\n\n`;

  out +=
    `  ${C.bold}Security${C.reset}: the link is ${C.bold}HTTPS${C.reset} (TLS at Cloudflare's edge); the relay binds\n` +
    `  loopback and is reachable ONLY through this tunnel. Anyone with BOTH the URL and the\n` +
    `  admin token can drive your machine — keep them private. Ctrl-C kills the tunnel (the\n` +
    `  URL dies instantly). Nothing is exposed on your home network or router.\n` +
    `  Full guide: ${C.bold}deploy/PERSONAL-BETA-CLOUDFLARE.md${C.reset}\n\n` +
    `${C.green}${line}${C.reset}\n\n`;
  process.stdout.write(out);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

main().catch((err) => { fail(String(err && err.stack ? err.stack : err)); void shutdown(1); });
