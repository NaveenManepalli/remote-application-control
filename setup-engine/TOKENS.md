# TOKENS.md — the Setup Engine's frozen token contract

> **This is the authoritative vocabulary.** Every template author and the
> `context.ts` resolver read this file. A template may use **only** the tokens,
> loops and flags defined here. Using a token the CLI does not populate makes
> generation **abort** (see the stray-token guard). Need a new token? Add it here
> first (and to `src/types.ts`), never inline.
>
> Machine-checkable mirror: `src/types.ts` (`ScalarTokens`, `Layer`, `Service`,
> `Phase`, `ContextFlags`, `Context`). Keep the two in lockstep.

---

## 1. Delimiter spec

This project uses **`%%…%%`** delimiters — **never** `{{ }}` (it collides with
GitHub Actions `${{ }}` and shell `${ }`). `%%` never legitimately appears in
generated output, which is what makes the guard below safe.

| Construct | Syntax | Meaning |
|-----------|--------|---------|
| **Scalar** | `%%TOKEN%%` | Replaced by the string/number value of `Context[TOKEN]`. |
| **Loop** | `%%#each LIST%%` … `%%/each%%` | Repeats the body once per element of `Context[LIST]` (`LAYERS`, `SERVICES`, or `PHASES`), binding that element's **field tokens** (see §4) inside the body. |
| **Conditional** | `%%#if FLAG%%` … `%%/if%%` | Emits the body only when the boolean `Context[FLAG]` is `true` (`ML`, `OBJECT_STORE`, `QUEUE`, `WITH_DEMO`). |
| **Filename token** | `%%TOKEN%%` **in the output path** | Scalar or per-layer field tokens are also substituted in the emitted file **path** — e.g. `docs/%%PROJECT_NAME_PASCAL%%-Technical-Documentation.md`, `developer-docs/logs/%%LAYER_SLUG%%-log.md`, `%%LAYER_DIR%%/…`. |

Notes:
- Loops and conditionals may **not** be nested inside one another in v1 (keep
  templates flat; compose at the resolver instead).
- Inside a `%%#each%%` body you may use that loop's field tokens **and** any
  scalar token — scalars remain in scope.
- Per-layer **file fan-out**: a template whose path contains a `LAYER_*` token is
  emitted **once per element of `LAYERS`**, with that element's field tokens bound
  into both the path and the body.

### Stray-token guard (mandatory)

After a file's path and body are fully rendered, scan both with:

```
/%%[A-Z0-9_#\/]/
```

If it matches **anything**, generation **aborts** with the offending file + token
— an unresolved/misspelled token or an unpopulated context value. Nothing is
written to disk on abort. This is the contract's enforcement mechanism: staying
inside this file is the only way to pass the guard.

---

## 2. How the renderer resolves each (shared mental model)

One pipeline, same model for CLI authors and template authors:

1. **Collect** — the CLI/wizard gathers a `RawInput` (`src/types.ts`). Only
   `projectName` is required.
2. **Resolve** — `resolve(RawInput) → Context`:
   - fills every scalar token from the **default** in §3 (an explicit `RawInput`
     value always wins over its default),
   - **derives** slugs, ports, domains, and the relative-link paths,
   - builds **`LAYERS`** from the chosen stacks + flags, **projects `SERVICES`**
     from the runnable layers, and seeds **`PHASES`**,
   - computes the per-layer **projection** tokens (§4: `LAYER_FRAMEWORK`,
     `RUNTIME_SETUP_ACTION`, `INSTALL_STEP`, `LOG_TABLE_HEADER`, …).
3. **Render** each template `render(text, Context, outPath)`:
   1. expand `%%#each LIST%%…%%/each%%` (bind field tokens per element),
   2. evaluate `%%#if FLAG%%…%%/if%%`,
   3. substitute scalar `%%TOKEN%%` from `Context`,
   4. rewrite **relative-link** tokens (§3f) to be relative to `outPath`'s dir,
   5. substitute filename tokens in `outPath` (fan out per layer if a `LAYER_*`
      token is present),
   6. run the **stray-token guard** on path + body; abort if it matches.

---

## 3. Scalar tokens

`NAME | meaning | derivation / default`. Ports are numbers; all others strings.
Defaults are **domain-neutral placeholders** — safe to ship, meaningless enough
to obviously need review.

### 3a. Base identity

