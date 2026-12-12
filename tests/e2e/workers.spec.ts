import type { PoolSnapshot } from '../../shared/contracts/pool.js';
import { test, expect } from './support/seed.js';
import {
  clickInSidebar,
  expectPhoneLayout,
  expectWorkerStatus,
  openWorkers,
  prompt,
  sidebar,
  tab,
} from './support/ui.js';

test('rent an image worker, use it, then finish and quit', async ({ page }) => {
  const dialog = await openWorkers(page, 'Add workers');
  await dialog.getByRole('button', { name: /RunPod/ }).click();
  await dialog.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await expect(dialog.getByText('1 worker · $1.24/hr')).toBeVisible();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();

  await expect(dialog.getByText('Ready', { exact: true })).toBeVisible();
  await expect(page.getByText('Image worker ready')).toBeHidden();
  await expectWorkerStatus(page, '1 ready');

  await openWorkers(page);
  await dialog.getByRole('button', { name: 'Quit', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Finish jobs, then quit' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm.getByText('Finish jobs and quit?')).toBeVisible();
  await confirm.getByRole('button', { name: 'Finish and quit' }).click();
  await expectWorkerStatus(page, 'No workers running');
  await openWorkers(page);
  await expect(dialog.getByText('Recently released')).toBeVisible();
});

test('offers can be filtered and explain why none match', async ({ page, seed }) => {
  seed.gpu.scenario.offers = 'vast_error';
  const dialog = await openWorkers(page, 'Add workers');
  await expect(dialog.getByText("Couldn't reach Vast", { exact: false })).toBeVisible();
  await expect(dialog.getByText('No matching GPUs')).toHaveCount(0);
  await expect(dialog.getByText('0 hosts')).toHaveCount(0);

  await dialog.getByRole('button', { name: /RunPod/ }).click();
  await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).toBeVisible();
  await expect(dialog.getByText('Not reported', { exact: true })).toHaveCount(3);
  await dialog.getByLabel(/Maximum hourly rate/).fill('1');
  await expect(dialog.getByText('No matching GPUs')).toBeVisible();
  await dialog.getByLabel(/Maximum hourly rate/).fill('');
  await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).toBeVisible();

  await dialog.getByRole('button', { name: /Video worker/ }).click();
  await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).toBeVisible();
});

test('a rejected launch can be dismissed or retried on another GPU', async ({ page, seed }) => {
  seed.gpu.scenario.launch = 'vast_capacity';
  const dialog = await openWorkers(page, 'Add workers');
  await dialog.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();

  const failures = dialog.getByRole('region', { name: 'Failed launches' });
  await expect(failures.getByText(/This offer is no longer available/)).toBeVisible();
  await expectWorkerStatus(page, '1 launch failed');
  await openWorkers(page);
  await failures.getByRole('button', { name: 'Find another GPU' }).click();
  await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).not.toBeChecked();

  await tab(dialog, 'Workers').click();
  await failures.getByRole('button', { name: 'Dismiss' }).click();
  await expect(failures).toBeHidden();
  await expectWorkerStatus(page, 'No workers running');
});

test('a worker whose model download fails can retry and recover', async ({ page, seed }) => {
  seed.gpu.scenario.preparation = 'base_failure';
  const dialog = await openWorkers(page, 'Add workers');
  await dialog.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();

  await expect(dialog.getByText('Setup paused')).toBeVisible();
  await expectWorkerStatus(page, 'need attention');
  await openWorkers(page);
  await dialog.getByRole('button', { name: 'Retry preparation' }).click();
  await expect(dialog.getByText('Ready', { exact: true })).toBeVisible();
});

test('quitting every cloud worker at once asks first', async ({ page, seed }) => {
  await seed.rent('image', 'vast');
  await seed.rent('image', 'runpod');
  const dialog = await openWorkers(page);
  await expect(dialog.getByText('2 workers · $2.16/hr')).toBeVisible();
  await dialog.getByRole('button', { name: 'Quit all' }).click();
  await page.getByRole('menuitem', { name: 'Cancel jobs and quit now' }).click();
  await expect(page.getByText('Quit all cloud workers now?')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog.getByText('2 workers · $2.16/hr')).toBeVisible();
  await dialog.getByRole('button', { name: 'Quit all' }).click();
  await page.getByRole('menuitem', { name: 'Cancel jobs and quit now' }).click();
  await page.getByRole('button', { name: 'Quit all cloud workers' }).click();
  await expectWorkerStatus(page, 'No workers running');
});

