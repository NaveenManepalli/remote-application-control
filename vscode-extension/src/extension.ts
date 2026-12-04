/**
 * Remote Application Control — VS Code extension.
 *
 * A thin, safe wrapper around the repo's VERIFIED one-command launchers
 * (scripts/personal-beta-cloudflare.mjs and scripts/personal-beta.mjs). It spawns
 * the chosen launcher as a child process, parses its output for the phone Connect
 * URL, reads the admin token from scripts/.personal-beta.json, and shows a Connect
 * panel (URL + token + QR + steps). One click, no terminal, no Tailscale required
 * (Cloudflare mode). Stop kills the whole process tree.
 *
 * It deliberately reuses the launchers rather than re-implementing the relay/runner
 * orchestration, so all the security + lifecycle work already reviewed there applies.
 */

import * as vscode from "vscode";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { createConnection } from "node:net";
import * as QRCode from "qrcode";
import { signInWithGoogleDesktop, type DesktopOAuthConfig } from "./google-signin";

/** SecretStorage keys for the REMEMBERED Google login (persistent across on/off + reloads). */
const RT_KEY = "rac.google.refreshToken";
const EMAIL_KEY = "rac.google.email";

type Mode = "cloudflare" | "lan";

interface LiveState {
  mode: Mode;
  url?: string;
  token?: string;
}

let child: ChildProcess | undefined;
let stopping = false;
/** Monotonic start generation — bumped by every start() and by stop(), so a start() that is
 *  mid-await (reading SecretStorage) aborts if a Stop/newer Start superseded it (race fix). */
let startGen = 0;
let state: LiveState | undefined;
let statusItem: vscode.StatusBarItem;
let output: vscode.OutputChannel;
let panel: vscode.WebviewPanel | undefined;
/** File holding the running launcher's PID, so a crashed host's orphan is reaped next activate (H1). */
let pidFile: string | undefined;
/** Email of the Google account this machine is signed in as (P-B), shown in the panel. */
let signedInEmail: string | undefined;
/** Secure store for the REMEMBERED Google login (refresh token + email) — survives on/off + reloads. */
let secrets: vscode.SecretStorage | undefined;
/** The current 2FA device-pairing code to SHOW (polled from the relay); undefined when pairing is off. */
let pairingCode: string | undefined;
/** Epoch ms when the current pairing code expires (drives the panel's live countdown). */
let pairingExpiresAt: number | undefined;
/** Timer polling the relay for the current pairing code so the panel always shows the live one. */
let pairingTimer: ReturnType<typeof setInterval> | undefined;
/**
 * The TRUE account-connection state, parsed from the launcher's `RAC-EVENT` markers —
 * NOT merely "a refresh token is stored". `undefined` = unknown/starting; `connected` =
 * the runner really enrolled under the account; `fallback` = the stored login lapsed and
 * the launcher fell back to admin enrollment (so the phone's Google path won't find it).
 */
let accountState: "connected" | "fallback" | undefined;
/** `true` once the launcher confirmed it published this machine's URL to the finder. */
let published = false;

/* -------------------------------------------------------------------------- */
/*  Activation                                                                 */
/* -------------------------------------------------------------------------- */

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("Remote App Control");
  secrets = context.secrets;
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.command = "remoteAppControl.statusClick";
  context.subscriptions.push(output, statusItem);
  updateStatusBar();
  statusItem.show();

  // If a previous session's host was force-killed (crash/Task Manager), its backend +
  // public tunnel may still be running. Reap it (deferred so it never blocks startup).
  pidFile = path.join(context.globalStorageUri.fsPath, "backend.pid");
  setTimeout(() => reapStaleOrphan(), 0);

  context.subscriptions.push(
    vscode.commands.registerCommand("remoteAppControl.startCloudflare", () => start("cloudflare")),
    vscode.commands.registerCommand("remoteAppControl.startLan", () => start("lan")),
    vscode.commands.registerCommand("remoteAppControl.stop", () => stop()),
    vscode.commands.registerCommand("remoteAppControl.showPanel", () => showPanel()),
    vscode.commands.registerCommand("remoteAppControl.statusClick", () => onStatusClick()),
    vscode.commands.registerCommand("remoteAppControl.signInGoogle", () => signInGoogle()),
    vscode.commands.registerCommand("remoteAppControl.logOutGoogle", () => logOutGoogle()),
  );
}

