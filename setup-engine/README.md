# Setup Engine

> Phase 1 of **Remote Application Control**. A `create-project` CLI that scaffolds a
> new, "Claude-Code-ready" project from the [PROJECT-SETUP-PLAYBOOK](../PROJECT-SETUP-PLAYBOOK.md)
> — one command produces the full docs / testing / dashboard / security / dev-runner
> scaffold, seeded and consistent, with `git init` + a first commit.

The template set was extracted from the **OpenMed Labs** reference build and
parameterized. The output is **stack-agnostic**: you get the structured project shell
(docs, frozen-test-report system, live dashboard, one-command runner, CI, security log)
with empty source dirs — one per declared layer — for the build loop to fill.

## Quickstart

```bash
npm install                 # one-time: installs tsx + typescript + jsdom (dev only)
npm run create-project -- "Acme Notes"
```

Interactive by default — it asks only for a **name** and a **one-line idea**; everything
else is derived. Or drive it fully from flags:

```bash
npm run create-project -- "Acme Notes" \
  --slug acme-notes \
  --layers backend:spring-boot:8088,frontend:nextjs:3000,ml:fastapi:8011 \
  --dir ../acme-notes --yes --git
```

Run `npm run create-project -- --help` for the full flag list. Key ones:

| Flag | Meaning |
|------|---------|
| `--layers <role:stack:port,…>` | Build layers (roles: `backend`, `frontend`, `ml`, `worker`). Ports optional (off-defaults derived). |
| `--infra ml,object-store,queue` | Opt-in infra: emits MinIO / RabbitMQ compose blocks. |
| `--phases "M0\|Foundations\|prog\|desc;…"` | Seed the phase board (defaults to a single `M0`). |
| `--with-demo` | Also emit the demo-video recorder. |
| `--yes` | Non-interactive (flags + defaults only) — for programmatic use (Phase 2 Agent Runner). |
| `--dry-run` | Print the planned writes; touch nothing. |
| `--no-git` / `--install` | Skip git init / run `npm install` in the test app. |

## How it works

```
RawInput (flags + wizard)
   → buildContext()        resolve every token: slug/pascal/ports/layers/services/phases/links
   → scaffold()            walk templates/, render each file, expand per-layer filenames,
                           run the stray-token guard, write the tree, git init + commit
   → validate()            assert no stray tokens, Playbook §1 completeness, per-layer parity,
                           docker compose config, headless dashboard (0 JS errors)
```

Templates use a **collision-safe delimiter** (`%%TOKEN%%`, `%%#each LIST%%…%%/each%%`,
`%%#if FLAG%%…%%/if%%`) — deliberately *not* `{{ }}`, because generated CI uses GitHub
Actions `${{ }}` and the dev runners use shell `${ }`. The full token vocabulary is the
frozen contract in [TOKENS.md](TOKENS.md); the renderer aborts if any file still contains
a stray `%%…%%` after substitution, so a partial/incorrect scaffold is never written.

## Layout

| Path | What |
|------|------|
| `src/render.ts` | Substitution engine (scalars, nested `#each`/`#if`, filename tokens, stray guard). |
| `src/tokens.ts` | Derivations (slug/pascal/ports/relative-links) + defaults. |
| `src/context.ts` | `buildContext()` — intake → resolved `Context`. |
| `src/scaffold.ts` | Orchestrator — walks `templates/`, writes the tree, git init. |
| `src/index.ts` | CLI entry — arg parsing + minimal wizard. |
| `src/validate.ts` | Post-generation checks. |
| `templates/` | The parameterized scaffold (38 files). |
| `test/smoke.test.ts` | Phase-1 exit test — scaffolds "Acme Notes" and asserts (a)–(g). |

## Verify

```bash
npm run typecheck    # tsc --noEmit
npm test             # scaffolds a throwaway project and checks the Playbook §1 exit criteria
```

## Status

✅ **Phase 1 complete.** `create-project` scaffolds a consistent, buildable project shell
(44 files for a 3-layer project), verified end-to-end: typecheck clean, zero stray tokens,
per-layer source dirs / logs / CI jobs / Dockerfiles, `docker compose config` valid,
dashboard renders headless with zero JS errors, git initialized. See
../BUILD-PLAN.md for Phase 2 (Agent Runner) onward.
