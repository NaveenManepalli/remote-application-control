// Setup Engine — post-scaffold validator.
//
// `validate(outDir, ctx)` is the final quality gate run AFTER a project is
// written. It is intentionally structural: it checks the SHAPE of the scaffold
// against the Project Setup Playbook (§1), not the prose of any single document.
//
// It runs five checks, tagged so the CLI can decide how loudly to react:
//   (a) NO stray `%%TOKEN%%` residue survived onto disk (TOKENS.md §1).       [error]
//   (b) Tree completeness vs Playbook §1 — every load-bearing artifact exists. [error]
//   (c) One CI job + one per-layer log + one source dir per LAYERS element.    [error]
//   (d) `docker compose -f <outDir>/docker-compose.yml config` exits 0.        [warning]
//       (skips gracefully when docker is unavailable)
//   (e) Headless-render dashboard.html with jsdom → zero JS errors,            [warning]
//       DATA.overall === 0.
//
// Only (a)/(b)/(c) are hard errors (they flip `ok` to false and make the CLI
// exit non-zero). (d)/(e) surface as warnings. It reads files but never mutates
// them, and never throws for ordinary validation failures — only genuinely
// unexpected I/O errors propagate.

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

import { findStrayTokens } from "./render.js";
import type { Context } from "./types.js";

const require = createRequire(import.meta.url);

/** Which of the five checks (a–e) an issue belongs to — for structured output. */
export type CheckId = "a" | "b" | "c" | "d" | "e";

/** One validation problem, classified so the CLI can exit non-zero on errors. */
export interface ValidationIssue {
  level: "error" | "warning";
  /** Which lettered check raised it (a/b/c are hard errors; d/e are warnings). */
  check: CheckId;
  message: string;
}

/** The structured outcome of `validate` — `ok` is false iff there is an error. */
export interface ValidationReport {
  /** False iff at least one error-level issue (only a/b/c produce errors). */
  ok: boolean;
  issues: ValidationIssue[];
  /** Count of files scanned for token residue (check a). */
  filesChecked: number;
  /** Whether the docker-compose config check (d) actually ran (vs skipped). */
  dockerChecked: boolean;
  /** Whether the jsdom dashboard render check (e) actually ran (vs skipped). */
  dashboardChecked: boolean;
}

// ---------------------------------------------------------------------------
// Public entry
// ---------------------------------------------------------------------------

/**
 * Validate the freshly-scaffolded project at `outDir` against `ctx`. Returns a
 * structured report; the caller decides how loudly to surface it.
 */
export function validate(outDir: string, ctx: Context): ValidationReport {
  const root = path.resolve(outDir);
  const issues: ValidationIssue[] = [];

  const filesChecked = checkStrayTokens(root, issues); // (a)
  checkTreeCompleteness(root, ctx, issues); // (b)
  checkPerLayer(root, ctx, issues); // (c)
  const dockerChecked = checkComposeConfig(root, issues); // (d)
  const dashboardChecked = checkDashboardRender(root, issues); // (e)

  return {
    ok: !issues.some((i) => i.level === "error"),
    issues,
    filesChecked,
    dockerChecked,
    dashboardChecked,
  };
}

// ---------------------------------------------------------------------------
// (a) No stray %%TOKEN%% residue anywhere under outDir
// ---------------------------------------------------------------------------

function checkStrayTokens(root: string, issues: ValidationIssue[]): number {
  let filesChecked = 0;
  for (const abs of walkFiles(root)) {
    let text: string;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue; // unreadable (e.g. a race); nothing to scan
    }
    filesChecked++;
    const strays = findStrayTokens(text);
    if (strays.length > 0) {
      issues.push({
        level: "error",
        check: "a",
        message: `unresolved tokens in ${rel(root, abs)}: ${strays.join(", ")}`,
      });
    }
  }
  return filesChecked;
}

// ---------------------------------------------------------------------------
// (b) Tree completeness vs Playbook §1
// ---------------------------------------------------------------------------

