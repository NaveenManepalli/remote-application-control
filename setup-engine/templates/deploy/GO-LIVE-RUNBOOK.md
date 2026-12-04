# %%PROJECT_NAME%% — Go-Live Runbook & What's Left

> Handoff doc for taking the MVP to production. Concise + ordered — do the phases
> in sequence. Detailed design lives in [`docs/`](%%MASTER_DOC%%), infra in
> [`INFRA-MANAGEMENT.md`](%%INFRA_DOC_PATH%%), deploy notes in [`DEPLOYMENT.md`](DEPLOYMENT.md),
> live status in [`dashboard.html`](../dashboard.html).
> Last updated: %%SCAFFOLD_DATE%%.

---

## 0. Where the build is today

Keep this section **honest**: flag every placeholder here and on the
[dashboard](../dashboard.html) — no silent scope cuts. State plainly what runs
end-to-end and is tested vs. what is still a stand-in.

**Real, production-grade:** the wired-and-tested parts — e.g. orchestration, the
request/response flow, auth/RBAC, the %%PROD_GUARD_NAME%%, %%MIGRATION_TOOL%% schema
+ migrations, Dockerfiles, and CI ([`ci.yml`](%%CI_WORKFLOW_PATH%%)).

%%#if ML%%
**Placeholder (the swappable stubs):** the heavy %%ML_BACKEND%% compute runs as a
lightweight stand-in behind a stable interface, and some calls/storage are local or
synchronous. Each stub can be swapped for a real implementation **without touching
the orchestration around it**.
%%/if%%

---

## 1. Hard dependencies to unblock

| Need | Unblocks |
|------|----------|
| Cloud account (%%CLOUD_PROVIDER%%) + credentials/roles | managed %%DB_ENGINE%%, object storage, queue, deploy |
| Container registry + image-build access | building & pushing images |
%%#if ML%%| Compute host for the `%%ML_DIR%%` layer (accelerator as needed) | real ML executors |
%%/if%%

---

## 2. Go-live runbook (ordered)

### P0 — Provision (cloud + infra)
1. **%%CLOUD_PROVIDER%%:** account/org, IAM baseline, VPC (public ingress + a **private** subnet for DB/secrets).
2. **Managed database** (%%DB_ENGINE%% %%POSTGRES_VERSION%%), **object storage** + **encryption keys** (no public access), and a **secrets manager**.
3. **Container registry** repos + a container runtime/orchestrator for the app services.
%%#if ML%%   - **Compute host** for the `%%ML_DIR%%` layer, with a network path from the ML workload.
%%/if%%4. Generate real secrets (strong app/JWT secret, DB creds) → secrets manager. Fill [`.env.example`](%%ENV_EXAMPLE_PATH%%) values per environment.

### P1 — Swap infra primitives (code: small, well-isolated)
1. Replace dev/local primitives with their managed equivalents **behind the same interfaces** (keep the changes small and isolated).
%%#if OBJECT_STORE%%   - **Storage → durable object store** — swap the local-FS storage body for an object-store implementation (identical method signatures).
%%/if%%
%%#if QUEUE%%   - **Async work → queue** — where the `%%BACKEND_DIR%%` calls a long-running layer synchronously, **enqueue** a job and return `RUNNING`, with a worker consuming the queue and a status endpoint to poll.
%%/if%%

%%#if ML%%
### P2 — Real executors — the core swap
Each is a **drop-in replacement for one function**; the orchestration around it is
unchanged. Build the real `%%ML_DIR%%` image, run it on the compute host, and point
the `%%BACKEND_DIR%%` at it. Confirm any model/library licensing before shipping.

| Capability | Replace (stub) | With (real) |
|-----------|----------------|-------------|
| <capability> | `%%ML_DIR%%/<module>` stand-in | real %%ML_BACKEND%% implementation |
%%/if%%