| Token | Meaning | Derivation / default |
|-------|---------|----------------------|
| `PROJECT_NAME` | Human-readable project name. | **Required** (no default). |
| `PROJECT_SLUG` | kebab-case identifier. | `kebab-case(PROJECT_NAME)` → e.g. `acme-platform`. |
| `PROJECT_NAME_PASCAL` | PascalCase name (file names, class names). | `PascalCase(PROJECT_NAME)` → e.g. `AcmePlatform`. |
| `PROJECT_DIR` | Output folder name for the scaffold. | `= PROJECT_SLUG`. |
| `ENV_PREFIX` | UPPER_SNAKE prefix for env vars, e.g. `${ENV_PREFIX}_WEB_ORIGINS`. | `UPPER_SNAKE(PROJECT_SLUG)` → e.g. `ACME_PLATFORM`. |
| `PROJECT_TAGLINE` | One-line pitch. | Default `"A structured, Claude-Code-ready project."` |
| `PROJECT_STATUS` | Lifecycle label. | Default `"Planning"` (Planning · Building · Beta · Live). |
| `PROJECT_DOMAIN` | Problem domain (neutral). | Default `"general"`. |
| `SCAFFOLD_DATE` | Generation date. | `today()` in `YYYY-MM-DD`. |
| `TIMEZONE` | IANA timezone for logs/dates. | Default `"UTC"`. |
| `VERSION` | Scaffold/app semver. | Default `"0.1.0"`. |
| `SOURCE_REF` | Git ref / source-of-record. | Default `"main"`. |

### 3b. Ports

| Token | Meaning | Derivation / default |
|-------|---------|----------------------|
| `FRONTEND_PORT` | Web/frontend dev port. | `3000`. |
| `BACKEND_PORT` | Backend/API dev port. | `8088`. |
| `ML_PORT` | ML service dev port. | `8011`. |
| `DB_HOST_PORT` | Host-mapped database port. | `5544`. |
| `SERVICE_PORTS` | Rendered one-line port summary. | Derived from `SERVICES`, e.g. `"web 3000 · api 8088 · db 5544"`. |

> Chosen off the common defaults (8080/8000/5432/3000-collisions) to avoid clashing
> with other local services. **Retired:** `PRIMARY_PORT` was ambiguous — always use
> `FRONTEND_PORT` / `BACKEND_PORT` explicitly.

### 3c. Database

| Token | Meaning | Derivation / default |
|-------|---------|----------------------|
| `DB_NAME` | Database name. | `snake_case(PROJECT_SLUG)` → e.g. `acme_platform`. |
| `DB_USER` | DB user. | `= DB_NAME`. |
| `DB_PASSWORD` | DB password (dev placeholder only). | `"__CHANGE_ME__"` — never a real secret. |
| `DB_ENGINE` | Engine display name. | `"PostgreSQL"`. |
| `POSTGRES_VERSION` | Engine major version. | `"16"`. |
| `MIGRATION_TOOL` | Schema-migration tool. | Per `BACKEND_STACK`; default `"Flyway"`. |
| `DB_CONVENTIONS` | One-line schema conventions. | Default `"snake_case tables, plural names, UTC timestamps, soft-delete via deleted_at"`. |
| `DB_EXTENSIONS` | Comma-separated extensions to enable. | Default `"pgcrypto"`. |

### 3d. Stacks / directories

| Token | Meaning | Derivation / default |
|-------|---------|----------------------|
| `BACKEND_DIR` | Backend source dir. | `"api"`. |
| `FRONTEND_DIR` | Frontend source dir. | `"web"`. |
| `ML_DIR` | ML service dir. | `"ml-service"`. |
| `BACKEND_STACK` | Backend stack string. | `"Node/TypeScript (Fastify)"`. |
| `FRONTEND_STACK` | Frontend stack string. | `"Next.js + TypeScript"`. |
| `ML_BACKEND` | ML stack string. | `"Python/FastAPI"`. |
| `BASE_PACKAGE` | Base package/namespace (JVM/.NET stacks). | `"com." + alnum(PROJECT_SLUG)` → e.g. `com.acmeplatform`. |

### 3e. Cloud / deploy

| Token | Meaning | Derivation / default |
|-------|---------|----------------------|
| `CLOUD_PROVIDER` | Target cloud. | `"AWS"`. |
| `API_DOMAIN` | Apex/brand domain the subdomains hang off. | `"example.com"`. |
| `PROD_APP_DOMAIN` | Production web FQDN. | `"app." + API_DOMAIN` → `app.example.com`. |
| `PROD_API_DOMAIN` | Production API FQDN. | `"api." + API_DOMAIN` → `api.example.com`. |
| `BACKEND_PROFILE_VAR` | Env var selecting the backend runtime profile. | Per stack; default `"NODE_ENV"` (Spring: `SPRING_PROFILES_ACTIVE`). |
| `PROD_GUARD_NAME` | Name of the prod-readiness check that refuses dev defaults. | `"ProductionReadinessCheck"`. |
| `FRONTEND_API_BASE_VAR` | Env var the frontend reads for its API base URL. | Per frontend stack; default `"NEXT_PUBLIC_API_BASE"`. |

