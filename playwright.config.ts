import { defineConfig, devices } from '@playwright/test';

// Journey tests: each test starts its own Seed server with fake GPUs and services.
// Run `npm run build` first; the server runs from source and serves dist/web.
export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: { scale: 'css', animations: 'disabled', threshold: 0.01, maxDiffPixels: 0 },
  },
  testIgnore: process.platform === 'linux' ? [] : ['**/visual.spec.ts'],
  reporter: process.env.CI ? [['line'], ['github']] : 'line',
  use: { trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } }, grepInvert: /@phone/ },
    { name: 'phone', use: { ...devices['Pixel 7'] }, grepInvert: /@desktop/ },
  ],
});