export function deactivate(): void {
  // Best-effort: tear down the backend so we don't leak the relay/tunnel.
  killChild();
  clearPid();
}

/* -------------------------------------------------------------------------- */
/*  Repo + creds resolution                                                    */
/* -------------------------------------------------------------------------- */

/** Locate the repo root (config override, else the workspace folder that has the launcher). */
function resolveRepoRoot(): string | undefined {
  const configured = vscode.workspace
    .getConfiguration("remoteAppControl")
    .get<string>("repoRoot")
    ?.trim();
  if (configured && hasLauncher(configured)) return configured;

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const p = folder.uri.fsPath;
    if (hasLauncher(p)) return p;
  }
  return undefined;
}

function hasLauncher(root: string): boolean {
  return fs.existsSync(path.join(root, "scripts", "personal-beta-cloudflare.mjs"));
}

/** Read the persisted admin token (created by the launcher on first run). */
function readAdminToken(root: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(root, "scripts", ".personal-beta.json"), "utf8");
    const parsed = JSON.parse(raw) as { adminToken?: unknown };
    return typeof parsed.adminToken === "string" ? parsed.adminToken : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Best LAN IPv4 for a same-Wi-Fi connect. Chooses by ADAPTER NAME first (real
 * Wi-Fi/Ethernet), skipping virtual adapters (WSL/Docker/Hyper-V/VPN/Tailscale) —
 * picking by IP prefix alone wrongly grabs a Docker/WSL 172.x or 10.x address.
 */
function lanUrl(): string {
  const ifaces = os.networkInterfaces();
  const skipName = /(vethernet|wsl|hyper-v|docker|virtualbox|vmware|tailscale|zerotier|loopback|\btap\b|\btun\b)/i;
  const isTailscaleIp = (a: string): boolean => {
    const m = /^100\.(\d+)\./.exec(a);
    return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127;
  };
  // Collect physical (non-virtual) IPv4 addresses tagged with their adapter name.
  const phys: { name: string; addr: string }[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (skipName.test(name)) continue;
    for (const ni of list ?? []) {
      if (ni.family === "IPv4" && !ni.internal && !isTailscaleIp(ni.address)) {
        phys.push({ name, addr: ni.address });
      }
    }
  }
  const pick =
    phys.find((p) => /wi-?fi|wireless|wlan/i.test(p.name))?.addr ?? // real Wi-Fi first
    phys.find((p) => /ethernet|\ben\b|\beth\b/i.test(p.name))?.addr ?? // wired
    phys.find((p) => p.addr.startsWith("192.168."))?.addr ??
    phys.find((p) => p.addr.startsWith("10."))?.addr ??
    phys.find((p) => /^172\.(1[6-9]|2\d|3[01])\./.test(p.addr))?.addr ??
    phys[0]?.addr;
  return `http://${pick ?? "127.0.0.1"}:4700`;
}

/* -------------------------------------------------------------------------- */
/*  Lifecycle                                                                  */
/* -------------------------------------------------------------------------- */

