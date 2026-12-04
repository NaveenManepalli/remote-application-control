# Test Fixtures — %%PROJECT_NAME%%

Static, human-readable inputs that the specs under `../` load. Fixtures live in
`tests/fixtures/` (this folder) and are referenced **by name** from a spec, so a
scenario reads the same way every run.

> **Text only — no binaries.** Keep every fixture small, diffable, and reviewable
> in a pull request (`.json`, `.csv`, `.txt`, `.ndjson`, …). No secrets, no real
> PII — use obvious placeholder values. If a case genuinely needs a binary blob,
> generate it in the spec's setup instead of committing one here.

---

## Fixture categories

Every suite carries **three** kinds of fixture. The first proves the system
accepts good input; the other two prove it rejects bad input — at the boundary
and at the business-rule layer.

### 1. Happy-path valid — *the baseline*
One canonical, well-formed asset the system **must accept**. It is the reference
shape every other fixture deviates from, and the input a smoke test drives.

### 2. Wrong-type / invalid — *boundary rejection*
One malformed or wrong-shape asset the system **must reject at the input
boundary** — wrong MIME/extension, schema violation, missing required field, bad
encoding, or truncated payload. Proves validation runs before any business logic.

### 3. Domain-negative — *must-pass invariants*
Assets that are **structurally valid but violate a `%%PROJECT_DOMAIN%%`-domain
rule**, so they must be rejected by business logic rather than by the parser.
Keep **one asset per invariant**: each backs a row in the **"Domain invariants
(must-pass)" section (§4)** of every frozen test report, so a green run is
evidence the rule is actually enforced — not merely documented.

---

## Catalog

Name a fixture for the **scenario** it exercises, not its contents, and list it
here so specs and reviewers share one index.

| Fixture | Category | Feeds check | Expected result |
|---------|----------|-------------|-----------------|
%%#if WITH_DEMO%%
| `valid-record.json` | Happy-path valid | accepts a well-formed record | ✅ accepted / 2xx |
| `wrong-type.txt` | Wrong-type / invalid | rejects a non-JSON body where JSON is required | ⛔ rejected / 4xx |
| `negative-invariant-01.json` | Domain-negative | enforces one `%%PROJECT_DOMAIN%%` invariant (§4 must-pass) | ⛔ rejected by rule |
%%/if%%

_Replace the illustrative row(s) above with the real fixtures as specs are added._

---

## Conventions

- **One scenario per fixture.** Don't overload a file to cover two cases — add a
  second fixture instead.
- **Deviate minimally.** An invalid or negative fixture should differ from the
  happy-path baseline in exactly the one way under test, so a failure points at
  one cause.
- **Stable names.** Renaming a fixture breaks the spec that loads it; treat names
  as an interface.
- **Trace the evidence.** These fixtures back the results captured in the frozen
  reports under [testing-docs](%%TEST_DOCS_PATH%%); a security-relevant negative
  case should also cite its finding id in [Security findings](%%SECURITY_FINDINGS_PATH%%).

_Created %%SCAFFOLD_DATE%%._
