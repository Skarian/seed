import type { Page } from '@playwright/test';
import type { Backend } from './support/backend.js';
import { test, expect } from './support/seed.js';
import { expectPhoneLayout, expectWorkerStatus, prompt, stepPreview } from './support/ui.js';

const onPhone = () => test.info().project.name === 'phone';

async function lostSubmission(page: Page, seed: Backend) {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.submission = 'lost';
  await prompt(page).fill('A heron in the reeds');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('Generation needs attention').first()).toBeVisible();
  await page.getByRole('button', { name: 'View issue' }).click();
  return page.getByRole('dialog', { name: 'Text to image', exact: true });
}

test('server shutdown releases a held worker recovery probe @desktop', async ({ page, seed }) => {
  const details = await lostSubmission(page, seed);
  seed.gpu.scenario.probe = 'hold';
  await details.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(details.getByRole('button', { name: 'Checking worker…' })).toBeDisabled();
  await page.close();
  let restarted = false;
  const restart = seed.restart().then(() => {
    restarted = true;
  });
  try {
    await expect.poll(() => restarted).toBe(true);
  } finally {
    seed.gpu.scenario.probe = 'ready';
    await restart;
  }
});

test('a lost submission is checked on its worker and finishes once', async ({ page, seed }) => {
  const details = await lostSubmission(page, seed);
  await expect(details.getByRole('heading', { name: 'Status unknown' })).toBeVisible();
  await expect(
    details.getByText('Seed couldn’t confirm this request.', { exact: false }),
  ).toBeVisible();
  if (onPhone()) await expectPhoneLayout(page, 'job details');

  // Retry checks the worker first. While it checks, a poll that left before the retry was
  // accepted must not bring Retry back.
  const stale = await seed.api<object>('GET', '/api/v1/jobs');
  let polls = 0;
  await page.route('**/api/v1/jobs', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    polls++;
    return route.fulfill({ json: stale });
  });
  seed.gpu.scenario.submission = 'ok';
  seed.gpu.scenario.probe = 'hold';
  await details.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(details.getByRole('button', { name: 'Checking worker…' })).toBeDisabled();
  const before = polls;
  await expect.poll(() => polls).toBeGreaterThan(before);
  await expect(details.getByRole('button', { name: 'Checking worker…' })).toBeVisible();
  await expect(details.getByRole('button', { name: 'Retry', exact: true })).toBeHidden();
  await expect(details.getByRole('button', { name: 'View worker' })).toBeEnabled();

  await page.unroute('**/api/v1/jobs');
  seed.gpu.scenario.probe = 'ready';
  await expect(details.getByRole('heading', { name: 'Complete' })).toBeVisible();
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
});

test('a request its restarted engine cannot run again says why and links its worker', async ({
  page,
  seed,
}) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.generation = 'hold';
  seed.gpu.scenario.engine = 'restarted';
  await prompt(page).fill('A heron taking flight');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('Generation needs attention').first()).toBeVisible();
  await page.getByRole('button', { name: 'View issue' }).click();
  const details = page.getByRole('dialog', { name: 'Text to image', exact: true });
  await expect(
    details.getByText(
      'The worker accepted this request before its engine was interrupted. Seed cannot safely start it again.',
    ),
  ).toBeVisible();
  await expect(details.getByRole('button', { name: 'Retry', exact: true })).toBeHidden();
  await details.getByRole('button', { name: 'View worker' }).click();
  await expect(details).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'GPU workers' })).toBeVisible();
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
  await expect(preview.getByText('This output is no longer available.')).toBeVisible();
  await expect(preview.getByRole('button', { name: 'Retry' })).toBeHidden();
  await preview.getByRole('button', { name: 'Close preview' }).click();
  await expect(preview).toBeHidden();
});