### 3f. Design

| Token | Meaning | Derivation / default |
|-------|---------|----------------------|
| `ACCENT_COLOR` | Primary accent (hex). | `"#4f46e5"`. |
| `COLOR_BG` | Base background (hex). | `"#0b0e14"`. |
| `FONT_SANS` | Sans font stack. | `"system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"`. |
| `FONT_MONO` | Mono font stack. | `"ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"`. |
| `FONT_IMPORT_URL` | Web-font import URL. | Default `""` — **system-font fallback, offline** (no external fetch). |
| `BRAND_SOURCE` | Where brand tokens came from. | `"system-default"`. |

### 3g. Testing / conventions

| Token | Meaning | Derivation / default |
|-------|---------|----------------------|
| `TESTING_DIR` | Test-app directory. | `"testing"`. |
| `RUNNER_CMD` | One-command dev-runner invocation. | `"scripts/dev.ps1"` (POSIX mirror: `scripts/dev.sh`). |
| `STOP_CMD` | Stop-the-stack command. | `"scripts/stop-dev.ps1"` (POSIX: `scripts/stop-dev.sh`). |
| `DEV_ADMIN` | Seeded dev admin credential (dev-only). | `"admin@example.local / admin12345"` — never valid in prod. |
| `STATUS_ENUM` | Allowed phase/dashboard statuses. | `"todo,prog,done"`. |
| `LAYER_TAGS` | Allowed dev-log layer tags. | `"CORE,UI,ML,DB,INFRA,TEST,SEC,DOCS"`. |
| `DEFAULT_BRANCHES` | Git branch convention. | `"main, develop"`. |
| `INFRA_COMPOSE_SERVICES` | Compose services list. | `"postgres"` + `minio` if `OBJECT_STORE` + `rabbitmq` if `QUEUE`. |
| `INFRA_TEARDOWN_HINT` | Tear-down command. | `"docker compose down -v"`. |
| `COMPOSE_FILE` | Compose file name. | `"docker-compose.yml"`. |

### 3h. Relative-link family

Each default below is the **repo-root-relative** path. The renderer **rewrites**
it to be relative to the emitting file's directory (a file at repo root emits it
verbatim; `deploy/…` and `developer-docs/…` files get a `../` prefix, etc.). This
keeps every cross-link correct regardless of which template embeds it.

| Token | Meaning | Default (repo-root-relative) |
|-------|---------|------------------------------|
| `SECURITY_FINDINGS_PATH` | Security findings log. | `security/SECURITY-FINDINGS.md` |
| `CI_WORKFLOW_PATH` | CI workflow. | `.github/workflows/ci.yml` |
| `ENV_EXAMPLE_PATH` | Env reference. | `.env.example` |
| `INFRA_DOC_PATH` | Infra/ports/deploy notes. | `developer-docs/INFRA-MANAGEMENT.md` |
| `TECH_DOC_PATH` | High-level design doc. | `developer-docs/HIGH-LEVEL-DESIGN.md` |
| `LLD_PATH` | Low-level design doc. | `developer-docs/LOW-LEVEL-DESIGN.md` |
| `TEST_DOCS_PATH` | Frozen test-report folder. | `testing/testing-docs` |
| `DEV_LOG_RELPATH` | Development log. | `developer-docs/DEVELOPMENT-LOG.md` |
| `MASTER_DOC` | Master product/technical spec. | `docs/%%PROJECT_NAME_PASCAL%%-Technical-Documentation.md` |
| `DECISIONS_DOC` | Decisions log (section of the master spec). | `docs/%%PROJECT_NAME_PASCAL%%-Technical-Documentation.md#decisions-log` |
| `CSS_TOKENS_PATH` | Frontend CSS design-tokens file. | `%%FRONTEND_DIR%%/styles/tokens.css` |

---

## 4. Loops (three) and their field tokens

Field-token names below are **verbatim** — templates and `context.ts` must agree
on exactly these. The loop iterates its `Context` array; each field token binds to
one element for the duration of the body (and per-layer output path).

### 4a. `%%#each LAYERS%% … %%/each%%` — over `Context.LAYERS: Layer[]`

**Direct** (straight from the `Layer` object):