async function start(mode: Mode): Promise<void> {
  if (child) {
    void showPanel();
    return;
  }
  const myGen = ++startGen; // this start's generation; a Stop/newer Start bumps startGen
  const root = resolveRepoRoot();
  if (!root) {
    void vscode.window.showErrorMessage(
      "Remote App Control: couldn't find the repo. Open the project folder, or set 'remoteAppControl.repoRoot' to the folder that contains scripts/personal-beta-cloudflare.mjs.",
    );
    return;
  }

  const nodePath =
    vscode.workspace.getConfiguration("remoteAppControl").get<string>("nodePath")?.trim() || "node";
  const script = mode === "lan" ? "personal-beta.mjs" : "personal-beta-cloudflare.mjs";
  const args = [path.join("scripts", script)];
  if (mode === "lan") args.push("--lan");

  // PERSISTENT LOGIN: if the user signed in with Google once, we remembered a refresh
  // token — hand it to the launcher so it silently reconnects the runner UNDER the
  // account (and re-publishes this start's URL to the finder). No browser, no re-login.
  const refreshToken = (await secrets?.get(RT_KEY)) || undefined;
  const rememberedEmail = (await secrets?.get(EMAIL_KEY)) || undefined;
  // A Stop (or a newer Start) during the awaits above bumps startGen → abort this one, so
  // a quick Start→Stop can't leave a backend running that the user asked to stop.
  if (myGen !== startGen || child) {
    if (child) void showPanel();
    return;
  }

  stopping = false;
  state = { mode };
  accountState = undefined; // resolved from the launcher's RAC-EVENT markers
  published = false;
  // Show the remembered account while it reconnects; a plain (signed-out) start shows nothing.
  signedInEmail = refreshToken ? rememberedEmail : undefined;
  output.clear();
  output.show(true);
  output.appendLine(`▶ starting (${mode}) — ${nodePath} ${args.join(" ")}  [cwd: ${root}]`);

  // NO shell: spawn nodePath directly with an argv array, so an absolute nodePath
  // WITH SPACES (e.g. "C:\Program Files\nodejs\node.exe") isn't re-parsed/split by
  // cmd.exe (M1) and there's no shell command-injection surface (L1). NO_COLOR keeps
  // the launcher's output plain so we can parse it reliably.
  const proc = spawn(nodePath, args, {
    cwd: root,
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      // The launcher refreshes this stored Google login → enrolls the runner under the
      // account → publishes the current URL to the finder, all silently.
      ...(refreshToken ? { RAC_GOOGLE_REFRESH_TOKEN: refreshToken } : {}),
    },
  });
  child = proc;
  if (proc.pid !== undefined) writePid(proc.pid);
  updateStatusBar();

  // Every handler is scoped to THIS child (proc): after a rapid stop→start, a dead
  // child's buffered stdout must not mutate the new child's state / URL (M2).
  let buf = "";
  const onChunk = (data: Buffer): void => {
    if (proc !== child) return;
    const text = data.toString();
    output.append(text);
    buf += text;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      handleLine(buf.slice(0, idx), root);
      buf = buf.slice(idx + 1);
    }
  };
  proc.stdout?.on("data", onChunk);
  proc.stderr?.on("data", onChunk);

  proc.on("error", (err) => {
    if (proc !== child) return;
    void vscode.window.showErrorMessage(`Remote App Control: failed to start — ${err.message}`);
    child = undefined;
    state = undefined;
    clearPid();
    updateStatusBar();
  });
  proc.on("exit", (code, signal) => {
    if (proc !== child) return; // a stale child's exit must not reset current state
    child = undefined;
    const wasReady = state?.url !== undefined;
    state = undefined;
    stopPairingPolling();
    clearPid();
    updateStatusBar();
    void refreshPanel();
    if (!stopping) {
      void vscode.window.showWarningMessage(
        `Remote App Control stopped unexpectedly (code=${code ?? "null"} signal=${signal ?? "null"}).`,
      );
    }
    output.appendLine(`✗ backend exited (code=${code ?? "null"} signal=${signal ?? "null"})${wasReady ? "" : " before it was ready"}.`);
  });
}

/** Parse one launcher output line for the readiness signal / URL. */
function handleLine(line: string, root: string): void {
  // Account/publish state markers — these can arrive AFTER the URL (publish happens
  // once the tunnel is up), so parse them BEFORE the `state.url` early-return below.
  if (line.includes("RAC-EVENT account-connected")) {
    accountState = "connected";
    void refreshPanel();
  } else if (line.includes("RAC-EVENT account-fallback")) {
    accountState = "fallback";
    void refreshPanel();
  } else if (line.includes("RAC-EVENT publish-ok")) {
    published = true;
    void refreshPanel();
  } else if (line.includes("RAC-EVENT publish-failed")) {
    published = false;
    void refreshPanel();
  }

  if (!state || state.url) return;

  if (state.mode === "cloudflare") {
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(line);
    if (m) markReady(m[0], root);
    return;
  }
  // LAN: readiness = the runner coming online; the URL is this machine's LAN IP.
  if (/runner is online at the relay/i.test(line)) {
    markReady(lanUrl(), root);
  }
}

