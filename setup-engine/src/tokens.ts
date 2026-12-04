// Setup Engine — token helpers, archetype maps and scalar defaults.
//
// This module is the *pure* half of resolution: string casing helpers, the
// canonical default ports, the per-runtime / per-role archetype tables (CI
// actions, install/build/smoke commands, health paths, start commands, log
// shapes, Dockerfile bases), the relative-link rewriter, and the `DEFAULTS`
// record holding the literal default for every optional scalar token in
// TOKENS.md §3. `context.ts` composes these into a fully-resolved `Context`.
//
// Nothing here reaches out to the filesystem, the clock or the network — every
// export is a deterministic function of its inputs, which keeps `buildContext`
// (and its tests) trivially reproducible.

import type { LayerRole, LogArchetype, ScalarTokens } from "./types.js";

// ===========================================================================
// 1. String helpers — casing
// ===========================================================================

/**
 * Split an arbitrary human string into lowercase word atoms, breaking on
 * non-alphanumeric runs *and* camelCase / acronym boundaries. The shared
 * tokenizer under slugify / pascalCase / upperSnake / snakeCase so all four
 * agree on word boundaries.
 *   "Acme Platform"   → ["acme","platform"]
 *   "AcmePlatform"    → ["acme","platform"]
 *   "remote-app v2"   → ["remote","app","v2"]
 */
function words(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // camelCase boundary
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2") // ACRONYMWord boundary
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0);
}

/** kebab-case slug, e.g. `"Acme Platform"` → `"acme-platform"`. */
export function slugify(name: string): string {
  return words(name)
    .map((w) => w.toLowerCase())
    .join("-");
}

/** PascalCase, e.g. `"acme platform"` → `"AcmePlatform"`. */
export function pascalCase(name: string): string {
  return words(name)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join("");
}

/** UPPER_SNAKE_CASE, e.g. `"acme-platform"` → `"ACME_PLATFORM"`. */
export function upperSnake(s: string): string {
  return words(s)
    .map((w) => w.toUpperCase())
    .join("_");
}

/** snake_case, e.g. `"acme-platform"` → `"acme_platform"` (used for DB_NAME). */
export function snakeCase(s: string): string {
  return words(s)
    .map((w) => w.toLowerCase())
    .join("_");
}

/** Lowercase, alphanumerics only — for JVM/.NET base packages (no separators). */
export function alnum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// ===========================================================================
// 2. Relative-link rewriter
// ===========================================================================

/**
 * Rewrite a repo-root-relative `targetPathFromRoot` into a link that is correct
 * *relative to the directory of the file being emitted* (`fromPathInsideProject`,
 * itself repo-root-relative). Both inputs are treated as POSIX paths and the
 * result always uses forward slashes so it is a valid Markdown/URL link on every
 * platform. A trailing `#fragment` on the target is preserved.
 *
 *   relPath("README.md", "security/S.md")                     → "security/S.md"
 *   relPath("developer-docs/INFRA.md", "security/S.md")       → "../security/S.md"
 *   relPath("developer-docs/logs/x.md", "developer-docs/L.md")→ "../L.md"
 *   relPath("deploy/DEPLOYMENT.md", "docs/Spec.md#a")         → "../docs/Spec.md#a"
 */
export function relPath(fromPathInsideProject: string, targetPathFromRoot: string): string {
  const norm = (p: string): string =>
    p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");

  const from = norm(fromPathInsideProject);
  const rawTarget = norm(targetPathFromRoot);

  const hashAt = rawTarget.indexOf("#");
  const targetPath = hashAt === -1 ? rawTarget : rawTarget.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : rawTarget.slice(hashAt); // includes leading '#'

  // Directory segments of the emitting file (drop the file name itself).
  const fromDir = from.split("/").filter(Boolean).slice(0, -1);
  const targetSeg = targetPath.split("/").filter(Boolean);

  let i = 0;
  while (i < fromDir.length && i < targetSeg.length && fromDir[i] === targetSeg[i]) i++;

  const up = fromDir.slice(i).map(() => "..");
  const down = targetSeg.slice(i);
  const rel = [...up, ...down].join("/");

  return (rel === "" ? "." : rel) + fragment;
}

// ===========================================================================
// 3. Canonical default ports
// ===========================================================================

/**
 * The frozen off-the-common-defaults dev ports (TOKENS.md §3b). Chosen away from
 * 3000-collisions / 8080 / 8000 / 5432 so a fresh checkout runs even when other
 * local services are already listening.
 */
