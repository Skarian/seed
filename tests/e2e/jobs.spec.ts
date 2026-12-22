import { test, expect } from './support/seed.js';
import { openWorkers, openPreview, expectWorkerStatus, prompt, stepPreview } from './support/ui.js';

test('a lost submission is checked on its worker and finishes once', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.submission = 'lost';
  await prompt(page).fill('A heron in the reeds');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect.poll(() => seed.gpu.calls.filter((c) => c === 'submit').length).toBe(1);
  seed.gpu.scenario.submission = 'ok';
  await expect(page.getByText('1 image saved to Library').first()).toBeVisible({ timeout: 15000 });
  expect(seed.gpu.submissions).toHaveLength(1);
});

test('a rental engine restart leads to a fresh attempt', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.generation = 'hold';
  seed.gpu.scenario.engine = 'restarted';
  await prompt(page).fill('A heron taking flight');
  await page.getByRole('button', { name: /^Create image/ }).click();
  await expect.poll(() => seed.gpu.submissions.length).toBe(2);
  seed.gpu.scenario.generation = 'ok';
  await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
  expect(seed.gpu.submissions).toHaveLength(2);
});

test('browse a batch of outputs in Generate while they are deleted elsewhere', async ({
  page,
  seed,
}) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  await prompt(page).fill('Three studies of a pear');
  await page.getByLabel('Quantity').selectOption('2');
  await page.getByRole('button', { name: 'Create 2 images ↗' }).click();
  await expect(page.getByText('2 images saved to Library').first()).toBeVisible();

  await page.getByRole('button', { name: 'Open image 2' }).click();
  const preview = page.getByRole('dialog', { name: /^Saved/ });
  await expect(preview.getByText('2 of 2')).toBeVisible();
  await stepPreview(preview, 'output', -1);
  await expect(preview.getByText('1 of 2')).toBeVisible();
  await stepPreview(preview, 'output', 1);
  await expect(preview.getByText('2 of 2')).toBeVisible();

  // Another device deletes the output on screen, then the other one.
  const { items } = await seed.api<{
    items: Array<{ submission_index: number; outputs: string[] }>;
  }>('GET', '/api/v1/jobs');
  const outputs = items
    .sort((a, b) => a.submission_index - b.submission_index)
    .flatMap((job) => job.outputs);
  await seed.api('DELETE', `/api/v1/assets/${outputs[1]}`);
  // The remaining output takes its place.
  await expect(preview.getByText('2 of 2')).toBeHidden();
  await expect(preview.getByRole('img')).toBeVisible();
  await seed.api('DELETE', `/api/v1/assets/${outputs[0]}`);
  await expect(preview.getByText('Output deleted')).toBeVisible();
  await expect(preview.getByRole('button', { name: 'Retry' })).toBeHidden();
  await preview.getByRole('button', { name: 'Close preview' }).click();
  await expect(preview).toBeHidden();
  await expect(page.getByRole('button', { name: 'Deleted', exact: true })).toHaveCount(2);
});

test.describe('This PC', () => {
  test.beforeEach(async ({ page, seed }) => {
    Object.assign(seed.local.status, {
      installed: true,
      state: 'complete',
      phase: 'Ready to enable',
    });
    const dialog = await openWorkers(page);
    await dialog.getByRole('button', { name: 'Turn on' }).click();
    await expectWorkerStatus(page, 'This PC on demand');
    await prompt(page).fill('A red canoe on a lake');
  });

  test('Auto saves a local image to Library and the idle engine can unload', async ({ page }) => {
    await expect(page.getByLabel('Run on')).toHaveValue('auto');
    await page.getByRole('button', { name: /^Create image/ }).click();
    await page.getByRole('button', { name: /^Library / }).click();
    await expect(page.locator('main img[data-decoded="true"]')).toHaveCount(1);
    const preview = await openPreview(page, 'Generated image');
    await preview.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(preview.getByText('Generated on This PC')).toBeVisible();
    await preview.getByRole('button', { name: 'Close preview' }).click();
    const pc = (await openWorkers(page)).getByRole('region', { name: 'This PC worker' });
    await expect(pc.getByText('Ready', { exact: true })).toBeVisible();
    await pc.getByRole('button', { name: 'Manage' }).click();
    await page.getByRole('menuitem', { name: 'Unload now' }).click();
    await expect(pc.getByText('Ready on demand')).toBeVisible();
  });

  test('Cloud waits for a rental and This PC runs locally even with a ready rental', async ({
    page,
    seed,
  }) => {
    const target = page.getByLabel('Run on');
    const create = page.getByRole('button', { name: /^Create image/ });
    await target.selectOption({ label: 'Cloud' });
    await create.click();
    const workers = page.getByRole('dialog', { name: 'GPU workers' });
    await workers.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
    await workers.getByRole('button', { name: 'Start', exact: true }).click();
    await expectWorkerStatus(page, '1 ready');
    await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
    expect(seed.gpu.calls).toContain('submit');
    expect(seed.gpu.localAttempts).toHaveLength(0);
    await target.selectOption({ label: 'This PC' });
    seed.gpu.scenario.generation = 'hold';
    await create.click();
    await expectWorkerStatus(page, 'This PC working');
    const pc = (await openWorkers(page)).getByRole('region', { name: 'This PC worker' });
    await pc.getByRole('button', { name: 'Manage' }).click();
    await page.getByRole('menuitem', { name: 'Pause after current' }).click();
    await expectWorkerStatus(page, 'This PC paused');
    seed.gpu.scenario.generation = 'ok';
    await expect(page.getByRole('region', { name: 'Latest generation' })).toContainText(
      '1 image saved to Library',
    );
    await openWorkers(page);
    await pc.getByRole('button', { name: 'Resume This PC' }).click();
    await expectWorkerStatus(page, 'This PC on demand');
  });

  test('an interrupted run on This PC automatically retries with a fresh id', async ({
    page,
    seed,
  }) => {
    seed.gpu.scenario.generation = 'hold';
    await page.getByRole('button', { name: /^Create image/ }).click();
    const attempts = seed.gpu.localAttempts;
    await expect.poll(() => attempts.length).toBe(1);
    seed.gpu.crash();
    await expect.poll(() => attempts.length).toBe(2);
    seed.gpu.scenario.generation = 'ok';

    expect(attempts).toHaveLength(2);
    expect(attempts[1]).not.toBe(attempts[0]);

    await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
  });
});
