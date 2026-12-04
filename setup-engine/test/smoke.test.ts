// Setup Engine — end-to-end smoke test.
//
// Drives the REAL CLI (`node --import tsx src/index.ts …`) to scaffold a fresh
// "Acme Notes" project into a throwaway temp directory, then asserts the seven
// acceptance criteria (a)–(g) against what actually landed on disk:
//
//   (a) the tree matches the Project Setup Playbook §1;
//   (b) no residual render tokens survived (the stray-token guard finds nothing);
//   (c) git recorded exactly one commit;
//   (d) `.env.example` is present and `.gitignore` ignores `.env` while keeping
//       `!.env.example`;
//   (e) every layer produced a source dir + a per-layer log + a CI job whose
//       working-directory matches that layer's dir;
//   (f) `docker compose config` validates the emitted compose file (skipped when
//       docker is unavailable);
//   (g) headless-rendering dashboard.html throws zero JS errors and DATA.overall
//       is 0.
//
// The temp directory is removed afterwards regardless of outcome.
//
// Run with:  node --import tsx --test test/smoke.test.ts   (or `npm test`).

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { findStrayTokens } from "../src/render.js";

// ---------------------------------------------------------------------------
// Fixture — the exact scenario under test and its known-correct expansion
// ---------------------------------------------------------------------------

const ENGINE_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const PROJECT_NAME = "Acme Notes";
const SLUG = "acme-notes";
const LAYERS_SPEC = "backend:spring-boot:8088,frontend:nextjs:3000,ml:fastapi:8011";

// The deterministic layer roster the spec above resolves to (role → id/slug/dir).
const EXPECTED_LAYERS = [
  { id: "backend", slug: "backend", dir: "api" },
  { id: "frontend", slug: "frontend", dir: "web" },
  { id: "ml", slug: "ml", dir: "ml-service" },
] as const;