function markReady(url: string, root: string): void {
  if (!state || state.url) return;
  state.url = url;
  state.token = readAdminToken(root);
  updateStatusBar();
  startPairingPolling(); // begin showing the live 2FA code (if the relay requires one)
  void showPanel();
  void vscode.window
    .showInformationMessage(`Remote App Control is live — connect your phone.`, "Show Connect Info")
    .then((pick) => {
      if (pick) void showPanel();
    });
}

/* -------------------------------------------------------------------------- */
/*  2FA device-pairing code (2nd factor for phone sign-in)                     */
/* -------------------------------------------------------------------------- */

/** Ask the relay for the current pairing code (over LOOPBACK, admin-token). `rotate` forces a new one. */
async function fetchPairingCode(rotate: boolean): Promise<void> {
  const token = state?.token;
  if (!token) return; // no admin token → can't read the code (the phone can still use QR/admin)
  try {
    const res = await fetch("http://127.0.0.1:4700/admin/pairing-code", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(rotate ? { rotate: true } : {}),
    });
    if (!res.ok) return;
    const body = (await res.json().catch(() => ({}))) as {
      enabled?: boolean;
      code?: string;
      expiresAt?: number;
    };
    const next = body.enabled ? body.code : undefined;
    const nextExp = body.enabled ? body.expiresAt : undefined;
    if (next !== pairingCode || nextExp !== pairingExpiresAt) {
      pairingCode = next;
      pairingExpiresAt = nextExp;
      void refreshPanel();
    }
  } catch {
    /* relay momentarily unreachable during (re)start — the next poll retries */
  }
}

/** Poll the pairing code every few seconds so the panel always shows the code the phone must enter. */
function startPairingPolling(): void {
  stopPairingPolling();
  void fetchPairingCode(false);
  pairingTimer = setInterval(() => void fetchPairingCode(false), 4000);
}

function stopPairingPolling(): void {
  if (pairingTimer) {
    clearInterval(pairingTimer);
    pairingTimer = undefined;
  }
  pairingCode = undefined;
  pairingExpiresAt = undefined;
}

/** Read the desktop OAuth client from the local scripts/.google-oauth.json (P-B), or undefined. */
function readOAuthConfig(root: string): DesktopOAuthConfig | undefined {
  try {
    const raw = fs.readFileSync(path.join(root, "scripts", ".google-oauth.json"), "utf8");
    const c = JSON.parse(raw) as { desktopClientId?: unknown; desktopClientSecret?: unknown };
    if (
      typeof c.desktopClientId === "string" &&
      typeof c.desktopClientSecret === "string" &&
      c.desktopClientSecret.length > 0 &&
      !c.desktopClientSecret.startsWith("PASTE_")
    ) {
      return { desktopClientId: c.desktopClientId, desktopClientSecret: c.desktopClientSecret };
    }
  } catch {
    /* absent / unreadable */
  }
  return undefined;
}

/**
 * "Sign in with Google" (P-B) — done ONCE. Desktop loopback OAuth (offline) yields a
 * REFRESH TOKEN, which we remember securely. From then on every Start silently refreshes
 * it → enrolls the runner under the account → publishes the current URL (see start() +
 * the launcher). So on/off never re-prompts; only Log out clears it.
 */
async function signInGoogle(): Promise<void> {
  const root = resolveRepoRoot();
  if (!root) {
    void vscode.window.showErrorMessage("Couldn't find the repo to read scripts/.google-oauth.json.");
    return;
  }
  const cfg = readOAuthConfig(root);
  if (!cfg) {
    void vscode.window.showErrorMessage(
      "Google sign-in isn't configured. Paste your desktop client secret into scripts/.google-oauth.json, then restart.",
    );
    return;
  }
  const mode: Mode = state?.mode ?? "cloudflare";
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Signing in with Google…" },
      async () => {
        const { email, refreshToken } = await signInWithGoogleDesktop(cfg, (u) =>
          vscode.env.openExternal(vscode.Uri.parse(u)),
        );
        if (!refreshToken) {
          // access_type=offline + prompt=consent should always return one; if not, we
          // can't remember the login — ask the user to try again rather than fail silently.
          throw new Error("Google didn't return a refresh token — please Sign in with Google again.");
        }
        // Remember the login (survives on/off + VS Code reloads). The launcher does the rest.
        await secrets?.store(RT_KEY, refreshToken);
        await secrets?.store(EMAIL_KEY, email ?? "");
        // (Re)start so the launcher picks up the remembered login and connects under the account.
        if (child) {
          stop();
          await waitForPortsFree(); // let the killed relay/runner release 4700/4600 (L1)
        }
        await start(mode);
        signedInEmail = email;
        void refreshPanel();
      },
    );
    void vscode.window.showInformationMessage(
      `Signed in as ${signedInEmail ?? "your Google account"} — remembered on this machine. Start/Stop won't ask again.`,
    );
  } catch (err) {
    void vscode.window.showErrorMessage(`Google sign-in failed: ${(err as Error).message}`);
  }
}

