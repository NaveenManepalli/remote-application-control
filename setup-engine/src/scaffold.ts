// Setup Engine — the scaffolder.
//
// `scaffold(ctx, opts)` is the final stage of the pipeline (Collect → Resolve →
// **Render/Emit**, TOKENS.md §2). It walks the frozen `templates/` tree, renders
// each template's path + body against a resolved `Context`, and writes the result
// into a fresh project directory following the Project Setup Playbook layout.
//
// Guarantees it upholds
// ---------------------------------------------------------------------------
//   • Two-phase, all-or-nothing. Every file is rendered and guarded IN MEMORY
//     first; only if the whole batch is clean do we touch disk. A single stray
//     `%%TOKEN%%` in any file aborts the run with nothing written (TOKENS.md §1)
//     — no partial project directory is ever left behind.
//   • Per-element fan-out. A template whose *filename* carries a per-layer token
//     (`%%LAYER_SLUG%%` or `%%LAYER_ID%%`) is emitted once per `LAYERS` element,
//     with that layer's field tokens bound into both path and body (TOKENS.md §4a).
//   • Correct cross-links. The relative-link family (TOKENS.md §3h) is rewritten
//     per emitting file so every doc-to-doc link is valid from wherever it lands.
//   • Playbook ordering. Planned writes are reported in Playbook step 1→9 order
//     (PROJECT-SETUP-PLAYBOOK.md §2) so a dry-run reads like the setup checklist.
//
// Only Node built-ins + the sibling render engine are used — no third-party deps.

import { spawnSync } from "node:child_process";
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { findStrayTokens, render, renderPath } from "./render.js";
import { relPath } from "./tokens.js";
import type { Context, Layer } from "./types.js";

// ===========================================================================
// Options / result
// ===========================================================================

/** What the caller (the CLI) hands `scaffold`. */
export interface ScaffoldOptions {
  /** Absolute or relative project-root directory to create and write into. */
  outDir: string;
  /** Initialize a git repo and make the first commit after writing. */
  git?: boolean;
  /** Run `npm install` inside the emitted test app after writing. */
  install?: boolean;
  /** Plan + guard + print only — write nothing to disk. */
  dryRun?: boolean;
}

/** One planned output file (relative POSIX path + rendered body + Playbook step). */
interface PlannedFile {
  /** Project-root-relative POSIX path of the emitted file. */
  rel: string;
  /** Fully-rendered, guard-clean file body. */
  content: string;
  /** Playbook step (1–9) this artifact belongs to — for ordered reporting. */
  step: number;
}

/** The summary `scaffold` returns so the CLI can print a friendly report. */
export interface ScaffoldResult {
  /** Absolute project-root directory. */
  outDir: string;
  /** True when nothing was written (dry-run). */
  dryRun: boolean;
  /** Emitted files (Playbook-ordered), project-root-relative POSIX paths. */
  files: { rel: string; step: number }[];
  /** Empty source directories seeded with a `.gitkeep`, one per layer. */
  layerDirs: string[];
  /** Templates deliberately not emitted (e.g. the demo recorder without --with-demo). */
  skipped: string[];
  /** Whether a git repo was initialized + committed. */
  gitInitialized: boolean;
  /** Whether the test app's dependencies were installed. */
  installed: boolean;
}

// ===========================================================================
// Scaffold-local placeholder tokens (NOT part of the frozen render vocabulary)
// ===========================================================================

// Two tokens in the default template set are *template-author placeholders* that
// TOKENS.md/context.ts do not (yet) populate: `%%FEATURE_SLUG%%` in the per-feature
// spec's FILENAME, and `%%DOMAIN_MUSTPASS_CHECKS%%` in the frozen test-report body.
// Left unresolved they would trip the stray-token guard and abort every run, so the
// scaffolder seeds neutral, obviously-replace-me values for them here (the same
// "domain-neutral placeholder" philosophy as TOKENS.md §3). These are intentionally
// kept OUT of the render `Context` type; promoting them into the real vocabulary is
// tracked as a followup.
const SCAFFOLD_PLACEHOLDERS: Readonly<Record<string, string>> = {
  FEATURE_SLUG: "example",
  DOMAIN_MUSTPASS_CHECKS: [
    "| Invariant | Why it must hold | How this report checks it |",
    "| --- | --- | --- |",
    "| `<domain rule>` | `<the guarantee it protects>` | `<the assertion / spec that proves it>` |",
  ].join("\n"),
};

/** The relative-link family (TOKENS.md §3h) — rewritten per emitting file. */
const RELATIVE_LINK_TOKENS = [
  "SECURITY_FINDINGS_PATH",
  "CI_WORKFLOW_PATH",
  "ENV_EXAMPLE_PATH",
  "INFRA_DOC_PATH",
  "TECH_DOC_PATH",
  "LLD_PATH",
  "TEST_DOCS_PATH",
  "DEV_LOG_RELPATH",
  "MASTER_DOC",
  "DECISIONS_DOC",
  "CSS_TOKENS_PATH",
] as const;

