/**
 * projects.ts — the PROJECT REGISTRY + SETUP-ENGINE DRIVER for the Agent Runner.
 *
 * A {@link ProjectRegistry} is the runner's durable list of workspaces the mobile
 * client can drive. It does two jobs:
 *
 *   1. REGISTRY — a JSON-backed list of {@link ProjectSummary} rows, persisted to
 *      `<dataDir>/projects.json`. Loaded once on construction; every mutation
 *      rewrites the file. Ids are `crypto.randomUUID()`.
 *
 *   2. SETUP-ENGINE DRIVER — {@link ProjectRegistry.create} scaffolds a brand-new
 *      project by SPAWNING the Phase-1 Setup Engine CLI, then registers the
 *      freshly-created directory. {@link ProjectRegistry.register} instead adopts
 *      an EXISTING directory (validating that it is a real directory first).
 *
 * The registry is transport-agnostic (it knows nothing about HTTP / WS); the
 * server module (`server.ts`) owns the wiring and also calls the small
 * {@link ProjectRegistry.markRun} / {@link ProjectRegistry.setStatus} mutators to
 * keep each row's `lastRunId` + `status` (the mobile "status dot") current.
 *
 * Auth note: the child Setup Engine process inherits `process.env` (so the dev
 * toolchain resolves). We never strip or replace the environment.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import {
  ProjectSummarySchema,
  type CreateProjectInput,
  type ProjectSummary,
  type RegisterProjectInput,
  type RunState,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Errors                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A typed registry failure the server can map straight onto an HTTP status +
 * {@link import("./protocol.js").ErrorResponse}. `code` is a stable, machine
 * readable slug; `httpStatus` is the status the REST layer should return.
 */
export class RegistryError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(message: string, code: string, httpStatus = 400) {
    super(message);
    this.name = "RegistryError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/* -------------------------------------------------------------------------- */
/*  Construction options                                                       */
/* -------------------------------------------------------------------------- */

/** Everything a {@link ProjectRegistry} needs. */
export interface ProjectRegistryOptions {
  /** Directory holding `projects.json` (wire this to `Config.dataDir`). */
  dataDir: string;
  /** Setup Engine package directory (wire this to `Config.setupEngineDir`). */
  setupEngineDir: string;
  /**
   * Default PARENT directory a newly-scaffolded project lands in when a
   * {@link CreateProjectInput} omits `dir`. Defaults to the parent of
   * `setupEngineDir` — i.e. the repo root, a sibling of the runner package.
   */
  projectsRoot?: string;
}

/* -------------------------------------------------------------------------- */
/*  On-disk shape                                                              */
/* -------------------------------------------------------------------------- */

/** The `projects.json` envelope (versioned for forward-compat). */
interface RegistryFile {
  version: 1;
  projects: ProjectSummary[];
}

/* -------------------------------------------------------------------------- */
/*  ProjectRegistry                                                            */
/* -------------------------------------------------------------------------- */

/**
 * A JSON-persisted list of projects plus the Setup Engine scaffolder.
 *
 * ```ts
 * const registry = new ProjectRegistry({ dataDir, setupEngineDir });
 * const existing = await registry.register({ name: "Acme", path: "d:/work/acme" });
 * const fresh    = await registry.create({ name: "Beta", layers: "backend:nodejs" });
 * registry.list();            // ProjectSummary[]
 * registry.markRun(id, runId);
 * registry.setStatus(id, "running");
 * ```
 */
export class ProjectRegistry {
  private readonly dataDir: string;
  private readonly setupEngineDir: string;
  private readonly projectsRoot: string;
  private readonly file: string;

  /** In-memory rows, keyed by project id. The JSON file mirrors this map. */
  private readonly records = new Map<string, ProjectSummary>();

  constructor(options: ProjectRegistryOptions) {
    this.dataDir = options.dataDir;
    this.setupEngineDir = options.setupEngineDir;
    this.projectsRoot =
      options.projectsRoot ?? path.dirname(this.setupEngineDir);
    this.file = path.join(this.dataDir, "projects.json");
    this.load();
  }