### P3 — Deploy
1. Build + push images to the registry via CI ([`ci.yml`](%%CI_WORKFLOW_PATH%%) extended with build/push + deploy) — one per layer:
%%#each LAYERS%%
   - `%%LAYER_DISPLAY_NAME%%` image from `%%LAYER_DIR%%/`.
%%/each%%
2. Run the `%%BACKEND_DIR%%` with `%%BACKEND_PROFILE_VAR%%=prod` → the **%%PROD_GUARD_NAME%%** enforces strong secrets / real CORS origins (refuses to boot otherwise). %%MIGRATION_TOOL%% runs migrations on boot.
3. Build the `%%FRONTEND_DIR%%` with `%%FRONTEND_API_BASE_VAR%%=https://%%PROD_API_DOMAIN%%`; serve behind TLS at `https://%%PROD_APP_DOMAIN%%`.

### P4 — Harden & sign off
1. Enable access logs + an append-only audit log; configure backups (DB snapshots, object-store versioning) and a **tested restore**.
2. Work down the outstanding security findings (see §3) and get any required sign-off before accepting real data.

### P5 — Go-live
1. Run the **smoke test** (§5) against staging, then prod. Seed an admin (strong password) or an invite flow.
2. Cut over DNS to `%%PROD_APP_DOMAIN%%`. Monitor (metrics, traces, error tracking).

---

## 3. Security findings to close before go-live
From [`SECURITY-FINDINGS.md`](%%SECURITY_FINDINGS_PATH%%): work down the `SEC-N`
table — close or explicitly accept each finding — and **set real secrets**
regardless of any prod guard (don't rely on the guard alone). One illustrative row:

- **SEC-1** — <example finding> → <status / what closes it>.

## 4. Config / secrets
Single source: [`.env.example`](%%ENV_EXAMPLE_PATH%%). Critical prod values:
`%%BACKEND_PROFILE_VAR%%=prod`, a strong app/JWT secret (≥32 chars),
`%%ENV_PREFIX%%_WEB_ORIGINS` (no localhost), `DB_*`, and `%%FRONTEND_API_BASE_VAR%%`
(→ `https://%%PROD_API_DOMAIN%%`).
%%#if ML%%Point the `%%BACKEND_DIR%%` at the real `%%ML_DIR%%` (its base-URL env var) once deployed.%%/if%%

## 5. Post-deploy smoke test (the golden path)
Health first:
%%#each SERVICES%%
- `GET %%SERVICE_URL%%%%SERVICE_HEALTH_PATH%%` (%%SERVICE_LABEL%%) → 200.
%%/each%%

Then walk the golden path end-to-end (adapt to the domain). One illustrative step:

1. Register → login (session/token issued) → run the core create → review → publish flow → confirm the record lands in its **durable** store (not the staging/quarantine area).

(Mirror these in the frozen specs under [`testing-docs/`](%%TEST_DOCS_PATH%%) — wire them into a CI e2e job against staging.)

## 6. Rollback
Images are versioned in the registry; keep the prior release/task revision to roll
back to. DB changes are forward-only %%MIGRATION_TOOL%% migrations — write reversible
migrations or snapshot the database before deploy.

---

### Pointers
- Architecture: [`Technical-Documentation`](%%MASTER_DOC%%) · [`HIGH-LEVEL-DESIGN.md`](%%TECH_DOC_PATH%%) / [`LOW-LEVEL-DESIGN.md`](%%LLD_PATH%%)
- Infra: [`INFRA-MANAGEMENT.md`](%%INFRA_DOC_PATH%%) · Deploy: [`DEPLOYMENT.md`](DEPLOYMENT.md)
- Live status: [`dashboard.html`](../dashboard.html) · Build journal: [`DEVELOPMENT-LOG.md`](%%DEV_LOG_RELPATH%%) · Tests: [`testing-docs/`](%%TEST_DOCS_PATH%%)

Last updated: %%SCAFFOLD_DATE%%.
