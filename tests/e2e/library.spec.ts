import { test, expect } from './support/seed.js';
import { openPreview } from './support/ui.js';

test('favorite, collect and delete saved media', async ({ page, seed }) => {
  await seed.create('text-to-image', 2);
  await page.goto('/library');
  const cards = page.getByRole('button', { name: 'Generated image', exact: true });
  await expect(cards).toHaveCount(2);

  await page.getByRole('button', { name: 'Add Generated image to favorites' }).first().click();
  await page.getByRole('button', { name: 'Favorites', exact: true }).click();
  await expect(cards).toHaveCount(1);
  await page.getByRole('button', { name: 'Favorites', exact: true }).click();

  await page.getByRole('button', { name: 'Manage collections' }).click();
  const manager = page.getByRole('dialog', { name: 'Collections' });
  await manager.getByLabel('Collection name').fill('Lakes');
  await manager.getByRole('button', { name: 'Create collection' }).click();
  await expect(manager.getByText('Lakes')).toBeVisible();
  await manager.getByRole('button', { name: 'Rename' }).click();
  await manager.getByLabel('New collection name').fill('Still lakes');
  await manager.getByRole('button', { name: 'Save name' }).click();
  await expect(manager.getByText('Still lakes')).toBeVisible();
  await manager.getByRole('button', { name: /Close/ }).click();

  await page.getByRole('button', { name: 'Add Generated image to collection' }).last().click();
  await page.getByRole('checkbox', { name: /Still lakes/ }).click();
  await expect(page.getByRole('checkbox', { name: /Still lakes/ })).toBeChecked();
  await page.getByRole('button', { name: /Close/ }).last().click();
  await page
    .getByRole('combobox', { name: 'Collection' })
    .selectOption({ label: 'Still lakes (1)' });
  await expect(cards).toHaveCount(1);
  await page
    .getByRole('combobox', { name: 'Collection' })
    .selectOption({ label: 'All collections' });

  await page.getByRole('button', { name: 'Delete Generated image' }).first().click();
  await expect(page.getByText('Delete this image?')).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(cards).toHaveCount(1);
  await page.reload();
  await expect(cards).toHaveCount(1);
});

test('browse previews with the keyboard and keep a note @desktop', async ({ page, seed }) => {
  await seed.create('text-to-image', 3);
  await page.goto('/library');
  const preview = await openPreview(page, 'Generated image');
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(preview.getByText('2 of 3')).toBeVisible();

  const note = preview.getByRole('textbox', { name: 'Asset note' });
  await preview.getByRole('button', { name: 'Edit note' }).click();
  await note.fill('Use this one for the cover');
  await preview.getByRole('button', { name: 'Save note' }).click();
  await expect(note).toBeHidden();
  await preview.getByRole('button', { name: 'Previous file' }).click();
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await preview.getByRole('button', { name: 'Edit note' }).click();
  await expect(note).toHaveValue('');
  await preview.getByRole('button', { name: 'Next file' }).click();
  await preview.getByRole('button', { name: 'Edit note' }).click();
  await expect(note).toHaveValue('Use this one for the cover');

  await expect(preview.getByRole('link', { name: 'Download file' })).toHaveAttribute(
    'href',
    /\/api\/v1\/assets\/.+\/content/,
  );
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  // Focus goes back to the file that opened the preview.
  await expect(
    page.getByRole('button', { name: 'Generated image', exact: true }).first(),
  ).toBeFocused();
});

test('Back closes the preview and stays in the Library', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await Promise.all([page.waitForRequest(/\/preview$/), page.goto('/library')]); // Small tiles.
  const preview = await openPreview(page, 'Generated image');
  await page.goBack();
  await expect(preview).toBeHidden();
  await expect(page).toHaveURL(/\/library$/);
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
});

test('filter by media type', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await seed.create('text-to-video');
  await page.goto('/library');
  await expect(page.getByRole('button', { name: /^Generated (image|video)$/ })).toHaveCount(2);
  await page.getByRole('button', { name: 'Videos', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Generated video', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Audio', exact: true }).click();
  await expect(page.getByText('No saved files yet.')).toBeVisible();
});
