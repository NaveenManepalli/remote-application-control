# Agent Runner — Wire Protocol (v1)

> **Frozen contract.** This document specifies the REST + WebSocket surface of the
> local **Agent Runner** (Phase 2 of *Remote Application Control*). The runner wraps
> the **Claude Agent SDK** headless and drives Claude Code on a project workspace.
>
> **This doubles as the Phase-3 relay contract.** The Control Relay speaks these exact
> frames on both sides — phone ⇄ relay and relay ⇄ runner — so freezing it here
> unblocks Phases 3 (relay) and 4 (mobile) to be built in parallel.
>
> The machine-readable source of truth is [`src/protocol.ts`](./src/protocol.ts): every
> shape below is a zod schema (`<Name>Schema`) with an inferred type (`<Name>`). When
> this prose and the schema disagree, **the schema wins.**

- **Protocol version:** `1` (the `v` field on every event; `PROTOCOL_VERSION`).
- **Transports:** REST for actions + replay; WebSocket (`GET /ws`) for the live stream.
- **Encoding:** JSON, UTF-8. WebSocket frames are JSON text frames.
- **Auth:** out of scope for the local runner (bound to `127.0.0.1`). The relay adds
  auth + per-project scoping in front of it. The runner never holds an API key — the
  SDK uses the machine's Claude Code login.

---

## Core concepts

| Term          | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| **project**   | A registered workspace (a git repo path). Has a stable `id`.               |
| **run**       | One command against a project → one SDK turn-set. Has a `runId`.           |
| **session**   | The SDK conversation (`sessionId`); resumable across runs via `resume`.    |
| **event**     | A `RunnerEvent` — one structured item in a run's ordered stream.           |
| **seq**       | Per-run, 0-based, monotonically increasing event index (gap detection).    |
| **requestId** | Identifies one permission prompt; the decision echoes it back.             |

Every event is **replayable**: the runner keeps a per-run log so a reconnecting client
catches up via `GET /runs/:runId/events?since=seq` or by re-subscribing on the WebSocket.

---

## REST API

Base URL: `http://<host>:<port>` (default `http://127.0.0.1:4600`).
All request/response bodies are `application/json`. Errors use `ErrorResponse`:

```json
{ "error": "project not found", "code": "not_found" }
```

| Method | Path                                          | Body                              | Success response                    |
| ------ | --------------------------------------------- | --------------------------------- | ----------------------------------- |
| GET    | `/health`                                     | —                                 | `200` `HealthResponse`              |
| GET    | `/projects`                                   | —                                 | `200` `ProjectListResponse`         |
| POST   | `/projects`                                   | `CreateOrRegisterProjectInput`    | `201` `ProjectSummary`              |
| GET    | `/projects/:id`                               | —                                 | `200` `ProjectSummary`              |
| POST   | `/projects/:id/messages`                      | `CommandInput`                    | `202` `CommandAccepted`             |
| POST   | `/runs/:runId/permissions/:requestId`         | `PermissionDecision` (see note)   | `200` `OkResponse`                  |
| POST   | `/runs/:runId/interrupt`                      | `InterruptInput` (`{}`)           | `200` `OkResponse`                  |
| GET    | `/runs/:runId/events?since=seq`               | —                                 | `200` `EventsPage`                  |

### `GET /health`

Liveness + version handshake.

```json
{
  "ok": true,
  "name": "@rac/agent-runner",
  "version": "0.1.0",
  "protocolVersion": 1,
  "uptimeMs": 84213
}
```

### `GET /projects`

Lists registry rows for the mobile chat-style project list.

```json
{
  "projects": [
    {
      "id": "proj_ac1d",
      "name": "Acme Notes",
      "path": "d:/work/acme-notes",
      "createdAt": "2026-07-03T18:40:00.000Z",
      "lastRunId": "run_7f3a",
      "status": "idle"
    }
  ]
}
```

`status` is one of `idle` · `running` · `needs-approval` (the mobile status dot).

### `POST /projects`

Registers **or** creates a project. The body is a union — disambiguated by the presence
of `path`:

- **Register an existing directory** (`RegisterProjectInput` — has `path`):

  ```json
  { "name": "Acme Notes", "path": "d:/work/acme-notes" }
  ```