const OUT_DIR = path.join(os.tmpdir(), `acme-notes-${process.pid}`);

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("smoke: scaffold Acme Notes end-to-end", () => {
  before(() => {
    // Start from a clean slate — the scaffolder refuses a non-empty target.
    rmSync(OUT_DIR, { recursive: true, force: true });

    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        CLI_ENTRY,
        PROJECT_NAME,
        "--slug",
        SLUG,
        "--layers",
        LAYERS_SPEC,
        "--dir",
        OUT_DIR,
        "--yes",
        "--git",
      ],
      { cwd: ENGINE_ROOT, encoding: "utf8" },
    );

    assert.equal(
      run.status,
      0,
      `CLI exited ${run.status}. \nstdout:\n${run.stdout ?? ""}\nstderr:\n${run.stderr ?? ""}`,
    );
    assert.ok(existsSync(OUT_DIR), "scaffold did not create the output directory");
  });

  after(() => {
    rmSync(OUT_DIR, { recursive: true, force: true });
  });

  // (a) --------------------------------------------------------------------
  it("(a) produces the standard Playbook §1 tree", () => {
    const files = [
      "CLAUDE.md",
      "README.md",
      "PROJECT-STRUCTURE.md",
      ".env.example",
      ".gitignore",
      "docker-compose.yml",
      "dashboard.html",
      "docs/AcmeNotes-Technical-Documentation.md",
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
      "testing/package.json",
      "testing/testing-docs/README.md",
      "testing/testing-docs/TEST-REPORT-TEMPLATE.md",
    ];
    for (const rel of files) {
      assert.ok(isFile(path.join(OUT_DIR, ...rel.split("/"))), `missing file: ${rel}`);
    }

    const dirs = [
      "docs",
      "developer-docs",
      "developer-docs/logs",
      "developer-docs/database",
      "security",
      "scripts",
      "deploy",
      ".github/workflows",
      "testing",
      "testing/testing-docs",
    ];
    for (const rel of dirs) {
      const abs = path.join(OUT_DIR, ...rel.split("/"));
      assert.ok(isDir(abs), `missing directory: ${rel}/`);
      assert.ok(readdirSync(abs).length > 0, `directory is empty: ${rel}/`);
    }

    // One Dockerfile per layer under deploy/.
    for (const layer of EXPECTED_LAYERS) {
      assert.ok(
        isFile(path.join(OUT_DIR, "deploy", `Dockerfile.${layer.id}`)),
        `missing Dockerfile for layer ${layer.id}`,
      );
    }
  });

  // (b) --------------------------------------------------------------------
  it("(b) leaves no unresolved %%TOKEN%% residue on disk", () => {
    // NOTE: a naive `grep -r '%%'` would false-positive here — the emitted
    // Dockerfiles document the delimiter syntax with the literal string
    // `%%…%%` (a Unicode ellipsis, not a token). "Stray token" means an
    // UNRESOLVED token, i.e. the engine's own guard `/%%[A-Z0-9_#/][^%]*%%/`,
    // which correctly ignores that documentation. We assert with that guard.
    const offenders: string[] = [];
    for (const abs of walkFiles(OUT_DIR)) {
      const strays = findStrayTokens(readFileSync(abs, "utf8"));
      if (strays.length > 0) {
        offenders.push(`${relOf(abs)} → ${strays.join(", ")}`);
      }
    }
    assert.deepEqual(offenders, [], `stray tokens found:\n${offenders.join("\n")}`);
  });

  // (c) --------------------------------------------------------------------
  it("(c) records exactly one git commit", (t) => {
    if (!hasGit()) {
      t.skip("git is not available");
      return;
    }
    assert.ok(isDir(path.join(OUT_DIR, ".git")), "no .git repository was initialized");
    const log = spawnSync("git", ["-C", OUT_DIR, "rev-list", "--count", "HEAD"], {
      encoding: "utf8",
    });
    assert.equal(log.status, 0, `git rev-list failed: ${log.stderr ?? ""}`);
    assert.equal(log.stdout.trim(), "1", "expected exactly one commit");
  });

  // (d) --------------------------------------------------------------------
  it("(d) ships .env.example and a .gitignore that ignores .env but keeps .env.example", () => {
    assert.ok(isFile(path.join(OUT_DIR, ".env.example")), ".env.example is missing");

    const gitignore = readFileSync(path.join(OUT_DIR, ".gitignore"), "utf8");
    assert.match(gitignore, /^\.env$/m, ".gitignore does not ignore .env");
    assert.match(gitignore, /^!\.env\.example$/m, ".gitignore does not re-include .env.example");
  });

  // (e) --------------------------------------------------------------------
  it("(e) gives every layer a source dir, a per-layer log, and a matching CI job", () => {
    const ci = readFileSync(path.join(OUT_DIR, ".github", "workflows", "ci.yml"), "utf8");
    const buildJobs = [...ci.matchAll(/^ {2}(build-[A-Za-z0-9._-]+):/gm)].map((m) => m[1]);
    assert.equal(
      buildJobs.length,
      EXPECTED_LAYERS.length,
      `expected ${EXPECTED_LAYERS.length} build jobs, found ${buildJobs.length}: ${buildJobs.join(", ")}`,
    );

    for (const layer of EXPECTED_LAYERS) {
      // source dir
      assert.ok(isDir(path.join(OUT_DIR, layer.dir)), `missing source dir: ${layer.dir}/`);
      // per-layer function log
      assert.ok(
        isFile(path.join(OUT_DIR, "developer-docs", "logs", `${layer.slug}-log.md`)),
        `missing per-layer log for ${layer.slug}`,
      );
      // CI job + working-directory
      const jobName = `build-${layer.id}`;
      assert.ok(buildJobs.includes(jobName), `ci.yml missing job ${jobName}`);
      assert.equal(
        ciWorkingDirectory(ci, jobName),
        layer.dir,
        `ci.yml job ${jobName} working-directory does not match ${layer.dir}`,
      );
    }
  });

  // (f) --------------------------------------------------------------------
  it("(f) emits a docker-compose.yml that `docker compose config` accepts", (t) => {
    const composePath = path.join(OUT_DIR, "docker-compose.yml");
    assert.ok(isFile(composePath), "docker-compose.yml is missing");

    const res = dockerComposeConfig(composePath);
    if (res.unavailable) {
      t.skip("docker is not available");
      return;
    }
    assert.equal(res.status, 0, `docker compose config failed: ${res.stderr}`);
  });

  // (g) --------------------------------------------------------------------
  it("(g) headless-renders dashboard.html with zero JS errors and DATA.overall === 0", async () => {
    const { JSDOM, VirtualConsole } = await import("jsdom");
    const html = readFileSync(path.join(OUT_DIR, "dashboard.html"), "utf8");

    const jsErrors: string[] = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", (err: Error) => jsErrors.push(err.message));

    const dom = new JSDOM(html, { runScripts: "dangerously", virtualConsole: vc });
    // Top-level `const DATA` is a global lexical binding (not a window property);
    // an indirect eval in the page realm reads it back.
    const overall = dom.window.eval("typeof DATA !== 'undefined' ? DATA.overall : undefined");
    dom.window.close();

    assert.deepEqual(jsErrors, [], `dashboard render threw JS errors:\n${jsErrors.join("\n")}`);
    assert.equal(overall, 0, "DATA.overall should be seeded to 0");
  });
});

// ---------------------------------------------------------------------------
// Helpers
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

/** Recursively yield every file under `dir`, skipping the `.git` directory. */
function* walkFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkFiles(abs);
    else if (entry.isFile()) yield abs;
  }
}

function relOf(abs: string): string {
  return path.relative(OUT_DIR, abs).split(path.sep).join("/");
}

/** Read the `working-directory:` declared inside a CI `<jobName>:` block. */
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
    if (sibling.test(line)) break;
    const m = /^\s*working-directory:\s*(.+?)\s*$/.exec(line);
    if (m) return stripQuotes(m[1]);
  }
  return null;
}

function hasGit(): boolean {
  const r = spawnSync("git", ["--version"], { encoding: "utf8" });
  return !r.error && r.status === 0;
}

interface ComposeResult {
  unavailable: boolean;
  status: number | null;
  stderr: string;
}

function dockerComposeConfig(composePath: string): ComposeResult {
  const args = ["compose", "-f", composePath, "config"];
  let r = spawnSync("docker", args, { encoding: "utf8", stdio: "pipe" });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT" && process.platform === "win32") {
    r = spawnSync("docker", args, { encoding: "utf8", stdio: "pipe", shell: true });
  }
  if (r.error) {
    return { unavailable: true, status: null, stderr: r.error.message };
  }
  return { unavailable: false, status: r.status, stderr: (r.stderr ?? "").toString().trim() };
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
