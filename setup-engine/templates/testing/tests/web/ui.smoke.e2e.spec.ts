/**
 * %%PROJECT_NAME%% — UI smoke e2e (real browser).
 *
 * REQUIRES BOTH SERVERS RUNNING:
 *   - web (frontend) on http://localhost:%%FRONTEND_PORT%%  — the pages under test
 *   - api (backend)  on http://localhost:%%BACKEND_PORT%%   — the data those pages fetch
 * Boot the whole stack with the dev runner before running Playwright. A missing
 * api makes gated / data-backed routes flake, not just the api-only tests.
 *
 * Scope: a thin, DOMAIN-NEUTRAL smoke pass — public routes render, the login
 * form is reachable, and a gated route redirects when logged out. Grow it
 * feature-by-feature from v1 onward, then freeze results in a testing-docs
 * test-vN.md report (one immutable file per build version — never edited).
 *
 * Locators are role / heading / placeholder based (accessible + resilient) —
 * never brittle CSS or raw-text selectors. The names below are ONE illustrative
 * example each; rename them to match your app's real accessible labels.
 */
import { test, expect } from '@playwright/test';

// Falls back to the local web dev port; override with BASE_URL for staging.
// Mirrors playwright.config.ts so a spec can also be run in isolation.
const BASE_URL = process.env.BASE_URL ?? 'http://localhost:%%FRONTEND_PORT%%';

test.describe('public routes render', () => {
  test('home "/" exposes a top-level heading', async ({ page }) => {
    await page.goto(`${BASE_URL}/`);
    // Illustrative contract: every page exposes exactly one h1 landmark.
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  });

  test('login "/login" shows the sign-in form', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await expect(page.getByRole('heading', { name: /sign in/i })).toBeVisible();
    // Placeholder-based locators for the credential fields (illustrative labels).
    await expect(page.getByPlaceholder(/email/i)).toBeVisible();
    await expect(page.getByPlaceholder(/password/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible();
  });
});

test.describe('auth gating', () => {
  test('route is gated behind login when logged out', async ({ page }) => {
    // No session established — the protected view must not render.
    await page.goto(`${BASE_URL}/dashboard`);
    // Illustrative contract: gated routes redirect unauthenticated users to /login.
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole('heading', { name: /sign in/i })).toBeVisible();
  });
});
