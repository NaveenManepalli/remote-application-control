# Agent Runner

> **Phase 2 of [Remote Application Control](../README.md).** A local service that wraps the
> **Claude Agent SDK** headless and exposes a **REST + WebSocket control API** for driving
> Claude Code on a project workspace — so a remote client (the phone, via the Phase-3 relay)
> can send prompts, watch a structured event stream, and approve tool permissions.

The runner is the piece that actually *runs Claude* on your repo. Everything above it (the
cloud relay, the mobile app) is a transport and a UI over the frozen contract this package
defines in [`PROTOCOL.md`](./PROTOCOL.md).

**Status: Phase 2 — complete.** The frozen wire protocol, the SDK-facing engine (config,
events, permissions, session), the project registry + Setup-Engine driver, and the REST/WS
server are all implemented, typechecked, and unit-tested. Next up is Phase 3, the Control
Relay — see [What's next](#whats-next).

---

## What it is

The Agent Runner does four things:

1. **Wraps the Claude Agent SDK headless.** Each command becomes one SDK `query()` against a
   project directory. The SDK's `SDKMessage` stream is translated into a small, stable set of
   structured **`RunnerEvent`s** (assistant text, thinking, tool calls, file edits, command
   output, results, status).
2. **Serves a REST + WebSocket control API.** REST for actions (register/create a project, send
   a prompt, answer a permission, interrupt) and event **replay**; WebSocket (`GET /ws`) for the
   **live** event stream. Both speak the exact same JSON shapes.
3. **Relays permissions to a human.** When the SDK asks "can I run this tool?", the runner parks
   that decision and emits a `permission.request` event; a `PermissionDecision` from the client
   unblocks the SDK. See [Permission flow](#how-permission-approvals-flow).
4. **Integrates the Phase-1 Setup Engine.** `POST /projects` can **scaffold a brand-new project**
   through the [`setup-engine`](../setup-engine) `create-project` flow (or register an existing
   directory), so "new project" works end-to-end through the runner.

The runner is bound to loopback (`127.0.0.1`) and holds **no auth of its own** — the Phase-3
Control Relay adds auth and per-project scoping in front of it.

---

## Prerequisites

- **Node.js 18+** (uses the built-in `node --test` runner with `--import`, which needs 18.19+).
- **Logged into Claude Code on this machine.** The Claude Agent SDK **inherits the machine's
  Claude Code login** (subscription / OAuth) — so **no `ANTHROPIC_API_KEY` is needed or used**.
  The runner deliberately never injects an API key or overrides `process.env` for the SDK; doing
  so would break inherited auth (see the header comment in [`src/config.ts`](./src/config.ts) and
  `buildOptions()` in [`src/session.ts`](./src/session.ts), which pass no `env`).

Runtime dependencies are just `@anthropic-ai/claude-agent-sdk`, `ws`, and `zod`.

---

## Quickstart

```bash
npm install      # install deps
npm start        # boot the runner on http://127.0.0.1:4600  (tsx src/index.ts)
npm run demo     # in another terminal: a tiny client that drives a run end-to-end
```

`npm run demo` ([`scripts/demo-client.mjs`](./scripts/demo-client.mjs)) registers a project,
subscribes to its live WebSocket stream, sends a safe read-only prompt, pretty-prints the
streamed `RunnerEvent`s, **auto-approves** any permission prompt so it never blocks, and exits
on `run.result` — the fastest way to confirm the runner can drive Claude Code on a real repo and
watch the event stream (Phase 2's exit criterion). Point it at any repo:

```bash
npm run demo -- "d:/path/to/some/repo" "List the files and summarize what this project does."
```

Handy check that it's up:

```bash
curl http://127.0.0.1:4600/health
# { "ok": true, "name": "@rac/agent-runner", "version": "0.1.0", "protocolVersion": 1, "uptimeMs": ... }
```

A `bin/agent-runner.mjs` launcher is also published (`bin.agent-runner` in `package.json`): it
runs the compiled `dist/` build in-process if present, otherwise falls back to the TypeScript
source through `tsx` — so it works straight from a checkout with no build step.

### Configuration

All config comes from environment variables with sane defaults (resolved in
[`src/config.ts`](./src/config.ts)); the runner boots with zero setup.

| Env var                   | Default                     | Purpose                                                     |
| ------------------------- | --------------------------- | ---------------------------------------------------------- |
| `PORT`                    | `4600`                      | TCP port for the REST + WebSocket server.                  |
| `HOST`                    | `127.0.0.1`                 | Bind address (loopback — the runner sits behind the relay).|
| `DATA_DIR`                | `<package>/.runner-data`    | Project registry JSON + per-run event logs.                |
| `SETUP_ENGINE_DIR`        | `<repo>/setup-engine`       | Location of the Phase-1 Setup Engine (drives "new project").|
| `DEFAULT_PERMISSION_MODE` | `default`                   | Permission mode a command uses when it omits one.          |

---

## The control API surface (REST + WebSocket)

> **[`PROTOCOL.md`](./PROTOCOL.md) is the authoritative, frozen contract** — and its
> machine-readable source of truth is [`src/protocol.ts`](./src/protocol.ts) (every shape is a
> zod schema with an inferred type; when prose and schema disagree, the schema wins). The same
> contract is **reused by Phases 3–4**: the Control Relay speaks these exact frames on both sides
> (phone ⇄ relay ⇄ runner), which is why it's frozen here. The tables below are a pointer, not a
> substitute.

**REST** (base `http://127.0.0.1:4600`, all bodies JSON, permissive localhost CORS):

| Method | Path                                    | Body                           | Success                  |
| ------ | --------------------------------------- | ------------------------------ | ------------------------ |
| GET    | `/health`                               | —                              | `HealthResponse`         |
| GET    | `/projects`                             | —                              | `ProjectListResponse`    |
| POST   | `/projects`                             | `CreateOrRegisterProjectInput` | `201 ProjectSummary`     |
| GET    | `/projects/:id`                         | —                              | `ProjectSummary`         |
| POST   | `/projects/:id/messages`                | `CommandInput`                 | `202 CommandAccepted`    |
| POST   | `/runs/:runId/permissions/:requestId`   | `PermissionDecision`           | `OkResponse`             |
| POST   | `/runs/:runId/interrupt`                | `{}`                           | `OkResponse`             |
| GET    | `/runs/:runId/events?since=seq`         | —                              | `EventsPage` (replay)    |

`POST /projects` disambiguates by body shape: a body carrying `path` **registers** an existing
directory; otherwise it **creates** (scaffolds) a new one via the Setup Engine. `?since=` on the
events endpoint is an **exclusive** cursor (`seq > since`); poll the returned `nextSeq` to catch
up after a reconnect. Invalid REST bodies get a `400` `ErrorResponse` with the first few zod
issues.

**WebSocket** — `GET /ws`. Server → client frames are `RunnerEvent`s; client → server frames are
the `WsClientFrame` union: `subscribe` (bind a socket to a project's stream), `command`,
`permission.decision`, `interrupt`. Every event carries a `{ v, seq, ts, projectId, runId,
sessionId? }` envelope; `seq` is per-run, 0-based, and monotonic so a reconnecting client can
detect gaps and catch up via `GET /runs/:runId/events?since=seq`. On `subscribe` the server
replays the latest `status` event of the project's most recent run, so the client's status dot
is immediately correct. Malformed / schema-invalid WS frames are ignored (no-op) — the WS
channel has no `400` to return.

---

## How it works

### Mapping `SDKMessage` → `RunnerEvent`

[`src/events.ts`](./src/events.ts) is a **pure, side-effect-free** function, `mapSdkMessage(msg)`,
that takes one SDK message and returns zero-or-more protocol event *bodies* (`{ type, ...payload
}`) plus an optional `sessionId` hint. It never stamps the envelope — [`src/session.ts`](./src/session.ts)
owns identity + sequencing and calls `makeEvent(ctx, body)` for each body. Because the mapper is
pure (no I/O, no clock, no randomness), it's trivially unit-tested with hand-built fixtures
(see [`test/events.test.ts`](./test/events.test.ts)). The SDK union has ~40 members; the mapper
deliberately maps only the few that carry user-facing signal and returns `[]` for everything
else (graceful forward-compat):

| SDK message                                       | → `RunnerEvent`(s)                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| `system` / `init`                                 | `run.started` (captures `session_id`, `cwd`, `model`, `tools`, `permissionMode`)|
| `assistant` — `text` block                        | `assistant.message`                                                            |
| `assistant` — `thinking` block                    | `thinking.delta`                                                               |
| `assistant` — `tool_use` block                    | `tool.use` (+ derived `file.edit` for Write/Edit/MultiEdit, `command.run` for Bash)|
| `user` — `tool_result` block                      | `tool.result` (`ok = !is_error`)                                              |
| `stream_event` (partial, `text_delta`)            | `assistant.delta` (token-level)                                               |
| `result`                                          | `run.result` (`subtype`, `isError`, `result?`, `numTurns`, `totalCostUsd`, `durationMs`)|
| *(any other SDK variant)*                         | ignored (returns `[]`)                                                        |

`file.edit` and `command.run` are **semantic conveniences** derived from the underlying `tool.use`
event; they share the same `toolUseId` so a client can rely on either. (The `command.output`
event exists in the protocol for clients that correlate a Bash `tool.result` by `toolUseId`; the
stateless mapper emits `tool.result` and leaves that derivation to the client.)

### How permission approvals flow

The SDK asks for permission through `options.canUseTool`, an async callback it **awaits** before
running a tool. [`src/permissions.ts`](./src/permissions.ts) (`PermissionRelay`) turns that
synchronous-looking await into an asynchronous round-trip to a remote human:

```
 SDK ──canUseTool(tool, input)──►  PermissionRelay
                                     │  (a) mint a requestId
                                     │  (b) park a pending Promise  (BEFORE notifying)
                                     │  (c) onRequest(...) ─► session emits `permission.request`
                                     ▼                        + flips status to `needs-approval`
                                (returns the pending Promise; the SDK is now blocked)

 client ──PermissionDecision──►  session.decidePermission(requestId, decision)
                                     │        └─► relay.resolve(requestId, decision)
                                     ▼
                                settle(): fulfil the parked Promise as an SDK PermissionResult
                                     │        (allow → { behavior:"allow", updatedInput? }
                                     │         deny  → { behavior:"deny", message })
                                     ▼
                                SDK unblocks; session emits `permission.resolved`
                                     + flips status back to `running`
```

The decision arrives either as a REST `POST /runs/:runId/permissions/:requestId` or a WebSocket
`permission.decision` frame — both carry a `PermissionDecision` and resolve the same parked
promise, keyed by the globally-unique `requestId`. Safety valves in the relay: an SDK **abort**
(run interrupted / torn down) auto-settles the request as `deny` so the SDK never hangs; an
optional default-deny **timeout** (`permissionTimeoutMs`, off by default — wait forever for a
human) auto-denies unanswered prompts; and `abortAll()` denies every outstanding request at once
during teardown. `resolve()` is a safe no-op for unknown / already-settled `requestId`s (robust
against duplicate or late frames).

### The session engine

[`src/session.ts`](./src/session.ts) (`RunSession`) is the heart of Phase 2. It drives **one**
Claude conversation via `query()` and owns the three things the pure mapper and transport-agnostic
relay leave out:

- **Identity + sequencing** — stamps every event's `{ v, seq, ts, projectId, runId, sessionId }`
  envelope with a single monotonic per-run `seq`, capturing `sessionId` from the first
  `system/init` message.
- **Lifecycle + status** — emits a coarse `status` dot (`idle` · `running` · `needs-approval`),
  changing only on transition, and turns SDK-loop failures into a `run.error` event instead of
  crashing the process.
- **Streaming input** — an async-iterable `MessageQueue`, seeded with the initial prompt, so
  `pushMessage()` can add follow-up turns to a live session without re-spawning the CLI.

It passes **no `env` and no API key** to the SDK — the machine's Claude Code login is inherited.

---

## Project layout

| Path                    | Responsibility                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `src/protocol.ts`       | **Frozen wire protocol.** Zod schemas + inferred types for `RunnerEvent`, client frames, REST DTOs; `makeEvent` envelope stamper; `PROTOCOL_VERSION`. |
| `src/config.ts`         | Env-driven runtime `Config` (`port`, `host`, `dataDir`, `setupEngineDir`, `defaultPermissionMode`). Never injects an API key. |
| `src/events.ts`         | Pure `mapSdkMessage`: `SDKMessage` → `RunnerEvent` bodies. Stateless, defensively guarded, unit-tested. |
| `src/permissions.ts`    | `PermissionRelay`: turns the SDK `canUseTool` await into an async round-trip to a human (park / settle / abort). |
| `src/session.ts`        | `RunSession`: drives one `query()`, stamps envelopes + `seq`, manages the status dot, streams follow-up input, wires the relay. |
| `src/projects.ts`       | `ProjectRegistry`: JSON-backed project list under `dataDir` + **Setup Engine driver** — register an existing dir or scaffold a new project via Phase 1. |
| `src/server.ts`         | `RunnerServer`: the REST + WebSocket server exposing [`PROTOCOL.md`](./PROTOCOL.md); per-run event buffer + replay; fan-out to subscribed sockets. Built on `node:http` + `ws` + `zod` (no Express). |
| `src/index.ts`          | Entrypoint: `loadConfig()`, start the server, graceful shutdown on SIGINT/SIGTERM (`npm start`).       |
| `bin/agent-runner.mjs`  | Thin launcher: runs the compiled `dist/` build if present, else falls back to the TS source via `tsx`. |
| `scripts/demo-client.mjs` | Self-contained demo client (`npm run demo`) exercising the full protocol end-to-end against a running runner. |
| `test/events.test.ts`   | Unit tests for the pure event mapper (deterministic fixtures — no live SDK, network, or clock).        |
| `test/protocol.test.ts` | Round-trip / rejection tests for every wire schema (envelopes, client frames, REST DTOs).              |

Data flow at runtime: `index.ts` → `RunnerServer` (`server.ts`) owns a `ProjectRegistry`
(`projects.ts`) and a map of `RunSession`s (`session.ts`); each session drives the SDK, feeds
messages through the pure mapper (`events.ts`), brokers permissions through the relay
(`permissions.ts`), and emits envelope-stamped `RunnerEvent`s (`protocol.ts`) that the server
buffers for replay and fans out to subscribed WebSockets.

---

## Verify

```bash
npm run typecheck   # tsc --noEmit — strict, no drift between zod schemas and inferred types
npm test            # node --test over the pure event mapper + every wire schema (53 tests)
```

Both are offline and deterministic (no live SDK, network, or Claude login required). For a live
end-to-end check, run `npm start` + `npm run demo` as in the [Quickstart](#quickstart).

---

## What's next

Phase 3 — the **Control Relay** — is the cloud broker that puts auth, a project↔runner registry,
a replayable event store, push, and a secure tunnel in front of this runner, and forwards
permission approvals to the phone. Because the wire contract is frozen here, the relay speaks
these exact frames and Phases 3 (relay) and 4 (mobile) can be built in parallel.

See **../BUILD-PLAN.md** for the full phased roadmap.
