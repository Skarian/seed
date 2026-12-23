import sharp from 'sharp';
import { test, expect } from './support/seed.js';
import { fixtureMedia } from './support/fixture-media.js';
import { clickInSidebar, expectWorkerStatus, openPreview, prompt, send } from './support/ui.js';

test('pick up to 16 images for editing across filters, then replace the draft', async ({
  page,
  seed,
}) => {
  const ids = await seed.saveImages(17);
  await seed.create('text-to-video');
  for (const id of ids.slice(15))
    await seed.api('PUT', `/api/v1/assets/${id}/favorite`, { favorite: true });
  const harbour = await seed.api<{ id: string }>('POST', '/api/v1/collections', {
    name: 'Harbour',
    mode: 'sfw',
  });
  await seed.api('PUT', `/api/v1/assets/${ids[0]}/collections/${harbour.id}`, { included: true });

  await clickInSidebar(page, 'Image to image');
  await page.getByRole('button', { name: 'Gallery' }).click();
  const picker = page.getByRole('dialog', { name: 'Choose from gallery' });
  const tile = (name: string) =>
    picker.getByRole('button', { name: `Select ${name}`, exact: true });
  await expect(tile('Saved 17')).toBeVisible();
  // Image editing takes images only.
  await expect(tile('Generated video')).toHaveCount(0);

  // Choices made under one filter stay chosen under the others.
  const collection = picker.getByRole('combobox', { name: 'Collection' });
  await picker.getByRole('button', { name: 'Favorites' }).click();
  await expect(tile('Saved 1')).toBeHidden();
  await tile('Saved 17').click();
  await picker.getByRole('button', { name: 'Favorites' }).click();
  await collection.selectOption({ label: 'Harbour (1)' });
  await expect(tile('Saved 17')).toBeHidden();
  await tile('Saved 1').click();
  await collection.selectOption({ label: 'All collections' });
  await expect(tile('Saved 17')).toHaveAttribute('aria-pressed', 'true');
  await expect(tile('Saved 1')).toHaveAttribute('aria-pressed', 'true');

  for (const index of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
    await tile(`Saved ${index}`).click();
  await expect(picker.getByText('16 selected, up to 16.', { exact: false })).toBeVisible();
  await expect(tile('Saved 16')).toBeDisabled();
  await tile('Saved 15').click();
  await tile('Saved 16').click();
  await expect(tile('Saved 15')).toBeDisabled();
  await picker.getByRole('button', { name: 'Select (16)' }).click();
  await expect(picker).toBeHidden();
  await page
    .getByRole('dialog', { name: 'Describe assets' })
    .getByRole('button', { name: 'Save', exact: true })
    .click();
  const inputs = page.getByRole('region', { name: 'Images for editing' });
  const chosen = inputs.getByRole('button', { name: /^Preview Saved/ });
  await expect(chosen).toHaveCount(16);

  // Edit image from the Library asks before replacing a draft that has content.
  await prompt(page).click();
  await prompt(page).pressSequentially('Warmer light');
  await page.goto('/library');
  await openPreview(page, 'Saved 3');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const replace = page.getByRole('alertdialog', { name: 'Replace your editing draft?' });
  await expect(replace).toContainText('will be replaced with Saved 3');
  await replace.getByRole('button', { name: 'Keep draft' }).click();
  await expect(chosen).toHaveCount(16);
  await expect(prompt(page)).toContainText('Warmer light');

  await page.goto('/library');
  await openPreview(page, 'Saved 3');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await replace.getByRole('button', { name: 'Replace draft' }).click();
  await expect(chosen).toHaveCount(1);
  await expect(inputs.getByRole('button', { name: 'Preview Saved 3' })).toBeVisible();
  await expect(prompt(page)).not.toContainText('Warmer light');

  // A file the browser cannot read is refused with a reason, and the draft keeps its image.
  const chooser = page.waitForEvent('filechooser');
  await inputs.getByRole('button', { name: 'Add references' }).click();
  await (
    await chooser
  ).setFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
  await expect(
    inputs.getByText(
      'Selected file 1: This browser cannot preview this file. Try a valid JPEG, PNG or WebP image.',
    ),
  ).toBeVisible();
  await expect(chosen).toHaveCount(1);
});

test('guide a video with an uploaded reference image', async ({ page, seed }) => {
  const { image } = await fixtureMedia();
  await seed.rent('video');
  await expectWorkerStatus(page, '1 ready');
  await clickInSidebar(page, 'Reference to video');

  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add references' }).click();
  await (await chooser).setFiles(image);
  const notes = page.getByRole('dialog', { name: 'Describe assets' });
  await notes.getByRole('textbox', { name: 'Asset note' }).fill('A calm green valley');
  await notes.getByRole('button', { name: 'Save' }).click();

  await prompt(page).click();
  await page.getByRole('button', { name: 'Image 1' }).click();
  await prompt(page).pressSequentially(' slowly fills with morning fog');
  await expect(prompt(page)).toContainText('slowly fills with morning fog');
  const extraWidth = await prompt(page)
    .getByRole('button')
    .evaluate((chip) => {
      const label = document.createRange();
      label.selectNodeContents(chip);
      return chip.getBoundingClientRect().width - label.getBoundingClientRect().width;
    });
  expect(extraWidth).toBeLessThanOrEqual(18);
  await page.getByRole('button', { name: 'Create video ↗' }).click();
  await expect(page.getByText('1 video saved to Library').first()).toBeVisible();
});

test('ask Chat to edit an image from the Library', async ({ page, seed }) => {
  await seed.create();
  const portrait = await sharp((await fixtureMedia()).image)
    .resize(216, 384)
    .toBuffer();
  await page.route('**/assets/*/preview*', (route) =>
    route.fulfill({ contentType: 'image/png', body: portrait }),
  );
  await page.goto('/chat');
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.click();
  await composer.pressSequentially('/image-to-image');
  await composer.press('Enter');

  await page.getByRole('button', { name: 'Add attachments' }).click();
  await page.getByRole('menuitem', { name: 'Add from Library' }).click();
  const picker = page.getByRole('dialog', { name: 'Choose from gallery' });
  await picker.getByRole('button', { name: 'Select Generated image' }).click();
  await picker.getByRole('button', { name: 'Select (1)' }).click();
  await page
    .getByRole('dialog', { name: 'Describe assets' })
    .getByRole('button', { name: 'Save' })
    .click();

  const files = page.getByRole('list', { name: 'Attachments' });
  expect(await files.getByText('×').boundingBox()).toMatchObject({ width: 20, height: 20 });
  const image = files.locator('img');
  await expect(image).toHaveJSProperty('naturalHeight', 384);
  expect(await image.boundingBox()).toMatchObject({ width: 56, height: 56 });
  await send(page, 'Make the sky pink');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();
});