- **Create a new project** via the Setup Engine (`CreateProjectInput` — no `path`):

  ```json
  {
    "name": "Acme Notes",
    "idea": "A fast markdown notes app",
    "layers": "backend:spring-boot:8088,frontend:nextjs:3000",
    "dir": "../acme-notes"
  }
  ```

  `idea`, `layers`, `dir` mirror the Phase-1 `create-project` CLI. Returns the newly
  registered `ProjectSummary`.

### `GET /projects/:id`

Returns one `ProjectSummary` (same shape as the list rows) or `404` `ErrorResponse`.

### `POST /projects/:id/messages`

Sends a prompt — starts a new run (or continues a session with `resume`). Non-blocking:
returns `202` immediately with the `runId`; watch the outcome on the event stream.

Request (`CommandInput`):

```json
{
  "text": "Add a dark-mode toggle to the settings page",
  "model": "sonnet",
  "permissionMode": "default",
  "resume": "sess_91c2"
}
```

Response (`CommandAccepted`):

```json
{ "runId": "run_7f3a", "sessionId": "sess_91c2" }
```

`model`, `permissionMode`, and `resume` are optional. `permissionMode` is one of
`default` · `acceptEdits` · `bypassPermissions` · `plan` · `dontAsk` · `auto` (mirrors the
SDK). When omitted, the runner uses `DEFAULT_PERMISSION_MODE`.

### `POST /runs/:runId/permissions/:requestId`

Answers a `permission.request` (the REST equivalent of the WS `permission.decision`
frame). The `requestId` in the **path is authoritative**; a `requestId` in the body is
optional and, if present, must match.

Request (`PermissionDecision`):

```json
{ "requestId": "perm_5e21", "behavior": "allow", "updatedInput": { "command": "npm test" } }
```

or to deny:

```json
{ "requestId": "perm_5e21", "behavior": "deny", "message": "Not from a phone — run it yourself." }
```

Response: `200` `OkResponse` `{ "ok": true }`. A matching `permission.resolved` event is
then emitted on the stream, and the blocked run resumes.

### `POST /runs/:runId/interrupt`

Aborts the in-flight run (maps to the SDK `query.interrupt()`).

Request (`InterruptInput`): `{}`  → Response: `{ "ok": true }`.

### `GET /runs/:runId/events?since=seq`

Replayable event history — the catch-up path for a reconnecting client. Returns all
events with `seq > since`, ordered ascending. Omit `since` (or `since=-1`) for the full
log from the start.

```json
{
  "runId": "run_7f3a",
  "since": 4,
  "nextSeq": 7,
  "events": [
    { "v": 1, "seq": 5, "ts": "2026-07-03T18:41:02.010Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "assistant.delta", "text": "Adding" },
    { "v": 1, "seq": 6, "ts": "2026-07-03T18:41:02.220Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "assistant.delta", "text": " the toggle…" }
  ]
}
```

Poll again with `?since=nextSeq`.

---

## WebSocket API — `GET /ws`

The live, bidirectional channel. **Server → client** frames are `RunnerEvent`s
(identical envelope to the REST replay events). **Client → server** frames are the
`WsClientFrame` union below.

### Handshake (subscribe)

1. Client opens `ws://<host>:<port>/ws`.
2. Client sends a **`subscribe`** frame naming the project it wants to follow.
3. The server binds the socket to that project's stream and begins delivering
   `RunnerEvent` frames (starting with a `status` event reflecting current state; if a
   run is in progress the client may first replay history via REST, then subscribe for
   the live tail).

A socket may re-subscribe to switch projects. One socket follows one project at a time.

### Client → server frames (`WsClientFrame`)

All four are JSON objects discriminated on `type`.

**`subscribe`** — bind to a project (`SubscribeInput` + `type`):

```json
{ "type": "subscribe", "projectId": "proj_ac1d" }
```

**`command`** — send a prompt (`CommandInput` + `type`):

```json
{ "type": "command", "text": "Add a dark-mode toggle", "model": "sonnet", "permissionMode": "default" }
```

**`permission.decision`** — answer a prompt (`PermissionDecision` + `type`):