test('a LoRA that a worker cannot download can be skipped', async ({ page, seed }) => {
  await seed.importLora();
  seed.gpu.scenario.preparation = 'lora_failure';
  await seed.rent('image');
  const dialog = await openWorkers(page);
  if (test.info().project.name === 'phone') await expectPhoneLayout(page, 'Paused setup');
  await expect(dialog.getByText('Civitai did not grant access', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Continue without this LoRA' }).click();
  await expect(dialog.getByText('Ready', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Details' }).click();
  await expect(dialog.getByText('No custom LoRAs prepared.')).toBeVisible();
});

test('startup logs record setup progress', async ({ page, seed }) => {
  seed.gpu.scenario.preparation = 'downloading';
  await seed.rent('image');
  const dialog = await openWorkers(page);
  await expect(dialog.getByText('Downloading models')).toBeVisible();
  await dialog.getByText('Details').click();
  const log = dialog.getByRole('region', { name: 'Worker setup' }).last();
  await expect(log).toContainText('Worker requested. Waiting for the provider.');
  await expect(log).not.toContainText(/\d{4}-\d\d-\d\dT/);
  await expect(log).toContainText('Preparing model files. 6.4 GB of 14.9 GB.');
});

test('a worker fetches failed base models through this PC, and a failed quit says so', async ({
  page,
  seed,
}) => {
  seed.gpu.scenario.preparation = 'base_failure';
  await seed.rent('image');
  const dialog = await openWorkers(page);
  const card = dialog.getByRole('article', { name: /^Image worker RTX PRO 6000/ });
  await expect(card.getByText('Setup paused')).toBeVisible();
  await expect(card.getByText('Needs attention', { exact: true })).toHaveCount(1);
  await expect(card.getByText(/Worker preparation needs attention/)).toHaveCount(0);
  await card.getByRole('button', { name: 'Download through this PC' }).click();
  await expect(card.getByText('Ready', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Download through this PC' })).toBeHidden();
  await card.getByText('Details').click();
  await expect(card.getByRole('region', { name: 'Worker setup' })).toContainText(
    'Retrying model download through this PC.',
  );

  // The provider does not confirm the first quit. Its answer waits until the test sends it.
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let quits = 0;
  await page.route('**/api/v1/pool/workers/*/actions', async (route) => {
    if (++quits > 1) return route.continue();
    await answered;
    await route.fulfill({
      status: 409,
      json: { error: { code: 'pool_request_failed', message: 'The provider did not answer.' } },
    });
  });
  await card.getByRole('button', { name: 'Quit', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Cancel jobs and quit now' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm.getByText(/Quit RTX PRO 6000 Blackwell now/)).toBeVisible();
  // An impatient double tap sends one request, and the dialog stays while it is out.
  await confirm.getByRole('button', { name: 'Quit now' }).dblclick();
  await expect(confirm.getByRole('button', { name: 'Working…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(confirm).toBeVisible();
  answer();
  // The worker may still be billing, so the failure stays in the dialog instead of closing it.
  await expect(confirm.getByRole('alert')).toHaveText('The provider did not answer.');
  await expect(confirm.getByRole('button', { name: 'Quit now' })).toBeEnabled();
  expect(quits).toBe(1);
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(card.getByText('Ready', { exact: true })).toBeVisible();

  await card.getByRole('button', { name: 'Quit', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Cancel jobs and quit now' }).click();
  await confirm.getByRole('button', { name: 'Quit now' }).click();
  await expectWorkerStatus(page, 'No workers running');
  expect(quits).toBe(2);
});

test('Activity opens a released worker at its startup logs, which outlast a failed refresh', async ({
  page,
  seed,
}) => {
  await seed.rent('image');
  const [worker] = (await seed.api<PoolSnapshot>('GET', '/api/v1/pool')).workers;
  if (!worker) throw Error('No fake worker was rented');
  await seed.api('POST', `/api/v1/pool/workers/${worker.id}/actions`, { action: 'quit' });
  await expectWorkerStatus(page, 'No workers running');

  await clickInSidebar(page, /^Activity/);
  await page
    .getByRole('dialog', { name: 'Activity' })
    .getByRole('button', { name: /Image worker/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'GPU workers' });
  const log = dialog.getByRole('region', { name: 'Worker setup' });
  await expect(log).toContainText('Worker requested. Waiting for the provider.');

  await page.route('**/api/v1/pool/workers/*/startup-logs', (route) =>
    route.fulfill({ status: 503, json: { error: { message: 'Seed is busy.' } } }),
  );
  await dialog.getByRole('button', { name: 'Refresh startup logs' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'Could not refresh startup logs. Previous logs are still shown.',
  );
  await expect(log).toContainText('Worker requested. Waiting for the provider.');
});

test('launch failures are announced as they happen, never again on a reload', async ({
  page,
  seed,
}) => {
  await expectWorkerStatus(page, 'No workers running');
  seed.gpu.scenario.launch = 'vast_capacity';
  await seed.rent('image', 'vast');
  const imageFailed = page.getByText('Image worker didn’t start');
  await expect(imageFailed).toBeVisible();
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'GPU workers' })).toBeVisible();

  await page.reload();
  await expectWorkerStatus(page, '1 launch failed');
  // By the next poll, a toast for the old failure would be showing. Checked once: a toast
  // that shows would also hide again before an auto-retrying check gave up.
  await page.waitForResponse(/\/api\/v1\/pool$/);
  expect(await imageFailed.count()).toBe(0);
  await seed.rent('video', 'vast');
  await expect(page.getByText('Video worker didn’t start')).toBeVisible();
  expect(await imageFailed.count()).toBe(0);
  await expectWorkerStatus(page, '2 launches failed');
});

test.describe('without a Vast key', () => {
  test.use({ keys: { vastApiKey: null } });

  test('add the key from GPU workers and return to the same selection and draft', async ({
    page,
  }) => {
    await prompt(page).fill('A lighthouse in fog');
    const dialog = await openWorkers(page, 'Add workers');
    await expect(
      dialog.getByText('Add your Vast key in Admin to see available GPUs.'),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'RunPod', exact: true }).click();
    await dialog.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
    await dialog.getByRole('button', { name: 'Vast', exact: true }).click();
    await dialog.getByRole('button', { name: 'Open Credentials' }).click();

    await expect(page).toHaveURL(/\/admin\?section=credentials$/);
    const vast = page
      .locator('form')
      .filter({ hasText: 'Find, rent, and manage GPU workers.' })
      .first();
    await vast.getByLabel('Vast API key').fill('fake-vast-key');
    await vast.getByRole('button', { name: 'Save key' }).click();
    await expect(vast.getByText('Key saved.')).toBeVisible();
    await page.getByRole('button', { name: 'Return to workers ↗' }).click();

    // Vast now offers GPUs, and the RunPod choice is still selected.
    await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).not.toBeChecked();
    await expect(dialog.getByText('1 worker · $1.24/hr')).toBeVisible();
    await dialog.getByRole('button', { name: 'RunPod', exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).toBeChecked();
    await dialog.getByRole('button', { name: 'Close GPU workers' }).click();
    await (await sidebar(page)).getByRole('button', { name: 'Seed' }).click();
    await page.getByRole('menuitem', { name: /Generate/ }).click();
    await expect(prompt(page)).toHaveValue('A lighthouse in fog');
  });
});

test('GPU type filters and sort orders are kept for each provider', async ({ page, seed }) => {
  seed.gpu.scenario.offers = 'two_gpus';
  const dialog = await openWorkers(page, 'Add workers');
  const offers = dialog.locator('article');
  const sort = dialog.getByLabel('Sort by');
  const provider = (name: string) => dialog.getByRole('button', { name, exact: true }).click();
  await expect(offers).toContainText(['RTX 5090', 'RTX PRO 6000']);
  await sort.selectOption({ label: 'Highest reliability' });
  await expect(offers).toContainText(['RTX PRO 6000', 'RTX 5090']);
  await provider('RunPod');
  await expect(sort).toHaveValue('price');
  await expect(offers).toContainText(['RTX 5090', 'RTX PRO 6000']);
  await sort.selectOption({ label: 'Highest availability' });
  await expect(offers).toContainText(['RTX PRO 6000', 'RTX 5090']);
  await provider('Vast');
  await expect(sort).toHaveValue('reliability');
  await provider('RunPod');
  await expect(sort).toHaveValue('availability');

  await provider('Vast');
  await dialog.getByRole('button', { name: 'GPU type: All GPU types' }).click();
  const types = page.getByRole('dialog', { name: 'GPU type' });
  await types.getByRole('checkbox', { name: 'RTX 5090' }).check();
  await page.keyboard.press('Escape');
  await expect(offers).toHaveCount(1);
  await expect(offers).toContainText('RTX 5090');
  await provider('RunPod');
  await expect(dialog.getByRole('button', { name: 'GPU type: All GPU types' })).toBeVisible();
  await expect(offers).toHaveCount(2);
  await provider('Vast');
  await expect(offers).toHaveCount(1);

  // A chosen type that sells out stays chosen, so the list never silently widens.
  seed.gpu.scenario.offers = 'normal';
  await dialog.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(dialog.getByText('No matching GPUs')).toBeVisible();
  await dialog.getByRole('button', { name: 'GPU type: RTX 5090' }).click();
  await expect(types.getByText('Currently unavailable')).toBeVisible();
  await expect(types.getByRole('checkbox', { name: /^RTX 5090/ })).toBeChecked();
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: 'Clear GPU filter' }).click();
  await expect(offers).toHaveCount(1);
  await expect(offers).toContainText('RTX PRO 6000');
});

test('set up This PC, resume a failed setup and remove its files', async ({ page, seed }) => {
  seed.local.unreadable = true;
  const dialog = await openWorkers(page);
  const pc = dialog.getByRole('region', { name: 'This PC worker' });
  const setUp = pc.getByRole('button', { name: 'Set up', exact: true });
  await expect(pc.getByRole('alert')).toContainText('Could not check local setup.');
  await expect(setUp).toBeDisabled();
  seed.local.unreadable = false;
  await pc.getByRole('button', { name: 'Retry' }).click();
  await expect(pc.getByRole('alert')).toBeHidden();
  await setUp.click();
  await expect(page.getByRole('alertdialog')).toContainText('84 GiB of models.');
  await page.getByRole('button', { name: 'Start setup' }).click();
  const progress = pc.getByRole('status');
  await expect(progress).toContainText('Installing native runtime');
  const gib = 1024 ** 3;
  Object.assign(seed.local.status, {
    phase: 'Downloading and verifying models',
    bytes_done: 21 * gib,
  });
  await expect(progress).toContainText('21.0 / 84.0 GiB downloaded');
  await expect(pc.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');

  Object.assign(seed.local.status, {
    state: 'failed',
    phase: 'Setup needs attention',
    error: 'Local models setup failed. Retry to resume verified downloads.',
  });
  await expect(pc.getByRole('alert')).toContainText('Local models setup failed.');
  await expect(pc.getByText('Setup failed', { exact: true })).toBeVisible();
  await pc.getByRole('button', { name: 'Resume setup' }).click();
  await expect(pc.getByRole('alert')).toBeHidden();
  await expect(progress).toContainText('Installing native runtime');

  Object.assign(seed.local.status, {
    installed: true,
    gpu: 'NVIDIA GeForce RTX 5090',
    state: 'complete',
    phase: 'Ready to enable',
    bytes_done: 84 * gib,
    files_done: 6,
  });
  await expect(pc).toContainText(/This PC\s*· RTX 5090/);
  await expect(pc.getByRole('button', { name: 'Turn on' })).toBeEnabled();
  await pc.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Remove models', exact: true }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('removes its downloaded models.');
  await confirm.getByRole('button', { name: 'Remove files' }).click();
  await expect(confirm).toBeHidden();
  await expect(setUp).toBeEnabled();
});
