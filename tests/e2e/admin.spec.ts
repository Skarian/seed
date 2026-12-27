import { test, expect } from './support/seed.js';
import { clickInSidebar } from './support/ui.js';

test.describe('without keys', () => {
  test.use({ keys: { vastApiKey: null, civitaiKey: null } });

  test('add, test and remove a provider key', async ({ page }) => {
    await clickInSidebar(page, 'Admin');
    const vast = page
      .locator('form')
      .filter({ hasText: 'Find, rent, and manage GPU workers.' })
      .first();
    await expect(vast.getByText('Not configured')).toBeVisible();
    await expect(vast.getByRole('button', { name: 'Save key' })).toBeDisabled();

    await vast.getByLabel('Vast API key').fill('fake-vast-key');
    await vast.getByRole('button', { name: 'Save key' }).click();
    await expect(vast.getByText('Key saved.')).toBeVisible();
    await expect(vast.getByText('Configured', { exact: true })).toBeVisible();
    await vast.getByRole('button', { name: 'Test connection' }).click();
    await expect(vast.getByText('Connection verified.')).toBeVisible();

    await vast.getByRole('button', { name: 'Remove key' }).click();
    await expect(vast.getByText('Key removed.')).toBeVisible();
    await expect(vast.getByText('Not configured')).toBeVisible();
  });
});

test('import a Civitai LoRA, edit it and delete it', async ({ page }) => {
  await page.goto('/admin?section=loras');
  await expect(page.getByText('No LoRAs yet')).toBeVisible();
  await page.getByRole('button', { name: 'Add LoRA' }).click();

  await page.getByLabel('Civitai URL').fill('https://civitai.com/models/7');
  await page.getByRole('button', { name: 'Look up' }).click();
  await expect(page.getByText('Other family is not supported.', { exact: false })).toBeVisible();

  await page.getByLabel('Civitai URL').fill('https://civitai.com/models/6');
  await page.getByRole('button', { name: 'Look up' }).click();
  await expect(page.getByText('MiniMax H3', { exact: true })).toBeVisible();
  const mapping = page.getByRole('combobox', { name: /tone-a/ });
  await mapping.selectOption({ label: 'Text / frame-guided video' });
  await expect(
    page.getByRole('combobox', { name: /tone-b/ }).getByRole('option', {
      name: 'Text / frame-guided video',
    }),
  ).toHaveAttribute('disabled');
  await page.getByRole('combobox', { name: /tone-b/ }).selectOption({ label: 'Reference video' });
  await page.getByLabel(/Description/).fill('Muted tones for quiet scenes. Use 0.6.');
  await page.getByLabel('Default strength').fill('0.6');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('LoRA import started')).toBeVisible();

  const card = page.locator('article').filter({ hasText: 'Tonal study' });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.getByText('Strength 0.6')).toBeVisible();
  // One file can serve both video workflows, and then keeps one row in the editor.
  const workflows = card.getByRole('list', { name: 'Supported workflows' });
  const edit = card.getByRole('button', { name: 'Edit' });
  await edit.click();
  await card.getByRole('combobox', { name: /tone-b/ }).selectOption({ label: 'Skip' });
  await card.getByRole('combobox', { name: /tone-a/ }).selectOption('Both video workflows');
  await card.getByRole('button', { name: 'Apply' }).click();
  await expect(workflows).toHaveText('Text / frame-guided videoReference video');
  await edit.click();
  await expect(card.getByRole('combobox')).toHaveCount(1);
  await expect(card.getByRole('combobox', { name: /tone-a/ })).toHaveValue('fl,ref');
  await card.getByLabel('Enabled for Generate and Chat').uncheck();
  await card.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('LoRA update started').first()).toBeVisible();
  await expect(card.getByText('Disabled', { exact: true })).toBeVisible({ timeout: 15_000 });

  await card.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete LoRA' }).click();
  await expect(page.getByText('LoRA deleted')).toBeVisible();
  await expect(page.getByText('No LoRAs yet')).toBeVisible();
});

