# Personal beta over a free Cloudflare Tunnel

> **Drive your machine from your phone, from anywhere — free, no credit card, no
> Cloudflare account.** This is the alternative to the Fly.io deploy and the
> Tailscale mesh: your relay stays on your PC (bound to loopback) and a free
> Cloudflare **quick tunnel** publishes it at a public `https://…trycloudflare.com`
> URL your phone can reach over Wi-Fi *or* mobile data.
>
> Siblings: [PERSONAL-BETA-TAILSCALE.md](PERSONAL-BETA-TAILSCALE.md) (mesh, no public
> URL) · [DEPLOYMENT-FLY.md](DEPLOYMENT-FLY.md) (cloud-hosted relay, needs a card).

---

## How it works

```
  Phone (Expo)  ──https/wss──▶  Cloudflare edge (TLS)  ──tunnel──▶  cloudflared ─▶ relay 127.0.0.1:4700
                                (public trycloudflare URL)          (on your PC)      runner + bridge (loopback)
```

- The relay binds **loopback** — nothing is opened on your router or LAN.
- `cloudflared` dials **out** to Cloudflare and gets a public HTTPS URL; your phone
  hits that URL, Cloudflare forwards it down the tunnel to your relay.
- **Because the tunnel makes the relay public, the launcher always sets a strong
  admin token + secrets key** (the exposure gate can't see the tunnel, so it can't
  enforce them for you — the script does).

---

## One command

From the repo root:

```powershell
node scripts/personal-beta-cloudflare.mjs
```

That's it. On first run it will:
1. **Download `cloudflared`** automatically (official Cloudflare release → `scripts/.bin/`) if it isn't already installed.
2. Generate + save a strong **admin token + secrets key** to `scripts/.personal-beta.json` (reused every run — and shared with the Tailscale launcher, so the token you paste into the phone is the same either way).
3. Boot **relay → runner → bridge**, then open the **tunnel** and print a ready banner with your **public URL** and **admin token**.

You'll see:

```
  READY — personal beta is live; drive it from your phone over Cloudflare

  (1) In the app's Connect screen (Admin token mode), enter:
        Relay URL   https://<random-words>.trycloudflare.com
        Admin token <your token>     (also in scripts/.personal-beta.json)
  (2) Load the app on your phone (Expo Go) — in another terminal:
        cd mobile-app
        npx expo start --tunnel
```

**On your phone:** open Expo Go, scan the QR from `expo start`, then on the app's
**Connect** screen enter the **Relay URL** and **Admin token** from the banner. Send a
prompt — a real Claude turn streams back through the tunnel.

Press **Ctrl-C** in the launcher to stop everything (the tunnel URL dies instantly).

---

## Important: the quick-tunnel URL changes every restart

A free quick tunnel gets a **random** `trycloudflare.com` URL each time you run the
script. After a restart, just **re-paste the new URL** into the app's Connect screen
(your admin token stays the same, so only the URL changes).

If you want a **permanent URL** (so you never re-paste), that's a Cloudflare *named*
tunnel — it needs a **free Cloudflare account + a domain added to Cloudflare** (even a
cheap one). Rough steps: `cloudflared login` → `cloudflared tunnel create rac` →
route a hostname (`cloudflared tunnel route dns rac relay.yourdomain.com`) → run
`cloudflared tunnel run rac`. Then use `https://relay.yourdomain.com` in the app every
time. This launcher intentionally uses the zero-setup quick tunnel; the named-tunnel
upgrade is optional and out of its scope.

---

## Security

- **Encrypted in transit:** the phone↔Cloudflare leg is **HTTPS/WSS** (TLS terminated
  at Cloudflare's edge). The Cloudflare↔your-PC leg rides cloudflared's own encrypted
  QUIC/HTTP2 connection. The only plaintext hop is loopback (same machine).
- **Nothing exposed on your network:** the relay listens on `127.0.0.1` only, and
  `cloudflared` dials **out** — no inbound ports, no router/firewall changes.
- **Auth is the gate:** anyone who has **both** your public URL **and** your admin
  token can drive your machine. Keep them private. The URL is unguessable and dies when
  you Ctrl-C; the admin token lives in `scripts/.personal-beta.json` (machine-local,
  mode 600). Rotate it anytime with `--regenerate-token` (you'll re-paste it in the app).
- **Uptime:** account-less quick tunnels have **no uptime guarantee** (fine for personal
  use). For always-on, use a named tunnel (above) or the Fly deploy.

---

## Flags

```
--project <path>       Also register an existing project on the runner at boot.
--relay-port <n>       Relay port (default 4700).
--runner-port <n>      Runner port (default 4600).
--regenerate-token     Mint a fresh admin token + secrets key (re-paste in the app).
-h, --help             Help.
```

---

## Troubleshooting

| Symptom | Fix |
|--------|-----|
| *"cloudflared … could not be auto-downloaded"* | Install it once: `winget install --id Cloudflare.cloudflared` (Windows) or `brew install cloudflared` (macOS), then re-run. |
| Phone shows "network error" connecting | Make sure you used the **https://** trycloudflare URL exactly as printed, and that the launcher is still running (Ctrl-C kills the tunnel). After any restart the URL changes — re-paste it. |
| App won't load on the phone | Use `npx expo start --tunnel` (not plain `expo start`) so the bundle loads over the internet, not just your Wi-Fi. |
| Tunnel URL never appears (45s timeout) | Usually a network/DNS block on `*.argotunnel.com` (some corporate/school networks). Try another network, or use the Fly deploy. |
| Want it always-on / a stable URL | Use a Cloudflare **named tunnel** (needs a free account + a domain) — see the section above — or deploy the relay to Fly ([DEPLOYMENT-FLY.md](DEPLOYMENT-FLY.md)). |
