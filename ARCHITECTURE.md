# Architecture — Remote Application Control

## 1. Components
```
   ┌───────────────────────┐        ┌───────────────────────┐
   │  Mobile app (client)  │        │   Dashboard (web)     │
   │  • project list (chat)│        │  • live per-project   │
   │  • per-project thread │        │    completion monitor │
   │  • approvals / files  │        │  • test reports feed  │
   │  • push notifications │        └───────────┬───────────┘
   └───────────┬───────────┘                    │
               │  HTTPS REST + WebSocket (stream)│
               ▼                                 ▼
   ┌─────────────────────────────────────────────────────────┐
   │                Control Relay  (cloud backend)            │
   │  auth · project registry · message bus · event store ·  │
   │  permission relay · push (FCM/APNs) · secrets vault      │
   └───────────────────────────┬─────────────────────────────┘
                               │  secure tunnel (one per agent runner)
                               ▼
   ┌─────────────────────────────────────────────────────────┐
   │           Agent Runner   (dev box or cloud VM)           │
   │  • Claude Agent SDK  → Claude Code (headless)            │
   │  • Setup Engine      → scaffolds from the Playbook       │
   │  • VS Code bridge    → open/focus files, follow edits    │
   │  • event emitter     → streams tool activity upstream    │
   └───────────────────────────┬─────────────────────────────┘
                               ▼
            Project workspace (git repo) — follows the Setup Playbook
```

## 2. What each component does

### Mobile app (client)
- **Home = project list**, rendered like a chat app (avatar, last message, unread,
  status dot = building / idle / needs-approval).
- **Project thread**: send prompts/commands; receive streamed assistant text + a
  compact **activity feed** (file edited, command run, test passed/failed). Inline
  **approve/deny** for permission prompts. Attach files / images / voice (→ transcript).
  A **Dashboard button** in the thread header opens that project's live monitor.
- **Dashboard view** per project — reached via the Dashboard button **inside the
  project's chat** (not a separate top-level tab); context-bound to that project,
  back returns to the thread. Embeds the live monitor, fed from the event store.
- Tech: **React Native** or **Flutter** (one codebase, iOS+Android), WebSocket client,
  push via FCM/APNs.

### Control Relay (cloud backend)
- **Auth** (users, devices), **project registry** (project ↔ agent runner binding),
  **message bus** (commands down, events up), **event store** (replayable history so a
  reconnecting phone catches up), **permission relay** (forward the agent's approval
  prompts to the phone and the decision back), **push notifications**, **secrets vault**
  (per-project API keys, never on the device).
- Tech: Node/TypeScript or Go; Postgres + Redis (streams); WebSocket gateway.
- The relay holds **no model logic** — it brokers between phones and agent runners.

### Agent Runner (the engine, on the machine that has the code)
- Wraps the **Claude Agent SDK** (the same engine behind Claude Code) in **headless
  mode** to execute prompts against a workspace, emitting structured events
  (tool calls, file diffs, command output, permission requests).
- **Setup Engine**: given a prompt + template, generates the standard scaffold (see the
  Playbook) and `git init`s the project.
- **VS Code bridge**: opens the workspace, focuses files the agent touches, surfaces the
  same diffs the user would see in the IDE. (Could be a thin VS Code extension or the
  CLI's IDE integration.)
- Runs where the code lives: a **local dev box** (via the tunnel) or a **cloud VM** the
  relay provisions.

### Dashboard (web)
- The `dashboard.html` pattern, but **fed live** from the agent's event store
  (completion %, phase board, latest frozen test reports, current activity). Viewable in
  the app or any browser.

## 3. Core data flows

**Send a command**
```
phone → (WS) relay → (tunnel) agent runner → Claude Agent SDK runs the turn
       ← stream of events (text deltas, tool activity) ← ← ←
permission needed?  agent → relay → phone (approve/deny) → relay → agent
```

**Create a project**
```
phone "new: <prompt>" → relay → agent runner → Setup Engine scaffolds from Playbook
   → git repo created, CLAUDE.md seeded, dashboard initialized → project registered
   → appears as a new chat thread on the phone
```

**Monitor**
```
agent emits events → relay event store → dashboard subscribes (WS)
long task done / test fails / approval needed → relay → push notification
```

## 4. Key design decisions (to confirm later)
| Topic | Leaning | Why |
|-------|---------|-----|
| Agent engine | **Claude Agent SDK** (headless) | Don't reinvent the agent; reuse Claude Code's engine, tools, MCP, hooks |
| Where the agent runs | dev box (tunnel) **or** cloud VM | Start with the user's own machine; add cloud runners later |
| Transport | WebSocket for streaming + REST for actions | Streaming is the whole point; events must be replayable |
| Secrets | server-side vault, injected into the runner | Never ship API keys to the phone |
| Permissions | relayed to the phone, default-deny | Remote ≠ unattended; human-in-the-loop is a feature |
| Mobile stack | React Native or Flutter | Single codebase, push, good WS support |

## 5. Security & trust (must-haves)
- **End-to-end auth** phone ↔ relay ↔ runner; per-project scoping.
- **Default-deny permissions** with explicit, logged approvals (mirror Claude Code's
  permission model on the phone).
- **Audit trail** — every command + tool action stored (the event store doubles as audit).
- **Secrets isolation** — keys live in the relay vault and the runner env, never on the device.
- **Tunnel security** — mutual TLS / signed tokens for the runner↔relay link.

## 6. Reuse / build-vs-buy
- **Reuse:** the Claude Agent SDK (engine), Claude Code's IDE integration, MCP servers,
  hooks, the OpenMed dashboard pattern, FCM/APNs for push, a tunneling lib for
  dev-box runners.
- **Build:** the Setup Engine (Playbook → scaffold), the relay (registry + streaming +
  permission relay + push), the mobile chat UI, the live dashboard feed.

See BUILD-PLAN.md for the order to build these.
