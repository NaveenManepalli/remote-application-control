/**
 * app-server.ts — the DEV-SERVER MANAGER for the Agent Runner.
 *
 * When Claude builds an app it typically leaves a dev server running (e.g.
 * `npm run dev` on http://localhost:3000). This module lets the phone START and
 * STOP that server directly — one managed process PER PROJECT — without asking
 * Claude and without the operator being at the machine:
 *
 *   start(project) → spawn the dev command (remembered per project) in the
 *                    project cwd as a detached process group; sniff its output
 *                    for the bound port; return status.
 *   stop(project)  → kill the whole process TREE (dev servers spawn children).
 *   status(project)→ { running, command?, port?, pid?, startedAt? }.
 *
 * The LAST-USED start command is remembered per project (persisted to
 * `<dataDir>/app-servers.json`) so a later "start" needs no argument. Defaults to
 * `npm run dev`. This is a convenience manager for a TRUSTED operator's own dev
 * servers — it runs whatever command is stored, so the relay must gate WHO can
 * reach it (it does: authenticated, team-scoped).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Public status of a project's managed dev server. */
export interface AppServerStatus {
  /** Whether a server for this project is currently running. */
  running: boolean;
  /** The command that (re)start uses — the remembered one, or the default. */
  command: string;
  /** The primary (lowest) port a server bound to. */
  port?: number;
  /** All ports the project's servers are listening on (an app may have several). */
  ports?: number[];
  /** OS process id of a running server (absent when stopped). */
  pid?: number;
  /** ISO time the current process started (absent when stopped). */
  startedAt?: string;
  /** The last few lines of the server's output (start feedback / errors). */
  logTail?: string[];
  /**
   * `true` when `running` was detected by scanning for listeners under the
   * project path rather than from a process this manager started (e.g. a server
   * Claude launched during the build, or one that survived a runner restart).
   */
  untracked?: boolean;
}

/** Shown as the "command" when a project has no explicit command set. */
const DEFAULT_COMMAND = "npm run dev";
/**
 * How long start() polls for a listener before returning. Kept SHORT: a cold
 * dev server (e.g. Next.js) can take 30 s+ to bind, far longer than the relay/
 * bridge request timeouts — so start() returns promptly (running via the live
 * launcher children even before a port binds) and the card fills in the ports on
 * its next refresh, rather than the whole request timing out.
 */
const START_WAIT_MS = 4_000;
/** Sub-folders never treated as an app to auto-start. */
const SKIP_DIRS = new Set([
  "node_modules", ".git", "testing", "tests", "test", "e2e", "docs",
  "deploy", "scripts", "dist", "build", ".next", "coverage",
]);
/**
 * Patterns that reveal the bound port in typical dev-server banners. Ordered
 * most-reliable-first and deliberately CONSERVATIVE: a `host:port` (a URL or a
 * localhost/0.0.0.0 authority) or an explicitly `port`-labelled number only — no
 * bare "…listening… <number>" match, which would mistake a duration
 * ("listening, took 1200ms") for a port.
 */
const PORT_PATTERNS: readonly RegExp[] = [
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i,
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b/i,
  /\bport\s*[:=]?\s*(\d{2,5})\b/i,
];

interface Managed {
  /** The launcher child(ren) — one per dev script started (monorepo → several). */
  children: ChildProcess[];
  command: string;
  startedAt: string;
}

/** The on-disk shape of the remembered-commands file. */
interface CommandsFile {
  version: 1;
  commands: Record<string, string>;
}

/** A resolved thing to run: a shell command in a directory. */
interface RunSpec {
  dir: string;
  cmd: string;
  label: string;
}

export class AppServerManager {
  /** Live launcher processes, keyed by projectId. */
  private readonly running = new Map<string, Managed>();
  /** Last-used explicit start command per project (persisted). */
  private readonly commands: Map<string, string>;
  private readonly file: string;

  constructor(private readonly dataDir: string) {
    this.file = join(dataDir, "app-servers.json");
    this.commands = this.load();
  }

  /**
   * Status for a project. DETECTION is authoritative: if any TCP listener runs
   * under `projectPath` the app is running (with all its ports) — this catches
   * servers this manager started, ones Claude launched during the build, and ones
   * that outlived a runner restart, and reports EVERY port (web + api). If nothing
   * is listening yet but our launcher children are still alive, it reports the
   * brief "starting" window as running.
   */
  async status(
    projectId: string,
    projectPath?: string,
  ): Promise<AppServerStatus> {
    const command = this.commands.get(projectId) ?? DEFAULT_COMMAND;
    const m = this.running.get(projectId);

    if (projectPath !== undefined) {
      const procs = await findProjectServers(projectPath);
      if (procs.length > 0) {
        const ports = [...new Set(procs.flatMap((p) => p.ports))].sort((a, b) => a - b);
        return {
          running: true,
          command: m?.command ?? command,
          ...(ports.length > 0 ? { port: ports[0], ports } : {}),
          pid: procs[0]!.pid,
          ...(m !== undefined ? { startedAt: m.startedAt } : { untracked: true }),
        };
      }
    }

    // No listener yet — but our launcher is still alive → it's booting.
    if (m !== undefined && m.children.some((c) => c.exitCode === null && !c.killed)) {
      return { running: true, command: m.command, startedAt: m.startedAt };
    }
    if (m !== undefined) this.running.delete(projectId); // all launchers exited
    return { running: false, command };
  }

