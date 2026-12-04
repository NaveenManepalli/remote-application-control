# Remote Application Control

Control Claude Code on your own computer from your phone. Each project is a chat
thread: send a prompt, watch the work stream back, and approve or deny actions.

```
phone app  <->  control-relay  <->  runner bridge  <->  agent-runner  <->  Claude Agent SDK
```

## What's inside

| Folder | What it does |
|---|---|
| [mobile-app/](mobile-app/) | Expo / React Native chat app |
| [control-relay/](control-relay/) | Broker between the phone and your computer (port 4700) |
| [agent-runner/](agent-runner/) | Runs Claude Code on your projects (port 4600) |
| [setup-engine/](setup-engine/) | CLI that scaffolds new projects |
| [vscode-extension/](vscode-extension/) | Starts and stops the backend from VS Code |
| [cloudflare-worker/](cloudflare-worker/) | Optional: lets the phone find your computer after Google sign-in |

## Requirements

- Node.js 23 (the relay uses the built-in `node:sqlite`)
- Claude Code installed and logged in on the computer that runs the agent

## Quick start

```bash
git clone https://github.com/NaveenManepalli/remote-application-control.git
cd remote-application-control

(cd control-relay && npm install)
(cd agent-runner && npm install)
(cd setup-engine && npm install)
(cd mobile-app && npm install)

node scripts/personal-beta-cloudflare.mjs
```

The last command starts the backend and a Cloudflare tunnel, then prints a relay URL
and an admin token. In a second terminal, start the app:

```bash
cd mobile-app
npx expo start
```

Open the app, then enter the URL and token on the Connect screen. The app uses native
modules (camera, Google sign-in), so some features need a
[development or APK build](deploy/MOBILE-APP-ANDROID-BUILD.md) rather than Expo Go.

**Treat the admin token like a password.** Anyone with the URL and token can run
Claude Code on your computer.

## Optional: Google sign-in

Follow [deploy/GOOGLE-OAUTH-SETUP.md](deploy/GOOGLE-OAUTH-SETUP.md) and
[cloudflare-worker/README.md](cloudflare-worker/README.md), then set your own values:

| Variable | Used by |
|---|---|
| `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` | mobile app |
| `EXPO_PUBLIC_FINDER_URL` | mobile app |
| `RAC_FINDER_URL` | `scripts/personal-beta-cloudflare.mjs` |

Also put your client IDs and KV namespace ID in `cloudflare-worker/wrangler.toml`.

## Development

Each folder is its own npm package. In `agent-runner`, `control-relay`, `mobile-app`
and `setup-engine`, run:

```bash
npm run typecheck
npm test
```

See [ARCHITECTURE.md](ARCHITECTURE.md), [PROTOCOL.md](agent-runner/PROTOCOL.md) and
[RELAY-PROTOCOL.md](control-relay/RELAY-PROTOCOL.md) for the design.

## License

[MIT](LICENSE). The mobile app started from the Expo template; its notice is in
[mobile-app/LICENSE](mobile-app/LICENSE).
