import { defineConfig, devices } from '@playwright/test';

/**
 * %%PROJECT_NAME%% — Playwright config.
 * Tests are written ALONGSIDE the app, feature by feature, from v1 onward.
 * BASE_URL points at the running web app (local dev or staging).
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  // HTML report is regenerated per run; FROZEN human-readable summaries go in
  // testing-docs/test-vN.md (one immutable file per build version — never edited).
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:%%FRONTEND_PORT%%',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