function checkTreeCompleteness(root: string, ctx: Context, issues: ValidationIssue[]): void {
  const testing = ctx.TESTING_DIR;

  // Load-bearing files that every scaffold must carry.
  const requiredFiles = [
    "CLAUDE.md",
    "README.md",
    "PROJECT-STRUCTURE.md",
    ".env.example",
    ".gitignore",
    "docker-compose.yml",
    "dashboard.html",
    `docs/${ctx.PROJECT_NAME_PASCAL}-Technical-Documentation.md`,
    "developer-docs/DEVELOPMENT-LOG.md",
    "developer-docs/HIGH-LEVEL-DESIGN.md",
    "developer-docs/LOW-LEVEL-DESIGN.md",
    "developer-docs/INFRA-MANAGEMENT.md",
    "developer-docs/DESIGN-SYSTEM.md",
    "developer-docs/database/schema.sql",
    "developer-docs/database/DB-CHANGELOG.md",
    "security/SECURITY-FINDINGS.md",
    "scripts/dev.ps1",
    "scripts/dev.sh",
    "scripts/stop-dev.ps1",
    "scripts/stop-dev.sh",
    "deploy/DEPLOYMENT.md",
    "deploy/GO-LIVE-RUNBOOK.md",
    ".github/workflows/ci.yml",
    `${testing}/package.json`,
    `${testing}/testing-docs/README.md`,
    `${testing}/testing-docs/TEST-REPORT-TEMPLATE.md`,
  ];
  for (const relPath of requiredFiles) {
    if (!isFile(path.join(root, ...relPath.split("/")))) {
      issues.push({ level: "error", check: "b", message: `missing required file: ${relPath}` });
    }
  }

  // Load-bearing directories (must exist AND be non-empty).
  const requiredDirs = [
    "docs",
    "developer-docs",
    "developer-docs/logs",
    "developer-docs/database",
    "security",
    "scripts",
    "deploy",
    ".github/workflows",
    testing,
    `${testing}/testing-docs`,
  ];
  for (const relPath of requiredDirs) {
    const abs = path.join(root, ...relPath.split("/"));
    if (!isDir(abs)) {
      issues.push({ level: "error", check: "b", message: `missing required directory: ${relPath}/` });
    } else if (isEmptyDir(abs)) {
      issues.push({ level: "error", check: "b", message: `required directory is empty: ${relPath}/` });
    }
  }

  // One Dockerfile per layer under deploy/ (deploy/Dockerfile.<id>).
  for (const layer of ctx.LAYERS) {
    const dockerfile = `deploy/Dockerfile.${layer.id}`;
    if (!isFile(path.join(root, ...dockerfile.split("/")))) {
      issues.push({ level: "error", check: "b", message: `missing per-layer Dockerfile: ${dockerfile}` });
    }
  }
}

// ---------------------------------------------------------------------------
// (c) One CI job + one per-layer log + one source dir per LAYERS element
// ---------------------------------------------------------------------------

function checkPerLayer(root: string, ctx: Context, issues: ValidationIssue[]): void {
  // Per-layer function log + source directory.
  for (const layer of ctx.LAYERS) {
    const log = `developer-docs/logs/${layer.logSlug}-log.md`;
    if (!isFile(path.join(root, ...log.split("/")))) {
      issues.push({ level: "error", check: "c", message: `missing per-layer log: ${log}` });
    }
    const dir = path.join(root, ...layer.dir.split("/"));
    if (!isDir(dir)) {
      issues.push({ level: "error", check: "c", message: `missing per-layer source dir: ${layer.dir}/` });
    }
  }

  // CI jobs: one `build-<layer.id>` job per layer, each with the layer's dir as
  // its working-directory. Also assert the job count matches LAYERS exactly.
  const ciPath = path.join(root, ".github", "workflows", "ci.yml");
  const ci = readFileMaybe(ciPath);
  if (ci === null) {
    // The missing-file error is already raised by (b); skip job analysis.
    return;
  }

  const buildJobs = [...ci.matchAll(/^ {2}(build-[A-Za-z0-9._-]+):/gm)].map((m) => m[1]);
  if (buildJobs.length !== ctx.LAYERS.length) {
    issues.push({
      level: "error",
      check: "c",
      message: `ci.yml has ${buildJobs.length} per-layer build job(s) but there are ${ctx.LAYERS.length} layer(s).`,
    });
  }

  for (const layer of ctx.LAYERS) {
    const jobName = `build-${layer.id}`;
    if (!buildJobs.includes(jobName)) {
      issues.push({ level: "error", check: "c", message: `ci.yml is missing the ${jobName} job for layer "${layer.id}".` });
      continue;
    }
    const wd = ciWorkingDirectory(ci, jobName);
    if (wd === null) {
      issues.push({ level: "error", check: "c", message: `ci.yml job ${jobName} has no working-directory.` });
    } else if (wd !== layer.dir) {
      issues.push({
        level: "error",
        check: "c",
        message: `ci.yml job ${jobName} working-directory is "${wd}" but layer "${layer.id}" lives in "${layer.dir}".`,
      });
    }
  }
}

/**
 * Extract the `working-directory:` value declared inside the `<jobName>:` job
 * block of a CI workflow. Returns null if the job or the setting is absent. The
 * job block runs from its 2-space-indented `<jobName>:` header to the next
 * 2-space-indented sibling key (or EOF).
 */
