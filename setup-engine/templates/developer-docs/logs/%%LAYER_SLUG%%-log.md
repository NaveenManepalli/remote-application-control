# %%LAYER_DISPLAY_NAME%% (%%LAYER_TAG%%) — Development Log

> Function-level development log for the **%%LAYER_DISPLAY_NAME%%** layer (%%LAYER_STACK%%).
> Add a row whenever a function, class, module, component, or endpoint is written or
> changed — capturing **what it does, which feature it belongs to, and what it connects
> to**. Newest at the top.

**Layer:** `%%LAYER_DIR%%/` · runtime `%%LAYER_RUNTIME%%` · dev port %%LAYER_PORT%% · **Links:** [DEVELOPMENT-LOG](%%DEV_LOG_RELPATH%%) · [LLD](%%LLD_PATH%%)

---

## Log

%%LOG_TABLE_HEADER%%
%%BOOTSTRAP_ROW%%

_[The row above is the bootstrap seed — the only row that ships. Add real entries above it, newest first, and never edit a past row.]_

**Status vocabulary:** `INITIATED` (log seeded) · `COMPLETED` (built & verified) · `COMPLETED (bugfix)` · `COMPLETED (placeholder)` (stubbed; real implementation still pending) · `SUPERSEDED` (replaced by a newer row) · `REFACTORED` (renamed or moved; references the old name).

---

## Conventions
- **Identity column** — name the unit precisely: package · class · method, module · function, or page / component, per this layer's stack. One row per unit of note (controllers, services, modules, components, pages, validators, config).
- **Connects to** — name the concrete thing it wires to: a DB table, a queue topic, an upstream/downstream service call, or the endpoint it serves or consumes. This is how a feature is traced end-to-end.
- **Newest on top, append-only** — never rewrite a past row; correct or replace it with a new one.
- **Refactors** — when a unit is renamed or moved, add a new `REFACTORED` row that references the old name.
- **Real timestamps** — use the actual date + time (%%TIMEZONE%%), never a placeholder.

## %%QUICK_REF_HEADING%%
```
%%MODULE_TREE%%
```
