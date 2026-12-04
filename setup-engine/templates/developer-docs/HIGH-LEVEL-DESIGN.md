# %%PROJECT_NAME%% — High-Level Design (HLD)

> System-level view: services, responsibilities, data flow, and deployment
> topology. For implementation detail (classes, endpoints, sequences) see
> [LOW-LEVEL-DESIGN.md](%%LLD_PATH%%). For product/architecture rationale see
> [%%PROJECT_NAME%% — Technical Documentation](%%MASTER_DOC%%).
> Living document — update when the architecture changes.

---

## 1. System context

```
        ┌────────────┐   ┌────────────┐   ┌────────────┐
        │  Actor A   │   │  Actor B   │   │  Actor C   │
        └─────┬──────┘   └─────┬──────┘   └─────┬──────┘
              └────────────────┴────────────────┘
                               │ HTTPS
                        ┌──────▼───────┐
                        │     Web      │
                        └──────┬───────┘
                               │ REST / JSON
                ┌──────────────▼───────────────┐      ┌──────────────┐
                │             API                │─────▶│   Database   │
                │  auth · domain · orchestration │      └──────────────┘
                │                                │      ┌──────────────┐
                │                                │─────▶│ Object store │
                └───────┬────────────────┬───────┘      └──────────────┘
                        │ queue/REST     │ enqueue      ┌──────────────┐
                        │                └─────────────▶│    Queue     │
              ┌─────────▼────────┐                      └──────┬───────┘
              │   Worker / ML     │◀───────────────────────────┘
              │   async jobs ·    │        consume
              │   infer / serve   │
              └───────────────────┘
```

Stacks — Web: %%FRONTEND_STACK%% · API: %%BACKEND_STACK%% · Worker/ML: %%ML_BACKEND%% · DB: %%DB_ENGINE%%.
External integrations attach at the API boundary. %%#if ML%%A Worker/ML layer runs asynchronous inference/training jobs. %%/if%%%%#if OBJECT_STORE%%Object storage holds large artifacts. %%/if%%%%#if QUEUE%%A message queue decouples long-running jobs from the request path.%%/if%%

## 2. Services & responsibilities

| Service | Tech | Owns | Talks to |
|---------|------|------|----------|
| Web | %%FRONTEND_STACK%% | UI, pages, client-side state | API (REST) |

_One row per running service. Add API (%%BACKEND_STACK%%), %%#if ML%%Worker/ML (%%ML_BACKEND%%), %%/if%%and Database (%%DB_ENGINE%%)%%#if OBJECT_STORE%%, object store%%/if%%%%#if QUEUE%%, queue%%/if%% as the architecture requires — one row each, stating what it **owns** and what it **talks to**._

## 3. Key flows (high level)

Document each primary end-to-end flow as `trigger → steps → outcome`. Keep them
high-level; sequence and endpoint detail live in the LLD.

**A. &lt;Primary flow name&gt;**
`<entry point> → <API action> → <async / worker step> → <persisted state> → <result>`

_Add one subsection (B, C, …) per primary flow. Bodies are intentionally left as
placeholders — fill with this project's real flows._

## 4. Cross-cutting principles
- **Stateless services:** application tiers hold no session state; scale horizontally behind the queue.
- **Fail-closed boundaries:** validate at every trust boundary; reject on ambiguity rather than proceed on a guess.
- **Swappable layers:** isolate volatile concerns (storage, auth, review, inference) behind interfaces so they can be upgraded without a rewrite.
- **Config over hardcoding:** every setting comes from the environment (e.g. `%%ENV_PREFIX%%_*`); no environment-specific values are baked in.
- **Security & least privilege:** minimal scopes and credentials per service; findings tracked in [SECURITY-FINDINGS.md](%%SECURITY_FINDINGS_PATH%%).
- **Auditability:** every state-changing action is logged.

## 5. Environments & deployment (summary — detail in [INFRA](%%INFRA_DOC_PATH%%))
Dev → Staging → Prod. %%FRONTEND_STACK%% web and %%BACKEND_STACK%% API deploy to
%%CLOUD_PROVIDER%%; the database runs as a managed %%DB_ENGINE%% instance.
%%#if ML%%Worker/ML workloads run on dedicated (GPU-capable) compute. %%/if%%CI/CD
runs on GitHub Actions (see [CI workflow](%%CI_WORKFLOW_PATH%%)). Production web:
`%%PROD_APP_DOMAIN%%`; production API: `%%PROD_API_DOMAIN%%`.

## 6. Non-functional targets (initial)
- **Security / compliance:** first-class; see [SECURITY-FINDINGS.md](%%SECURITY_FINDINGS_PATH%%).
- **Auditability:** every significant action is traceable.
- **Scalability:** stateless services, queue-based async work, horizontal scale-out.
- **Reliability:** per-service health checks; graceful degradation when a dependency is down.
- **Observability:** structured logs, metrics, traces, and error reporting.
- **Performance:** define target latency / throughput budgets per service.

_Created %%SCAFFOLD_DATE%%._
