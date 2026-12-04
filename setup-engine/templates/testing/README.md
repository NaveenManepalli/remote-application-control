# %%PROJECT_NAME%% — End-to-End Tests (Playwright)

E2E tests built **alongside** the application, feature by feature. As each part
of the build is completed, we (1) add/extend specs here and (2) write a **frozen
test report** in [`testing-docs/`](%%TEST_DOCS_PATH%%).

## Setup (run once the web app exists)
```bash
cd %%TESTING_DIR%%
npm install
npx playwright install        # browsers
```

## Run
```bash
# point at the running app (web default http://localhost:%%FRONTEND_PORT%%, API default http://localhost:%%BACKEND_PORT%%)
BASE_URL=http://localhost:%%FRONTEND_PORT%% API_URL=http://localhost:%%BACKEND_PORT%% npm test   # all tests
npm run test:ui                               # interactive
npm run report                                # open last HTML report
```

## Layout
```
%%TESTING_DIR%%/
├── tests/                  # specs, grouped by feature
│   ├── smoke.spec.ts       # app loads (placeholder until UI exists)
%%#each PHASES%%
│   ├── %%PHASE_NAME%%/       # %%PHASE_DESC%%  [%%PHASE_ID%%]
%%/each%%
├── testing-docs/           # FROZEN per-version reports (test-v1.md, ...)
├── playwright.config.ts
└── package.json
```

## Rules
1. **Write tests as features land** — every completed build unit gets coverage before it's called done.
2. **One frozen report per build version** in `%%TEST_DOCS_PATH%%/test-vN.md` — created after each build slice, **never edited afterward** (full history kept for reference).
3. **Domain-invariant negative test:** include negative tests that assert a core invariant still holds — something that must **never** happen (e.g., protected data is never directly retrievable, an unauthorized action always fails). Keep at least one such guard per build slice.
4. CI ([`ci.yml`](%%CI_WORKFLOW_PATH%%)) runs the suite on staging; deploys block on failures.

_Created %%SCAFFOLD_DATE%%._
