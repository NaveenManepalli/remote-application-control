# %%PROJECT_NAME%% — Technical Documentation

> **%%PROJECT_TAGLINE%%**
> _[One-line vision quote — the "why now" for %%PROJECT_NAME%% in a single sentence.]_
> Source: `%%SOURCE_REF%%` · Domain: %%PROJECT_DOMAIN%%
> Status: %%PROJECT_STATUS%% · Version: %%VERSION%% · Last updated: %%SCAFFOLD_DATE%% (%%TIMEZONE%%)

This document translates [the intake notes / initial brief] into an engineering-facing
specification. Items marked **[ASSUMPTION]** are inferences not explicitly stated in the
source — confirm or correct each one. Open decisions live in §11.

### ⚑ Key decisions locked
1. **[Decision title].** [One-line rationale + the § that expands it.]
2. **[Decision title].** [One-line rationale.]
3. **[Decision title].** [One-line rationale.]
_[Add one numbered row per locked decision; keep each to a single sentence. Mirror this
list in the §11 Decisions Log so the two never drift.]_

---

## 1. Project Overview

**%%PROJECT_NAME%%** is [one-paragraph description: what it is, who it serves, and the
core capability it delivers]. Concretely it connects [list the main moving parts]:

1. **[Part one]** — [what it does].
2. **[Part two]** — [what it does].
3. **[Part three]** — [what it does].

**The defining principle:**
> **[State the one non-negotiable principle of %%PROJECT_NAME%% here.]**
> _[A memorable one-line restatement of that principle.]_

### One-line positioning
> _"[The elevator sentence — %%PROJECT_NAME%% does X for Y so that Z.]"_

---

## 2. Problem → Solution Mapping

| # | Problem | %%PROJECT_NAME%% solution |
|---|---------|---------------------------|
| 1 | **[Problem statement]** — [why it hurts today] | **[Feature/component]** — [how it solves it] |

_[Add one row per problem the project addresses. The row above is an illustrative seed —
replace it with real problems.]_

> **Market context.** [Optional: size/opportunity framing. Re-validate any external
> figures before reuse; cite the source and date.]

---

## 3. Feature / Component Suite

The scope delivers [N] primary capabilities. Each sub-section names the capability, its
one-line pitch, the user flow, and the key entities it introduces.

### 3.1 [Component name] ★ (primary)
**"[One-line pitch — the analogy or promise.]"**

**Flow:**
1. [Step one of the primary user journey.]
2. [Step two.]
3. [Step three → the produced output.]

**Key entities:** [Entity, Entity, Entity — the nouns this component owns.]

### 3.2 [Component name]
**"[One-line pitch.]"** [Short description + its crucial constraint, if any.]

_[Add one sub-section per component. Keep each self-contained: pitch → flow → entities.]_

%%#if WITH_DEMO%%
> **Demo slice.** A seeded illustrative capability ships with the scaffold so the
> structure self-documents. Replace it with the first real component and delete this note.
%%/if%%

---

## 4. System Architecture

### 4.1 Core principle
[State the architectural invariant that everything else must respect — the rule a reviewer
should check every change against.]

> **[Principle restated as a testable rule.]**

### 4.2 Architecture (high level)

```
        ┌─────────────────────────────────────────────┐
 [ Client ] REST │   %%PROJECT_NAME%% — runtime boundary        │
      │          │                                             │
      ▼          │   ┌──────────┐        ┌──────────────────┐  │
 ┌──────────┐    │   │  Data /  │        │  [Worker / ML /   │  │
 │  Backend │◀───┼──▶│  Store   │◀──────▶│   processing]     │  │
 │   API    │    │   └──────────┘        └──────────────────┘  │
 └────┬─────┘    │                                             │
      │          └─────────────────────────────────────────────┘
   [ Database ]
```
_[Replace the sketch above with the real component boxes and data-flow arrows for
%%PROJECT_NAME%%. Keep it high-level; details belong in the HLD.]_

### 4.3 Logical components

| Component | Stack | Responsibility |
|-----------|-------|----------------|
%%#each LAYERS%%
| %%LAYER_DISPLAY_NAME%% | %%LAYER_STACK%% | %%LAYER_ROLE%% |
%%/each%%

### 4.4 Actors / roles
- **[Actor]** — [what they do in the system].
- **[Actor]** — [what they do].

_[Add one bullet per distinct role. The rows above are illustrative seeds.]_

---

## 5. Data Model

Database `%%DB_NAME%%` follows %%DB_CONVENTIONS%%. The store holds [state what it holds —
and, crucially, what it must **never** hold].

```
ExampleEntity
  id, ownerId(User), title, description,
  status[draft|active|archived], createdAt, updatedAt
  // one illustrative entity — replace with the real domain entities
```

> **Note:** [State the one data-handling rule that gates this schema — e.g. what class of
> sensitive data is rejected at the boundary and never persisted here.]

---

## 6. Stack Decision

**Recommendation:** [one-line summary of the chosen stack posture and why].

