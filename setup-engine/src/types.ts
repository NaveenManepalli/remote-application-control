// Setup Engine — shared types.
//
// This module is the single source of truth for the shapes every CLI module
// imports: the wizard/CLI collects a `RawInput`, resolution turns it into a
// fully-defaulted `Context`, and the renderer substitutes that `Context` into
// the %%TOKEN%% templates.
//
// The token vocabulary itself is frozen in ./../TOKENS.md. Field comments below
// name the token each field projects to so this file and TOKENS.md never drift.
// If you add a field here, add its token there (and vice-versa).

// ---------------------------------------------------------------------------
// Enums / unions
// ---------------------------------------------------------------------------

/** The functional role a project layer plays. Drives ports, CI and log shapes. */
export type LayerRole = "backend" | "frontend" | "ml" | "worker";

/**
 * The log/CI archetype a layer is rendered as. Narrower than LayerRole: an "ml"
 * layer logs like a "backend", so it collapses to one of three archetypes.
 * Projected as the per-layer token LAYER_ARCHETYPE.
 */
export type LogArchetype = "backend" | "frontend" | "worker";

/** Phase / dashboard status enum. Projected as PHASE_STATUS; see STATUS_ENUM. */
export type PhaseStatus = "todo" | "prog" | "done";

// ---------------------------------------------------------------------------
// Array element types (the three loops)
// ---------------------------------------------------------------------------

/**
 * One project layer (source directory + runnable stack). The renderer iterates
 * `Context.LAYERS` for `%%#each LAYERS%% … %%/each%%` and for per-layer output
 * paths (e.g. developer-docs/logs/%%LAYER_SLUG%%-log.md).
 *
 * The fields below are the resolved source of truth. Several loop tokens
 * (LAYER_FRAMEWORK, RUNTIME_SETUP_ACTION, INSTALL_STEP, LOG_TABLE_HEADER, …) are
 * *derived* from these during resolution/rendering — see TOKENS.md §Loops.
 */
export interface Layer {
  /** LAYER_ID — stable key, e.g. "backend". */
  id: string;
  /** LAYER_DIR — source directory, e.g. "api". */
  dir: string;
  /** LAYER_DISPLAY_NAME — human label, e.g. "Backend API". */
  displayName: string;
  /** LAYER_STACK — full stack string, e.g. "Node/TypeScript (Fastify)". */
  stack: string;
  /** LAYER_ROLE — functional role. */
  role: LayerRole;
  /** LAYER_TAG — one of LAYER_TAGS (CORE, UI, ML, DB, INFRA, TEST, SEC, DOCS). */
  tag: string;
  /** LAYER_PORT — dev port this layer listens on. */
  port: number;
  /** LAYER_HEALTH_PATH — health/readiness path, e.g. "/health". */
  healthPath: string;
  /** LAYER_START_CMD — dev start command, e.g. "npm run dev". */
  startCmd: string;
  /** Per-layer environment variables (serialized into SERVICE_ENV / .env docs). */
  env: Record<string, string>;
  /** LAYER_RUNTIME — runtime family, e.g. "node" | "python" | "java". */
  runtime: string;
  /** LAYER_SLUG — filename-safe slug used for logs/<slug>-log.md. */
  logSlug: string;
  /** LAYER_ARCHETYPE — which log/CI shape this layer is rendered as. */
  logArchetype: LogArchetype;
}

/**
 * Dev-runner projection of a runnable Layer. The renderer iterates
 * `Context.SERVICES` for `%%#each SERVICES%% … %%/each%%` inside dev/stop
 * scripts and infra docs. One Service per launchable Layer.
 */
export interface Service {
  /** SERVICE_DIR — working directory, mirrors Layer.dir. */
  dir: string;
  /** SERVICE_ENV — env vars the runner exports for this service. */
  env: Record<string, string>;
  /** SERVICE_START_CMD — command the runner executes, mirrors Layer.startCmd. */
  startCmd: string;
  /** SERVICE_LABEL — window/label text, mirrors Layer.displayName. */
  label: string;
  /** SERVICE_URL — local URL, e.g. "http://localhost:3000". */
  url: string;
  /** SERVICE_HEALTH_PATH — health path, mirrors Layer.healthPath. */
  healthPath: string;
  /** SERVICE_PORT — port, mirrors Layer.port. */
  port: number;
}

/**
 * One build phase / milestone. The renderer iterates `Context.PHASES` for
 * `%%#each PHASES%% … %%/each%%` in the dashboard, dev log and roadmap.
 */
export interface Phase {
  /** PHASE_ID — short id, e.g. "M0". */
  id: string;
  /** PHASE_NAME — name, e.g. "Foundations". */
  name: string;
  /** PHASE_STATUS — todo | prog | done. */
  status: PhaseStatus;
  /** PHASE_DESC — one-line description. */
  desc: string;
}

// ---------------------------------------------------------------------------
// Scalar tokens (the flat record)
// ---------------------------------------------------------------------------

/**
 * Every scalar %%TOKEN%%, strongly typed. Ports are numbers; everything else is
 * a string. Keys here are the token names verbatim. This interface is the
 * machine-checkable half of TOKENS.md §Scalars — keep them in sync.
 */
export interface ScalarTokens {
  // --- base identity ---
  PROJECT_NAME: string;
  PROJECT_SLUG: string;
  PROJECT_NAME_PASCAL: string;
  PROJECT_DIR: string;
  ENV_PREFIX: string;
  PROJECT_TAGLINE: string;
  PROJECT_STATUS: string;
  PROJECT_DOMAIN: string;
  SCAFFOLD_DATE: string;
  TIMEZONE: string;
  VERSION: string;
  SOURCE_REF: string;

