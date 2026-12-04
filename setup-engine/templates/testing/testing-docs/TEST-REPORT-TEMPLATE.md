# Test Report — vN  (FROZEN)

> Copy this file to `test-vN.md` for each build version, fill in, then **freeze**
> (never edit after writing). One report per build slice.

- **Version:** vN
- **Date / Time:** YYYY-MM-DD HH:MM %%TIMEZONE%%
- **Build slice covered:** (e.g. "M1 — auth + session gate")
- **App commit / build ref:** (git sha or build id)
- **Environment:** (local / staging) · BASE_URL:
- **Tester / runner:** (person or CI run id)

## 1. Scope tested
- What features/flows this version covers.

## 2. Test results summary
| Suite / spec | Tests | Passed | Failed | Skipped |
|--------------|-------|--------|--------|---------|
| `example.spec` | 4 | 4 | 0 | 0 |
| **Total** | 4 | 4 | 0 | 0 |

## 3. Detailed results
| Test | Feature | Result | Notes / evidence |
|------|---------|--------|------------------|
| example test name | example feature | PASS | screenshot / trace ref |

## 4. Domain invariants (must-pass)
%%DOMAIN_MUSTPASS_CHECKS%%

## 5. Failures & follow-ups
| Failure | Severity | Action / ticket | Security log ref (if any) |
|---------|----------|-----------------|----------------------------|
| example failure | High | ticket / issue ref | SEC-N |

> Security log ref links a failure row to its finding id in [Security findings](%%SECURITY_FINDINGS_PATH%%).

## 6. Verdict
- ✅ / ⚠️ / ❌ — and one-line rationale.

---
_Frozen on: YYYY-MM-DD HH:MM %%TIMEZONE%% — do not edit._
