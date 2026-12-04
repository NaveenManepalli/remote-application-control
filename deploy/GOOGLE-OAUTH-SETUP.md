# Google OAuth setup — for P‑B (sign in with Google, no tokens typed)

> **This is the one thing only you can do.** It creates the credentials I build P‑B
> against. Everything else (relay verification, extension sign‑in, mobile sign‑in,
> account‑scoped projects) I build once you've done this and shared the client IDs.
>
> Takes ~15 minutes. It's free. You do NOT need to publish anything or pass Google
> verification — you add yourself as a "test user" and it just works for you.

---

## Why this shape (so it survives your changing tunnel URL)

Your Cloudflare tunnel URL changes each restart, so we **cannot** use the usual
"redirect back to the relay" OAuth flow (it needs a fixed redirect URL). Instead:

- **Phone** gets a Google **ID token** directly from Google's native SDK, then sends it
  to the relay to verify. No redirect URL to the relay needed.
- **VS Code extension** uses Google's **desktop loopback** flow (`http://localhost`
  redirect — always stable), gets an ID token, sends it to the relay.
- **Relay** just **verifies the ID token** (checks it's real + issued for your app) and
  maps it to your account. No fixed relay URL required. ✅

Same Google account on phone + PC → same account on the relay → your phone sees your
machine, and each account only ever sees its own projects.

---

## Step 1 — Create a Google Cloud project

1. Go to https://console.cloud.google.com/ (sign in with your Google account).
2. Top bar → project dropdown → **New Project** → name it `remote-app-control` → **Create**.
3. Make sure that project is selected (top bar) for all the steps below.

## Step 2 — Configure the OAuth consent screen

1. Left menu → **APIs & Services → OAuth consent screen**.
2. User type: **External** → **Create**.
3. App name: `Remote Application Control`. User support email: **your email**. Developer
   contact: **your email**. → **Save and Continue**.
4. **Scopes**: Save and Continue (the defaults `openid`, `email`, `profile` are enough —
   you don't need to add any).
5. **Test users** → **Add users** → add **your own Google email** → Save and Continue.
   *(This is what lets sign‑in work for you without Google review.)*
6. Back to dashboard. Leave "Publishing status: Testing" as‑is.

## Step 3 — Create the OAuth clients (three of them)

Left menu → **APIs & Services → Credentials → + Create Credentials → OAuth client ID**.
Create these three:

### 3a. Web application  → this is the shared "audience"
- Application type: **Web application**
- Name: `RAC web (audience)`
- No redirect URIs needed — leave them blank. → **Create**.
- **Copy the Client ID** → this is your **`WEB_CLIENT_ID`**. *(Ignore the secret.)*

### 3b. Android  → enables sign‑in on the phone
- Application type: **Android**
- Name: `RAC android`
- Package name: **`com.remoteappcontrol.app`**
- SHA‑1 certificate fingerprint: **see Step 4 below** to get it, then paste it here.
- → **Create**. *(You don't need to copy this client's ID — it just has to exist with
  the right package + SHA‑1.)*

### 3c. Desktop app  → for the VS Code extension
- Application type: **Desktop app**
- Name: `RAC desktop`
- → **Create**.
- **Copy the Client ID** → **`DESKTOP_CLIENT_ID`**, and **Copy the Client secret** →
  **`DESKTOP_CLIENT_SECRET`** (for an installed app this "secret" isn't truly
  confidential, but keep it out of git — I'll have you put it in a local config).

## Step 4 — Get your Android SHA‑1 (needed for 3b)

Your APK is signed by an EAS‑managed keystore. Get its SHA‑1:

```powershell
cd mobile-app
npx eas-cli credentials
```
- Pick **Android** → the **preview** (or "production") build profile → **Keystore** →
  it prints the keystore's **SHA‑1 Fingerprint** (a `AB:CD:EF:…` value).
- Paste that SHA‑1 into the Android OAuth client (Step 3b).

> If it asks to generate a keystore, say yes (that's the one your APK is already signed
> with). If you later rebuild with a different keystore, re‑add the new SHA‑1.

---

## What to send me when you're done

Paste these back to me (they are **not** secrets — client IDs are safe to share):

```
WEB_CLIENT_ID      = ...apps.googleusercontent.com
DESKTOP_CLIENT_ID  = ...apps.googleusercontent.com
```

Keep **`DESKTOP_CLIENT_SECRET`** to yourself for now — I'll tell you exactly which local
config file to paste it into (it never gets committed). The **Android** client just needs
to exist with the correct package + SHA‑1; I don't need its ID.

---

## What I build once you send those (each slice verified)

1. **Relay** — a `POST /auth/google` endpoint: verifies the Google ID token (audience =
   your web + desktop client IDs), maps your Google identity → your own account/team
   (created on first sign‑in), mints your client token. Account‑scoped projects already
   exist, so **no other account can see your projects** (your point #4). *(Unit‑tested.)*
2. **VS Code extension** — "Sign in with Google" (desktop loopback) → the runner enrolls
   under **your** account. No admin token.
3. **Mobile** — "Sign in with Google" (native SDK) → the phone lists **your** machines and
   connects. No URL/token typed. *(Needs `@react-native-google-signin` → one more APK
   rebuild.)*

Security model stays as we agreed: **Google sign‑in + a one‑time device pairing +
per‑action approvals + account‑scoped projects** — the "double check" for driving Claude
Code, kept intact.