/**
 * "Log out of Google" — forget the remembered login so the machine stops auto-connecting
 * under this account. Nothing logs out automatically; only this does. Stops the backend so
 * the current (account-enrolled) session ends; Sign in with Google again to switch accounts.
 */
async function logOutGoogle(): Promise<void> {
  const storedToken = (await secrets?.get(RT_KEY)) || undefined;
  const had = Boolean(storedToken || signedInEmail);
  // L1: best-effort REVOKE the refresh token at Google so a copy taken earlier can't be
  // reused after logout. Non-fatal — we clear the local copy regardless.
  if (storedToken) {
    try {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `token=${encodeURIComponent(storedToken)}`,
      });
    } catch {
      /* offline / revoke unreachable — the local copy is still removed below */
    }
  }
  await secrets?.delete(RT_KEY);
  await secrets?.delete(EMAIL_KEY);
  signedInEmail = undefined;
  if (child) stop(); // end the account-enrolled session; a later Start will be signed-out
  void refreshPanel();
  void vscode.window.showInformationMessage(
    had
      ? "Signed out of Google. Sign in with Google again (any account) to reconnect."
      : "No Google login was remembered.",
  );
}

function stop(): void {
  startGen++; // cancel any start() that is mid-await (before it has spawned a child)
  if (!child) {
    void vscode.window.showInformationMessage("Remote App Control is not running.");
    return;
  }
  stopping = true;
  output.appendLine("■ stopping…");
  stopPairingPolling();
  killChild();
  child = undefined;
  state = undefined;
  signedInEmail = undefined; // the next start may not be Google-enrolled (M2)
  clearPid();
  updateStatusBar();
  void refreshPanel();
}

/** Kill the launcher AND its child processes (relay/runner/bridge/cloudflared). */
function killChild(): void {
  const proc = child;
  const pid = proc?.pid;
  if (pid === undefined) return;
  // Stop consuming the dying child's stdout so late bytes can't touch state (M2).
  try {
    proc?.stdout?.removeAllListeners("data");
    proc?.stderr?.removeAllListeners("data");
  } catch {
    /* ignore */
  }
  killPidTree(pid);
}

/** Kill a process tree by pid: Windows reaps descendants via taskkill /T; POSIX SIGTERMs the launcher (it tears down its own group). */
/** True if something is listening on 127.0.0.1:port (a successful connect). */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (inUse: boolean): void => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(inUse);
    };
    const sock = createConnection({ port, host: "127.0.0.1" });
    sock.setTimeout(800);
    sock.on("connect", () => finish(true));
    sock.on("timeout", () => finish(false));
    sock.on("error", () => finish(false));
  });
}

/** After a stop(), wait (up to ~8s) for the relay+runner ports to free before restarting (L1). */
async function waitForPortsFree(): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!(await portInUse(4700)) && !(await portInUse(4600))) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

function killPidTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* best-effort */
  }
}

/* -------------------------------------------------------------------------- */
/*  Orphan reaping (crash safety)                                              */
/* -------------------------------------------------------------------------- */

function writePid(pid: number): void {
  if (!pidFile) return;
  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, String(pid), "utf8");
  } catch {
    /* best-effort */
  }
}

function clearPid(): void {
  if (!pidFile) return;
  try {
    fs.rmSync(pidFile, { force: true });
  } catch {
    /* ignore */
  }
}

