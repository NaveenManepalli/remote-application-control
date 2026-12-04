// Setup Engine — the context resolver.
//
// `buildContext(RawInput) → Context` is the second stage of the pipeline
// (Collect → **Resolve** → Render, TOKENS.md §2). It turns the CLI's raw answers
// into the fully-defaulted, fully-derived `Context` the renderer consumes:
//   • every scalar token from TOKENS.md §3 (explicit RawInput wins over default),
//   • the three loop arrays — LAYERS, SERVICES, PHASES — with each element shaped
//     so its own keys are the field-token names the renderer binds (TOKENS.md §4),
//   • the four boolean flags (TOKENS.md §5).
//
// Every array element carries BOTH its structural interface fields (Layer /
// Service / Phase — the resolved source of truth) AND the projected `%%FIELD%%`
// tokens as extra keys. The render engine does `Object.assign(frame, element)`,
// so those uppercase keys become the in-loop tokens; the lowercase interface
// fields ride along harmlessly (no template references them, and the stray-token
// guard only matches `%%UPPER…%%`). All derived tokens are resolved to *concrete*
// strings here — never a nested `%%TOKEN%%` — so the single-pass renderer leaves
// nothing behind for the guard to trip on.

import type {
  Context,
  Layer,
  LayerRole,
  Phase,
  RawInput,
  RawLayerInput,
  Service,
} from "./types.js";
import {
  DEFAULTS,
  LOG_ARCHETYPES,
  ROLE_DEFAULTS,
  alnum,
  backendProfileVar,
  frameworkOf,
  frontendApiBaseVar,
  inferRuntime,
  migrationToolFor,
  pascalCase,
  relPath as _relPath,
  runtimeCI,
  slugify,
  snakeCase,
  startCmdFor,
  upperSnake,
} from "./tokens.js";

// Re-export the relative-link helper so callers resolving §3h per emitting file
// can import it from the resolver alongside `buildContext`.
export const relPath = _relPath;

// ---------------------------------------------------------------------------
// Per-loop element token projections (TOKENS.md §4)
// ---------------------------------------------------------------------------

/** The verbatim field tokens bound inside `%%#each LAYERS%%` (§4a). */
interface LayerTokens {
  // direct
  LAYER_ID: string;
  LAYER_DIR: string;
  LAYER_SLUG: string;
  LAYER_DISPLAY_NAME: string;
  LAYER_STACK: string;
  LAYER_ROLE: string;
  LAYER_TAG: string;
  LAYER_PORT: number;
  LAYER_HEALTH_PATH: string;
  LAYER_START_CMD: string;
  LAYER_RUNTIME: string;
  LAYER_ARCHETYPE: string;
  // derived
  LAYER_FRAMEWORK: string;
  RUNTIME_SETUP_ACTION: string;
  RUNTIME_SETUP_WITH: string;
  INSTALL_STEP: string;
  BUILD_STEP: string;
  SMOKE_CMD: string;
  LOG_TABLE_HEADER: string;
  BOOTSTRAP_ROW: string;
  MODULE_TREE: string;
  QUICK_REF_HEADING: string;
}

/** The verbatim field tokens bound inside `%%#each SERVICES%%` (§4b). */
interface ServiceTokens {
  SERVICE_DIR: string;
  SERVICE_ENV: string;
  SERVICE_START_CMD: string;
  SERVICE_LABEL: string;
  SERVICE_URL: string;
  SERVICE_HEALTH_PATH: string;
  SERVICE_PORT: number;
}

/** The verbatim field tokens bound inside `%%#each PHASES%%` (§4c). */
interface PhaseTokens {
  PHASE_ID: string;
  PHASE_NAME: string;
  PHASE_STATUS: string;
  PHASE_DESC: string;
}

/** Resolved element = structural fields + projected field tokens. */
type LayerElement = Layer & LayerTokens;
type ServiceElement = Service & ServiceTokens;
type PhaseElement = Phase & PhaseTokens;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Explicit value wins over its default (mirrors "RawInput value always wins"). */
function pick<T>(override: T | undefined, fallback: T): T {
  return override ?? fallback;
}