export const DEFAULT_PORTS = {
  FRONTEND: 3000,
  BACKEND: 8088,
  ML: 8011,
  DB_HOST: 5544,
} as const;

// ===========================================================================
// 4. Per-runtime CI / build archetype
// ===========================================================================

/** CI setup-action + version and the install/build commands for one runtime. */
export interface RuntimeCI {
  /** RUNTIME_SETUP_ACTION — the GitHub Action that provisions the toolchain. */
  setupAction: string;
  /** RUNTIME_SETUP_WITH — the action's `with:` version spec (may be multi-line). */
  setupWith: string;
  /** INSTALL_STEP — dependency install command. */
  install: string;
  /** BUILD_STEP — build/compile command. */
  build: string;
}

type RuntimeKey = "node" | "python" | "java";

/** Setup-action + install/build per runtime family (TOKENS.md §4a derived). */
export const RUNTIME_CI: Record<RuntimeKey, RuntimeCI> = {
  node: {
    setupAction: "actions/setup-node",
    setupWith: "node-version: 22",
    install: "npm ci",
    build: "npm run build",
  },
  python: {
    setupAction: "actions/setup-python",
    setupWith: 'python-version: "3.12"',
    install: "pip install -r requirements.txt",
    build: "python -m compileall app",
  },
  java: {
    setupAction: "actions/setup-java",
    setupWith: "java-version: 21\n          distribution: temurin",
    install: "mvn -q dependency:go-offline",
    build: "mvn -q -DskipTests package",
  },
};

/** Lookup with a node fallback for unknown runtimes. */
export function runtimeCI(runtime: string): RuntimeCI {
  return RUNTIME_CI[runtime as RuntimeKey] ?? RUNTIME_CI.node;
}

/** Dockerfile base-image archetype per runtime (deploy/ Dockerfile scaffolds). */
export const DOCKERFILE_ARCHETYPE: Record<RuntimeKey, string> = {
  node: "node:22-alpine",
  python: "python:3.12-slim",
  java: "eclipse-temurin:21-jdk",
};

/** Lookup with a node fallback for unknown runtimes. */
export function dockerfileArchetype(runtime: string): string {
  return DOCKERFILE_ARCHETYPE[runtime as RuntimeKey] ?? DOCKERFILE_ARCHETYPE.node;
}

// ===========================================================================
// 5. Per-role layer archetype
// ===========================================================================

/** The role-keyed defaults a layer inherits when a field is not supplied. */
export interface RoleArchetype {
  /** Default source directory (overridable via *_DIR scalar tokens). */
  dir: string;
  /** Default human label → LAYER_DISPLAY_NAME / SERVICE_LABEL. */
  displayName: string;
  /** Default dev-log tag (one of LAYER_TAGS). */
  tag: string;
  /** Default runtime family when it can't be inferred from the stack string. */
  runtime: RuntimeKey;
  /** Default dev port. */
  port: number;
  /** Default health/readiness path. */
  healthPath: string;
  /** Which of the three log/CI shapes this role renders as. */
  logArchetype: LogArchetype;
}

/** Role → default shape. `ml` collapses to the `backend` log archetype. */
export const ROLE_DEFAULTS: Record<LayerRole, RoleArchetype> = {
  backend: {
    dir: "api",
    displayName: "Backend API",
    tag: "CORE",
    runtime: "node",
    port: DEFAULT_PORTS.BACKEND,
    healthPath: "/health",
    logArchetype: "backend",
  },
  frontend: {
    dir: "web",
    displayName: "Frontend Web",
    tag: "UI",
    runtime: "node",
    port: DEFAULT_PORTS.FRONTEND,
    healthPath: "/",
    logArchetype: "frontend",
  },
  ml: {
    dir: "ml-service",
    displayName: "ML Service",
    tag: "ML",
    runtime: "python",
    port: DEFAULT_PORTS.ML,
    healthPath: "/health",
    logArchetype: "backend",
  },
  worker: {
    dir: "worker",
    displayName: "Worker",
    tag: "CORE",
    runtime: "node",
    port: 9090,
    healthPath: "/health",
    logArchetype: "worker",
  },
};

// ===========================================================================
// 6. Stack / runtime inference + per-stack token derivations
// ===========================================================================

/** Best-effort runtime family from a free-form stack string; defaults to node. */
export function inferRuntime(stack: string): RuntimeKey {
  const s = stack.toLowerCase();
  if (/\b(java|spring|kotlin|maven|gradle|jvm)\b/.test(s)) return "java";
  if (/\b(python|fastapi|django|flask|uvicorn|pip)\b/.test(s)) return "python";
  return "node";
}

