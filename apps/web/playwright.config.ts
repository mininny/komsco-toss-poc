import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  retries: process.env.CI ? 2 : 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5180',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // Layout check at iPhone size. Runs everywhere.
    { name: 'mobile', use: { ...devices['iPhone 13'], browserName: 'chromium' } },
    /**
     * Real WebKit.
     *
     * The layout bugs this app keeps fixing are almost all Safari-only: dvh
     * measuring shorter than the actual viewport, display-mode: standalone,
     * safe-area-inset. Chromium at iPhone size reproduces none of them, so that
     * job needs real WebKit.
     *
     * It is off by default for exactly one reason: macOS 14 (mac14-arm64) only
     * gets a WebKit build that is no longer updated, and its protocol no longer
     * matches current Playwright — it cannot even open a page. Defaulting it on
     * there turns every test red for tooling reasons, not product ones.
     *
     * CI (ubuntu) has a current WebKit, so it always runs there. Locally:
     * WEBKIT=1 pnpm test:e2e
     */
    ...(process.env.CI || process.env.WEBKIT
      ? [{ name: 'mobile-safari', use: { ...devices['iPhone 13'] } }]
      : []),
  ],
  // These specs intercept every '**/api/**' call, so no backend is needed — serving
  // the web app alone runs on CI with no DB and no chain.
  webServer: {
    command: 'pnpm --filter @chak/web dev',
    cwd: '../..',
    url: 'http://127.0.0.1:5180',
    reuseExistingServer: !process.env.CI,
  },
});
