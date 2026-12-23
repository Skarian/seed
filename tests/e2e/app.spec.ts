import type { JobRecord } from '../../shared/contracts/jobs.js';
import type { Route } from '@playwright/test';
import { test, expect } from './support/seed.js';
import {
  clickInSidebar,
  expectPhoneLayout,
  expectWorkerStatus,
  prompt,
  send,
  sidebar,
} from './support/ui.js';

test('a screen that crashes offers Reload and Generate, and reports the failure', async ({
  page,
}) => {
  // A reply the app cannot render: LoRAs that are not a list.
  const loras = '**/api/v1/loras?*';
  const broken = (route: Route) => route.fulfill({ json: { items: {} } });
  await page.route(loras, broken);
  const reported = page.waitForRequest('**/api/v1/diagnostics/client-failure');
  await page.reload();
  const recovery = page.getByRole('alert').filter({ hasText: 'This screen couldn’t load' });
  await expect(recovery).toContainText('Jobs continue in the background.');
  expect((await reported).postDataJSON()).toMatchObject({ kind: 'render' });
  if (test.info().project.name === 'phone') await expectPhoneLayout(page, 'recovery screen');

  await page.unroute(loras, broken);
  await recovery.getByRole('button', { name: 'Reload' }).click();
  await expect(page.getByRole('region', { name: 'Text to image' })).toBeVisible();

  await page.route(loras, broken);
  await page.goto('/library');
  await expect(recovery).toBeVisible();
  await page.unroute(loras, broken);
  await recovery.getByRole('link', { name: 'Open Generate' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('region', { name: 'Text to image' })).toBeVisible();
});

test('Activity lists generations and workers, and clears finished ones', async ({ page, seed }) => {
  await seed.create();
  await clickInSidebar(page, /^Activity/);
  const activity = page.getByRole('dialog', { name: 'Activity' });
  await expect(activity.getByText('Image worker · RunPod')).toBeVisible();

  // The details offer the request again from a menu, which opens inside their dialog.
  await activity.getByRole('button', { name: /^Text to image/ }).click();
  await page.getByRole('button', { name: 'Edit request' }).click();
  await page.getByRole('menuitem', { name: 'Same seed in Generate' }).click();
  await expect(prompt(page)).toHaveValue('A quiet mountain lake at dawn');
  await expect(page.getByLabel('Starting seed')).toHaveValue('42');

  await clickInSidebar(page, /^Activity/);
  await activity.getByRole('button', { name: 'Clear activity' }).click();
  await expect(activity.getByText('Text to image')).toBeHidden();
  await expect(activity.getByText('Image worker · RunPod')).toBeVisible();
});

test('Activity lists LoRA imports and keeps them when clearing fails', async ({ page, seed }) => {
  await seed.importLora();
  await clickInSidebar(page, /^Activity/);
  const activity = page.getByRole('dialog', { name: 'Activity' });
  const lora = activity.getByRole('article').filter({ hasText: 'Watercolor study' });
  await expect(lora).toContainText('LoRA import');
  await expect(lora.getByText('Ready', { exact: true })).toHaveCount(1);
  await lora.getByRole('button').click();
  const details = page.getByRole('dialog', { name: 'Watercolor study' });
  await expect(details.getByRole('listitem')).toContainText('watercolor.safetensors · Images');
  await details.getByRole('button', { name: 'Close Watercolor study' }).click();

  await page.route(
    '**/api/v1/activity/clear',
    (route) =>
      route.fulfill({ status: 500, json: { error: { message: 'Activity could not be saved.' } } }),
    { times: 1 },
  );
  await activity.getByRole('button', { name: 'Clear activity' }).click();
  await expect(activity.getByRole('alert')).toHaveText('Activity could not be saved.');
  await expect(lora).toBeVisible();
  await activity.getByRole('button', { name: 'Clear activity' }).click();
  await expect(activity.getByRole('alert')).toBeHidden();
  await expect(lora).toBeHidden();
});

test('a request in progress survives a restart of Seed', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.generation = 'hold';
  seed.gpu.scenario.phase = { phase: 'generating', percent: 42 };
  await prompt(page).fill('A paper boat on a pond');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('1 image in progress', { exact: false })).toBeVisible();

  await clickInSidebar(page, /^Activity/);
  const row = page.getByRole('article').filter({ hasText: 'Text to image' });
  await expect(row).toContainText('Generating 42%');
  await expect(row).not.toContainText('in progress');
  await seed.restart();
  seed.gpu.scenario.generation = 'ok';
  await page.goto('/library');
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toBeVisible({
    timeout: 20_000,
  });
});

