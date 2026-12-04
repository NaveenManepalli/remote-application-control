// Setup Engine — CLI entry point.
//
// `create-project [idea/name] [flags]` drives the full pipeline (Collect →
// Resolve → Emit, TOKENS.md §2): it parses argv, fills any gaps with a minimal
// interactive wizard (name + one-line idea only — everything else is derived),
// resolves a `Context`, scaffolds the project, validates it, and prints a
// friendly next-step summary.
//
// Node built-ins only (util.parseArgs, readline/promises, process) — no deps.

import { parseArgs } from "node:util";
import * as readline from "node:readline/promises";
import { stdin, stdout, argv, exit } from "node:process";
import * as path from "node:path";

import { buildContext } from "./context.js";
import { scaffold, type ScaffoldResult } from "./scaffold.js";
import { validate } from "./validate.js";
import { alnum, slugify, snakeCase, upperSnake } from "./tokens.js";
import type { Context, LayerRole, Phase, RawInput, RawLayerInput } from "./types.js";

// ===========================================================================
// Usage
// ===========================================================================

const USAGE = `create-project — scaffold a Claude-Code-ready project (Setup Engine).

Usage:
  create-project "<idea or name>" [options]

Identity:
  --name <str>            Human project name (else the positional argument).
  --slug <str>            kebab-case slug (default: derived from the name).
  --dir <path>            Output directory (default: ./<slug>).
  --tagline <str>         One-line pitch.

Composition:
  --layers <list>         Comma list of roles: backend,frontend,ml,worker.
  --phases <list>         "id|name|status|desc" items, ';'-separated (status: todo|prog|done).
  --infra <list>          Optional infra: ml,object-store,queue (comma-separated).
  --with-demo             Seed a demo slice (emits the demo recorder + demo docs).

Stack / cloud / db:
  --cloud <str>           Cloud provider (default: AWS).
  --db <str>              Database engine display name (default: PostgreSQL).
  --migration-tool <str>  Schema-migration tool (default: per backend stack).

Design / conventions:
  --accent <hex>          Primary accent color.
  --font-sans <stack>     Sans font stack.
  --font-mono <stack>     Mono font stack.
  --timezone <tz>         IANA timezone (default: UTC).
  --test-dir <name>       Test-app directory name (default: testing).
  --default-branches <s>  Git branch convention label (default: "main, develop").

Behavior:
  --git / --no-git        Initialize a git repo + first commit (default: on).
  --install               Run npm install in the test app after scaffolding.
  --yes                   Non-interactive: use flags + defaults, no wizard.
  --dry-run               Plan + print the writes; touch nothing.
  --help                  Show this help.`;

// ===========================================================================
// Argument model
// ===========================================================================

interface CliArgs {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
}