/**
 * Serialize a layer's env map to SERVICE_ENV — a POSIX inline export prefix
 * (`KEY=value KEY2=value2`) matching the space the dev.sh runner leaves before
 * the start command. Empty env → empty string. Default-derived layers carry no
 * env, so this is `""` in the common path.
 */
function serializeEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
}

/** The default layer roster when no explicit `layers` are supplied. */
function defaultRoles(ml: boolean): LayerRole[] {
  // Frontend first so SERVICE_PORTS reads "web … · api … · db …" (TOKENS.md §3b).
  return ml ? ["frontend", "backend", "ml"] : ["frontend", "backend"];
}

// ---------------------------------------------------------------------------
// Layer resolution
// ---------------------------------------------------------------------------

/** Directory default for a role, honouring the *_DIR scalar overrides. */
function roleDir(role: LayerRole, dirs: { backend: string; frontend: string; ml: string }): string {
  switch (role) {
    case "backend":
      return dirs.backend;
    case "frontend":
      return dirs.frontend;
    case "ml":
      return dirs.ml;
    default:
      return ROLE_DEFAULTS.worker.dir;
  }
}

/** Stack default for a role, honouring the *_STACK scalar overrides. */
function roleStack(
  role: LayerRole,
  stacks: { backend: string; frontend: string; ml: string },
): string {
  switch (role) {
    case "backend":
      return stacks.backend;
    case "frontend":
      return stacks.frontend;
    case "ml":
      return stacks.ml;
    default:
      return stacks.backend;
  }
}

/** Port default for a role, honouring the *_PORT scalar overrides. */
function rolePort(
  role: LayerRole,
  ports: { backend: number; frontend: number; ml: number },
): number {
  switch (role) {
    case "backend":
      return ports.backend;
    case "frontend":
      return ports.frontend;
    case "ml":
      return ports.ml;
    default:
      return ROLE_DEFAULTS.worker.port;
  }
}

interface ResolveDeps {
  dirs: { backend: string; frontend: string; ml: string };
  stacks: { backend: string; frontend: string; ml: string };
  ports: { backend: number; frontend: number; ml: number };
  scaffoldDate: string;
  timezone: string;
}

/** Turn one RawLayerInput into a fully-resolved LAYERS element (fields + tokens). */
function resolveLayer(raw: RawLayerInput, deps: ResolveDeps): LayerElement {
  const role = raw.role;
  const arche = ROLE_DEFAULTS[role];

  const dir = pick(raw.dir, roleDir(role, deps.dirs));
  const displayName = pick(raw.displayName, arche.displayName);
  const stack = pick(raw.stack, roleStack(role, deps.stacks));
  const runtime = pick(raw.runtime, inferRuntime(stack));
  const tag = pick(raw.tag, arche.tag);
  const port = pick(raw.port, rolePort(role, deps.ports));
  const healthPath = pick(raw.healthPath, arche.healthPath);
  const startCmd = pick(raw.startCmd, startCmdFor(runtime, port));
  const env = pick(raw.env, {});
  const id = role;
  const logSlug = slugify(role);
  const logArchetype = arche.logArchetype;

  const ci = runtimeCI(runtime);
  const log = LOG_ARCHETYPES[logArchetype];

  const fields: Layer = {
    id,
    dir,
    displayName,
    stack,
    role,
    tag,
    port,
    healthPath,
    startCmd,
    env,
    runtime,
    logSlug,
    logArchetype,
  };

  const tokens: LayerTokens = {
    LAYER_ID: id,
    LAYER_DIR: dir,
    LAYER_SLUG: logSlug,
    LAYER_DISPLAY_NAME: displayName,
    LAYER_STACK: stack,
    LAYER_ROLE: role,
    LAYER_TAG: tag,
    LAYER_PORT: port,
    LAYER_HEALTH_PATH: healthPath,
    LAYER_START_CMD: startCmd,
    LAYER_RUNTIME: runtime,
    LAYER_ARCHETYPE: logArchetype,
    LAYER_FRAMEWORK: frameworkOf(stack),
    RUNTIME_SETUP_ACTION: ci.setupAction,
    RUNTIME_SETUP_WITH: ci.setupWith,
    INSTALL_STEP: ci.install,
    BUILD_STEP: ci.build,
    SMOKE_CMD: `curl -fsS http://localhost:${port}${healthPath}`,
    LOG_TABLE_HEADER: log.tableHeader,
    BOOTSTRAP_ROW: log.bootstrapRow({ date: deps.scaffoldDate, tz: deps.timezone, displayName }),
    MODULE_TREE: log.moduleTree(dir),
    QUICK_REF_HEADING: log.quickRefHeading,
  };

  return { ...fields, ...tokens };
}