  /**
   * Start the project's dev server(s). Idempotent (returns the current status if
   * already running). With no explicit `command`, AUTO-DETECTS what to run: a
   * `dev`/`start` script in the project root, else the `dev` script in each
   * immediate sub-app (so a monorepo like `web` + `api` starts BOTH). Spawns each
   * detached and polls for a listener before returning.
   *
   * @throws if nothing runnable is found (no dev/start script anywhere).
   */
  async start(
    projectId: string,
    cwd: string,
    command?: string,
  ): Promise<AppServerStatus> {
    const existing = await this.status(projectId, cwd);
    if (existing.running) return existing;

    const explicit = command?.trim();
    let runs: RunSpec[];
    if (explicit && explicit.length > 0) {
      runs = [{ dir: cwd, cmd: explicit, label: "custom" }];
    } else {
      runs = resolveRuns(cwd);
      // No dev/start script anywhere — fall back to serving static files if the
      // project is just an HTML/JS site or game (an index.html somewhere).
      if (runs.length === 0) {
        const staticRun = resolveStaticRun(cwd);
        if (staticRun !== undefined) runs = [staticRun];
      }
    }

    if (runs.length === 0) {
      throw new Error(
        "Couldn't find a way to run this project: no 'dev'/'start' script in the " +
          "root or any sub-folder, and no index.html to serve as a static site. " +
          "Run it from chat, or add a dev script.",
      );
    }

    const children = runs.map((r) =>
      spawn(r.cmd, {
        cwd: r.dir,
        shell: true,
        detached: process.platform !== "win32",
        env: process.env,
        stdio: "ignore",
        windowsHide: true,
      }),
    );
    // Don't let a launcher error crash us; status/detection reflect reality.
    for (const c of children) c.on("error", () => undefined);

    this.running.set(projectId, {
      children,
      command: explicit ?? runs.map((r) => r.label).join(" + "),
      startedAt: new Date().toISOString(),
    });
    if (explicit && explicit.length > 0) this.remember(projectId, explicit);

    // Poll until a server is listening under the project (dev servers take a
    // few seconds), then return the detected status.
    await this.waitForServers(cwd, START_WAIT_MS);
    return this.status(projectId, cwd);
  }

  /**
   * Stop the project's dev server(s): kill our launcher children AND — when
   * `projectPath` is given — every listener under the project dir (so an app with
   * web + api, or a Claude-started / post-restart server, stops completely).
   * No-op-safe if nothing is running.
   */
  async stop(
    projectId: string,
    projectPath?: string,
  ): Promise<AppServerStatus> {
    const m = this.running.get(projectId);
    if (m !== undefined) {
      await Promise.allSettled(m.children.map((c) => killTree(c)));
      this.running.delete(projectId);
    }
    if (projectPath !== undefined) {
      const procs = await findProjectServers(projectPath);
      await Promise.allSettled(procs.map((p) => killPid(p.pid)));
    }
    return {
      running: false,
      command: this.commands.get(projectId) ?? DEFAULT_COMMAND,
    };
  }

  /** Kill every launcher we started (runner shutdown). */
  async stopAll(): Promise<void> {
    const kills = [...this.running.values()].flatMap((m) =>
      m.children.map((c) => killTree(c)),
    );
    this.running.clear();
    await Promise.allSettled(kills);
  }

  /* ---- internals -------------------------------------------------------- */

  /** Poll `findProjectServers` until a listener appears or `ms` elapses. */
  private waitForServers(projectPath: string, ms: number): Promise<void> {
    return new Promise((done) => {
      const started = Date.now();
      const tick = (): void => {
        void findProjectServers(projectPath).then((procs) => {
          if (procs.length > 0 || Date.now() - started >= ms) {
            done();
          } else {
            const t = setTimeout(tick, 500);
            if (typeof t.unref === "function") t.unref();
          }
        });
      };
      tick();
    });
  }

  private remember(projectId: string, command: string): void {
    this.commands.set(projectId, command);
    this.save();
  }