function parse(): CliArgs {
  const parsed = parseArgs({
    args: argv.slice(2),
    allowPositionals: true,
    options: {
      name: { type: "string" },
      slug: { type: "string" },
      dir: { type: "string" },
      tagline: { type: "string" },
      layers: { type: "string" },
      phases: { type: "string" },
      cloud: { type: "string" },
      db: { type: "string" },
      "migration-tool": { type: "string" },
      timezone: { type: "string" },
      accent: { type: "string" },
      "font-sans": { type: "string" },
      "font-mono": { type: "string" },
      infra: { type: "string" },
      "test-dir": { type: "string" },
      "default-branches": { type: "string" },
      "with-demo": { type: "boolean" },
      git: { type: "boolean" },
      "no-git": { type: "boolean" },
      install: { type: "boolean" },
      yes: { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  return { values: parsed.values, positionals: parsed.positionals };
}

// ===========================================================================
// Main
// ===========================================================================

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parse();
  } catch (err) {
    console.error(`create-project: ${(err as Error).message}\n`);
    console.error(USAGE);
    exit(2);
    return;
  }

  if (bool(args, "help")) {
    console.log(USAGE);
    return;
  }

  const yes = bool(args, "yes");

  // --- Collect: name + one-line idea, from flags/positional or a tiny wizard. ---
  let name = str(args, "name") ?? (args.positionals.length > 0 ? args.positionals.join(" ").trim() : undefined);
  let tagline = str(args, "tagline");

  if ((!name || !tagline) && !yes) {
    const answers = await runWizard({ name, idea: tagline });
    name = answers.name;
    tagline = answers.idea || tagline;
  }

  if (!name) {
    console.error("create-project: a project name is required (pass it positionally, --name, or omit --yes to be prompted).\n");
    console.error(USAGE);
    exit(2);
    return;
  }

  // --- Assemble RawInput (only set what the user actually provided). ---
  const raw: RawInput = { projectName: name };
  if (tagline) raw.tagline = tagline;

  const cloud = str(args, "cloud");
  if (cloud) raw.cloudProvider = cloud;
  const db = str(args, "db");
  if (db) raw.dbEngine = db;
  const migrationTool = str(args, "migration-tool");
  if (migrationTool) raw.migrationTool = migrationTool;
  const timezone = str(args, "timezone");
  if (timezone) raw.timezone = timezone;
  const accent = str(args, "accent");
  if (accent) raw.accentColor = accent;
  const fontSans = str(args, "font-sans");
  if (fontSans) raw.fontSans = fontSans;
  const fontMono = str(args, "font-mono");
  if (fontMono) raw.fontMono = fontMono;

  const layers = str(args, "layers");
  if (layers) raw.layers = parseLayers(layers);
  const phases = str(args, "phases");
  if (phases) raw.phases = parsePhases(phases);

  const infra = str(args, "infra");
  if (infra) applyInfra(raw, infra);
  if (bool(args, "with-demo")) raw.withDemo = true;

  // --- Resolve, then apply the few CLI overrides RawInput has no field for. ---
  let ctx = buildContext(raw);
  ctx = applyCliOverrides(ctx, {
    slug: str(args, "slug"),
    testDir: str(args, "test-dir"),
    defaultBranches: str(args, "default-branches"),
  });

  // --- Emit. ---
  const outDir = str(args, "dir") ? path.resolve(str(args, "dir") as string) : path.resolve(process.cwd(), ctx.PROJECT_DIR);
  const git = bool(args, "no-git") ? false : bool(args, "git") ? true : true;
  const dryRun = bool(args, "dry-run");

  const result = await scaffold(ctx, {
    outDir,
    git,
    install: bool(args, "install"),
    dryRun,
  });

  // --- Validate (only meaningful once files exist on disk). ---
  let validationOk = true;
  if (!dryRun) {
    const report = validate(outDir, ctx);
    validationOk = report.ok;
    for (const issue of report.issues) {
      const tag = issue.level === "error" ? "ERROR" : "warn";
      console.warn(`  [${tag}] ${issue.message}`);
    }
    if (!report.ok) {
      console.error(`\nValidation failed: ${report.issues.filter((i) => i.level === "error").length} error(s).`);
    }
  }

  printSummary(ctx, result);
  if (!validationOk) exit(1);
}

// ===========================================================================
// Wizard
// ===========================================================================

/** Ask only for the two things everything else derives from: name + one-line idea. */
async function runWizard(current: { name?: string; idea?: string }): Promise<{ name?: string; idea?: string }> {
  if (!stdin.isTTY) {
    // Non-interactive stream with gaps and no --yes: cannot prompt safely.
    return current;
  }
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    console.log("Setup Engine — two quick questions (everything else is derived).\n");
    let name = current.name;
    if (!name) {
      const answer = (await rl.question("Project name: ")).trim();
      name = answer || undefined;
    }
    let idea = current.idea;
    if (!idea) {
      const answer = (await rl.question("One-line idea (optional): ")).trim();
      idea = answer || undefined;
    }
    return { name, idea };
  } finally {
    rl.close();
  }
}

// ===========================================================================
// Parsers for the composite flags
// ===========================================================================

const LAYER_ROLES: ReadonlySet<string> = new Set(["backend", "frontend", "ml", "worker"]);

function parseLayers(spec: string): RawLayerInput[] {
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      // Each item is `role[:stack[:port]]` — e.g. `backend:spring-boot:8088`.
      const [roleRaw, stackRaw, portRaw] = item.split(":").map((p) => p.trim());
      const role = (roleRaw ?? "").toLowerCase();
      if (!LAYER_ROLES.has(role)) {
        throw new Error(
          `unknown --layers role "${role}" (expected backend|frontend|ml|worker; item format role[:stack[:port]]).`,
        );
      }
      const layer: RawLayerInput = { role: role as LayerRole };
      if (stackRaw) layer.stack = stackRaw;
      if (portRaw) {
        const port = Number(portRaw);
        if (!Number.isInteger(port) || port <= 0) {
          throw new Error(`invalid --layers port "${portRaw}" for role "${role}" (expected a positive integer).`);
        }
        layer.port = port;
      }
      return layer;
    });
}

