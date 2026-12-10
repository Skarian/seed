// Playwright fixtures: every journey gets its own server, profile and fake cloud,
// so tests run in parallel and never share state.
import { test as base, expect } from '@playwright/test';
import { launch, type Backend, type Keys } from './backend.js';

/** `SEED_E2E_APP=next` runs the journeys against the rebuilt app at /next/. */
const app = process.env.SEED_E2E_APP === 'next' ? '/next/' : '/';

export const test = base.extend<{ keys: Keys; seed: Backend }>({
  keys: [{}, { option: true }],
  seed: async ({ keys }, use) => {
    const seed = await launch({ keys });
    await use(seed);
    await seed.close();
  },
  baseURL: async ({ seed }, use) => {
    await use(seed.url);
  },
  page: async ({ page, seed }, use) => {
    const outside: string[] = [];
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1' || ['data:', 'blob:'].includes(url.protocol))
        return route.continue();
      outside.push(url.origin);
      return route.abort('blockedbyclient');
    });
    await page.goto(seed.url + app);
    // Journeys name app paths such as /library; the rebuilt app serves them under /next.
    const goto = page.goto.bind(page);
    page.goto = (url, options) => goto(url.startsWith('/') ? app.slice(0, -1) + url : url, options);
    await use(page);
    expect(outside, 'The app must not call outside services').toEqual([]);
  },
});
export { expect };
