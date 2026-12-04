%%#if WITH_DEMO%%
// Records a screen-capture video of the %%PROJECT_NAME%% app running a demo flow.
// Drives the LIVE stack in a real Chromium and saves a video; captions are
// injected as on-screen overlays for narration.
//
// This file is a STUB. It ships only when the demo slice is seeded, and keeps
// just the reusable scaffolding: a recording browser context, the cap()/waitText()
// narration helpers, env-driven base URL + credentials, and a try/finally that
// always prints VIDEO_PATH. Replace the 1-2 step flow below with the real
// walkthrough, one build slice at a time.
//
// Run:  BASE_URL=http://localhost:%%FRONTEND_PORT%% node demo-record.mjs
import { chromium } from "@playwright/test";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- Env-driven config (safe local defaults; override in CI / staging) --------
const BASE = process.env.BASE_URL || "http://localhost:%%FRONTEND_PORT%%";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "admin@example.local";
const ADMIN_PASS = process.env.ADMIN_PASSWORD || "admin12345";
const STAMP = process.env.STAMP || "demo";
const OUT = process.env.VIDEO_DIR || path.join(__dirname, "demo-video");
const W = 1366, H = 768;

// --- Recording browser context ------------------------------------------------
const browser = await chromium.launch({ slowMo: 280 });
const context = await browser.newContext({
  baseURL: BASE,
  viewport: { width: W, height: H },
  recordVideo: { dir: OUT, size: { width: W, height: H } },
});
const page = await context.newPage();
page.setDefaultTimeout(25000);

/** Show an on-screen caption overlay for `ms`, for narration in the recording. */
async function cap(text, ms = 2000) {
  await page.evaluate((t) => {
    let el = document.getElementById("__cap");
    if (!el) { el = document.createElement("div"); el.id = "__cap"; document.body.appendChild(el); }
    el.textContent = t;
    Object.assign(el.style, {
      position: "fixed", left: "26px", bottom: "26px", zIndex: "2147483647",
      background: "%%ACCENT_COLOR%%", color: "#ffffff",
      font: "600 18px/1.45 %%FONT_SANS%%", padding: "13px 20px",
      borderRadius: "12px", maxWidth: "72%", boxShadow: "0 10px 34px rgba(0,0,0,.55)",
    });
  }, text).catch(() => {});
  await page.waitForTimeout(ms);
}

/** Wait until the element with data-testid=`testid` contains `text`. */
async function waitText(testid, text, timeout = 30000) {
  await page.waitForFunction(
    ([id, t]) => document.querySelector(`[data-testid=${id}]`)?.textContent?.includes(t),
    [testid, text], { timeout }
  ).catch(() => {});
}

try {
  // 1 — Landing: the app boots and renders its entry screen.
  await page.goto("/");
  await cap(`%%PROJECT_NAME%% — demo walkthrough (${STAMP})`, 2400);
  await page.mouse.wheel(0, 480);
  await page.waitForTimeout(900);

  // 2 — Illustrative step (STUB): drive one interaction and narrate it. Replace
  //     this with the real flow slice by slice; cap() narrates, waitText() gates.
  await page.goto("/login");
  await cap("Sign in — replace this stub with the real demo flow", 2000);
  await page.locator("input[type=email]").fill(ADMIN_EMAIL).catch(() => {});
  await page.locator("input[type=password]").fill(ADMIN_PASS).catch(() => {});
  await waitText("app-ready", "Ready");
  await cap("Demo complete — narrate each step as the flow grows", 2200);
} catch (e) {
  console.error("DEMO ERROR:", e.message);
} finally {
  await page.waitForTimeout(800);
  const vp = await page.video().path().catch(() => null);
  await context.close();
  await browser.close();
  console.log("VIDEO_PATH=" + vp);
}
%%/if%%