function ciWorkingDirectory(ci: string, jobName: string): string | null {
  const lines = ci.split(/\r?\n/);
  const header = new RegExp(`^ {2}${escapeRe(jobName)}:\\s*$`);
  const sibling = /^ {2}\S/;
  let inJob = false;
  for (const line of lines) {
    if (!inJob) {
      if (header.test(line)) inJob = true;
      continue;
    }
    if (sibling.test(line)) break; // reached the next job
    const m = /^\s*working-directory:\s*(.+?)\s*$/.exec(line);
    if (m) return stripQuotes(m[1]);
  }
  return null;
}

// ---------------------------------------------------------------------------
// (d) `docker compose config` validates the emitted compose file
// ---------------------------------------------------------------------------

function checkComposeConfig(root: string, issues: ValidationIssue[]): boolean {
  const composePath = path.join(root, "docker-compose.yml");
  if (!isFile(composePath)) return false; // (b) already flagged its absence

  const res = runDockerComposeConfig(composePath);
  if (res.unavailable) {
    issues.push({
      level: "warning",
      check: "d",
      message: "docker unavailable — skipped `docker compose config` validation.",
    });
    return false;
  }
  if (res.status !== 0) {
    issues.push({
      level: "warning",
      check: "d",
      message: `docker compose config failed (exit ${res.status}): ${res.stderr || "no stderr"}`,
    });
  }
  return true;
}

interface ComposeResult {
  unavailable: boolean;
  status: number | null;
  stderr: string;
}

/** Run `docker compose -f <file> config`, retrying via a shell on win32 ENOENT. */
function runDockerComposeConfig(composePath: string): ComposeResult {
  const args = ["compose", "-f", composePath, "config"];
  let r = spawnSync("docker", args, { encoding: "utf8", stdio: "pipe" });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT" && process.platform === "win32") {
    // Windows sometimes needs PATHEXT resolution via a shell.
    r = spawnSync("docker", args, { encoding: "utf8", stdio: "pipe", shell: true });
  }
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { unavailable: true, status: null, stderr: "" };
    return { unavailable: true, status: null, stderr: r.error.message };
  }
  return { unavailable: false, status: r.status, stderr: (r.stderr ?? "").toString().trim().split("\n")[0] ?? "" };
}

// ---------------------------------------------------------------------------
// (e) Headless dashboard render: zero JS errors + DATA.overall === 0
// ---------------------------------------------------------------------------

function checkDashboardRender(root: string, issues: ValidationIssue[]): boolean {
  const dashPath = path.join(root, "dashboard.html");
  const html = readFileMaybe(dashPath);
  if (html === null) return false; // (b) already flagged its absence

  // jsdom is a devDependency; load it lazily so a missing install degrades to a
  // warning instead of crashing the whole CLI at import time.
  let JSDOM: typeof import("jsdom").JSDOM;
  let VirtualConsole: typeof import("jsdom").VirtualConsole;
  try {
    const mod = require("jsdom") as typeof import("jsdom");
    JSDOM = mod.JSDOM;
    VirtualConsole = mod.VirtualConsole;
  } catch {
    issues.push({
      level: "warning",
      check: "e",
      message: "jsdom unavailable — skipped headless dashboard render check.",
    });
    return false;
  }

  const jsErrors: string[] = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (err: Error) => jsErrors.push(err.message));

  let overall: unknown;
  try {
    const dom = new JSDOM(html, { runScripts: "dangerously", virtualConsole: vc });
    // Top-level `const DATA` is a global lexical binding, not a window property;
    // an indirect eval in the page realm reads it back.
    overall = dom.window.eval("typeof DATA !== 'undefined' ? DATA.overall : undefined");
    dom.window.close();
  } catch (err) {
    jsErrors.push((err as Error).message);
  }

  if (jsErrors.length > 0) {
    issues.push({
      level: "warning",
      check: "e",
      message: `dashboard.html threw ${jsErrors.length} JS error(s) on render: ${jsErrors.join(" | ")}`,
    });
  }
  if (overall !== 0) {
    issues.push({
      level: "warning",
      check: "e",
      message: `dashboard DATA.overall is ${JSON.stringify(overall)} (expected 0 at scaffold time).`,
    });
  }
  return true;
}

// ---------------------------------------------------------------------------
// Small filesystem + string helpers
// ---------------------------------------------------------------------------

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isEmptyDir(p: string): boolean {
  try {
    return readdirSync(p).length === 0;
  } catch {
    return true;
  }
}

function readFileMaybe(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** Recursively yield every file path under `dir` (skips a top-level .git dir). */
function* walkFiles(dir: string): Generator<string> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkFiles(abs);
    else if (entry.isFile()) yield abs;
  }
}

function rel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