  // --- ports ---
  FRONTEND_PORT: number;
  BACKEND_PORT: number;
  ML_PORT: number;
  DB_HOST_PORT: number;
  SERVICE_PORTS: string;

  // --- database ---
  DB_NAME: string;
  DB_USER: string;
  DB_PASSWORD: string;
  DB_ENGINE: string;
  POSTGRES_VERSION: string;
  MIGRATION_TOOL: string;
  DB_CONVENTIONS: string;
  DB_EXTENSIONS: string;

  // --- stacks / dirs ---
  BACKEND_DIR: string;
  FRONTEND_DIR: string;
  ML_DIR: string;
  BACKEND_STACK: string;
  FRONTEND_STACK: string;
  ML_BACKEND: string;
  BASE_PACKAGE: string;

  // --- cloud / deploy ---
  CLOUD_PROVIDER: string;
  API_DOMAIN: string;
  PROD_APP_DOMAIN: string;
  PROD_API_DOMAIN: string;
  BACKEND_PROFILE_VAR: string;
  PROD_GUARD_NAME: string;
  FRONTEND_API_BASE_VAR: string;

  // --- design ---
  ACCENT_COLOR: string;
  COLOR_BG: string;
  FONT_SANS: string;
  FONT_MONO: string;
  FONT_IMPORT_URL: string;
  BRAND_SOURCE: string;

  // --- testing / conventions ---
  TESTING_DIR: string;
  RUNNER_CMD: string;
  STOP_CMD: string;
  DEV_ADMIN: string;
  STATUS_ENUM: string;
  LAYER_TAGS: string;
  DEFAULT_BRANCHES: string;
  INFRA_COMPOSE_SERVICES: string;
  INFRA_TEARDOWN_HINT: string;
  COMPOSE_FILE: string;

  // --- relative-link family (repo-root-relative; renderer rewrites per file) ---
  SECURITY_FINDINGS_PATH: string;
  CI_WORKFLOW_PATH: string;
  ENV_EXAMPLE_PATH: string;
  INFRA_DOC_PATH: string;
  TECH_DOC_PATH: string;
  LLD_PATH: string;
  TEST_DOCS_PATH: string;
  DEV_LOG_RELPATH: string;
  MASTER_DOC: string;
  DECISIONS_DOC: string;
  CSS_TOKENS_PATH: string;
}

/** The four boolean conditional flags used by `%%#if FLAG%% … %%/if%%`. */
export interface ContextFlags {
  /** ML — project includes an ML/inference layer. */
  ML: boolean;
  /** OBJECT_STORE — project includes object storage (MinIO/S3). */
  OBJECT_STORE: boolean;
  /** QUEUE — project includes a message queue (RabbitMQ/Redis streams). */
  QUEUE: boolean;
  /** WITH_DEMO — seed one illustrative demo slice so the scaffold self-documents. */
  WITH_DEMO: boolean;
}

// ---------------------------------------------------------------------------
// Context (what the renderer consumes)
// ---------------------------------------------------------------------------

/**
 * The fully-resolved render context: every scalar token, the three loop arrays,
 * and the four boolean flags. Produced by resolving a `RawInput`; consumed by
 * the renderer. This is a flat bag keyed by token name.
 */
export interface Context extends ScalarTokens, ContextFlags {
  /** Iterated by %%#each LAYERS%%. */
  LAYERS: Layer[];
  /** Iterated by %%#each SERVICES%%. */
  SERVICES: Service[];
  /** Iterated by %%#each PHASES%%. */
  PHASES: Phase[];
}

// ---------------------------------------------------------------------------
// RawInput (what the CLI/wizard collects, pre-resolution)
// ---------------------------------------------------------------------------

/** A layer as the user describes it, before defaults/derivation are applied. */
export interface RawLayerInput {
  role: LayerRole;
  dir?: string;
  displayName?: string;
  stack?: string;
  runtime?: string;
  tag?: string;
  port?: number;
  healthPath?: string;
  startCmd?: string;
  env?: Record<string, string>;
}

/**
 * The raw answers the CLI/wizard gathers. Only `projectName` is required;
 * resolution fills every other token from defaults and derivations (see
 * TOKENS.md). Anything supplied here overrides its computed default.
 */
export interface RawInput {
  /** Required. Human-readable project name; everything else can derive from it. */
  projectName: string;

  // identity overrides
  tagline?: string;
  status?: string;
  domain?: string;
  envPrefix?: string;
  timezone?: string;
  version?: string;
  sourceRef?: string;

  // stacks / dirs
  backendStack?: string;
  frontendStack?: string;
  mlBackend?: string;
  backendDir?: string;
  frontendDir?: string;
  mlDir?: string;
  basePackage?: string;

  // ports
  frontendPort?: number;
  backendPort?: number;
  mlPort?: number;
  dbHostPort?: number;

  // database
  dbName?: string;
  dbUser?: string;
  dbPassword?: string;
  dbEngine?: string;
  postgresVersion?: string;
  migrationTool?: string;

  // cloud / deploy
  cloudProvider?: string;
  apiDomain?: string;
  prodAppDomain?: string;
  prodApiDomain?: string;

  // design
  accentColor?: string;
  colorBg?: string;
  fontSans?: string;
  fontMono?: string;
  brandSource?: string;

  // conditional flags
  ml?: boolean;
  objectStore?: boolean;
  queue?: boolean;
  withDemo?: boolean;

  // explicit overrides for the loop arrays (else derived from stacks + flags)
  layers?: RawLayerInput[];
  phases?: Phase[];
}