/** A render scope is the Context plus whatever per-file/per-layer keys we bind. */
type Scope = Context & Record<string, unknown>;

/** The template whose *path* triggers per-layer fan-out contains one of these. */
const FANOUT_TOKENS = ["%%LAYER_SLUG%%", "%%LAYER_ID%%"] as const;

/** The demo recorder ships only when a demo slice is seeded (ctx.WITH_DEMO). */
const DEMO_TEMPLATE = "testing/demo-record.mjs";

// ===========================================================================
// Public entry
// ===========================================================================

/**
 * Render `templates/` against `ctx` and materialize a project at `opts.outDir`.
 * Throws (writing nothing) if any rendered file still contains an unresolved
 * `%%TOKEN%%`. Honors `opts.dryRun` (plan + print only), `opts.git`, `opts.install`.
 */
export async function scaffold(ctx: Context, opts: ScaffoldOptions): Promise<ScaffoldResult> {
  const outDir = path.resolve(opts.outDir);
  const templatesDir = fileURLToPath(new URL("../templates/", import.meta.url));

  // --- Phase 1: PLAN — render + guard every file in memory (touch nothing). ---
  const templateFiles = await walk(templatesDir);
  const planned: PlannedFile[] = [];
  const skipped: string[] = [];
  const problems: { file: string; tokens: string[] }[] = [];

  for (const abs of templateFiles) {
    const templateRel = toPosix(path.relative(templatesDir, abs));

    if (templateRel === DEMO_TEMPLATE && !ctx.WITH_DEMO) {
      skipped.push(templateRel);
      continue;
    }

    const body = await readFile(abs, "utf8");
    const isFanout = FANOUT_TOKENS.some((t) => templateRel.includes(t));
    const step = playbookStep(templateRel);

    // A fan-out template emits once per layer; everything else emits once.
    const layers: (Layer | null)[] = isFanout ? ctx.LAYERS : [null];
    for (const layer of layers) {
      const scope = makeScope(ctx, layer);

      // Path uses scalar + per-layer filename tokens; the testing folder maps to
      // whatever TESTING_DIR resolved to so docs and the physical tree agree.
      let rel = renderPath(templateRel, scope);
      rel = mapTestingDir(rel, ctx.TESTING_DIR);

      // Body uses the same scope, but with the relative-link family rewritten so
      // every cross-link is correct from THIS file's directory (TOKENS.md §3h).
      const content = render(body, rewriteLinks(scope, rel));

      const strays = [...findStrayTokens(rel), ...findStrayTokens(content)];
      if (strays.length > 0) problems.push({ file: rel, tokens: strays });

      planned.push({ rel, content, step });
    }
  }

  // One .gitkeep'd empty source directory per layer (deduped by dir).
  const layerDirs = [...new Set(ctx.LAYERS.map((l) => l.dir))];
  for (const dir of layerDirs) {
    planned.push({ rel: `${toPosix(dir)}/.gitkeep`, content: "", step: 1 });
  }

  // Abort the WHOLE run before any write if a single token was left unresolved.
  if (problems.length > 0) {
    const detail = problems.map((p) => `  ${p.file} → ${p.tokens.join(", ")}`).join("\n");
    throw new Error(
      `Scaffold aborted: ${problems.length} file(s) contain unresolved tokens ` +
        `(nothing was written).\n${detail}`,
    );
  }

  // Playbook step order (then path) for a checklist-shaped report.
  planned.sort((a, b) => a.step - b.step || a.rel.localeCompare(b.rel));

  const result: ScaffoldResult = {
    outDir,
    dryRun: Boolean(opts.dryRun),
    files: planned.map((p) => ({ rel: p.rel, step: p.step })),
    layerDirs,
    skipped,
    gitInitialized: false,
    installed: false,
  };

  // --- Dry run: print the plan and stop. ---
  if (opts.dryRun) {
    console.log(`[dry-run] ${planned.length} file(s) would be written under ${outDir}:`);
    for (const p of planned) console.log(`  [${p.step}] ${p.rel}`);
    if (skipped.length > 0) console.log(`[dry-run] skipped: ${skipped.join(", ")}`);
    return result;
  }

  // --- Phase 2: COMMIT — create the dir and write every file. ---
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(
      `Refusing to scaffold into a non-empty directory: ${outDir}. ` +
        `Choose an empty/new --dir.`,
    );
  }
  await mkdir(outDir, { recursive: true });
  for (const p of planned) {
    const dest = path.join(outDir, ...p.rel.split("/"));
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, p.content, "utf8");
  }

  // --- Optional: git init + first commit. ---
  if (opts.git) result.gitInitialized = gitInit(outDir);

  // --- Optional: install the test app's dependencies. ---
  if (opts.install) result.installed = npmInstall(path.join(outDir, ctx.TESTING_DIR));

  return result;
}

// ===========================================================================
// Rendering helpers
// ===========================================================================

/**
 * Build a render scope: the base Context, the scaffold-local placeholders, and
 * (for a fan-out emission) the current layer's own fields/tokens shadowing on top.
 * Cast through `unknown` because these extra keys are deliberately outside the
 * frozen `Context` shape; the render engine reads the scope as a flat bag.
 */
