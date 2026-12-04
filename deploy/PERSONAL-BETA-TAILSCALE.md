# Personal Beta — control your machine from your phone over Tailscale

> **Who this is for:** one person (you) driving **your own machine** from **your own
> phone**, from anywhere — cellular, a hotel, another city. No cloud server, no
> hosting bill, no public exposure. Your PC runs the whole stack; your phone reaches
> it over a private, encrypted [Tailscale](https://tailscale.com) mesh.

This is the **local + connect** model — not a hosted SaaS. It is the correct shape
for this product because the **Agent Runner cannot move to the cloud**: it needs
your machine's **Claude Code login** (no API key) and your **project files on disk**.
So everything runs on your PC; Tailscale is just the secure wire to your phone.

```
   Your phone  ──Tailscale mesh (WireGuard, encrypted)──►  Your PC
   (anywhere)                                               ├─ Control Relay  :4700  ← phone connects here
                                                            ├─ Agent Runner   :4600  (your code + Claude login)
                                                            └─ Bridge  (runner → relay, loopback)
```

---

## Prerequisites

- **Node.js** — 18+ generally, **22.5+ for the relay** (`node:sqlite`). Node 23 is ideal.
- **Logged into Claude Code on this PC** — the runner inherits it; **no `ANTHROPIC_API_KEY`.**
- **Tailscale account** (free personal tier is enough).
- The four sub-projects installed once: `npm install` in `control-relay/`, `agent-runner/`, and `mobile-app/`.

---

## Step 1 — Put your PC and phone on the same tailnet

1. Install Tailscale on **this PC**: <https://tailscale.com/download> → sign in → it runs `tailscale up`.
2. Install the **Tailscale app on your phone** → sign in with the **same account**.
3. Verify the PC is on the tailnet:
   ```powershell
   tailscale status        # your PC should be listed, "active"
   tailscale ip -4         # your 100.x.y.z address
   ```
   That `100.x.y.z` (or the MagicDNS name `your-pc.tailXXXX.ts.net`) is what your phone will connect to.

> **Why Tailscale and not port-forwarding?** A port-forward puts your machine — running
> an agent that can execute shell commands — directly on the public internet behind one
> token. Tailscale keeps it **invisible to the internet**: only your own signed-in devices
> can reach it, and the link is WireGuard-encrypted end to end.

---

## Step 2 — Boot the stack (one command)

From the repo root:

```powershell
node scripts/personal-beta.mjs
```

What it does:
- On **first run**, generates a strong **admin token** + **secrets key** and saves them to
  `scripts/.personal-beta.json` (git-ignored — keep it private). Every later run **reuses**
  them, so the token you paste into the app keeps working across reboots.
- Boots the **relay** bound to `0.0.0.0:4700` (reachable across your tailnet) with
  `RELAY_ALLOW_INSECURE=1` — legitimate here because **WireGuard already encrypts the link**.
- Boots the **runner** (loopback) + the **bridge**, waits until the runner is online, and
  prints a **READY** banner with your exact Connect URL + admin token.

Optional: register an existing project at boot with `--project "D:\path\to\repo"` — or just
tap **"+"** in the app to scaffold a new one.

The banner looks like:
```
  Relay URL   http://your-pc.tailXXXX.ts.net:4700   (or http://100.x.y.z:4700)
  Admin token 168480b965c8...   <- long random hex
```

Leave this terminal running (it streams logs; Ctrl-C stops everything). To make it
**always-on**, see [Auto-start](#optional--auto-start-on-boot) below.

---

## Step 2.5 — Open the Windows Firewall for your phone (one time)

Windows Firewall blocks inbound connections by default, so even with the relay + Metro
listening and Tailscale up, **your phone can't reach them until you allow it**. Symptoms
if you skip this: Expo Go says *"failed to download remote update"*, or the app connects
to nothing. Run once (approve the UAC prompt):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\open-firewall.ps1
```

This opens inbound TCP **4700** (relay) + **8081** (Expo Metro), scoped to the Tailscale
range `100.64.0.0/10` — so **only your own tailnet devices** can use it, nothing on Wi-Fi
or the public internet. (`-Status` to check, `-Remove` to undo.) The bring-up script also
warns you at boot if this rule is missing.

---

## Step 3 — Load the app on your phone (Expo Go)

The app is Expo SDK 57. Your phone loads it via **Expo Go** (App Store / Play Store).
In a **second terminal**, `cd mobile-app`, then set the packager host to your tailnet IP so
the phone can fetch the bundle over the mesh.

> ⚠️ **Watch your shell.** `$env:VAR="..."` is **PowerShell only** — pasting it into
> **cmd.exe** fails with *"The filename, directory name, or volume label syntax is
> incorrect."* Use the form that matches your terminal:

**PowerShell** (prompt looks like `PS D:\...>`):
```powershell
$env:REACT_NATIVE_PACKAGER_HOSTNAME="100.x.y.z"; npx expo start
```

**cmd.exe** (prompt looks like `D:\...>`) — uses `set`, no `$env:`:
```bat
set "REACT_NATIVE_PACKAGER_HOSTNAME=100.x.y.z" && npx expo start
```

**Simplest — any shell, no env var** (serves the JS bundle through Expo's tunnel; handy if the
packager-hostname route gives trouble — only your app's JS goes this way, relay + code stay on the mesh):
```
npx expo start --tunnel
```

Scan the QR that `expo start` prints with **Expo Go**. The app loads on your phone.

---

## Step 4 — Connect in the app

On the app's **Connect** screen:
1. Switch to **Admin token** mode.
2. **Relay URL** — paste the `http://...ts.net:4700` (or `http://100.x.y.z:4700`) from the banner.
3. **Token** — paste the **admin token** from the banner.
4. Connect → your project list loads; your runner shows **online**.

Now send a prompt, watch the turn stream, approve permissions inline, tap **"+"** to
create a new project — all from your phone, from anywhere on the tailnet.

---

## Optional — auto-start on boot

So the loop is running whenever your PC is on (no babysitting a terminal):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Install
powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Status
powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Remove    # to disable
```

It registers a **logon Scheduled Task** that runs the loop hidden, in **your** user session
(so the runner keeps your Claude login), restarts on failure, and logs to
`scripts/personal-beta.log` (`Get-Content scripts\personal-beta.log -Wait` to tail it).

> Your PC must be **on and logged in** for the loop to run — Tailscale can't wake a sleeping
> machine. Disable sleep (or set up wake-on-LAN) if you want it always reachable.

---

## Security notes (honest)

- **Nothing is exposed to the public internet.** Only your signed-in Tailscale devices can reach the relay.
- **The link is encrypted** by WireGuard end to end. `RELAY_ALLOW_INSECURE=1` means "no *app-layer* TLS" — acceptable *only* because the transport underneath is already encrypted. Do **not** use `RELAY_ALLOW_INSECURE` on a plain public bind.
- **Your admin token is your key.** It lives in `scripts/.personal-beta.json` (git-ignored) and, once, in the phone app (which stores only a minted client token afterward). Rotate any time with `node scripts/personal-beta.mjs --regenerate-token` (then re-paste it in the app).
- **The secrets vault key** is also in that file. Losing/rotating it makes previously-stored project secrets undecryptable — the relay now **skips** those (logs the name) and keeps the project runnable (SEC-10), so a key change won't brick your builds; just re-enter the affected secrets.
- **Want real app-layer TLS too?** Tailscale can issue a valid cert for your machine's
  MagicDNS name (`tailscale cert your-pc.tailXXXX.ts.net`); point `RELAY_TLS_CERT_FILE` +
  `RELAY_TLS_KEY_FILE` at it and drop `RELAY_ALLOW_INSECURE`. Optional — the mesh is already encrypted.

---

## Troubleshooting

| Symptom | Check |
|---|---|
| Expo Go: **"failed to download remote update"** / `java.io.IOException` | Windows Firewall is blocking the phone. Run **`scripts\open-firewall.ps1`** (Step 2.5). Or use `npx expo start --tunnel` to load the bundle without opening 8081 (you still need the firewall rule for the relay :4700). |
| `$env:...` gives *"The filename … syntax is incorrect"* | You're in **cmd.exe**, not PowerShell. Use `set "VAR=value" && npx expo start`, or run it in a PowerShell terminal, or just `npx expo start --tunnel`. |
| App can't reach the relay | Is the PC awake + the loop running? Did you open the firewall (Step 2.5)? `tailscale status` on both devices; from the phone's Tailscale app, ping the PC. Confirm the URL/port match the banner. |
| `expo start` QR won't load on the phone | Use `npx expo start --tunnel`. Ensure Expo Go is installed and on the same tailnet (or use the tunnel). |
| "unauthorized" / token rejected | You may have regenerated the token — re-paste the current one from the banner (or `--regenerate-token` then reconnect). |
| Relay won't boot ("refused to bind…") | You edited env so the exposure gate failed. The script sets a real admin token + secrets key + `RELAY_ALLOW_INSECURE`; don't remove those. |
| Push notifications don't arrive | Expected — remote push needs an **EAS dev build**, not Expo Go, plus FCM/APNs creds. Not required for the core loop; open the app to see activity. |

---

## What this does **not** do (scope)

- **Your PC must be awake** to build anything — Tailscale connects, it doesn't wake or replace your machine.
- **Push on a real device** needs a dev build (Expo Go can't do remote push on modern SDKs).
- **Single user.** Multi-user (accounts, teams UI, billing, an always-up cloud relay) is a separate, later effort — none of it is needed for you.
