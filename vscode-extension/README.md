# Remote Application Control — VS Code extension

Start and stop the whole Remote Application Control backend (relay + runner + tunnel)
**from inside VS Code — one click, no terminal, no Tailscale.** It shows your phone's
**Connect URL + admin token + a QR code**, so you just open the mobile app and connect.

It's a thin, safe wrapper around the repo's already‑verified launchers
(`scripts/personal-beta-cloudflare.mjs` and `scripts/personal-beta.mjs`) — it spawns the
chosen one, reads the Connect URL from its output and the admin token from
`scripts/.personal-beta.json`, and tears the whole process tree down on Stop.

## What it does

- **Status bar item** — `RAC: Off / Starting… / Live`. Click it to start or to open the Connect panel.
- **Commands** (Ctrl/Cmd‑Shift‑P):
  - **Remote App Control: Start (Cloudflare — from anywhere)** — free tunnel, works on any network, no Tailscale.
  - **Remote App Control: Start (LAN — same Wi‑Fi)** — no tunnel; phone must share your Wi‑Fi.
  - **Remote App Control: Stop**
  - **Remote App Control: Show Connection Info**
- **Connect panel** — the Relay URL + Admin token (copy buttons) + a QR of the URL + phone steps.

## Requirements

- Node.js on your PATH (or set `remoteAppControl.nodePath`).
- The Remote Application Control repo open as your workspace folder (or set
  `remoteAppControl.repoRoot` to the folder that contains `scripts/`, `control-relay/`,
  `agent-runner/`). For **Cloudflare** mode, `cloudflared` is auto‑downloaded by the
  launcher on first run.

## Settings

| Setting | Default | Meaning |
|--------|---------|---------|
| `remoteAppControl.repoRoot` | `""` (auto‑detect) | Absolute path to the repo. |
| `remoteAppControl.nodePath` | `node` | Node executable used to run the launcher. |

## Develop / build

```bash
npm install
npm run compile          # tsc -> out/
# press F5 in VS Code to launch an Extension Development Host
npm run package          # produces a .vsix you can install (Extensions ▸ … ▸ Install from VSIX)
```

## Notes

- **Cloudflare** URLs change on each restart — re‑paste into the app (the admin token stays the same).
- The extension never prints the admin token to the log; it reads it from the mode‑600
  `scripts/.personal-beta.json` only to show it in the Connect panel.
- Stopping (or closing VS Code) kills the launcher and all its children (relay, runner,
  bridge, cloudflared).
