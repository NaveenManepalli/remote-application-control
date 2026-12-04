# %%PROJECT_NAME%% — Infrastructure Management

> What infra this project needs, when, and how it's managed. Living document —
> update it in the **same session** the infra changes. Cloud specifics live with
> your account; this file is the reusable spine.

---

## 1. Principles
- **Infrastructure as Code** — provision staging/prod with Terraform (or an equivalent); no click-ops.
- **Reproducible everywhere** — every local dependency is declared in `%%COMPOSE_FILE%%`, and the cloud mirrors it through IaC rather than hand-editing.
- **Least-privilege IAM** — each service gets only the permissions it needs; widen access deliberately, never by default.
- **Secrets never in code** — keep them in a secrets manager and reference by name; `.env` is dev-only and git-ignored.
- **Prod-readiness gate** — `%%PROD_GUARD_NAME%%` refuses dev defaults (placeholder passwords, seeded admins) before anything ships.

## 2. Environments

| Env | Purpose | Notes |
|-----|---------|-------|
| **Local** | Day-to-day dev | `%%COMPOSE_FILE%%` brings up %%INFRA_COMPOSE_SERVICES%% plus the app layers; tear down with `%%INFRA_TEARDOWN_HINT%%`. |
| **Staging** | Pre-prod testing | Mirrors prod at smaller size; the e2e suite runs here before promotion. |
| **Production** | Live | %%CLOUD_PROVIDER%%-hosted; serves %%PROD_APP_DOMAIN%% (web) and %%PROD_API_DOMAIN%% (API). |

### Local ports — canonical reference

This table is the **single source of truth** for who listens where in local dev.
Ports are chosen off the common defaults (8080 / 8000 / 5432 / 3000-collisions) so
the stack does not fight other services already running on the machine.

| Service | Dev port | Override (env) | Conflict-avoidance note |
|---------|----------|----------------|-------------------------|
%%#each LAYERS%%
| %%LAYER_DISPLAY_NAME%% | %%LAYER_PORT%% | `PORT` | Off the default for its runtime; set `PORT` in that service's env to move it if the port is taken. |
%%/each%%
| %%DB_ENGINE%% | %%DB_HOST_PORT%% (host) → 5432 (container) | `DB_URL` | Host maps to %%DB_HOST_PORT%% so it won't clash with an existing local %%DB_ENGINE%% on 5432. |
%%#if OBJECT_STORE%%
| Object store | 9000 (API) / 9001 (console) | `%%ENV_PREFIX%%_S3_ENDPOINT` | Console split onto 9001 keeps the API port (9000) clean. |
%%/if%%
%%#if QUEUE%%
| Message queue | 5672 (broker) / 15672 (UI) | `%%ENV_PREFIX%%_QUEUE_URL` | Management UI on 15672, broker on 5672 — neither collides with app ports. |
%%/if%%

> At a glance: %%SERVICE_PORTS%%.

## 3. Components & provider mapping

Reusable need → local stand-in → managed cloud service. The local column is what
`%%COMPOSE_FILE%%` already provides; fill the cloud column per your account.

| Need | Local (dev) | Cloud (%%CLOUD_PROVIDER%%) | Notes / later |
|------|-------------|---------------------------|---------------|
| Compute (API / Web) | Local processes / containers | Managed containers | Start simple; move to an orchestrator when you scale. |
| Database | `%%DB_ENGINE%% %%POSTGRES_VERSION%%` in `%%COMPOSE_FILE%%` | Managed %%DB_ENGINE%% | Multi-AZ + automated backups in prod. |
%%#if OBJECT_STORE%%
| Object storage | S3-compatible container | Managed object store + encryption keys | Private by default; lifecycle rules for transient files. |
%%/if%%
%%#if QUEUE%%
| Queue | Local broker container | Managed message queue | Decouples background jobs from the request path. |
%%/if%%
| Secrets | `.env` (git-ignored) | Secrets manager / parameter store | Rotate; never commit. |
| Container registry | — | Registry for build images | One repo per layer. |
| DNS / TLS | — | DNS + managed certs | Apex `%%API_DOMAIN%%`; subdomains hang off it for app/api. |

## 4. Networking
- **VPC with public + private subnets** — public holds only web/API ingress; the database and internal services sit in private subnets with no public route.
- **Least-privilege security groups** — only the API may reach the database; everything else is denied by default.
- **TLS at the edge** — certificates terminate at the load balancer / CDN; traffic inside the VPC stays private.

## 5. CI/CD
- **Pipeline** (`%%CI_WORKFLOW_PATH%%`): build → test (unit + e2e on staging) → security scan (deps + secrets) → push image → deploy.
- **Migrations** — `%%MIGRATION_TOOL%%` runs on deploy; every schema change is logged in the DB changelog.
- **Deploy gate** — block the deploy on failing tests or any high-severity entry in the [security log](%%SECURITY_FINDINGS_PATH%%).
- **Keyless deploys** — CI authenticates to the cloud via OIDC → a scoped deploy role; no long-lived credentials in the repo.

## 6. Observability & ops
- **Metrics / logs / traces** — OpenTelemetry → Prometheus + Grafana; error tracking and cloud logs alongside.
- **Health checks** — each running service exposes a health endpoint that the platform and smoke tests poll:

| Service | URL | Health |
|---------|-----|--------|
%%#each SERVICES%%
| %%SERVICE_LABEL%% | %%SERVICE_URL%% | `%%SERVICE_HEALTH_PATH%%` |
%%/each%%

- **Audit** — append-only audit table + storage/access logs.
- **Backups** — automated database snapshots; restore is tested, not assumed.

## 7. Cost watch
- **Right-size non-prod** — smallest instances in dev/staging; turn idle staging off.
- **Budget alerts** — billing alarms on the cloud account from day one.
%%#if OBJECT_STORE%%
- **Storage lifecycle** — auto-expire transient/rejected objects (e.g. after 30 days) so buckets don't grow unbounded.
%%/if%%

## 8. Provisioning checklist (do in order)
- [ ] Cloud account + org, billing alerts, IAM baseline
- [ ] Terraform: VPC, subnets, security groups
- [ ] Managed %%DB_ENGINE%% (Multi-AZ in prod, automated backups)
- [ ] Secrets manager + parameters
- [ ] Container registry + compute cluster/runtime
%%#if OBJECT_STORE%%
- [ ] Object storage + encryption keys + access policies (no public access)
%%/if%%
%%#if QUEUE%%
- [ ] Message queue
%%/if%%
- [ ] GitHub Actions OIDC → cloud deploy role
- [ ] DNS + TLS certificates for `%%API_DOMAIN%%`
- [ ] Monitoring stack (OpenTelemetry / Prometheus / Grafana + error tracking)

## 9. Open infra decisions
- Managed containers vs. a full orchestrator for the first prod deploy.
- Single-region vs. multi-region (and the RPO/RTO that implies).
%%#if QUEUE%%
- Managed queue vs. self-hosted broker.
%%/if%%
- Record each resolution in the [decisions log](%%DECISIONS_DOC%%).

---

_Created %%SCAFFOLD_DATE%%._