function makeScope(ctx: Context, layer: Layer | null): Scope {
  const extra: Record<string, unknown> = { ...SCAFFOLD_PLACEHOLDERS };
  if (layer !== null) Object.assign(extra, layer);
  return { ...ctx, ...extra } as unknown as Scope;
}

/**
 * Return a clone of `scope` with each relative-link token (TOKENS.md §3h)
 * rewritten from its repo-root-relative value to a link correct relative to the
 * emitting file `rel`. Any `#fragment` is preserved by `relPath`.
 */
function rewriteLinks(scope: Scope, rel: string): Scope {
  const out: Scope = { ...scope };
  for (const token of RELATIVE_LINK_TOKENS) {
    const value = scope[token];
    if (typeof value === "string") out[token] = relPath(rel, value);
  }
  return out;
}

/**
 * Map the template's fixed `testing/` folder onto the resolved TESTING_DIR so the
 * emitted tree matches what the docs reference. A no-op in the default case
 * (TESTING_DIR === "testing").
 */
function mapTestingDir(rel: string, testingDir: string): string {
  if (testingDir === "testing") return rel;
  if (rel === "testing") return testingDir;
  if (rel.startsWith("testing/")) return testingDir + rel.slice("testing".length);
  return rel;
}

/**
 * Which Playbook setup step (PROJECT-SETUP-PLAYBOOK.md §2, 1–9) a template belongs
 * to. Used only to order the report/dry-run so it reads like the setup checklist;
 * computed from the stable *template* path.
 */
function playbookStep(templateRel: string): number {
  const p = templateRel.toLowerCase();
  if (p === "memory.md") return 9; // 9. Memory seed
  if (p.startsWith("deploy/") || p.startsWith(".github/") || p === "docker-compose.yml") return 8; // 8. Deploy stubs + CI
  if (p.startsWith("scripts/") || p === "developer-docs/infra-management.md") return 7; // 7. Dev runner + infra
  if (p === "dashboard.html") return 6; // 6. Dashboard
  if (p.startsWith("security/")) return 5; // 5. Security log
  if (p.startsWith("testing/")) return 4; // 4. Test harness
  if (
    p === "developer-docs/high-level-design.md" ||
    p === "developer-docs/low-level-design.md" ||
    p === "developer-docs/design-system.md" ||
    p.startsWith("developer-docs/database/")
  ) {
    return 3; // 3. Design + schema
  }
  if (p === "developer-docs/development-log.md" || p.startsWith("developer-docs/logs/")) return 2; // 2. Dev logs
  return 1; // 1. Scaffold (root files, docs, source dirs)
}

// ===========================================================================
// Filesystem walk
// ===========================================================================

/** Recursively collect every file (absolute path) under `dir`, dotfiles included. */
async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(abs)));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

/** Normalize a native path to forward slashes for stable token/report handling. */
function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

// ===========================================================================
// git / npm side effects (best-effort; never abort an already-written scaffold)
// ===========================================================================

/** git init + add + first commit. Returns true on a successful commit. */
function gitInit(cwd: string): boolean {
  const init = spawnSync("git", ["init"], { cwd, stdio: "pipe", encoding: "utf8" });
  if (init.status !== 0) {
    console.warn(`  (git) init failed: ${gitErr(init)} — skipping repo setup.`);
    return false;
  }
  spawnSync("git", ["add", "-A"], { cwd, stdio: "pipe", encoding: "utf8" });

  const message = "chore: scaffold via Setup Engine (Playbook)";
  let commit = spawnSync("git", ["commit", "-m", message], { cwd, stdio: "pipe", encoding: "utf8" });
  if (commit.status !== 0) {
    // Most likely no committer identity configured — retry with a scaffold identity.
    commit = spawnSync(
      "git",
      [
        "-c",
        "user.name=Setup Engine",
        "-c",
        "user.email=setup-engine@localhost",
        "commit",
        "-m",
        message,
      ],
      { cwd, stdio: "pipe", encoding: "utf8" },
    );
  }
  if (commit.status !== 0) {
    console.warn(`  (git) commit failed: ${gitErr(commit)} — repo left with staged changes.`);
    return false;
  }
  return true;
}

/** Extract a terse stderr line from a spawnSync result for warnings. */
function gitErr(r: ReturnType<typeof spawnSync>): string {
  const err = (r.stderr ?? "").toString().trim();
  return err.split("\n")[0] || `exit ${r.status}`;
}

/** Run `npm install` in `cwd`. Returns true on success; warns (non-fatal) on failure. */
function npmInstall(cwd: string): boolean {
  if (!existsSync(cwd)) {
    console.warn(`  (npm) ${cwd} not found — skipping install.`);
    return false;
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const r = spawnSync(npm, ["install"], { cwd, stdio: "inherit" });
  if (r.status !== 0) {
    console.warn(`  (npm) install exited with ${r.status ?? "an error"} — install it manually.`);
    return false;
  }
  return true;
}
