import { test, expect } from './support/seed.js';
import { expectWorkerStatus, openWorkers } from './support/ui.js';

test('rent an image worker, use it, then finish and quit', async ({ page }) => {
  const dialog = await openWorkers(page, 'Add workers');
  await dialog.getByRole('button', { name: /RunPod/ }).click();
  await dialog.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await expect(dialog.getByText('$1.24/hr added')).toBeVisible();
  await dialog.getByRole('button', { name: /Start 1 worker/ }).click();

  await expect(page.getByText('Image worker ready')).toBeVisible();
  await expect(dialog.getByText('Ready for your next request')).toBeVisible();
  await expectWorkerStatus(page, '1 ready');

  await openWorkers(page);
  await dialog.getByRole('button', { name: 'Finish jobs and quit', exact: true }).click();
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog').last());
  await expect(confirm.getByText('Finish jobs and quit?')).toBeVisible();
  await confirm.getByRole('button', { name: 'Finish and quit' }).click();
  await expectWorkerStatus(page, 'No workers running');
  await openWorkers(page);
  await expect(dialog.getByText('Recently released')).toBeVisible();
});

test('offers can be filtered and explain why none match', async ({ page, seed }) => {
  seed.gpu.scenario.offers = 'vast_error';
  const dialog = await openWorkers(page, 'Add workers');
  await expect(
    dialog.getByText('Vast availability could not be loaded.', { exact: false }),
  ).toBeVisible();
  await expect(dialog.getByText('Availability needs attention')).toBeVisible();

  await dialog.getByRole('button', { name: /RunPod/ }).click();
  await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).toBeVisible();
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
  await dialog.getByRole('button', { name: /Start 1 worker/ }).click();

  const failures = dialog.getByRole('region', { name: 'Failed launches' });
  await expect(
    failures.getByText('This offer is no longer available.', { exact: false }),
  ).toBeVisible();
  await expectWorkerStatus(page, '1 launch failed');
  await openWorkers(page);
  await failures.getByRole('button', { name: 'Find another GPU' }).click();
  await expect(dialog.getByRole('checkbox', { name: /RTX PRO 6000/ })).not.toBeChecked();

  await dialog.getByRole('button', { name: 'Workers', exact: true }).click();
  await failures.getByRole('button', { name: 'Dismiss' }).click();
  await expect(failures).toBeHidden();
  await expectWorkerStatus(page, 'No workers running');
});

test('a worker whose model download fails can retry and recover', async ({ page, seed }) => {
  seed.gpu.scenario.preparation = 'base_failure';
  const dialog = await openWorkers(page, 'Add workers');
  await dialog.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await dialog.getByRole('button', { name: /Start 1 worker/ }).click();

  await expect(dialog.getByText('Setup paused')).toBeVisible();
  await expectWorkerStatus(page, 'need attention');
  await openWorkers(page);
  await dialog.getByRole('button', { name: 'Retry preparation' }).click();
  await expect(dialog.getByText('Ready for your next request')).toBeVisible();
});

test('quitting every cloud worker at once asks first', async ({ page, seed }) => {
  await seed.rent('image', 'vast');
  await seed.rent('image', 'runpod');
  const dialog = await openWorkers(page);
  await expect(dialog.getByText('All 2 workers · $2.16/hr')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel cloud jobs and quit now' }).click();
  await expect(page.getByText('Quit all cloud workers now?')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog.getByText('All 2 workers · $2.16/hr')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel cloud jobs and quit now' }).click();
  await page.getByRole('button', { name: 'Quit all cloud workers' }).click();
  await expectWorkerStatus(page, 'No workers running');
});

test('a LoRA that a worker cannot download can be skipped', async ({ page, seed }) => {
  await seed.importLora();
  seed.gpu.scenario.preparation = 'lora_failure';
  await seed.rent('image');
  const dialog = await openWorkers(page);
  await expect(dialog.getByText('Some LoRAs could not be prepared')).toBeVisible();
  await expect(dialog.getByText('Civitai did not grant access', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Continue without this LoRA' }).click();
  await expect(dialog.getByText('Ready for your next request')).toBeVisible();
  await expect(dialog.getByText('No custom LoRAs prepared.')).toBeAttached();
});

test('startup logs record setup progress', async ({ page, seed }) => {
  seed.gpu.scenario.preparation = 'downloading';
  await seed.rent('image');
  const dialog = await openWorkers(page);
  await expect(dialog.getByText('Downloading models')).toBeVisible();
  await dialog.getByText('View startup logs').click();
  const log = dialog.getByRole('region', { name: 'Worker setup' }).last();
  await expect(log).toContainText('Worker requested. Waiting for the provider.');
  await expect(log).toContainText('Preparing model files. 6.4 GB of 14.9 GB.');
});