  private load(): Map<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "commands" in parsed &&
        typeof (parsed as CommandsFile).commands === "object"
      ) {
        return new Map(Object.entries((parsed as CommandsFile).commands));
      }
    } catch {
      /* missing / corrupt — start empty */
    }
    return new Map();
  }

  private save(): void {
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const payload: CommandsFile = {
        version: 1,
        commands: Object.fromEntries(this.commands),
      };
      writeFileSync(this.file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch {
      /* best-effort persistence */
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Helpers (exported for tests)                                              */
/* -------------------------------------------------------------------------- */

/**
 * Decide what to run for a project with NO explicit command. A `dev` (or `start`)
 * script in the ROOT wins (single-app). Otherwise every immediate SUB-folder that
 * has a `dev` script is started (a monorepo like `web` + `api` → both). Skips
 * tooling/build folders ({@link SKIP_DIRS}). Returns `npm run <script>` specs.
 */
export function resolveRuns(cwd: string): RunSpec[] {
  const rootScript = devScript(cwd);
  if (rootScript !== undefined) {
    return [{ dir: cwd, cmd: `npm run ${rootScript}`, label: `npm run ${rootScript}` }];
  }
  const runs: RunSpec[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(cwd);
  } catch {
    return runs;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const dir = join(cwd, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    // Only a `dev` script for a sub-app (a bare `start` is often a prod server).
    const pkg = readPkgScripts(dir);
    if (pkg?.dev !== undefined) {
      runs.push({ dir, cmd: "npm run dev", label: `${name}: npm run dev` });
    }
  }
  return runs;
}

/** Absolute path to the bundled static file server (sibling of this module). */
const STATIC_SERVER = fileURLToPath(new URL("./static-server.mjs", import.meta.url));

/**
 * When a project has NO dev script, serve it as a STATIC site if it contains an
 * `index.html` (a plain HTML/JS game or site). Finds the SHALLOWEST `index.html`
 * (BFS, skipping tooling/build folders) and returns a run that serves its folder
 * with the bundled static server. `undefined` when there's no index.html.
 */
export function resolveStaticRun(cwd: string): RunSpec | undefined {
  const dir = findIndexHtmlDir(cwd, 3);
  if (dir === undefined) return undefined;
  const rel = relative(cwd, dir) || ".";
  // Quote both paths for the shell; the serve dir carries the project path in
  // argv, so the running server is still detectable/killable by project path.
  return {
    dir: cwd,
    cmd: `node "${STATIC_SERVER}" "${dir}"`,
    label: `static: ${rel}`,
  };
}

/** BFS for the shallowest folder containing an `index.html` (skips build/tool dirs). */
function findIndexHtmlDir(root: string, maxDepth: number): string | undefined {
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    try {
      if (statSync(join(dir, "index.html")).isFile()) return dir;
    } catch {
      /* no index.html here */
    }
    if (depth >= maxDepth) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
      const sub = join(dir, name);
      try {
        if (statSync(sub).isDirectory()) queue.push({ dir: sub, depth: depth + 1 });
      } catch {
        /* unreadable */
      }
    }
  }
  return undefined;
}

/** The best runnable script name in `dir` (`dev` preferred, else `start`), or undefined. */
function devScript(dir: string): string | undefined {
  const scripts = readPkgScripts(dir);
  if (scripts === undefined) return undefined;
  if (typeof scripts.dev === "string") return "dev";
  if (typeof scripts.start === "string") return "start";
  return undefined;
}

/** Read `package.json` `scripts` from `dir`, or `undefined` (no/invalid file). */
function readPkgScripts(dir: string): Record<string, unknown> | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as unknown;
    if (typeof pkg === "object" && pkg !== null) {
      const scripts = (pkg as { scripts?: unknown }).scripts;
      if (typeof scripts === "object" && scripts !== null) {
        return scripts as Record<string, unknown>;
      }
    }
  } catch {
    /* no package.json / invalid */
  }
  return undefined;
}

/** Extract a port from one line of dev-server output, or `undefined`. */
export function sniffPort(line: string): number | undefined {
  for (const re of PORT_PATTERNS) {
    const m = re.exec(line);
    if (m !== null) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0 && n < 65536) return n;
    }
  }
  return undefined;
}

/** Kill a child process TREE cross-platform (dev servers spawn children). */
function killTree(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const pid = child.pid;
    if (pid === undefined) {
      resolve();
      return;
    }
    const done = (): void => resolve();
    child.once("exit", done);
    // Safety net: resolve even if 'exit' never fires.
    const t = setTimeout(done, 4000);
    if (typeof t.unref === "function") t.unref();

    if (process.platform === "win32") {
      // taskkill terminates the PID and its whole child tree (/T) forcefully (/F).
      const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      tk.on("error", done);
    } else {
      try {
        // Negative pid → the detached process GROUP (children included).
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
  });
}

/** Best-effort human-readable message from an unknown thrown value. */
function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* -------------------------------------------------------------------------- */
/*  Untracked-server detection (a server this manager didn't start)           */
/* -------------------------------------------------------------------------- */