  /* ---- reads ------------------------------------------------------------ */

  /** Every registered project (defensively cloned so callers cannot mutate state). */
  list(): ProjectSummary[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  /** One project by id, or `undefined` if unknown. */
  get(id: string): ProjectSummary | undefined {
    const record = this.records.get(id);
    return record === undefined ? undefined : { ...record };
  }

  /* ---- register an existing directory ----------------------------------- */

  /**
   * Adopt an EXISTING directory as a project. Validates that `path` resolves to
   * a real directory. Idempotent: if a project is already registered at the same
   * resolved path, the existing row is returned instead of creating a duplicate.
   *
   * @throws {RegistryError} `path_not_found` / `not_a_directory` (HTTP 400).
   */
  async register(input: RegisterProjectInput): Promise<ProjectSummary> {
    const abs = path.resolve(input.path);

    let stat;
    try {
      stat = statSync(abs);
    } catch {
      throw new RegistryError(
        `project path does not exist: ${abs}`,
        "path_not_found",
        400,
      );
    }
    if (!stat.isDirectory()) {
      throw new RegistryError(
        `project path is not a directory: ${abs}`,
        "not_a_directory",
        400,
      );
    }

    const existing = this.findByPath(abs);
    if (existing !== undefined) return { ...existing };

    return this.insert(input.name, abs);
  }

  /* ---- create a new project via the Setup Engine ------------------------ */

  /**
   * Scaffold a BRAND-NEW project through the Phase-1 Setup Engine, then register
   * the created directory.
   *
   * The target directory is resolved as:
   *   - `input.dir` when given (absolute kept as-is; relative resolved against
   *     `projectsRoot`), else
   *   - `<projectsRoot>/<slug(name)>`.
   *
   * We always pass an ABSOLUTE `--dir`, so the created path is deterministic and
   * independent of the child's cwd. On a clean (exit 0) scaffold the directory is
   * registered and its {@link ProjectSummary} returned.
   *
   * @throws {RegistryError} `scaffold_failed` / `scaffold_missing` (HTTP 500).
   */
  async create(input: CreateProjectInput): Promise<ProjectSummary> {
    const targetDir = this.resolveTargetDir(input);

    const result = await this.runSetupEngine(
      input.name,
      targetDir,
      input.idea,
      input.layers,
    );

    if (result.code !== 0) {
      const detail =
        firstLine(result.stderr) || firstLine(result.stdout) || "unknown error";
      throw new RegistryError(
        `Setup Engine failed (exit ${result.code}): ${detail}`,
        "scaffold_failed",
        500,
      );
    }

    // The CLI reported success — the directory must now exist.
    let stat;
    try {
      stat = statSync(targetDir);
    } catch {
      throw new RegistryError(
        `Setup Engine reported success but ${targetDir} was not created`,
        "scaffold_missing",
        500,
      );
    }
    if (!stat.isDirectory()) {
      throw new RegistryError(
        `Setup Engine target is not a directory: ${targetDir}`,
        "scaffold_missing",
        500,
      );
    }

    const existing = this.findByPath(targetDir);
    if (existing !== undefined) return { ...existing };

    return this.insert(input.name, targetDir);
  }

  /* ---- server-facing mutators (status dot + last run) ------------------- */

  /** Record the most recent run for a project (updates `lastRunId`). */
  markRun(projectId: string, runId: string): void {
    const record = this.records.get(projectId);
    if (record === undefined || record.lastRunId === runId) return;
    record.lastRunId = runId;
    this.save();
  }

  /** Update a project's coarse status (the mobile status dot). No-op if unchanged. */
  setStatus(projectId: string, status: RunState): void {
    const record = this.records.get(projectId);
    if (record === undefined || record.status === status) return;
    record.status = status;
    this.save();
  }

  /* ---- internals -------------------------------------------------------- */

  /** Resolve the absolute directory a `create` should scaffold into. */
  private resolveTargetDir(input: CreateProjectInput): string {
    if (input.dir !== undefined && input.dir.trim().length > 0) {
      return path.isAbsolute(input.dir)
        ? path.resolve(input.dir)
        : path.resolve(this.projectsRoot, input.dir);
    }
    return path.resolve(this.projectsRoot, slugify(input.name));
  }

  /**
   * Spawn the Setup Engine CLI and capture its output.
   *
   * This is the programmatic equivalent of:
   *
   *   npx tsx <SETUP_ENGINE_DIR>/src/index.ts "<name>" --yes \
   *       --dir <targetDir> [--tagline <idea>] [--layers <layers>]
   *
   * We invoke `tsx` through Node's own loader (`node --import tsx <index>`) rather
   * than the `npx` wrapper: it is cross-platform-safe (no Windows `.cmd`/shell
   * shim), injection-safe (every argument is passed as an array element, never a
   * shell string), and mirrors the Setup Engine's own `bin/` fallback. The child
   * runs with `cwd = setupEngineDir` so `tsx` resolves from its `node_modules`.
   */
  private runSetupEngine(
    name: string,
    targetDir: string,
    idea: string | undefined,
    layers: string | undefined,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const entry = path.join(this.setupEngineDir, "src", "index.ts");

    const args = [
      "--import",
      "tsx",
      entry,
      name,
      "--yes",
      "--dir",
      targetDir,
    ];
    if (idea !== undefined && idea.trim().length > 0) {
      args.push("--tagline", idea);
    }
    if (layers !== undefined && layers.trim().length > 0) {
      args.push("--layers", layers);
    }

    return new Promise((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd: this.setupEngineDir,
        // Inherit the environment so the toolchain resolves; never replace it.
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.on("error", (err) => {
        // Spawn itself failed (e.g. Node missing) — surface as a non-zero exit.
        resolve({
          code: -1,
          stdout,
          stderr: `${stderr}${stderr ? "\n" : ""}${describe(err)}`,
        });
      });
      child.on("close", (code) => {
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  }

  /** Create + persist a new registry row, returning a clone of it. */
  private insert(name: string, absPath: string): ProjectSummary {
    const record: ProjectSummary = {
      id: randomUUID(),
      name,
      path: absPath,
      createdAt: new Date().toISOString(),
      status: "idle",
    };
    this.records.set(record.id, record);
    this.save();
    return { ...record };
  }

  /** Find a record whose stored path matches `absPath` (case-insensitive on Windows). */
  private findByPath(absPath: string): ProjectSummary | undefined {
    const target = normPath(absPath);
    for (const record of this.records.values()) {
      if (normPath(record.path) === target) return record;
    }
    return undefined;
  }

  /** Load `projects.json` into the in-memory map (best-effort; missing = empty). */
  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return; // no file yet — start empty
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // corrupt file — start empty rather than crash the boot
    }

    const rows: unknown[] = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.projects)
        ? parsed.projects
        : [];

    for (const row of rows) {
      const result = ProjectSummarySchema.safeParse(row);
      if (!result.success) continue;
      // No run is live immediately after a (re)boot — reset the status dot to
      // idle while preserving the historical `lastRunId` for reference.
      const record: ProjectSummary = { ...result.data, status: "idle" };
      this.records.set(record.id, record);
    }
  }

  /** Persist the in-memory map back to `projects.json` (creates `dataDir`). */
  private save(): void {
    mkdirSync(this.dataDir, { recursive: true });
    const payload: RegistryFile = {
      version: 1,
      projects: [...this.records.values()],
    };
    writeFileSync(this.file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
}

/* -------------------------------------------------------------------------- */
/*  Small utilities                                                            */
/* -------------------------------------------------------------------------- */

/** kebab-case a project name for use as a directory slug. */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+|-+$)/g, "");
  return slug.length > 0 ? slug : "project";
}

/** Normalize a filesystem path for equality (Windows: case-insensitive, `/`-slashed). */
function normPath(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

/** The first non-empty line of a captured stream, trimmed (for error summaries). */
function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

/** Best-effort human-readable message from an unknown thrown value. */
function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Narrow to a plain object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