function parsePhases(spec: string): Phase[] {
  return spec
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((chunk, i) => {
      const parts = chunk.split("|").map((p) => p.trim());
      const single = parts.length === 1;
      const id = single ? `M${i}` : parts[0] || `M${i}`;
      const name = single ? parts[0] : parts[1] || parts[0] || `Phase ${i}`;
      return { id, name, status: normalizeStatus(parts[2]), desc: parts[3] ?? "" };
    });
}

function normalizeStatus(value: string | undefined): Phase["status"] {
  return value === "prog" || value === "done" ? value : "todo";
}

/** `--infra ml,object-store,queue` → set the matching boolean flags on RawInput. */
function applyInfra(raw: RawInput, spec: string): void {
  for (const token of spec.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (["ml", "inference", "model"].includes(token)) raw.ml = true;
    else if (["object-store", "objectstore", "object_store", "store", "minio", "s3"].includes(token)) raw.objectStore = true;
    else if (["queue", "rabbitmq", "rabbit", "mq"].includes(token)) raw.queue = true;
    else throw new Error(`unknown --infra component "${token}" (expected ml|object-store|queue).`);
  }
}

// ===========================================================================
// Post-resolution CLI overrides (for flags RawInput has no native field for)
// ===========================================================================

/**
 * Apply the handful of CLI knobs the resolver's `RawInput` does not model:
 *   • --slug re-derives the whole slug family (dir, env prefix, db name, package),
 *   • --test-dir renames the test-app folder + its docs path,
 *   • --default-branches relabels the branch convention.
 * Everything else flows through `buildContext`.
 */
function applyCliOverrides(
  ctx: Context,
  overrides: { slug?: string; testDir?: string; defaultBranches?: string },
): Context {
  const next: Context = { ...ctx };

  if (overrides.slug) {
    const slug = slugify(overrides.slug);
    next.PROJECT_SLUG = slug;
    next.PROJECT_DIR = slug;
    next.ENV_PREFIX = upperSnake(slug);
    next.DB_NAME = snakeCase(slug);
    next.DB_USER = next.DB_NAME;
    next.BASE_PACKAGE = `com.${alnum(slug)}`;
  }

  if (overrides.testDir) {
    next.TESTING_DIR = overrides.testDir;
    next.TEST_DOCS_PATH = `${overrides.testDir}/testing-docs`;
  }

  if (overrides.defaultBranches) {
    next.DEFAULT_BRANCHES = overrides.defaultBranches;
  }

  return next;
}

// ===========================================================================
// Summary
// ===========================================================================

function printSummary(ctx: Context, result: ScaffoldResult): void {
  const label = result.dryRun ? "Planned" : "Scaffolded";
  console.log("");
  console.log(`${label}: ${ctx.PROJECT_NAME}`);
  console.log(`  Root:  ${result.outDir}`);
  console.log(`  Ports: ${ctx.SERVICE_PORTS}`);
  console.log(`  Files: ${result.files.length}${result.skipped.length ? ` (${result.skipped.length} skipped)` : ""}`);
  console.log(`  Layers: ${ctx.LAYERS.map((l) => `${l.displayName} → ${l.dir}/`).join(", ")}`);
  if (!result.dryRun) {
    console.log(`  Git:   ${result.gitInitialized ? "initialized + first commit" : "not initialized"}`);
    if (result.installed) console.log(`  Deps:  test app dependencies installed`);
  }
  console.log("");
  if (result.dryRun) {
    console.log(`Next: re-run without --dry-run to write ${result.files.length} files.`);
  } else {
    console.log(`Next: begin the build loop — run \`${ctx.RUNNER_CMD}\`, build a slice, then freeze a test-vN report.`);
  }
}

// ===========================================================================
// Small argv accessors (parseArgs values are a loose string|boolean bag)
// ===========================================================================

function str(args: CliArgs, key: string): string | undefined {
  const v = args.values[key];
  return typeof v === "string" ? v : undefined;
}

function bool(args: CliArgs, key: string): boolean {
  return args.values[key] === true;
}

// ===========================================================================
// Kick off
// ===========================================================================

main().catch((err) => {
  console.error(`\ncreate-project: ${(err as Error).message}`);
  exit(1);
});
