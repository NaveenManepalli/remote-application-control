# rac-finder — the "no URL field" Worker

A tiny Cloudflare Worker with a **fixed** `*.workers.dev` URL that maps your Google
account → your machine's **current** relay URL. It's what lets the app drop the
"Relay base URL" field: your machine publishes its current tunnel URL here, and your
phone (after Sign in with Google) looks it up automatically.

**Free — a Cloudflare account only. No domain, no credit card.**

---

## Deploy it (once, ~5 minutes)

From this folder:

```powershell
cd cloudflare-worker
npm install
npx wrangler login          # opens the browser; sign in / create a free Cloudflare account
```

**1. Create the KV store** (holds `account → relay URL`):
```powershell
npx wrangler kv namespace create RELAYS
```
It prints something like:
```
[[kv_namespaces]]
binding = "RELAYS"
id = "abc123def456..."
```
Copy that **`id`** value and paste it into `wrangler.toml` (replace `REPLACE_WITH_YOUR_KV_ID`).

**2. Deploy:**
```powershell
npx wrangler deploy
```
It prints your Worker URL, e.g.:
```
https://rac-finder.your-subdomain.workers.dev
```

**3. Send me that URL.** I bake it into the app + extension, then:
- your machine auto‑publishes its tunnel URL to it on every start, and
- your phone auto‑resolves it after Sign in with Google → **the URL field disappears.**

You'll rebuild the APK **one more time** after I bake the URL in (then never again for this).

---

## What it exposes (the Google ID token is the only credential)

| Route | Who calls it | Does |
|-------|--------------|------|
| `POST /publish` `{ idToken, relayUrl }` | your machine (extension) | verifies the token → stores `sub → relayUrl` (7‑day TTL) |
| `POST /resolve` `{ idToken }` | your phone (app) | verifies the token → returns your machine's `relayUrl` |
| `GET /` | anyone | health check |

The token is verified against Google + your client IDs (`GOOGLE_CLIENT_IDS` in
`wrangler.toml`), so only **you** can publish or resolve **your** account's URL. The
Worker never stores secrets — just the (non‑secret) current tunnel URL, which expires
after 7 days of no updates.