/**
 * TCP listeners running UNDER `projectPath` (pid + ports) — i.e. this project's
 * dev server(s), even ones this manager didn't start (Claude launched them during
 * the build, or they outlived a runner restart). We start from the LISTENING set
 * (so Claude's own headless process, editors, and the runner — none of which is a
 * relevant listener under the project — are excluded) and keep only those whose
 * owning process's command line runs under the project directory. Best-effort +
 * OS-specific; a failure/absent tool yields `[]` (the manager degrades to
 * tracked-only). The RAC infra ports (4600/4700/8081) are always excluded.
 */
export async function findProjectServers(
  projectPath: string,
): Promise<{ pid: number; ports: number[] }[]> {
  const norm = resolve(projectPath);
  try {
    return process.platform === "win32"
      ? await findWindows(norm)
      : await findPosix(norm);
  } catch {
    return [];
  }
}

const INFRA_PORTS = new Set([4600, 4700, 8081]);

async function findWindows(
  path: string,
): Promise<{ pid: number; ports: number[] }[]> {
  // Path is passed via env (never interpolated into the script) to avoid any
  // injection; matched case-insensitively as a substring of the command line.
  // ONE Win32_Process query (a pid→command-line hashtable), joined against the
  // listeners — far faster than a per-pid CIM query, which crawls when the CPU is
  // pegged compiling a dev server.
  const script = [
    "$p=$env:RAC_PROJ_PATH.ToLower()",
    "$infra=@(4600,4700,8081)",
    "$l=Get-NetTCPConnection -State Listen -EA SilentlyContinue | ?{ $infra -notcontains $_.LocalPort }",
    "$byPid=@{}",
    "foreach($c in $l){ $k=[string]$c.OwningProcess; if(-not $byPid.ContainsKey($k)){$byPid[$k]=@()}; $byPid[$k]+=$c.LocalPort }",
    "$cmd=@{}",
    "if($byPid.Count -gt 0){ Get-CimInstance Win32_Process -EA SilentlyContinue | %{ $cmd[[string]$_.ProcessId]=$_.CommandLine } }",
    "$out=foreach($k in $byPid.Keys){ $cl=$cmd[$k]; if($cl -and $cl.ToLower().Contains($p)){ [pscustomobject]@{pid=[int]$k;ports=@($byPid[$k]|Select-Object -Unique)} } }",
    "ConvertTo-Json @($out) -Compress",
  ].join("; ");
  const raw = await runCapture(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { ...process.env, RAC_PROJ_PATH: path },
  );
  return parseProcs(raw);
}

async function findPosix(
  path: string,
): Promise<{ pid: number; ports: number[] }[]> {
  // lsof lists listeners as "…node  1234 user … TCP *:3000 (LISTEN)".
  const raw = await runCapture("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);
  const byPid = new Map<number, Set<number>>();
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\S+\s+(\d+)\s.*:(\d{2,5})\s+\(LISTEN\)/.exec(line);
    if (m === null) continue;
    const pid = Number(m[1]);
    const port = Number(m[2]);
    if (INFRA_PORTS.has(port)) continue;
    (byPid.get(pid) ?? byPid.set(pid, new Set()).get(pid)!).add(port);
  }
  const out: { pid: number; ports: number[] }[] = [];
  const lower = path.toLowerCase();
  for (const [pid, ports] of byPid) {
    const args = await runCapture("ps", ["-o", "command=", "-p", String(pid)]);
    if (args.toLowerCase().includes(lower)) {
      out.push({ pid, ports: [...ports].sort((a, b) => a - b) });
    }
  }
  return out;
}

/** Parse the PowerShell JSON (which emits a bare object for a single result). */
export function parseProcs(raw: string): { pid: number; ports: number[] }[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const out: { pid: number; ports: number[] }[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as { pid?: unknown; ports?: unknown };
    const pid = Number(r.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const ports = Array.isArray(r.ports)
      ? r.ports.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536)
      : [];
    out.push({ pid, ports });
  }
  return out;
}

/** Kill a process TREE by pid (for untracked servers we didn't spawn). */
function killPid(pid: number): Promise<void> {
  return new Promise((res) => {
    if (process.platform === "win32") {
      const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      tk.on("error", () => res());
      tk.on("close", () => res());
    } else {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
      const t = setTimeout(() => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
        res();
      }, 1500);
      if (typeof t.unref === "function") t.unref();
    }
  });
}

/** Run a command and capture stdout; resolves "" on any failure (best-effort). */
function runCapture(
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((res) => {
    let out = "";
    try {
      const c = spawn(cmd, args, {
        env: env ?? process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      c.stdout?.on("data", (b: Buffer) => {
        out += b.toString();
      });
      c.on("error", () => res(""));
      c.on("close", () => res(out));
    } catch {
      res("");
    }
  });
}
