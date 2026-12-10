import { test, expect } from './support/seed.js';
import { fixtureMedia } from './support/fake-gpu.js';
import { expectWorkerStatus, prompt } from './support/ui.js';

test('guide a video with an uploaded reference image', async ({ page, seed }) => {
  const { image } = await fixtureMedia();
  await seed.rent('video');
  await expectWorkerStatus(page, '1 ready');
  await page.getByRole('button', { name: 'Reference to video' }).click();

  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add references' }).click();
  await (await chooser).setFiles(image);
  const notes = page.getByRole('dialog', { name: 'Describe assets' });
  await notes.getByRole('textbox', { name: 'Asset note' }).fill('A calm green valley');
  await notes.getByRole('button', { name: 'Save' }).click();

  await prompt(page).click();
  await page.getByRole('button', { name: '<Picture 1>' }).click();
  await prompt(page).pressSequentially(' slowly fills with morning fog');
  await expect(prompt(page)).toContainText('slowly fills with morning fog');
  await page.getByRole('button', { name: 'Create video ↗' }).click();
  await expect(page.getByText('1 video saved to Library').first()).toBeVisible();
});

test('ask Chat to edit an image from the Library', async ({ page, seed }) => {
  await seed.create();
  await page.goto('/chat');
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.click();
  await composer.pressSequentially('/image-to-image');
  await composer.press('Enter');

  await page.getByRole('button', { name: 'Add attachments' }).click();
  await page
    .getByRole('menuitem', { name: 'Add from Library' })
    .or(page.getByRole('button', { name: 'Add from Library' }))
    .click();
  const picker = page.getByRole('dialog', { name: 'Choose from gallery' });
  await picker.getByRole('button', { name: 'Select Generated image' }).click();
  await picker.getByRole('button', { name: 'Select (1)' }).click();
  await page
    .getByRole('dialog', { name: 'Describe assets' })
    .getByRole('button', { name: 'Save' })
    .click();

  await composer.click();
  await composer.pressSequentially('Make the sky pink');
  await composer.press('Enter');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();
});
