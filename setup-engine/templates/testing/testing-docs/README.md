# Testing Docs — Frozen Per-Version Reports

This folder holds **one immutable test report per build version**: `test-v1.md`,
`test-v2.md`, … Each is a **frozen snapshot** of what was tested and the result
**at that point in the build**.

## The rule (important)
> **Never edit a report after it is written.** We keep the full history for
> reference. If something changes later, it goes into the **next** version's
> report — not by editing an old one.

(Living docs like the dev logs *are* updated; these reports are **not**.)

## When to create a report
After completing each build slice / version (a feature or a phase milestone):
1. Add/extend the specs that cover it.
2. Run the suite.
3. Copy [TEST-REPORT-TEMPLATE.md](TEST-REPORT-TEMPLATE.md) → `test-vN.md` (next number).
4. Fill it in with the real run results and **freeze it** (no further edits).
5. Log the report in [DEVELOPMENT-LOG](%%DEV_LOG_RELPATH%%) (TEST layer row).

## Index of reports
| Version | Date | Build slice covered | Result | File |
|---------|------|---------------------|--------|------|
%%#if WITH_DEMO%%
| v1 | %%SCAFFOLD_DATE%% | _First build slice — replace with the real scope covered._ | ✅ N/N PASS | [test-v1.md](test-v1.md) |
%%/if%%

_Created %%SCAFFOLD_DATE%%._