```json
{ "type": "permission.decision", "requestId": "perm_5e21", "behavior": "allow" }
```

**`interrupt`** — abort the current run:

```json
{ "type": "interrupt" }
```

Malformed or schema-invalid client frames do not produce a `RunnerEvent`; the server
rejects them (WS close with a reason, or an ignored no-op) — clients should validate
against `WsClientFrameSchema` before sending.

### Server → client frames (`RunnerEvent`)

Every event shares this **envelope**, then adds `type` + a payload:

| Field       | Type              | Notes                                             |
| ----------- | ----------------- | ------------------------------------------------- |
| `v`         | `1`               | protocol version                                  |
| `seq`       | `number` (≥ 0)    | per-run, monotonic, 0-based                        |
| `ts`        | `string` ISO-8601 | UTC emit time                                     |
| `projectId` | `string`          | owning project                                    |
| `runId`     | `string`          | owning run                                        |
| `sessionId` | `string?`         | SDK session; present from `run.started` onward    |
| `type`      | discriminant      | see table below                                   |

#### Event catalogue

| `type`                 | Payload fields                                                        | Emitted when                                            |
| ---------------------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| `run.started`          | `sessionId`, `cwd`, `model`, `tools[]`, `permissionMode`             | SDK `system/init` — first event of a run                |
| `assistant.delta`      | `text`                                                               | token-level streamed assistant text                     |
| `assistant.message`    | `text`                                                               | a completed assistant text block                        |
| `thinking.delta`       | `text`                                                               | streamed extended-thinking text                         |
| `tool.use`             | `toolUseId`, `name`, `input`                                         | agent invokes a tool                                    |
| `tool.result`          | `toolUseId`, `ok`, `content`                                         | a tool returns (`ok = !is_error`)                       |
| `file.edit`            | `toolUseId`, `path`, `kind` (`write`\|`edit`\|`multiedit`), `summary?` | Write/Edit/MultiEdit — semantic file-change view      |
| `command.run`          | `toolUseId`, `command`                                               | Bash tool — the command line                            |
| `command.output`       | `toolUseId`, `ok`, `output`                                          | Bash tool result                                        |
| `permission.request`   | `requestId`, `toolUseId?`, `toolName`, `input`, `suggestions?`      | SDK `canUseTool` falls through to a prompt (run blocks) |
| `permission.resolved`  | `requestId`, `behavior` (`allow`\|`deny`)                            | a permission request is decided                         |
| `run.result`           | `subtype`, `isError`, `result?`, `numTurns`, `totalCostUsd`, `durationMs` | SDK `result` — end-of-turn summary                |
| `run.error`            | `message`                                                            | run failed outside the normal result path               |
| `status`               | `state` (`idle`\|`running`\|`needs-approval`), `note?`              | coarse run-state transition (status dot)                |

> `file.edit`, `command.run`, and `command.output` are **semantic conveniences** derived
> from the underlying `tool.use` / `tool.result` for known tools (Write/Edit/MultiEdit,
> Bash). A client can rely on either the raw tool events or these — both carry the same
> `toolUseId`. Consumers must ignore unknown `type` values (forward-compat).

#### One example of every server frame