| Concern | Choice |
|---------|--------|
| Frontend | %%FRONTEND_STACK%% |
| Backend | %%BACKEND_STACK%% |
| Cloud / hosting | %%CLOUD_PROVIDER%% |
| Database | %%DB_ENGINE%% %%POSTGRES_VERSION%% |
| Migrations | %%MIGRATION_TOOL%% |

Optional layers included by this scaffold:
%%#if ML%%
- **ML / inference service** — %%ML_BACKEND%%.
%%/if%%
%%#if OBJECT_STORE%%
- **Object storage** — enabled for artifacts / large blobs.
%%/if%%
%%#if QUEUE%%
- **Message queue** — enabled for long-running / async jobs.
%%/if%%

**Why not [the alternative]:** [one-line rationale for the road not taken].

---

## 7. Security, Privacy & Compliance

This is **gating**, not optional — treat it as a first-class requirement.

### 7.1 Core policy
[State the project's single biggest compliance simplifier — the boundary rule that removes
whole classes of risk, and the ingestion/validation gate that makes the rule real.]

> **Note:** the guarantee above is only real if the boundary gate enforces it. [Name the
> hidden ways the rule could be violated and what the gate must catch.]

### 7.2 Controls
- **Encryption** — at rest and in transit (TLS).
- **RBAC + audit log** — every sensitive access recorded.
- **Prod-readiness guard** — `%%PROD_GUARD_NAME%%` refuses dev defaults (seed credential
  `%%DEV_ADMIN%%` is dev-only and must never be valid in production).
- **Findings tracked from day one** — see [`SECURITY-FINDINGS`](%%SECURITY_FINDINGS_PATH%%).

---

## 8. Scope & Build Order

The build is sequenced into phases. Each phase names its goal and a **Definition of Done**
that is objectively checkable.

%%#each PHASES%%
### %%PHASE_ID%% — %%PHASE_NAME%% · _(%%PHASE_STATUS%%)_
%%PHASE_DESC%%

**DoD:** [the observable outcome that proves this phase is complete.]
%%/each%%

### Explicitly OUT of scope
- [Capability deferred to a later release — and why.]

---

## 9. Roadmap

| Milestone | Timeline | Relation to current scope |
|-----------|----------|---------------------------|
| **[Milestone]** | [M0–2] | [= a current phase / post-scope] |

_[Add one row per milestone. Map each to a §8 phase or mark it post-scope. The row above
is an illustrative seed.]_

---

## 10. Future / Post-Scope (documented, not built yet)

The full vision — kept here so it is not lost, but **explicitly deferred**:
- **[Future capability]** — [one-line description + the trigger that unlocks it].
- **[Future capability]** — [one-line description].

_[Add one bullet per deferred idea. Anything here must NOT be assumed present in the MVP.]_

---

## 11. Decisions Log

**✓ Resolved:** [decision = chosen approach · another decision = chosen approach · …].
_[One `·`-separated clause per locked decision — mirror the "Key decisions locked" block at
the top. The clause above is an illustrative seed.]_

**⏳ Still to nail down (refined, engineering-facing):**
1. **[Open question]** — [what must be decided, the options, and who owns the call].

_[Add one numbered row per open decision. Strike through and move items up to "✓ Resolved"
as they are settled — never delete the history.]_

---

## 12. Team & Roles

| Name | Role | Background |
|------|------|------------|
| **[Name]** | [Role] | [One-line relevant background] |

_[Add one row per team member. The row above is an illustrative seed.]_

---

## 13. Local Development & Operations

One command boots the whole stack: `%%RUNNER_CMD%%` (stop with `%%STOP_CMD%%`).
Service ports: %%SERVICE_PORTS%%.

| Service | URL | Port | Health |
|---------|-----|------|--------|
%%#each SERVICES%%
| %%SERVICE_LABEL%% | %%SERVICE_URL%% | %%SERVICE_PORT%% | %%SERVICE_HEALTH_PATH%% |
%%/each%%

**Related documents**
- Environment reference — [`.env.example`](%%ENV_EXAMPLE_PATH%%)
- High-level design — [`HIGH-LEVEL-DESIGN`](%%TECH_DOC_PATH%%)
- Low-level design — [`LOW-LEVEL-DESIGN`](%%LLD_PATH%%)
- Infra / ports / deploy — [`INFRA-MANAGEMENT`](%%INFRA_DOC_PATH%%)
- Development log — [`DEVELOPMENT-LOG`](%%DEV_LOG_RELPATH%%)
- Test reports — [`testing-docs`](%%TEST_DOCS_PATH%%)
- CI workflow — [`ci.yml`](%%CI_WORKFLOW_PATH%%)

---

## Glossary
- **%%PROJECT_NAME%%** — [one-line definition of the project itself].
- **[Term]** — [plain-language definition].

_[Add one row per project-specific term, acronym, or concept a new contributor would need.]_

---

_Derived from [the source brief / intake notes] (`%%SOURCE_REF%%`). **[ASSUMPTION]** =
engineering inference, not explicitly stated in the source._
