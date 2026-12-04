# Install the app on your Android phone (a real APK, no Expo Go)

> **Build once, then forget Expo Go and `expo start`.** This turns the mobile app
> into a real installable **APK** using **EAS Build** (Expo's free cloud builder).
> After you install it, your daily flow is just: run the relay/tunnel script → open
> the installed app → connect. No Expo Go, no Metro, no QR each time.
>
> Companion: [PERSONAL-BETA-CLOUDFLARE.md](PERSONAL-BETA-CLOUDFLARE.md) (how the phone
> reaches your PC). Config lives in `mobile-app/eas.json` + `mobile-app/app.json`.

---

## What you get

- A genuine **`Remote App Control`** app on your Android home screen (package
  `com.remoteappcontrol.app`).
- The whole app is bundled **into** the APK, so it needs **no `expo start`** — it only
  needs a relay URL + admin token at runtime (which you type on the Connect screen).
- **New daily flow after install:**
  1. On your PC: `node scripts/personal-beta-cloudflare.mjs` → copy the tunnel URL + token.
  2. Open the installed app → Connect → paste them. Done.

---

## Prerequisites (one-time, free)

1. A **free Expo account** — sign up at https://expo.dev/signup (no credit card).
   Android APK builds are free (they may sit in a queue on the free tier).
2. Node.js (you have it). No global install needed — we use `npx eas-cli`.

> **iPhone?** This guide is Android-only. iOS can't sideload without an Apple Developer
> account ($99/yr) + Apple signing — not covered here.

---

## Build it (run from `mobile-app/`)

```powershell
cd mobile-app

# 1) Log in to your free Expo account (opens a prompt / browser).
npx eas-cli login

# 2) Link an EAS project to this app (writes a projectId into app.json).
#    Choose the account you just logged in as. (The first `build` will do this
#    automatically if you skip it — running it explicitly is clearer.)
npx eas-cli init

# 3) Build the installable APK in the cloud.
npx eas-cli build --platform android --profile preview
```

That last command uploads your project and builds it on Expo's servers. When it finishes
it prints a **build page URL** and shows a **QR code** in the terminal.

> First build takes ~10–20 min (longer if the free queue is busy). You can close the
> terminal after it says the build is queued — check status any time with
> `npx eas-cli build:list` or the printed URL.

---

## Install it on your phone

1. On your phone, open the **build page URL** (or scan the terminal QR with your camera).
2. Tap **Download** / **Install** — it downloads the `.apk`.
3. Android will ask to **allow installing unknown apps** from your browser/Files app the
   first time — allow it, then tap **Install**.
4. Open **Remote App Control** from your home screen.

## Connect (every session)

1. On your PC: `node scripts/personal-beta-cloudflare.mjs` → copy the printed **Relay URL**
   (`https://…trycloudflare.com`) + **Admin token**.
2. In the installed app's **Connect** screen, paste both → Connect.
3. Build from your phone. (The tunnel URL changes each restart — re-paste it; the token
   stays the same.)

---

## When to rebuild

The JS is baked into the APK, so **if you change the app's code, rebuild** (re-run the
`build --profile preview` command and re-install). If you'll iterate often, ask about
**EAS Update** later — it pushes JS-only updates to the installed app over-the-air, so you
rebuild the APK only when native things change.

---

## Notes & troubleshooting

| Topic | Detail |
|-------|--------|
| **Cost** | Free Expo account; Android APK builds are free (may queue). No credit card. |
| **Push notifications** | `expo-notifications` is in the app, but push delivery in a standalone build needs extra FCM setup (out of scope). The app works fully without it — you just won't get background pushes. |
| **"App not installed" / blocked** | Enable *Settings → Apps → Special access → Install unknown apps* for the app you're downloading from (Chrome/Files), then retry. |
| **Build fails: no EAS projectId** | Run `npx eas-cli init` (step 2) — it creates the project + writes `extra.eas.projectId` into `app.json`. |
| **`eas` not found** | Use `npx eas-cli …` (no global install needed), or `npm i -g eas-cli`. |
| **Change the package name** | Edit `android.package` in `app.json` before the first build (changing it later = a different app). |
| **HTTPS only** | The app connects to the relay over the Cloudflare **https** tunnel, so Android's cleartext-traffic block in release builds is a non-issue. |
