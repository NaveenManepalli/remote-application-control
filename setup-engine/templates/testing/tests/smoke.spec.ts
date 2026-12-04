import { test, expect } from '@playwright/test';

/**
 * %%PROJECT_NAME%% — smoke test (placeholder until the web app exists).
 * Once `%%FRONTEND_DIR%%/` is running this asserts the app loads. Replace/extend
 * with real feature specs as each build slice lands.
 *
 * baseURL is NOT set here — it comes from playwright.config.ts
 * (BASE_URL env → http://localhost:%%FRONTEND_PORT%%), so `page.goto('/')` resolves
 * against the running app.
 */
test.describe('smoke', () => {
  test('app responds at base URL', async ({ page }) => {
    const response = await page.goto('/');
    // Placeholder assertion: any non-5xx (incl. redirects/404) keeps this green
    // until the real app exists; gate real runs behind BASE_URL in CI.
    expect(response?.status() ?? 0).toBeLessThan(500);
  });
});

/**
 * TODO — coverage backlog (write a spec as each phase lands):
%%#each PHASES%%
 * [%%PHASE_ID%%] %%PHASE_NAME%% — add specs covering: %%PHASE_DESC%%
%%/each%%
 */
