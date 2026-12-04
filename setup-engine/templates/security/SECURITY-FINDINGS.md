# %%PROJECT_NAME%% — Security Findings & Focus Log

> A **running, continuously-updated** log of security gaps, risks, and fixes to
> focus on. Whenever a part is built without full security attention, or a risk
> is spotted, **log it here immediately** so it isn't lost. Update status as
> items are fixed. Newest findings at the top of §2.

> Domain context (%%PROJECT_DOMAIN%%): note here any compliance regime or
> data-sensitivity constraints that make a security failure especially costly for
> this project, so reviewers treat them accordingly. **Tailor or remove per project.**

---

## 1. Severity & status legend
- **Severity:** 🔴 Critical · 🟠 High · 🟡 Medium · ⚪ Low
- **Status:** OPEN · IN-PROGRESS · FIXED · ACCEPTED (risk accepted, with reason)

## 2. Findings log

| ID | Date | Area | Build phase | Finding / risk | Severity | Status | Fix / action |
|----|------|------|-------------|----------------|----------|--------|--------------|
| SEC-0 | %%SCAFFOLD_DATE%% | (baseline) | M0 | Log initialized; baseline focus areas seeded in §3. No code yet. | ⚪ | OPEN | Track each baseline item as code is built |

> Add a row whenever you spot or introduce a risk. Reference the dev-log entry
> and (if found via tests) the test report.

## 3. Baseline security focus areas (build with these in mind)

These are the standing requirements per subsystem. As each is built, confirm it
or open a finding above. **These are domain-neutral defaults — tailor them per
project:** add the requirements specific to %%PROJECT_DOMAIN%% (regulatory regime,
data classification, tenancy) and drop what doesn't apply.

### Data / privacy / compliance (highest priority)
- [ ] **Data minimization** — store only what's needed; validation/audit records note *that* a check ran, never the sensitive value.
- [ ] **Ingestion/validation gates are fail-closed** — unknown/error → reject or quarantine, never accept silently.
- [ ] **Encryption** at rest and in transit (TLS) everywhere.
- [ ] **Retention & deletion** policy enforced; no orphaned sensitive data.
- [ ] **Provenance/attestation** stored immutably where the domain requires an evidence trail.

### AuthN / AuthZ
- [ ] RBAC enforced **server-side** — never trust the client.
- [ ] Privileged/destructive actions restricted to the appropriate role.
- [ ] JWT/session: secure (httpOnly) cookies, short expiry, refresh handling.
- [ ] No privilege-escalation paths between roles or scopes.

### Application
- [ ] Input validation on all endpoints; reject oversized/malformed payloads early.
- [ ] File handling: validate by **magic bytes** (not extension); scan uploads.
- [ ] SSRF / path-traversal guards on storage refs and any URL inputs.
- [ ] Rate limiting on auth and upload endpoints.
- [ ] Output: no leakage of internal refs/identifiers in API errors.

%%#if ML%%### ML / inference-specific
- [ ] **Model memorization** — generated/synthetic outputs checked so they aren't copies of the training data.
- [ ] Training jobs run isolated with no unexpected data egress.
- [ ] Untrusted model/config inputs sandboxed.

%%/if%%### Infra / supply chain
- [ ] Secrets in a secrets manager / SSM — **never** in repo or images. Add secret-scanning to CI.
- [ ] Dependency scanning (SCA) in CI; block high-severity.
- [ ] Least-privilege IAM; private subnets for datastores and internal services.
- [ ] Audit logging append-only; storage/access logs on.

## 4. Process
- Security review at the end of each build slice; record gaps here before marking the slice done.
- Test reports ([`%%TEST_DOCS_PATH%%`](%%TEST_DOCS_PATH%%)) reference any security failures back to an ID here.
- This file is **living** — keep it current; do not delete findings, mark them FIXED/ACCEPTED with a note.

_Created %%SCAFFOLD_DATE%%._