| Field token | Source (`Layer.…`) |
|-------------|--------------------|
| `LAYER_ID` | `id` |
| `LAYER_DIR` | `dir` |
| `LAYER_SLUG` | `logSlug` |
| `LAYER_DISPLAY_NAME` | `displayName` |
| `LAYER_STACK` | `stack` |
| `LAYER_ROLE` | `role` |
| `LAYER_TAG` | `tag` |
| `LAYER_PORT` | `port` |
| `LAYER_HEALTH_PATH` | `healthPath` |
| `LAYER_START_CMD` | `startCmd` |
| `LAYER_RUNTIME` | `runtime` |
| `LAYER_ARCHETYPE` | `logArchetype` |

**Derived** — computed at resolution from the layer's core fields (`runtime`,
`stack`, `port`, `healthPath`, `logArchetype`):

| Field token | Derivation |
|-------------|-----------|
| `LAYER_FRAMEWORK` | Framework portion of `stack` (e.g. `"Next.js + TypeScript"` → `Next.js`). |
| `RUNTIME_SETUP_ACTION` | CI setup action for `runtime` (node → `actions/setup-node`, python → `actions/setup-python`, java → `actions/setup-java`). |
| `RUNTIME_SETUP_WITH` | The action's `with:` version spec (node → `node-version: 22`, python → `python-version: "3.12"`, java → `java-version: 21` + `distribution: temurin`). |
| `INSTALL_STEP` | Dependency install (node → `npm ci`, python → `pip install -r requirements.txt`, java → `mvn -q dependency:go-offline`). |
| `BUILD_STEP` | Build (node → `npm run build`, python → `python -m compileall app`, java → `mvn -q -DskipTests package`). |
| `SMOKE_CMD` | Health smoke, e.g. `curl -fsS http://localhost:%%LAYER_PORT%%%%LAYER_HEALTH_PATH%%`. |
| `LOG_TABLE_HEADER` | Per-layer function-log table header row, chosen by `LAYER_ARCHETYPE`. |
| `BOOTSTRAP_ROW` | The single illustrative seed row for that layer's log. |
| `MODULE_TREE` | Illustrative module/folder tree for the layer, by `LAYER_ARCHETYPE`. |
| `QUICK_REF_HEADING` | Quick-reference heading for the layer's log. |

### 4b. `%%#each SERVICES%% … %%/each%%` — over `Context.SERVICES: Service[]`

Dev-runner projection; one element per launchable layer.

| Field token | Source (`Service.…`) |
|-------------|----------------------|
| `SERVICE_DIR` | `dir` |
| `SERVICE_ENV` | `env` (serialized to the runner's export syntax) |
| `SERVICE_START_CMD` | `startCmd` |
| `SERVICE_LABEL` | `label` |
| `SERVICE_URL` | `url` |
| `SERVICE_HEALTH_PATH` | `healthPath` |
| `SERVICE_PORT` | `port` |

### 4c. `%%#each PHASES%% … %%/each%%` — over `Context.PHASES: Phase[]`

| Field token | Source (`Phase.…`) |
|-------------|--------------------|
| `PHASE_ID` | `id` |
| `PHASE_NAME` | `name` |
| `PHASE_STATUS` | `status` (`todo` \| `prog` \| `done`) |
| `PHASE_DESC` | `desc` |

---

## 5. Conditional flags

`%%#if FLAG%% … %%/if%%`, boolean `Context[FLAG]`.

| Flag | Emits its body when… | Typically gates |
|------|----------------------|-----------------|
| `ML` | the project has an ML/inference layer. | `ML_DIR` / `ML_PORT` / `ML_BACKEND` usage, `ML`-tagged docs, the `ml-service` compose/CI. |
| `OBJECT_STORE` | object storage is included. | storage env vars + the object-store compose service (`minio`). |
| `QUEUE` | a message queue is included. | queue env vars + the queue compose service (`rabbitmq`). |
| `WITH_DEMO` | a demo slice should be seeded. | one illustrative layer/phase/log row so the scaffold self-documents. |

---

## 6. Quick reference — the whole vocabulary

- **66 scalar tokens** (§3): identity (12), ports (5), database (8), stacks/dirs
  (7), cloud/deploy (7), design (6), testing/conventions (10), relative-link (11).
- **3 loops** (§4): `LAYERS` (22 field tokens), `SERVICES` (7), `PHASES` (4).
- **4 conditional flags** (§5): `ML`, `OBJECT_STORE`, `QUEUE`, `WITH_DEMO`.
- **Retired:** `PRIMARY_PORT` (ambiguous → use `FRONTEND_PORT` / `BACKEND_PORT`).