/** Project a runnable layer into a SERVICES element (fields + tokens). */
function toService(layer: LayerElement): ServiceElement {
  const url = `http://localhost:${layer.port}`;
  const serviceEnv = serializeEnv(layer.env);

  const fields: Service = {
    dir: layer.dir,
    env: layer.env,
    startCmd: layer.startCmd,
    label: layer.displayName,
    url,
    healthPath: layer.healthPath,
    port: layer.port,
  };

  const tokens: ServiceTokens = {
    SERVICE_DIR: layer.dir,
    SERVICE_ENV: serviceEnv,
    SERVICE_START_CMD: layer.startCmd,
    SERVICE_LABEL: layer.displayName,
    SERVICE_URL: url,
    SERVICE_HEALTH_PATH: layer.healthPath,
    SERVICE_PORT: layer.port,
  };

  return { ...fields, ...tokens };
}

/** Attach the PHASE_* field tokens onto a Phase. */
function toPhaseElement(p: Phase): PhaseElement {
  return {
    ...p,
    PHASE_ID: p.id,
    PHASE_NAME: p.name,
    PHASE_STATUS: p.status,
    PHASE_DESC: p.desc,
  };
}

/** The seeded default phase (TOKENS.md §4c / task spec). */
const DEFAULT_PHASE: Phase = {
  id: "M0",
  name: "Foundations",
  status: "prog",
  desc: "Repo, scaffold, CLAUDE.md, CI.",
};

// ---------------------------------------------------------------------------
// buildContext
// ---------------------------------------------------------------------------

/**
 * Resolve raw CLI answers into the fully-defaulted, fully-derived render Context.
 * Only `input.projectName` is required; every other token is defaulted (TOKENS.md
 * §3) or derived. Explicit `RawInput` values always win over their default.
 */