/** On activate: if a previous session left a launcher running (host crash / force-kill), stop it. */
function reapStaleOrphan(): void {
  if (!pidFile) return;
  let pid: number | undefined;
  try {
    pid = Number(fs.readFileSync(pidFile, "utf8").trim()) || undefined;
  } catch {
    return; // no pidfile → nothing to reap
  }
  if (pid !== undefined && isOurLauncher(pid)) {
    output.appendLine(`⚠ found an orphaned backend from a previous session (pid ${pid}) — stopping it.`);
    killPidTree(pid);
  }
  clearPid();
}

/** Verify a pid really is one of our launchers before killing it (guards against PID reuse). */
function isOurLauncher(pid: number): boolean {
  try {
    if (process.platform === "win32") {
      const r = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        { encoding: "utf8", timeout: 6000 },
      );
      return (r.stdout ?? "").includes("personal-beta");
    }
    const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 6000 });
    return (r.stdout ?? "").includes("personal-beta");
  } catch {
    return false;
  }
}

function onStatusClick(): void {
  if (child) {
    void showPanel();
    return;
  }
  void vscode.window
    .showQuickPick(
      [
        { label: "$(broadcast) Start (Cloudflare — from anywhere)", mode: "cloudflare" as Mode },
        { label: "$(radio-tower) Start (LAN — same Wi-Fi)", mode: "lan" as Mode },
      ],
      { placeHolder: "Start Remote Application Control" },
    )
    .then((pick) => {
      if (pick) void start(pick.mode);
    });
}

/* -------------------------------------------------------------------------- */
/*  Status bar                                                                 */
/* -------------------------------------------------------------------------- */

function updateStatusBar(): void {
  if (child && state?.url) {
    statusItem.text = "$(broadcast) RAC: Live";
    statusItem.tooltip = `Remote App Control live at ${state.url} — click for Connect info`;
    statusItem.backgroundColor = undefined;
  } else if (child) {
    statusItem.text = "$(sync~spin) RAC: Starting…";
    statusItem.tooltip = "Remote App Control is starting…";
    statusItem.backgroundColor = undefined;
  } else {
    statusItem.text = "$(circle-slash) RAC: Off";
    statusItem.tooltip = "Remote App Control is off — click to start";
    statusItem.backgroundColor = undefined;
  }
}

/* -------------------------------------------------------------------------- */
/*  Connect panel (webview)                                                     */
/* -------------------------------------------------------------------------- */

async function showPanel(): Promise<void> {
  if (!panel) {
    panel = vscode.window.createWebviewPanel(
      "remoteAppControl",
      "Remote App Control — Connect",
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.onDidDispose(() => {
      panel = undefined;
    });
    panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg?.type === "copyUrl" && state?.url) {
        void vscode.env.clipboard.writeText(state.url);
        void vscode.window.showInformationMessage("Relay URL copied.");
      } else if (msg?.type === "copyToken" && state?.token) {
        void vscode.env.clipboard.writeText(state.token);
        void vscode.window.showInformationMessage("Admin token copied.");
      } else if (msg?.type === "stop") {
        stop();
      } else if (msg?.type === "startCloudflare") {
        void start("cloudflare");
      } else if (msg?.type === "startLan") {
        void start("lan");
      } else if (msg?.type === "signInGoogle") {
        void signInGoogle();
      } else if (msg?.type === "logOutGoogle") {
        void logOutGoogle();
      } else if (msg?.type === "newPairingCode") {
        void fetchPairingCode(true);
      }
    });
  }
  panel.reveal(vscode.ViewColumn.Active);
  await refreshPanel();
}

async function refreshPanel(): Promise<void> {
  if (!panel) return;
  let qr = "";
  if (state?.url) {
    // Encode a PAIRING payload the mobile app understands (url + token), so a scan
    // fills BOTH fields — no typing. Falls back to the bare URL if the token is unknown.
    const payload = state.token
      ? JSON.stringify({ rac: 1, url: state.url, token: state.token })
      : state.url;
    try {
      qr = await QRCode.toDataURL(payload, { margin: 1, width: 220 });
    } catch {
      qr = "";
    }
  }
  panel.webview.html = renderHtml(state, qr);
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}

/**
 * The Google-account block for the live panel — reflects the TRUE state parsed from the
 * launcher (accountState/published), not merely "a refresh token is stored", so it never
 * claims the phone can find the machine when it actually can't (review finding #1).
 */