```json
{ "v": 1, "seq": 0, "ts": "2026-07-03T18:41:00.000Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "run.started", "cwd": "d:/work/acme-notes", "model": "claude-sonnet-4-5", "tools": ["Read", "Edit", "Bash"], "permissionMode": "default" }
```
```json
{ "v": 1, "seq": 1, "ts": "2026-07-03T18:41:00.400Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "status", "state": "running" }
```
```json
{ "v": 1, "seq": 2, "ts": "2026-07-03T18:41:01.100Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "thinking.delta", "text": "I'll add a toggle to Settings…" }
```
```json
{ "v": 1, "seq": 3, "ts": "2026-07-03T18:41:01.500Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "assistant.delta", "text": "Adding a dark-mode toggle" }
```
```json
{ "v": 1, "seq": 4, "ts": "2026-07-03T18:41:02.000Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "assistant.message", "text": "Adding a dark-mode toggle to the settings page." }
```
```json
{ "v": 1, "seq": 5, "ts": "2026-07-03T18:41:02.300Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "tool.use", "toolUseId": "toolu_01", "name": "Edit", "input": { "file_path": "src/Settings.tsx", "old_string": "…", "new_string": "…" } }
```
```json
{ "v": 1, "seq": 6, "ts": "2026-07-03T18:41:02.320Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "file.edit", "toolUseId": "toolu_01", "path": "src/Settings.tsx", "kind": "edit", "summary": "add DarkModeToggle" }
```
```json
{ "v": 1, "seq": 7, "ts": "2026-07-03T18:41:02.900Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "tool.result", "toolUseId": "toolu_01", "ok": true, "content": "The file src/Settings.tsx has been updated." }
```
```json
{ "v": 1, "seq": 8, "ts": "2026-07-03T18:41:03.400Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "tool.use", "toolUseId": "toolu_02", "name": "Bash", "input": { "command": "npm test" } }
```
```json
{ "v": 1, "seq": 9, "ts": "2026-07-03T18:41:03.410Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "command.run", "toolUseId": "toolu_02", "command": "npm test" }
```
```json
{ "v": 1, "seq": 10, "ts": "2026-07-03T18:41:04.100Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "permission.request", "requestId": "perm_5e21", "toolUseId": "toolu_03", "toolName": "Bash", "input": { "command": "rm -rf build" }, "suggestions": [{ "type": "addRules", "rules": [{ "toolName": "Bash" }], "behavior": "allow", "destination": "session" }] }
```
```json
{ "v": 1, "seq": 11, "ts": "2026-07-03T18:41:04.150Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "status", "state": "needs-approval", "note": "Bash: rm -rf build" }
```
```json
{ "v": 1, "seq": 12, "ts": "2026-07-03T18:41:09.700Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "permission.resolved", "requestId": "perm_5e21", "behavior": "allow" }
```
```json
{ "v": 1, "seq": 13, "ts": "2026-07-03T18:41:10.900Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "command.output", "toolUseId": "toolu_02", "ok": true, "output": "Tests: 12 passed" }
```
```json
{ "v": 1, "seq": 14, "ts": "2026-07-03T18:41:11.000Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "run.result", "subtype": "success", "isError": false, "result": "Added a dark-mode toggle and tests pass.", "numTurns": 3, "totalCostUsd": 0.0421, "durationMs": 11000 }
```
```json
{ "v": 1, "seq": 15, "ts": "2026-07-03T18:41:11.050Z", "projectId": "proj_ac1d", "runId": "run_7f3a", "sessionId": "sess_91c2", "type": "run.error", "message": "SDK transport closed unexpectedly" }
```

---

## SDK mapping (informative)

How each `RunnerEvent` derives from the Claude Agent SDK `SDKMessage` stream:

| SDK message (`type`)                              | → RunnerEvent(s)                                                        |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| `system` / `init`                                 | `run.started` (take `session_id`, `cwd`, `tools`, `model`, `permissionMode`) |
| `assistant` — `message.content[].text`            | `assistant.message`                                                    |
| `assistant` — `message.content[].thinking`        | `thinking.delta`                                                       |
| `assistant` — `message.content[].tool_use`        | `tool.use` (+ `file.edit` / `command.run` for Write·Edit·MultiEdit·Bash) |
| `user` — `message.content[].tool_result`          | `tool.result` (`ok = !is_error`) (+ `command.output` for Bash)         |
| `stream_event` (partial; `includePartialMessages`)| `assistant.delta` / `thinking.delta` (token-level)                     |
| `canUseTool(...)` fell through to a prompt         | `permission.request`; the decision → `permission.resolved`             |
| `result`                                          | `run.result` (`subtype`, `is_error`, `result`, `num_turns`, `total_cost_usd`, `duration_ms`) |
| (any other of the ~40 SDK variants)               | ignored gracefully (default case)                                      |

The reverse direction: `CommandInput` → `query({ prompt, options })`; a
`PermissionDecision` resolves the pending `canUseTool` promise as a `PermissionResult`
(`allow` → `{ behavior:'allow', updatedInput? }`, `deny` → `{ behavior:'deny', message }`);
`InterruptInput` → `query.interrupt()`.
