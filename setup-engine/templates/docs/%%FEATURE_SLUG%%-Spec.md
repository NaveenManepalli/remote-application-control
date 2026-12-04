<!--
  Per-feature spec skeleton (Setup Engine template).
  Always-present spine: §1 Purpose, §2 Principles, §6 Data model,
  §7 API surface, §10 MVP scope, §11 Open items. Never delete these.
  Optional per feature: §3 State machine, §4 Stages, §5 Decision logic,
  §8 Storage & security, §9 Tooling, Appendix A. Delete what does not apply.
  Every table/code block carries ONE illustrative <placeholder> row — replace it.
-->

# %%PROJECT_NAME%% — Feature Specification

> Per-feature spec skeleton. Describe **one** feature/capability end-to-end: its
> principles, lifecycle, stages, decision logic, data model, split API surface,
> storage, tooling and scope. Companion to the master technical documentation
> (%%MASTER_DOC%%) and the decisions log (%%DECISIONS_DOC%%).

| Field | Value |
|-------|-------|
| Domain | %%PROJECT_DOMAIN%% |
| Status | %%PROJECT_STATUS%% |
| Version | %%VERSION%% |
| Source ref | %%SOURCE_REF%% |
| Last updated | %%SCAFFOLD_DATE%% |

---

## 1. Purpose & why this is load-bearing

State the single job this feature does and the promise it enforces. Explain what
breaks if the feature leaks or fails — the reason it is worth a dedicated spec.

- **Promise 1:** `<the guarantee this feature makes>`.
- **Promise 2:** `<the second guarantee, if any>`.

If this feature fails, `<describe the blast radius>`. Therefore it is
**fail-closed**: nothing proceeds unless it *explicitly passes*; on any error or
uncertainty the item is held or sent to a human — never auto-completed.

---

## 2. Design principles

1. **Fail-closed / default-deny.** Unknown, ambiguous, or errored input → hold or reject, never silently pass.
2. **One ordered pipeline.** A single staged pipeline; feature-specific checks plug in as stages.
3. **Deterministic where possible, human backstop where not (MVP).** Automate what is safe and repeatable; route uncertainty to a human.
4. **Reject over repair for risky cases.** Prefer rejecting/flagging ambiguous input to silently mutating it.
5. **Every decision is auditable.** A full who/what/when trail per item (automated + human).
6. **References, not raw sensitive values.** Persist findings and references; never store raw sensitive payloads in the report itself.

---

## 3. State machine & lifecycle

*Optional section — keep only if this feature has a multi-state lifecycle;
delete it otherwise.*

```
 SUBMIT ──▶ [A] Intake & validation
              │ fail → REJECTED (reason)
              ▼
            [B] <domain check>
              │ fail → REJECTED (mismatch)
              ▼
            [C] <core processing>
              │ unrecoverable → REJECTED / FLAGGED
              ▼
        AUTO-DECISION → NEEDS_REVIEW ──▶ Human review ──▶ APPROVED ──▶ PUBLISHED
                                                       └─▶ REJECTED
```

### Statuses

```
RECEIVED → PROCESSING → (REJECTED | NEEDS_REVIEW) → IN_REVIEW → (APPROVED → PUBLISHED | REJECTED)
```

Plus terminal/utility states: `QUARANTINED` (held on error), `DELETED`
(auto-purged after the retention window).

> **MVP rule:** automated stages never output `PUBLISHED` directly — the best an
> automated pass produces is `NEEDS_REVIEW` with a clean report. Humans publish.

---

## 4. Stages / pipeline

Each stage is an ordered gate with explicit checks, a fail action, and a typed
output. Add one section per stage; seed row shown.

| Stage | Purpose | Checks | Action on fail | Output |
|-------|---------|--------|----------------|--------|
| A | Intake & validation | `<well-formed, size within limits, type on allow-list>` | REJECT (reason) | `intake { ok, detectedType, sizeBytes }` |

%%#if QUEUE%%
> Long-running stages run **off the request path** via the message queue: the API
> enqueues a job and returns immediately; a worker consumes it and writes results
> back. See %%INFRA_DOC_PATH%%.
%%/if%%

---

## 5. Decision logic

The auto-decision maps a stage outcome to a next state. One condition per row.

| Condition | Auto-decision |
|-----------|---------------|
| `<valid, complete, passes every stage>` | **NEEDS_REVIEW** (human backstop; MVP) |

### Human review (MVP backstop)

The reviewer UI surfaces the full report, the per-stage checklist, and any flags.
Reviewer actions: **Approve → PUBLISHED**, **Reject (reason)**, or **Request
changes**. Each decision is logged with reviewer id + timestamp.

%%#if WITH_DEMO%%
> **Worked example (demo slice).** A single end-to-end trace using the seeded
> illustrative row — submitted → validated → auto-decision → review → published.
> Replace with a real trace as the feature lands.
%%/if%%

---

## 6. Data model

```
PrimaryRecord
  id, refId, schemaVersion,
  intake { ok, detectedType, sizeBytes },
  <stageOutput> { ... },
  autoDecision  { result[REJECT | NEEDS_REVIEW | QUARANTINE], reasons[] },
  reviewerDecision { reviewerId, result[APPROVED | REJECTED], notes, reviewedAt },
  auditTrail[ { actor, action, detail, at } ],
  createdAt, updatedAt

Item
  id, recordId, storeRef, status, processedApplied: bool, checksum
```

> **Storage rule:** the report and DB store **findings + references only** — never
> the raw sensitive values themselves. A finding reads *"`<identifier>` found and
> removed"*, not the value.

---

## 7. API surface (split across layers)

Responsibilities are split across the project's layers — each exposes only its
own surface. One block per layer, generated below.

%%#each LAYERS%%
### %%LAYER_DISPLAY_NAME%% — %%LAYER_STACK%% (`%%LAYER_ROLE%%`)

Runs on port `%%LAYER_PORT%%`; health at `%%LAYER_HEALTH_PATH%%`.

| Method & path | Purpose | Notes |
|---------------|---------|-------|
| `POST /%%LAYER_ID%%/example` | `<what this endpoint does>` | `<auth / sync vs async / idempotency>` |

%%/each%%

---

## 8. Storage & security

- **Primary store:** `<the durable store>`; encrypted at rest.
%%#if OBJECT_STORE%%
- **Object storage:** large binary artifacts land in a private bucket with **no public/download route**; a lifecycle rule auto-purges rejected/un-acted objects after a retention window.
%%/if%%
%%#if QUEUE%%
- **Queue:** job messages carry **references only** (never payloads); dead-letter on repeated failure.
%%/if%%
- **Access control:** least-privilege; secrets via env (`%%ENV_PREFIX%%_*`), never committed.
- **Audit log:** append-only, immutable, retained. Findings tracked in %%SECURITY_FINDINGS_PATH%%.

---

## 9. Tooling

| Need | Library / tool |
|------|----------------|
| `<capability, e.g. input parsing>` | `<library>` |
%%#if ML%%
| Model inference | `<framework — see %%ML_BACKEND%%>` |
%%/if%%

---

## 10. MVP scope cut

**In (MVP):** `<the minimal slice that ships>` — one illustrative capability.

**Out (later):** `<explicitly deferred>` — one illustrative deferral.

---

## 11. Open items to confirm (config)

1. `<config question — e.g. retention-window length? threshold? per-type limits?>`

---

## Appendix A — Reference checklist

A per-feature reference table (checklist, mapping, or glossary) supporting the
stages above. Replace or delete per feature.

| Item | Meaning / handling |
|------|--------------------|
| `<term or check>` | `<what it means / how it is handled>` |