function renderAccount(mode: Mode): string {
  const signInBtn = `<div class="row"><button class="primary" id="signInGoogle">Sign in with Google</button></div>`;
  const logOutBtn = `<div class="row"><button id="logOutGoogle">Log out / switch account</button></div>`;

  // LAN mode doesn't use the finder/Google discovery path — connect with the QR/token below.
  if (mode === "lan") {
    return `<p class="dim">On the same Wi-Fi: scan the QR (or paste the URL + token) below. Google sign-in / auto-discovery works in <b>Cloudflare</b> mode.</p>`;
  }

  if (!signedInEmail) {
    return (
      signInBtn +
      `<p class="dim">Sign in once — this machine is then remembered under your Google account, so your phone (same account) finds it automatically and you never re-log-in on Start/Stop. Optional: the URL + token below also work.</p>`
    );
  }

  // Signed in (a refresh token is stored) — qualify by the ACTUAL connection state.
  if (accountState === "fallback") {
    return (
      `<p class="warn">⚠ Your saved Google login has lapsed — this machine is <b>not</b> under your account right now, so your phone won't find it via Sign in with Google. Sign in again to reconnect.</p>` +
      signInBtn +
      logOutBtn
    );
  }
  if (accountState === "connected") {
    const finderNote = published
      ? `Your phone (same account) finds it automatically — just Sign in with Google.`
      : `⚠ Couldn't publish this machine's address — on the phone use the URL + token below until the next start.`;
    return (
      `<p class="account">✓ Signed in as <b>${esc(signedInEmail)}</b> — remembered on this machine (Start/Stop won't ask again).</p>
       <p class="dim">${finderNote}</p>` + logOutBtn
    );
  }
  // Still reconnecting (markers not seen yet).
  return (
    `<p class="dim">Signing in with your saved Google login (<b>${esc(signedInEmail)}</b>)…</p>` + logOutBtn
  );
}

