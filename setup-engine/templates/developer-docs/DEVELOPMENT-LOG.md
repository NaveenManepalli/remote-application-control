# %%PROJECT_NAME%% — Development Log

> The single source of truth for **what is being built, in which layer, and when**
> (the date + time each unit of work was initiated and completed). Every work
> session appends rows here. Detailed function-level logs live in [logs/](logs/).
> Layer tags: `%%LAYER_TAGS%%`.

---

## 1. Phase status board

| Phase | Scope | Status | Started | Completed |
|-------|-------|--------|---------|-----------|
%%#each PHASES%%
| %%PHASE_ID%% — %%PHASE_NAME%% | %%PHASE_DESC%% | %%PHASE_STATUS%% | — | — |
%%/each%%

Status legend (allowed values `%%STATUS_ENUM%%`): `todo` ⏳ not started · `prog` 🔨 in progress · `done` ✅ done.

---

## 2. Development timeline (most recent at top)

| Date | Time (%%TIMEZONE%%) | Layer | Phase | Feature / Module | Action | Notes / linked log |
|------|------|-------|-------|------------------|--------|--------------------|
| %%SCAFFOLD_DATE%% | 09:00 | DOCS | — | **Developer-docs scaffold** — phase board + dated timeline, per-layer `logs/`, HLD/LLD/infra notes, DB scripts, testing + security docs | INITIATED → COMPLETED | Pre-development scaffolding of tracking + design + test + security docs |

> **How to add a row:** newest at the top. One row per meaningful unit of work
> (a feature, a module, a migration, a test run). Put function-level detail in the
> matching `logs/*.md` file and reference it here.

> **Action-verb convention:** the **Action** column uses uppercase verbs — a
> single state (`INITIATED`, `COMPLETED`, `VERIFIED`) or a transition
> (`INITIATED → COMPLETED`). Pair a finished, verified slice with a ✅ and a link
> to its frozen test report in the **Notes** column.

---

## 3. Open blockers / waiting-on

| Date | Item | Blocking what | Owner |
|------|------|---------------|-------|
| %%SCAFFOLD_DATE%% | _Example blocker — replace with a real open question or dependency._ | The dependent slice it gates | Owner / team |

> Clear a blocker by folding its resolution into the timeline above (and the
> decisions table below if it settled a choice), then delete the row.

---

## 4. Decisions captured during build

Cross-reference to [the Decisions Log](%%DECISIONS_DOC%%). Log here only **new**
decisions made *during* development.

| Date | Decision | Rationale | Affects |
|------|----------|-----------|---------|
| %%SCAFFOLD_DATE%% | Adopt the scaffold conventions as the single source of truth | Keeps every session consistent and Claude-Code-ready from minute one | Whole codebase |