/**
 * Framework portion of a stack string (LAYER_FRAMEWORK):
 *   "Node/TypeScript (Fastify)" → "Fastify"   (parenthesised framework)
 *   "Next.js + TypeScript"      → "Next.js"    (before the " + ")
 *   "Python/FastAPI"            → "FastAPI"     (after the last "/")
 */
export function frameworkOf(stack: string): string {
  const paren = /\(([^)]+)\)/.exec(stack);
  if (paren) return paren[1].trim();
  if (stack.includes(" + ")) return stack.split(" + ")[0].trim();
  if (stack.includes("/")) {
    const parts = stack.split("/");
    return parts[parts.length - 1].trim();
  }
  return stack.trim();
}

/** Dev start command for a runtime (python embeds its port). */
export function startCmdFor(runtime: string, port: number): string {
  switch (inferRuntime(runtime)) {
    case "python":
      return `uvicorn app.main:app --reload --port ${port}`;
    case "java":
      return "mvn -q spring-boot:run";
    default:
      return "npm run dev";
  }
}

/** BACKEND_PROFILE_VAR — env var selecting the backend runtime profile. */
export function backendProfileVar(backendStack: string): string {
  switch (inferRuntime(backendStack)) {
    case "java":
      return "SPRING_PROFILES_ACTIVE";
    case "python":
      return "APP_ENV";
    default:
      return "NODE_ENV";
  }
}

/** FRONTEND_API_BASE_VAR — env var the frontend reads for its API base URL. */
export function frontendApiBaseVar(frontendStack: string): string {
  const s = frontendStack.toLowerCase();
  if (s.includes("nuxt")) return "NUXT_PUBLIC_API_BASE";
  if (s.includes("vite")) return "VITE_API_BASE";
  return "NEXT_PUBLIC_API_BASE";
}

/** MIGRATION_TOOL — schema-migration tool per backend stack (default Flyway). */
export function migrationToolFor(backendStack: string): string {
  return inferRuntime(backendStack) === "python" ? "Alembic" : "Flyway";
}

// ===========================================================================
// 7. Per-layer log archetype content (LOG_TABLE_HEADER / BOOTSTRAP_ROW / …)
// ===========================================================================

/** Everything the layer's function-log needs, keyed by LogArchetype. */
export interface LogArchetypeContent {
  /** LOG_TABLE_HEADER — the two-line Markdown table header (header + rule). */
  tableHeader: string;
  /** QUICK_REF_HEADING — heading over the module/component tree. */
  quickRefHeading: string;
  /** MODULE_TREE — illustrative folder tree, rooted at the layer's dir. */
  moduleTree: (dir: string) => string;
  /** BOOTSTRAP_ROW — the single seed row that ships in the log. */
  bootstrapRow: (a: { date: string; tz: string; displayName: string }) => string;
}

const seedRow = (a: { date: string; tz: string }): string =>
  `| ${a.date} 00:00 ${a.tz} | bootstrap · log seeded | scaffold | — | INITIATED |`;

/** LogArchetype → its log table + module tree + seed row. */
export const LOG_ARCHETYPES: Record<LogArchetype, LogArchetypeContent> = {
  backend: {
    tableHeader:
      "| Date & time | Unit (package · class · method) | Feature | Connects to | Status |\n" +
      "| --- | --- | --- | --- | --- |",
    quickRefHeading: "Module map (quick reference)",
    moduleTree: (dir) =>
      [
        `${dir}/`,
        "├─ src/",
        "│  ├─ routes/          # HTTP entrypoints",
        "│  ├─ services/        # business logic",
        "│  ├─ repositories/    # data access",
        "│  ├─ models/          # domain types",
        "│  └─ index.ts         # bootstrap / server wiring",
        "├─ tests/",
        "└─ package.json",
      ].join("\n"),
    bootstrapRow: seedRow,
  },
  frontend: {
    tableHeader:
      "| Date & time | Unit (page / component) | Feature | Connects to | Status |\n" +
      "| --- | --- | --- | --- | --- |",
    quickRefHeading: "Component map (quick reference)",
    moduleTree: (dir) =>
      [
        `${dir}/`,
        "├─ app/               # routes / pages",
        "├─ components/        # reusable UI",
        "├─ lib/               # client helpers, API calls",
        "├─ styles/            # design tokens, globals",
        "└─ package.json",
      ].join("\n"),
    bootstrapRow: seedRow,
  },
  worker: {
    tableHeader:
      "| Date & time | Unit (module · function) | Feature | Connects to | Status |\n" +
      "| --- | --- | --- | --- | --- |",
    quickRefHeading: "Worker map (quick reference)",
    moduleTree: (dir) =>
      [
        `${dir}/`,
        "├─ src/",
        "│  ├─ handlers/       # job / message handlers",
        "│  ├─ jobs/           # scheduled tasks",
        "│  └─ index.ts        # worker bootstrap",
        "└─ package.json",
      ].join("\n"),
    bootstrapRow: seedRow,
  },
};