function renderHtml(s: LiveState | undefined, qrDataUrl: string): string {
  const nonce = crypto.randomBytes(16).toString("base64");
  const csp =
    `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;

  const running = Boolean(child);
  const live = Boolean(s?.url);

  let body: string;
  if (!running) {
    body = `
      <p class="dim">The backend is off. Start it to get a Connect URL for your phone.</p>
      <div class="row">
        <button class="primary" id="startCf">Start — Cloudflare (from anywhere)</button>
        <button id="startLan">Start — LAN (same Wi-Fi)</button>
      </div>`;
  } else if (!live) {
    body = `<p class="dim">Starting the relay + runner + tunnel… the Connect URL will appear here in a few seconds.</p>`;
  } else {
    const url = esc(s!.url!);
    const token = s!.token ? esc(s!.token) : "";
    const modeLabel = s!.mode === "cloudflare" ? "Cloudflare tunnel (from anywhere)" : "LAN (same Wi-Fi)";
    const account = renderAccount(s!.mode);
    const pairing = pairingCode
      ? `<div class="pairing">
           <div class="plabel">📱 2-step code — enter this on your phone after Sign in with Google</div>
           <div class="pcode">${esc(pairingCode)}</div>
           <div class="dim">New code in <span id="pcCountdown" class="pcountdown">…</span> · changes after each connect · <a href="#" id="newCode">New code now</a></div>
         </div>`
      : "";
    body = `
      <p class="mode">● Live · ${esc(modeLabel)}</p>

      ${account}

      ${pairing}

      <label>Relay base URL</label>
      <div class="field"><code id="url">${url}</code><button data-copy="copyUrl">Copy</button></div>

      <label>Admin token</label>
      <div class="field"><code id="token">${token || "(see scripts/.personal-beta.json)"}</code>${
        token ? `<button data-copy="copyToken">Copy</button>` : ""
      }</div>

      ${qrDataUrl ? `<div class="qr"><img alt="Pairing QR" src="${qrDataUrl}"/><div class="dim">In the phone app tap <b>Scan pairing QR</b> and point at this — it fills the URL + token for you</div></div>` : ""}

      <div class="steps">
        <h3>Connect your phone</h3>
        <ol>
          <li>Open the <b>Remote Application Control</b> app (or Expo Go).</li>
          <li>On the <b>Connect</b> screen, paste the <b>Relay base URL</b> and <b>Admin token</b> above.</li>
          <li>Tap <b>Connect</b>. Build from your phone. 🎉</li>
        </ol>
        ${
          s!.mode === "cloudflare"
            ? `<p class="dim">This URL changes each time you restart — re-paste it after a restart.</p>`
            : `<p class="dim">Your phone must be on the same Wi-Fi as this computer.</p>`
        }
      </div>

      <div class="row"><button class="danger" id="stop">Stop</button></div>`;
  }

  return `<!DOCTYPE html><html><head>
    <meta charset="utf-8"/>
    <meta http-equiv="Content-Security-Policy" content="${csp}"/>
    <style>
      body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 18px 22px; }
      h2 { margin: 0 0 4px; }
      .sub { color: var(--vscode-descriptionForeground); margin: 0 0 18px; }
      .dim { color: var(--vscode-descriptionForeground); }
      .mode { color: #3fb950; font-weight: 600; margin: 0 0 16px; }
      .account { color: #3fb950; margin: 0 0 12px; }
      .warn { color: #d29922; margin: 0 0 12px; }
      label { display:block; font-size: 12px; color: var(--vscode-descriptionForeground); margin: 14px 0 4px; }
      .field { display:flex; align-items:center; gap:8px; background: var(--vscode-textBlockQuote-background); border:1px solid var(--vscode-panel-border); border-radius:6px; padding:8px 10px; }
      .field code { flex:1; word-break: break-all; font-size: 13px; }
      button { background: var(--vscode-button-secondaryBackground, #333); color: var(--vscode-button-secondaryForeground, #fff); border:none; border-radius:6px; padding:6px 12px; cursor:pointer; }
      button.primary, button.danger { color: var(--vscode-button-foreground); }
      button.primary { background: var(--vscode-button-background); }
      button.danger { background: #a1260d; }
      .row { display:flex; gap:10px; margin-top:18px; }
      .qr { margin:18px 0; text-align:center; }
      .qr img { background:#fff; padding:8px; border-radius:8px; }
      .pairing { margin:14px 0; padding:14px 16px; border:1px solid var(--vscode-panel-border); border-radius:10px; background: var(--vscode-textBlockQuote-background); text-align:center; }
      .plabel { font-size:12px; color: var(--vscode-descriptionForeground); margin-bottom:8px; }
      .pcode { font-family: var(--vscode-editor-font-family, monospace); font-size:34px; font-weight:700; letter-spacing:8px; color: var(--vscode-foreground); }
      .pcountdown { font-variant-numeric: tabular-nums; font-weight:600; color: var(--vscode-foreground); }
      .pairing a { color: var(--vscode-textLink-foreground); }
      .steps { margin-top:8px; }
      .steps ol { padding-left: 20px; line-height: 1.7; }
      code { font-family: var(--vscode-editor-font-family, monospace); }
    </style>
  </head><body>
    <h2>Remote Application Control</h2>
    <p class="sub">Drive your coding agents from your phone.</p>
    ${body}
    <script nonce="${nonce}">
      const vscode = acquireVsCodeApi();
      for (const b of document.querySelectorAll('button[data-copy]')) {
        b.addEventListener('click', () => vscode.postMessage({ type: b.getAttribute('data-copy') }));
      }
      const bind = (id, type) => { const el = document.getElementById(id); if (el) el.addEventListener('click', () => vscode.postMessage({ type })); };
      bind('stop','stop'); bind('startCf','startCloudflare'); bind('startLan','startLan'); bind('signInGoogle','signInGoogle'); bind('logOutGoogle','logOutGoogle');
      const nc = document.getElementById('newCode'); if (nc) nc.addEventListener('click', (e) => { e.preventDefault(); vscode.postMessage({ type: 'newPairingCode' }); });
      const pcEl = document.getElementById('pcCountdown'); const PC_EXP = ${Number(pairingExpiresAt) || 0};
      if (pcEl && PC_EXP > 0) {
        const tick = () => {
          const ms = PC_EXP - Date.now();
          if (ms <= 0) { pcEl.textContent = 'a few seconds'; return; }
          const s = Math.ceil(ms / 1000); pcEl.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
        };
        tick(); setInterval(tick, 1000);
      }
    </script>
  </body></html>`;
}
