import { test, expect } from './support/seed.js';
import { expectWorkerStatus, prompt } from './support/ui.js';

test('Activity lists generations and workers, and clears finished ones', async ({ page, seed }) => {
  await seed.create();
  await page.getByRole('button', { name: /^Activity/ }).click();
  const activity = page.getByRole('dialog', { name: 'Activity' });
  await expect(activity.getByText('Text to image').first()).toBeVisible();
  await expect(activity.getByText('Image worker · RunPod')).toBeVisible();

  await activity.getByRole('button', { name: 'Clear activity' }).click();
  await expect(activity.getByText('Finished activity cleared.')).toBeVisible();
  await expect(activity.getByText('Text to image')).toBeHidden();
  await expect(activity.getByText('Image worker · RunPod')).toBeVisible();
});

test('a request in progress survives a restart of Seed', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.generation = 'hold';
  await prompt(page).fill('A paper boat on a pond');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('1 image in progress', { exact: false })).toBeVisible();

  await seed.restart();
  seed.gpu.scenario.generation = 'ok';
  await page.goto('/library');
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toBeVisible({
    timeout: 20_000,
  });
});

test('pages have their own addresses and history', async ({ page }) => {
  await page.getByRole('button', { name: 'Admin' }).click();
  await expect(page).toHaveURL(/\/admin/);
  await page.goto('/library');
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Admin' })).toBeVisible();
  await page.getByRole('button', { name: 'Seed' }).click();
  await page.getByRole('menuitem', { name: /Chat/ }).click();
  await expect(page).toHaveURL(/\/chat/);
});

test('on a phone the sidebar is a drawer @phone', async ({ page, seed }) => {
  await seed.rent('image');
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(page.getByRole('button', { name: /^GPU workers/ })).toContainText('1 ready');
  // The rebuilt app picks workflows on the page, not in the sidebar.
  if (await page.locator('[role=group][aria-label=Workflow]').count())
    await page.getByRole('button', { name: 'Close sidebar' }).click();
  await page.getByRole('button', { name: 'Text to video' }).click();
  await expect(toggle).toBeVisible();
  await expect(page.getByRole('region', { name: 'Text to video' })).toBeVisible();
  await prompt(page).fill('Waves rolling onto a beach');
  await expect(page.getByRole('button', { name: 'Create video ↗' })).toBeEnabled();
});