// ===========================================================================
// 8. DEFAULTS — literal default for every optional scalar token (TOKENS.md §3)
// ===========================================================================

/**
 * The domain-neutral placeholder default for every *optional* scalar token —
 * i.e. every token in TOKENS.md §3 that is not `PROJECT_NAME` (required) and not
 * purely derived from the project name/flags at resolution time. `buildContext`
 * layers explicit `RawInput` values over these, and computes the derived tokens
 * (slugs, ports summary, domains, compose services, doc paths) separately.
 *
 * The per-stack tokens (`MIGRATION_TOOL`, `BACKEND_PROFILE_VAR`,
 * `FRONTEND_API_BASE_VAR`) carry their documented fallback here; `buildContext`
 * recomputes them from the chosen stacks.
 */
export const DEFAULTS = {
  // identity
  PROJECT_TAGLINE: "A structured, Claude-Code-ready project.",
  PROJECT_STATUS: "Planning",
  PROJECT_DOMAIN: "general",
  TIMEZONE: "UTC",
  VERSION: "0.1.0",
  SOURCE_REF: "main",

  // ports
  FRONTEND_PORT: DEFAULT_PORTS.FRONTEND,
  BACKEND_PORT: DEFAULT_PORTS.BACKEND,
  ML_PORT: DEFAULT_PORTS.ML,
  DB_HOST_PORT: DEFAULT_PORTS.DB_HOST,

  // database
  DB_PASSWORD: "__CHANGE_ME__",
  DB_ENGINE: "PostgreSQL",
  POSTGRES_VERSION: "16",
  MIGRATION_TOOL: "Flyway",
  DB_CONVENTIONS:
    "snake_case tables, plural names, UTC timestamps, soft-delete via deleted_at",
  DB_EXTENSIONS: "pgcrypto",

  // stacks / dirs
  BACKEND_DIR: "api",
  FRONTEND_DIR: "web",
  ML_DIR: "ml-service",
  BACKEND_STACK: "Node/TypeScript (Fastify)",
  FRONTEND_STACK: "Next.js + TypeScript",
  ML_BACKEND: "Python/FastAPI",

  // cloud / deploy
  CLOUD_PROVIDER: "AWS",
  API_DOMAIN: "example.com",
  BACKEND_PROFILE_VAR: "NODE_ENV",
  PROD_GUARD_NAME: "ProductionReadinessCheck",
  FRONTEND_API_BASE_VAR: "NEXT_PUBLIC_API_BASE",

  // design
  ACCENT_COLOR: "#4f46e5",
  COLOR_BG: "#0b0e14",
  FONT_SANS: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  FONT_MONO: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  FONT_IMPORT_URL: "",
  BRAND_SOURCE: "system-default",

  // testing / conventions
  TESTING_DIR: "testing",
  RUNNER_CMD: "scripts/dev.ps1",
  STOP_CMD: "scripts/stop-dev.ps1",
  DEV_ADMIN: "admin@example.local / admin12345",
  STATUS_ENUM: "todo,prog,done",
  LAYER_TAGS: "CORE,UI,ML,DB,INFRA,TEST,SEC,DOCS",
  DEFAULT_BRANCHES: "main, develop",
  INFRA_TEARDOWN_HINT: "docker compose down -v",
  COMPOSE_FILE: "docker-compose.yml",

  // relative-link family (repo-root-relative; renderer rewrites per emitting file)
  SECURITY_FINDINGS_PATH: "security/SECURITY-FINDINGS.md",
  CI_WORKFLOW_PATH: ".github/workflows/ci.yml",
  ENV_EXAMPLE_PATH: ".env.example",
  INFRA_DOC_PATH: "developer-docs/INFRA-MANAGEMENT.md",
  TECH_DOC_PATH: "developer-docs/HIGH-LEVEL-DESIGN.md",
  LLD_PATH: "developer-docs/LOW-LEVEL-DESIGN.md",
  TEST_DOCS_PATH: "testing/testing-docs",
  DEV_LOG_RELPATH: "developer-docs/DEVELOPMENT-LOG.md",
} satisfies Partial<ScalarTokens>;
