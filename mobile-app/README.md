# Mobile App

> **Phase 4 of Remote Application Control.** The **mobile client
> of the [Control Relay](../control-relay)** — an Expo / React Native app that lets you
> drive coding agents on your dev box from your phone. It holds **no model logic** and
> talks to **nothing but the relay**: a chat-style **project list**, a **streaming
> thread** with **inline approvals**, and an **in-chat live dashboard**, all built over
> the relay's frozen REST + WebSocket contract.

**Status: Phase 4.** The Connect gate, the chat-styled project list, the streaming
thread (assistant text, thinking, tool / file / command activity, permission
approve-deny, run summaries), the per-project live dashboard, the typed relay client
with auto-reconnect + event replay, and the persisted connection are all implemented
and run on both native (Expo Go) and web (react-native-web). Push notifications and
file / voice attachments are **intentionally stubbed this pass** — see
[Not in this pass](#not-in-this-pass). Next up is **Phase 5 (polish & scale)** — see
../BUILD-PLAN.md.

---

## What it is

This app is the human end of the four-hop chain
`client → relay → runner-bridge → agent-runner → Claude Agent SDK`. It is the
**client** — the piece a person actually holds — and it speaks the exact same event
envelope and client frames the relay defines. Four things make up the experience:

- **A chat-style project list.** Every project the connected runner announces shows up
  as a WhatsApp-style row: avatar, name, latest activity, a status dot, online / offline
  presence, relative time, and an unread badge. Pull to refresh; tap the **+** to
  scaffold a new project through the relay.
- **A streaming thread per project.** Send a task and watch the run unfold live —
  assistant text streams in token by token, thinking is dimmed, tool calls / file edits /
  shell commands render as compact activity chips, and results collapse inline.
- **Inline approvals.** When a run needs a human decision, a prominent **Approve / Deny**
  card appears right in the thread; your answer is relayed straight back to the run.
- **An in-chat live dashboard.** Opened from the **Dashboard** button in the thread
  header (one project = one thread + its own dashboard), it derives a live monitor —
  status, latest-run stats, cost / turns / duration, an activity-mix bar, and recent
  activity — **purely from the event stream** (no extra fetch).

The authoritative wire contract is **[`../control-relay/RELAY-PROTOCOL.md`](../control-relay/RELAY-PROTOCOL.md)**;
`src/relay/protocol.ts` is this app's local mirror of it.

---

## Prerequisites

- **Node.js 18+** and npm (to install and run the Expo dev server / bundler).
- **Expo Go** on your phone if you want to run on a device (iOS App Store / Google Play).
- **The backend running.** This app is only a client — behind it you need the three
  backend processes up and connected:
  1. **[Control Relay](../control-relay)** — the cloud broker (default `http://127.0.0.1:4700`).
  2. **[Agent Runner](../agent-runner)** — the local service that runs Claude on a repo
     (requires you to be logged into Claude Code on that machine).
  3. **The runner-bridge** — dials the relay out from the dev box and drives the runner.

  This app replaces the relay's headless web-test-client as the fourth actor, so together
  it's the same **four-process end-to-end** the relay documents. Follow
  **[control-relay/README.md → "The full local end-to-end (4 processes)"](../control-relay/README.md)**
  and **[agent-runner/README.md](../agent-runner/README.md)** to bring the backend up
  (note the relay itself needs a newer Node — see its README). Nothing on the mobile side
  needs an `ANTHROPIC_API_KEY`; only the runner touches Claude.

---

## Quickstart

```bash
npm install
```

Then pick a target — a browser (fastest to iterate) or your phone.

### Verify in a browser (`npm run web`)

The whole app runs under **react-native-web**, so you can drive it without a device:

```bash
npm run web        # expo start --web → opens http://localhost:8081 (or 19006)
```

On the **Connect** screen, point the **relay base URL** at your locally running relay:

```
http://127.0.0.1:4700
```

Loopback is fine here because the browser and the relay are on the same machine.

### Run on your phone (`npx expo start`)

```bash
npx expo start     # (same as `npm start`) — prints a QR code
```

Scan the QR with **Expo Go** (Android: the Expo Go app; iOS: the Camera app). Your
**phone and computer must be on the same Wi-Fi**.

> **Important:** on a phone, `127.0.0.1` means *the phone itself*, not your computer.
> On the Connect screen, use your **computer's LAN IP** instead — e.g.
> `http://192.168.x.x:4700` (find it with `ipconfig` on Windows or `ifconfig` /
> `ipconfig getifaddr en0` on macOS). The Connect screen shows this hint inline. The
> relay must be reachable on that address, so it needs to bind a routable host. A
> routable bind trips the relay's **exposure gate**, so start it with all of:
> `HOST=0.0.0.0 RELAY_ADMIN_TOKEN=<strong> RELAY_SECRETS_KEY=$(openssl rand -hex 32) RELAY_ALLOW_INSECURE=1`
> (`ALLOW_INSECURE` = plaintext on your trusted Wi-Fi; see the root `.env.example`
> EXPOSURE GATE box). Without these three the relay refuses to start off-loopback.

---

## The Connect flow

Connect points the app at a relay and authenticates. You supply a **relay base URL**
plus **one of two credentials**:

- **Client token** — paste a pre-minted, durable client bearer token. Best if you
  already have one.
- **Admin token** — paste the relay's **admin token** and the app mints a client token
  for you (`POST /admin/client-tokens`), optionally labelled (e.g. "My phone"). The admin
  token is used only for that one call and is **never stored** — only the minted client
  token is persisted.

**Where to get the admin token:** the relay prints a **dev-only admin token at boot**
when `RELAY_ADMIN_TOKEN` is unset (copy it from the relay's startup log); in any real
deployment you set `RELAY_ADMIN_TOKEN` yourself and use that value.

On success, the connection (`{ baseUrl, token }`) is saved via AsyncStorage, so the app
skips straight to **Projects** on next launch. The header **Disconnect** action clears it.

---

## Screens

| Screen        | Route       | What it does                                                                                                   |
| ------------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| **Connect**   | `Connect`   | The gate: relay URL + client/admin token, live connection status, inline errors. Initial route when not yet connected. |
| **Projects**  | `Projects`  | The home list: chat-style project rows, pull-to-refresh, **+** to scaffold a new project, unread badges, disconnect. |
| **Thread**    | `Thread`    | One project's conversation: composer, streamed reply + activity feed, inline approve/deny, interrupt, Dashboard button. |
| **Dashboard** | `Dashboard` | That project's live monitor, opened from inside the Thread header. Status, latest run, stat tiles, activity mix. |

Navigation is a single native stack (`src/navigation.tsx`); the app starts on **Projects**
when a saved connection exists, otherwise **Connect**.

---

## How the event stream maps to the UI

Actions flow **out over REST** through the store (`sendCommand`, `decide`, `interrupt`,
create-project); the **WebSocket (`/ws`) is used purely for the live event tail**. When a
Thread mounts it subscribes to that project's stream; `ProjectStream` (in
`src/relay/client.ts`) auto-reconnects with exponential backoff and, on every
(re)connect, **replays anything missed** via `GET /runs/:runId/events?since=seq`, deduping
by `runId + seq` so each event is handled exactly once. Each event is folded into a pure
`ProjectView` by `src/state/reducer.ts`, which the screens render:

| Event (`RunnerEvent.type`)      | Rendered as                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------- |
| `assistant.delta`               | A live **streaming** bubble; consecutive deltas of a run coalesce into one growing bubble. |
| `assistant.message`             | A finalized assistant **bubble** (supersedes the deltas it closes — no duplication).      |
| `thinking.delta`                | A dim, italic **thinking** line.                                                          |
| `tool.use`                      | A **🔧 activity chip** (suppressed when a `file.edit` / `command.run` already describes it). |
| `file.edit`                     | A **✎ activity chip** (`Write` / `Edit` / `MultiEdit` + path + summary).                   |
| `command.run`                   | A **⌘ activity chip** (the shell command).                                                |
| `command.output` / `tool.result` | A collapsible, tap-to-expand **result line** (`↳` ok / `⚠` error).                        |
| `permission.request`            | A **🔐 Approve / Deny card**; a later `permission.resolved` marks it decided.              |
| `run.result`                    | A **run summary card** — turns, cost, duration, result text — and feeds the dashboard stats. |
| `run.error`                     | A **run error card**.                                                                     |
| `status` / `run.started`        | Drive the **status dot** (idle / working / needs-approval); no feed item of their own.    |
| *(unknown types)*               | Logged into the event view but not rendered — **forward-compatible** by design.           |

The reducer is pure and RN-free (`(view, event) => view`), so the fold is unit-testable in
isolation from the UI.

---

## Not in this pass

Two Phase-4 surfaces are **intentionally stubbed** for this pass and land later:

- **Push notifications** (task done / test failed / approval needed).
- **File / image / voice attachments** in the composer.

The dashboard footnote also notes that wiring the full `dashboard.html` completion metrics
to the event store is **Phase 5** work.

---

## Project layout

| Path                              | Responsibility                                                                                     |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `App.tsx`                         | App root — SafeAreaProvider + dark NavigationContainer, hydrates the persisted connection at boot.  |
| `src/navigation.tsx`              | The typed root stack + route contract (Connect · Projects · Thread · Dashboard) and the dark nav theme. |
| `src/relay/protocol.ts`           | App-local mirror of the relay wire contract (v1): event union, client frames, REST DTOs, type guards. |
| `src/relay/client.ts`             | `RelayClient` (typed REST wrapper) + `ProjectStream` (live `/ws` tail with reconnect + replay + dedupe). |
| `src/state/store.ts`              | The single zustand store: connection, project list, per-project folded views, and all actions.      |
| `src/state/reducer.ts`            | Pure `ingestEvent` fold — the folded `ProjectView` (status, pending permissions, last result, stats). |
| `src/state/persist.ts`            | AsyncStorage persistence of `{ baseUrl, token }` (the admin token is never stored).                 |
| `src/screens/*`                   | The four screens: `ConnectScreen`, `ProjectListScreen`, `ProjectThreadScreen`, `DashboardScreen`.   |
| `src/components/ui.tsx`           | The shared UI kit (buttons, cards, chips, inputs, status dot, avatar, …).                            |
| `src/theme.ts`                    | The dark-first design tokens (colours, spacing, radii, type) + status colour / label helpers.       |

---

## See also

- **[../control-relay/RELAY-PROTOCOL.md](../control-relay/RELAY-PROTOCOL.md)** — the
  authoritative wire contract this app speaks.
- **[../control-relay/README.md](../control-relay/README.md)** — the relay + the
  full four-process local end-to-end.
- **[../agent-runner/README.md](../agent-runner/README.md)** — the local service that
  runs Claude on a repo.
- **../BUILD-PLAN.md** — the phased roadmap (this is Phase 4; Phase 5
  is polish & scale).