export function buildContext(input: RawInput): Context {
  // --- identity ---
  const PROJECT_NAME = input.projectName;
  const PROJECT_SLUG = slugify(PROJECT_NAME);
  const PROJECT_NAME_PASCAL = pascalCase(PROJECT_NAME);
  const PROJECT_DIR = PROJECT_SLUG;
  const ENV_PREFIX = pick(input.envPrefix, upperSnake(PROJECT_SLUG));
  const SCAFFOLD_DATE = new Date().toISOString().slice(0, 10);
  const TIMEZONE = pick(input.timezone, DEFAULTS.TIMEZONE);

  // --- ports ---
  const FRONTEND_PORT = pick(input.frontendPort, DEFAULTS.FRONTEND_PORT);
  const BACKEND_PORT = pick(input.backendPort, DEFAULTS.BACKEND_PORT);
  const ML_PORT = pick(input.mlPort, DEFAULTS.ML_PORT);
  const DB_HOST_PORT = pick(input.dbHostPort, DEFAULTS.DB_HOST_PORT);

  // --- stacks / dirs ---
  const BACKEND_DIR = pick(input.backendDir, DEFAULTS.BACKEND_DIR);
  const FRONTEND_DIR = pick(input.frontendDir, DEFAULTS.FRONTEND_DIR);
  const ML_DIR = pick(input.mlDir, DEFAULTS.ML_DIR);
  const BACKEND_STACK = pick(input.backendStack, DEFAULTS.BACKEND_STACK);
  const FRONTEND_STACK = pick(input.frontendStack, DEFAULTS.FRONTEND_STACK);
  const ML_BACKEND = pick(input.mlBackend, DEFAULTS.ML_BACKEND);
  const BASE_PACKAGE = pick(input.basePackage, `com.${alnum(PROJECT_SLUG)}`);

  // --- database ---
  const DB_NAME = pick(input.dbName, snakeCase(PROJECT_SLUG));
  const DB_USER = pick(input.dbUser, DB_NAME);
  const DB_PASSWORD = pick(input.dbPassword, DEFAULTS.DB_PASSWORD);
  const DB_ENGINE = pick(input.dbEngine, DEFAULTS.DB_ENGINE);
  const POSTGRES_VERSION = pick(input.postgresVersion, DEFAULTS.POSTGRES_VERSION);
  const MIGRATION_TOOL = pick(input.migrationTool, migrationToolFor(BACKEND_STACK));

  // --- cloud / deploy ---
  const CLOUD_PROVIDER = pick(input.cloudProvider, DEFAULTS.CLOUD_PROVIDER);
  const API_DOMAIN = pick(input.apiDomain, DEFAULTS.API_DOMAIN);
  const PROD_APP_DOMAIN = pick(input.prodAppDomain, `app.${API_DOMAIN}`);
  const PROD_API_DOMAIN = pick(input.prodApiDomain, `api.${API_DOMAIN}`);
  const BACKEND_PROFILE_VAR = backendProfileVar(BACKEND_STACK);
  const FRONTEND_API_BASE_VAR = frontendApiBaseVar(FRONTEND_STACK);

  // --- design ---
  const ACCENT_COLOR = pick(input.accentColor, DEFAULTS.ACCENT_COLOR);
  const COLOR_BG = pick(input.colorBg, DEFAULTS.COLOR_BG);
  const FONT_SANS = pick(input.fontSans, DEFAULTS.FONT_SANS);
  const FONT_MONO = pick(input.fontMono, DEFAULTS.FONT_MONO);
  const BRAND_SOURCE = pick(input.brandSource, DEFAULTS.BRAND_SOURCE);

  // --- testing / conventions ---
  const TESTING_DIR = DEFAULTS.TESTING_DIR;

  // --- flags (compute ML before building the default layer roster) ---
  const explicit = input.layers && input.layers.length > 0 ? input.layers : undefined;
  const ML = pick(
    input.ml,
    explicit ? explicit.some((l) => l.role === "ml") : false,
  );
  const OBJECT_STORE = pick(input.objectStore, false);
  const QUEUE = pick(input.queue, false);
  const WITH_DEMO = pick(input.withDemo, false);

  // --- layers / services / phases ---
  const deps: ResolveDeps = {
    dirs: { backend: BACKEND_DIR, frontend: FRONTEND_DIR, ml: ML_DIR },
    stacks: { backend: BACKEND_STACK, frontend: FRONTEND_STACK, ml: ML_BACKEND },
    ports: { backend: BACKEND_PORT, frontend: FRONTEND_PORT, ml: ML_PORT },
    scaffoldDate: SCAFFOLD_DATE,
    timezone: TIMEZONE,
  };

  const rawLayers: RawLayerInput[] =
    explicit ?? defaultRoles(ML).map((role) => ({ role }));

  const LAYERS: LayerElement[] = rawLayers.map((raw) => resolveLayer(raw, deps));
  const SERVICES: ServiceElement[] = LAYERS.map(toService);
  const PHASES: PhaseElement[] = pick(input.phases, [DEFAULT_PHASE]).map(toPhaseElement);

  // --- derived scalar summaries ---
  const SERVICE_PORTS =
    [...SERVICES.map((s) => `${s.dir} ${s.port}`), `db ${DB_HOST_PORT}`].join(" · ");

  const INFRA_COMPOSE_SERVICES = [
    "postgres",
    ...(OBJECT_STORE ? ["minio"] : []),
    ...(QUEUE ? ["rabbitmq"] : []),
  ].join(" ");

  // Relative-link tokens that embed other tokens must be resolved to concrete
  // strings here (the renderer is single-pass and would otherwise leave a nested
  // %%TOKEN%% for the stray-token guard to reject).
  const MASTER_DOC = `docs/${PROJECT_NAME_PASCAL}-Technical-Documentation.md`;
  const DECISIONS_DOC = `${MASTER_DOC}#decisions-log`;
  const CSS_TOKENS_PATH = `${FRONTEND_DIR}/styles/tokens.css`;
  const TEST_DOCS_PATH = `${TESTING_DIR}/testing-docs`;

  return {
    // base identity
    PROJECT_NAME,
    PROJECT_SLUG,
    PROJECT_NAME_PASCAL,
    PROJECT_DIR,
    ENV_PREFIX,
    PROJECT_TAGLINE: pick(input.tagline, DEFAULTS.PROJECT_TAGLINE),
    PROJECT_STATUS: pick(input.status, DEFAULTS.PROJECT_STATUS),
    PROJECT_DOMAIN: pick(input.domain, DEFAULTS.PROJECT_DOMAIN),
    SCAFFOLD_DATE,
    TIMEZONE,
    VERSION: pick(input.version, DEFAULTS.VERSION),
    SOURCE_REF: pick(input.sourceRef, DEFAULTS.SOURCE_REF),

    // ports
    FRONTEND_PORT,
    BACKEND_PORT,
    ML_PORT,
    DB_HOST_PORT,
    SERVICE_PORTS,

    // database
    DB_NAME,
    DB_USER,
    DB_PASSWORD,
    DB_ENGINE,
    POSTGRES_VERSION,
    MIGRATION_TOOL,
    DB_CONVENTIONS: DEFAULTS.DB_CONVENTIONS,
    DB_EXTENSIONS: DEFAULTS.DB_EXTENSIONS,

    // stacks / dirs
    BACKEND_DIR,
    FRONTEND_DIR,
    ML_DIR,
    BACKEND_STACK,
    FRONTEND_STACK,
    ML_BACKEND,
    BASE_PACKAGE,

    // cloud / deploy
    CLOUD_PROVIDER,
    API_DOMAIN,
    PROD_APP_DOMAIN,
    PROD_API_DOMAIN,
    BACKEND_PROFILE_VAR,
    PROD_GUARD_NAME: DEFAULTS.PROD_GUARD_NAME,
    FRONTEND_API_BASE_VAR,

    // design
    ACCENT_COLOR,
    COLOR_BG,
    FONT_SANS,
    FONT_MONO,
    FONT_IMPORT_URL: DEFAULTS.FONT_IMPORT_URL,
    BRAND_SOURCE,

    // testing / conventions
    TESTING_DIR,
    RUNNER_CMD: DEFAULTS.RUNNER_CMD,
    STOP_CMD: DEFAULTS.STOP_CMD,
    DEV_ADMIN: DEFAULTS.DEV_ADMIN,
    STATUS_ENUM: DEFAULTS.STATUS_ENUM,
    LAYER_TAGS: DEFAULTS.LAYER_TAGS,
    DEFAULT_BRANCHES: DEFAULTS.DEFAULT_BRANCHES,
    INFRA_COMPOSE_SERVICES,
    INFRA_TEARDOWN_HINT: DEFAULTS.INFRA_TEARDOWN_HINT,
    COMPOSE_FILE: DEFAULTS.COMPOSE_FILE,

    // relative-link family
    SECURITY_FINDINGS_PATH: DEFAULTS.SECURITY_FINDINGS_PATH,
    CI_WORKFLOW_PATH: DEFAULTS.CI_WORKFLOW_PATH,
    ENV_EXAMPLE_PATH: DEFAULTS.ENV_EXAMPLE_PATH,
    INFRA_DOC_PATH: DEFAULTS.INFRA_DOC_PATH,
    TECH_DOC_PATH: DEFAULTS.TECH_DOC_PATH,
    LLD_PATH: DEFAULTS.LLD_PATH,
    TEST_DOCS_PATH,
    DEV_LOG_RELPATH: DEFAULTS.DEV_LOG_RELPATH,
    MASTER_DOC,
    DECISIONS_DOC,
    CSS_TOKENS_PATH,

    // flags
    ML,
    OBJECT_STORE,
    QUEUE,
    WITH_DEMO,

    // loop arrays (elements carry their §4 field tokens as extra keys)
    LAYERS,
    SERVICES,
    PHASES,
  };
}