test('set and remove a remote address', async ({ page }) => {
  await page.goto('/admin?section=access');
  await expect(page.getByRole('link', { name: 'Open Seed at its local address' })).toBeVisible();
  const address = page.getByLabel('Remote URL');
  await address.fill('https://seed.example.com/path');
  await page.getByRole('button', { name: 'Save address' }).click();
  await expect(page.getByRole('alert')).toContainText('without a path');

  await address.fill('https://seed.example.com');
  await page.getByRole('button', { name: 'Save address' }).click();
  await expect(page.getByText('Address saved.')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Remote URL')).toHaveValue('https://seed.example.com');
  await page.getByRole('button', { name: 'Remove address' }).click();
  await expect(page.getByText('Address removed.')).toBeVisible();
});

test('Access recovers from a failed read and keeps a typed address when a save fails', async ({
  page,
}) => {
  await page.route(
    '**/api/v1/admin/access',
    (route) => route.fulfill({ status: 503, json: { error: { message: 'Seed is busy.' } } }),
    { times: 1 },
  );
  await page.goto('/admin?section=access');
  await expect(page.getByRole('alert')).toContainText('Seed is busy.');
  await page.getByRole('button', { name: 'Try again' }).click();
  const address = page.getByLabel('Remote URL');
  await expect(address).toHaveValue('');

  // A read that answers after the user moved on leaves them in the section they chose.
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let late = Promise.resolve();
  await page.route(
    '**/api/v1/admin/access',
    (route) => {
      late = answered.then(() => route.continue());
      return late;
    },
    { times: 1 },
  );
  await page.reload();
  await expect(page.getByText('Loading access settings…')).toBeVisible();
  const loras = page.getByRole('tab', { name: 'LoRAs', exact: true });
  await loras.click();
  await expect(page.getByText('No LoRAs yet')).toBeVisible();
  answer();
  await late;
  await expect(page).toHaveURL(/\/admin\?section=loras$/);
  await expect(loras).toHaveAttribute('aria-selected', 'true');

  // While a save is out the form waits; a refused save keeps what was typed.
  await page.getByRole('tab', { name: 'Access', exact: true }).click();
  let refuse = () => {};
  const refused = new Promise<void>((resolve) => {
    refuse = resolve;
  });
  await page.route('**/api/v1/admin/access', async (route) => {
    if (route.request().method() === 'PATCH') await refused;
    await route.continue();
  });
  await address.fill('https://seed.example.com/path');
  await page.getByRole('button', { name: 'Save address' }).click();
  await expect(page.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await expect(address).toBeDisabled();
  refuse();
  await expect(page.getByRole('alert')).toContainText('without a path');
  await expect(address).toBeEnabled();
  await expect(address).toHaveValue('https://seed.example.com/path');
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  await address.fill('https://seed.example.com');
  await expect(page.getByRole('alert')).toBeHidden();
  await page.getByRole('button', { name: 'Save address' }).click();
  await expect(page.getByText('Address saved.')).toBeVisible();
});

test('a failed LoRA delete says so, and an open Generate picker drops the deleted LoRA', async ({
  page,
  seed,
}) => {
  await seed.importLora();
  await page.reload();
  await page
    .getByRole('group', { name: 'LoRAs', exact: true })
    .getByRole('checkbox', { name: /Watercolor study/ })
    .check();
  const picker = page.getByRole('group', { name: 'LoRAs (1)' });
  await expect(picker).toBeVisible();

  // Admin in a second tab, while Generate stays open in the first.
  const admin = await page.context().newPage();
  await admin.goto('/admin?section=loras');
  const card = admin.locator('article').filter({ hasText: 'Watercolor study' });
  let deletes = 0;
  await admin.route('**/api/v1/admin/loras/*', (route) =>
    route.request().method() === 'DELETE' && ++deletes === 1
      ? route.fulfill({ status: 500, json: { error: { message: 'LoRAs could not be saved.' } } })
      : route.continue(),
  );
  await card.getByRole('button', { name: 'Delete' }).click();
  const confirm = admin.getByRole('alertdialog');
  await confirm.getByRole('button', { name: 'Delete LoRA' }).click();
  await expect(confirm.getByRole('alert')).toHaveText('LoRAs could not be saved.');
  await expect(picker.getByRole('checkbox', { name: /Watercolor study/ })).toBeChecked();
  await confirm.getByRole('button', { name: 'Delete LoRA' }).click();
  await expect(admin.getByText('No LoRAs yet')).toBeVisible();
  await admin.close();

  await expect(page.getByText('No LoRAs available for this workflow.')).toBeVisible();
  await expect(page.getByRole('group', { name: 'LoRAs', exact: true })).toBeVisible();
});
