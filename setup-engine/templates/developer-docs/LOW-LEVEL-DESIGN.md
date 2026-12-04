# %%PROJECT_NAME%% — Low-Level Design (LLD)

> Implementation-level design: module/package layout, API contracts, key
> sequences, and data structures.
>
> **Just-in-time, per phase.** This document is written **one phase at a time,
> just before that phase is built**. The **current phase is detailed**; later
> phases stay as one-line outlines (see §7) and are expanded only when reached.
> Do not design the whole roadmap up front — detail follows the build.
>
> Complements the [high-level design](%%TECH_DOC_PATH%%) and the schema in
> [`database/schema.sql`](database/schema.sql). Living document.

---

## 1. Repository layout (target monorepo)

One directory per runnable layer, plus the fixed scaffold folders. Source layers
are generated from the project's stack choices; the doc/test/deploy folders are
identical across every project.

```
%%PROJECT_SLUG%%/
%%#each LAYERS%%
├── %%LAYER_DIR%%/           # %%LAYER_DISPLAY_NAME%% — %%LAYER_STACK%% (%%LAYER_ROLE%%)
%%/each%%
├── developer-docs/         # design docs + per-layer logs (this folder)
├── docs/                   # product + technical documentation
├── %%TESTING_DIR%%/            # test app + frozen testing-docs
├── security/               # security findings log
├── deploy/                 # Dockerfiles, CI, deployment + go-live runbooks
└── scripts/                # one-command dev runner (start / stop)
```

---

## 2. Backend — package / module design

Layout under `%%BACKEND_DIR%%/` (%%BACKEND_STACK%%). Group by **feature**, not by
technical type: each feature owns its route/controller, service, repository, model
and DTOs. Cross-cutting concerns live in `common/`; framework wiring in `config/`.

```
%%BACKEND_DIR%%/                 # backend service root
 ├── config/         # framework wiring: security, API docs, datasource, clients
 ├── common/         # cross-cutting: error model, base entity, audit, pagination
 ├── health/         # liveness / readiness endpoint
 └── <feature>/      # ← one module per feature: controller, service, repository, model, DTOs
```

> Illustrative: replace `<feature>/` with the current phase's real feature
> modules (one package each). On JVM / .NET stacks these nest under the base
> package `%%BASE_PACKAGE%%`.

---

## 3. API contract — current phase

Only the **current phase's** endpoints are specified here; each later phase
appends its rows to this table when it begins. Keep paths RESTful, return typed
DTOs, and document auth + error semantics once in `common/`.

| Method | Path | Body / Params | Returns | Notes |
|--------|------|---------------|---------|-------|
| GET | `/<resource>` | `q`, `page`, `pageSize` | `<Resource>[]` | ← illustrative row — replace with this phase's real endpoints |

%%#if ML%%
Internal inference call (service-to-service, not public): `POST /<inference-op>`
`{ … } → <Result>` on the ML service (%%ML_BACKEND%%, `:%%ML_PORT%%`).
%%/if%%

---

## 4. Key sequence — current phase

Scaffold for the phase's primary end-to-end flow. Replace the participants and
steps with the real path; add one diagram per non-trivial flow.

```
Frontend ──request──▶ Backend: validate · authorize · create <entity>
Backend  ──persist──▶ Database
%%#if OBJECT_STORE%%
Frontend ──presigned PUT──▶ Object store: upload artifact (quarantine → vault on accept)
%%/if%%
%%#if QUEUE%%
Backend  ──enqueue job──▶ Queue ──▶ Worker: pick up, run pipeline
%%/if%%
%%#if ML%%
Worker   ──▶ ML service: run inference / validation ──▶ Result
%%/if%%
Backend  ──response──▶ Frontend: status / result (poll or push)
```

---

## 5. Worker / async service — module design

Outline any async, background-processing, or inference layer here (queue
consumers, batch jobs, ML inference). Skip until the project actually has one.
Stages are ordered and each is a single-responsibility module.

```
<worker>/                    # async / background-processing service
 ├── api/                    # thin entrypoint — health + any trigger routes
 ├── pipeline/               # ordered processing stages, one module per stage
 │    └── <stage>            # ← illustrative stage: intake → transform → result
 ├── jobs/                   # queue consumer(s): subscribe → run pipeline → publish
 └── common/                 # storage, config, telemetry
```

%%#if ML%%
- **Inference service:** `%%ML_DIR%%/` running %%ML_BACKEND%% on `:%%ML_PORT%%` —
  exposes the internal inference/validation endpoint the backend (or a worker) calls.
%%/if%%
%%#if QUEUE%%
- **Queue consumer:** subscribes to the broker, runs the pipeline for each
  message, then publishes the result back for the backend to persist.
%%/if%%

---

## 6. Frontend — module & component design

Routes under `%%FRONTEND_DIR%%/` (%%FRONTEND_STACK%%). One route per user-facing
view; colocate that view's components. Fetch on the server where possible; use
client components only for interactivity.

- `<route>/` → `<PageComponent>` → calls `GET /<resource>` via the API client
  (base URL from `%%FRONTEND_API_BASE_VAR%%`). *(← illustrative — replace per phase)*
- Shared UI lives in a `components/` folder; design tokens in `%%CSS_TOKENS_PATH%%`.
- Keep data-fetching in loaders / server components; pass typed props downward.

---

## 7. Later phases — to be detailed when reached

Design is written **per phase, just before building it**. Detail the current
phase in §1–§6 above; keep every later phase as a one-line outline here and
expand it into full detail when its phase begins.

%%#each PHASES%%
- **%%PHASE_ID%% — %%PHASE_NAME%%** (`%%PHASE_STATUS%%`): %%PHASE_DESC%% *(expand at %%PHASE_ID%% start)*
%%/each%%

_Created %%SCAFFOLD_DATE%% · current phase detailed; later phases outlined._