test('pages have their own addresses and history', async ({ page }) => {
  await clickInSidebar(page, 'Admin');
  await expect(page).toHaveURL(/\/admin/);
  await expect(page.getByRole('heading', { name: 'Admin' })).toBeVisible();
  await page.goto('/library');
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Admin' })).toBeVisible();
  const side = await sidebar(page);
  await side.getByRole('button', { name: 'Seed' }).click();
  await expect(page).toHaveURL('/');
  await expect(side.getByRole('button', { name: 'Text to image' })).toBeVisible();
});

test('a reload keeps the page and section', async ({ page }) => {
  await page.goto('/admin?section=loras');
  const loras = page.getByRole('tab', { name: 'LoRAs', exact: true });
  await expect(loras).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Access', exact: true }).click();
  await expect(page).toHaveURL(/\/admin\?section=access$/);
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Access', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
});

test('opening dialogs logs no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.reload();
  await expect(page.locator('body')).toHaveCSS('overflow', 'visible');
  await clickInSidebar(page, /^GPU workers/);
  await expect(page.getByRole('dialog', { name: 'GPU workers' })).toBeVisible();
  // The scroll lock's style element is admitted by the page's CSP nonce.
  await expect(page.locator('body')).toHaveCSS('overflow', 'hidden');
  await page.getByRole('button', { name: 'Close GPU workers' }).click();
  await clickInSidebar(page, /^Activity/);
  await expect(page.getByRole('dialog', { name: 'Activity' })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('the drawer keeps section lists open until a choice is made @phone', async ({
  page,
  seed,
}) => {
  await seed.rent('image');
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await expect(page).toHaveURL(/chat\?chat=/);
  const chat = page.url();
  const drawer = await sidebar(page);
  const button = (name: string) => drawer.getByRole('button', { name, exact: true });
  await expect(drawer.getByRole('button', { name: /^GPU workers/ })).toContainText('1 ready');
  await button('Generate').tap();
  await button('Text to video').tap();
  await expect(drawer).toBeHidden();
  await page.waitForRequest(/\/api\/v1\/studio$/); // Polled while the drawer is closed.
  await prompt(page).fill('Waves rolling onto a beach');
  await clickInSidebar(page, 'Library');
  await expect(drawer.getByRole('button', { name: /^All media/ })).toBeVisible();
  await button('Chat').tap();
  await expect(page).toHaveURL(chat);
  await expect(button('Open chat: Mountain lake')).toBeVisible();
  await button('Generate').tap();
  await expect(button('Text to video')).toHaveAttribute('aria-current', 'page');
  await button('Close sidebar').tap();
  await expect(prompt(page)).toHaveValue('Waves rolling onto a beach');
  await expect(page.getByRole('button', { name: 'Create video ↗' })).toBeEnabled();
});

test('Activity keeps both outcomes when one output fails', async ({ page, seed }) => {
  await seed.create();
  const { items } = await seed.api<{ items: JobRecord[] }>('GET', '/api/v1/jobs');
  const [saved] = items;
  if (!saved) throw Error('Missing saved fixture');
  const failed = {
    ...saved,
    id: 'failed-output',
    submission_index: 2,
    state: 'failed',
    outputs: [],
    error: 'Out of memory',
    failure: { code: 'out_of_memory', message: 'Out of memory' },
  };
  await page.route('**/api/v1/jobs?mode=*', (r) =>
    r.fulfill({ json: { items: [saved, failed], next_cursor: null } }),
  );
  await clickInSidebar(page, /^Activity/);
  const row = page.getByRole('button', { name: /1 saved · 1 failed/ });
  await expect(row).toContainText('The GPU ran out of memory');
  await row.click();
  await expect(
    page.getByText('The GPU ran out of memory.', { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  const details = page.getByRole('dialog', { name: 'Text to image' });
  await expect(details.getByRole('button', { name: 'Retry' })).toHaveCount(1);
  await details.getByText('Error details').click();
  await expect(details).toContainText('out_of_memory');
});
