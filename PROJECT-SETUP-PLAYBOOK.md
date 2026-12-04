# Project Setup Playbook

> **The reusable, structured "how to start any project" plan** — the initial steps,
> in order, with the exact scaffold. This is the standardized flow extracted from how
> **OpenMed Labs** was built. Following it makes any new project consistent and
> "Claude-Code-ready" from minute one.

The Remote Application Control product **automates this playbook** (one prompt → this
whole scaffold). This document is the spec the scaffolder generates from, and the
checklist a human (or the agent) follows.

---

## 0. Principles the scaffold enforces
- **Docs are first-class** — decisions, design, and progress are written down as they happen.
- **Frozen test reports** — one immutable report per build slice (never edited), so the
  full history is a reference trail.
- **A living dashboard** — a single data-driven HTML file shows real completion %.
- **One-command run** — a dev runner boots the whole stack with no ceremony.
- **A memory + CLAUDE.md** — the agent always knows the conventions and the state.
- **Security log** — findings tracked from day one, not bolted on.

---

## 1. The standard scaffold (what every project gets)
```
<project>/
├── CLAUDE.md                      # conventions + how to run; the agent reads this first
├── README.md                     # what it is, quickstart
├── .env.example                  # every env var, documented
├── dashboard.html                # live, data-driven completion monitor
│
├── docs/                         # product + technical documentation
│   ├── <Project>-Technical-Documentation.md   # vision, scope, §decisions log
│   └── <domain-specs>.md                       # per-feature specs as needed
│
├── developer-docs/               # the build's source of truth
│   ├── DEVELOPMENT-LOG.md         # phase board + dated timeline (newest on top)
│   ├── HIGH-LEVEL-DESIGN.md       # HLD
│   ├── LOW-LEVEL-DESIGN.md        # LLD
│   ├── INFRA-MANAGEMENT.md        # ports, services, deploy notes
│   ├── DESIGN-SYSTEM.md           # tokens, fonts, components
│   ├── logs/                      # one function-level log per layer
│   │   ├── <backend>-log.md
│   │   ├── <frontend>-log.md
│   │   └── <other-layer>-log.md
│   └── database/
│       ├── schema.sql
│       └── DB-CHANGELOG.md
│
├── testing/ (or playwright/)      # the test app
│   ├── tests/                     # API + real-browser e2e
│   ├── fixtures/
│   └── testing-docs/              # FROZEN per-version reports
│       ├── TEST-REPORT-TEMPLATE.md
│       ├── README.md              # index of all reports
│       └── test-v1.md, test-v2.md, …   # immutable snapshots
│
├── security/
│   └── SECURITY-FINDINGS.md       # SEC-N table: id, severity, status, fix
│
├── scripts/
│   ├── dev.<ps1|sh>               # one-command: boot all services
│   └── stop-dev.<ps1|sh>
│
├── deploy/
│   ├── Dockerfile(s)
│   ├── DEPLOYMENT.md
│   └── GO-LIVE-RUNBOOK.md         # "what's left" handoff for prod
│
├── .github/workflows/ci.yml       # build + test on push
└── <source dirs per layer>        # api/, web/, ml-service/, …
```

---

## 2. The ordered initial steps
Run these **in order**. Each step has an owner artifact so nothing is implicit.

| Step | Action | Produces |
|------|--------|----------|
| **0. Intake** | Capture the idea, constraints, jurisdiction, decisions. Ask the open questions up front. | `docs/<Project>-Technical-Documentation.md` (with a **Decisions Log** section) |
| **1. Scaffold** | Generate the standard folder tree above. | the scaffold + `CLAUDE.md`, `README.md`, `.env.example` |
| **2. Dev logs** | Create `DEVELOPMENT-LOG.md` (phase board + empty timeline) and per-layer `logs/`. | `developer-docs/` |
| **3. Design** | Write HLD + LLD + DESIGN-SYSTEM + `database/schema.sql`. | design docs + schema |
| **4. Test harness** | Stand up the test app + `testing-docs/` (template + index). Establish the **frozen-report rule**. | `testing/` |
| **5. Security log** | Seed `SECURITY-FINDINGS.md` with the table format. | `security/` |
| **6. Dashboard** | Create `dashboard.html` with the data block (overall %, per-layer %, phases, done[], todo[]). | live monitor |
| **7. Dev runner** | Write `scripts/dev.*` + `stop-dev.*` (boot every service, correct ports). | one-command run |
| **8. Deploy stubs** | Dockerfiles, CI, `DEPLOYMENT.md`, `GO-LIVE-RUNBOOK.md`. | deploy/ + CI |
| **9. Memory seed** | Write the agent memory index (ports, decisions, environment facts). | `MEMORY.md` + memory files |
| **10. Build loop** | For each slice: build → run → **freeze a test-vN report** → update the dev log + dashboard. | working software + trail |

> Steps 0–9 are the **setup** (what this product automates from a prompt). Step 10 is
> the **build loop** the remote control app then drives.

---

## 3. Conventions the agent must follow (goes in CLAUDE.md)
- **DEVELOPMENT-LOG.md** — add a dated row every work session; newest at top. Layers
  tagged (e.g. `CORE`, `UI`, `ML`, `DB`, `INFRA`, `TEST`, `SEC`, `DOCS`).
- **Frozen test reports** — after each slice: add/extend specs → run them → copy the
  template to `test-vN.md` → fill with **real** results → **never edit it again**.
  Index it in `testing-docs/README.md`.
- **Dashboard** — bump the `DATA` block after each slice; re-render headless to confirm
  zero JS errors before considering it done.
- **Security** — log every finding as `SEC-N` with severity + status; update status when fixed.
- **No silent scope cuts** — if something is stubbed/placeholder, say so in the log and
  the dashboard ("real X pending GPU/cloud").

---

## 4. The dashboard `DATA` block (copy/adapt)
```js
const DATA = {
  updated: "YYYY-MM-DD",
  overall: 0,                          // self-assessed %
  stats: [ { n: "0", k: "test reports · all green" }, … ],
  layers: [ { name: "Backend", v: 0, note: "" }, … ],   // per-layer %
  phases: [ { id: "M0", name: "", status: "prog", desc: "" }, … ],
  done:  [ { g: "Group", items: ["…"] } ],
  todo:  [ { g: "Group", items: ["…"] } ],
};
```
Render is pure HTML+JS, no build step — open the file anywhere, or embed it live in
the product's dashboard view.

---

## 5. Test-report template (the frozen unit)
Each `test-vN.md` captures: version, date/time, **build slice**, app build ref,
environment, runner, a **results table** (check → expected → result), "what this
proves", notes/limits, and a verdict. Then it's frozen. The index table in
`testing-docs/README.md` lists every version with its result and link.

---

## 6. Why this works (observed on OpenMed)
- 23 frozen reports = a complete, trustworthy build trail across many sessions.
- The dashboard kept "real %" honest (placeholders flagged, not hidden).
- The dev runner + memory meant any session could resume with zero ramp-up.
- The structure survived a full context reset without losing the thread.

**This playbook is the product's core IP.** The Remote Application Control app's job is
to make running it as easy as sending one message.
