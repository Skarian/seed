import { test, expect } from './support/seed.js';
import {
  clickInSidebar,
  closeSidebar,
  expectPhoneLayout,
  gesture,
  openPreview,
  openWorkers,
  send,
  sidebar,
  tab,
} from './support/ui.js';

// Phone-only journeys: the layout rules and the media preview's touch gestures.

test('every page and dialog fits a phone and has 44 px touch targets @phone', async ({
  page,
  seed,
}) => {
  await seed.create('text-to-image', 2);
  const pages = [
    ['/', page.getByRole('region', { name: 'Text to image' })],
    ['/chat', page.getByRole('heading', { name: 'What shall we create today?' })],
    ['/library', page.getByRole('button', { name: 'Generated image', exact: true }).first()],
    ['/admin?section=keys', page.getByLabel('Vast API key')],
    ['/admin?section=loras', page.getByText('No LoRAs yet')],
    ['/admin?section=access', page.getByLabel('Remote URL')],
  ] as const;
  for (const [path, ready] of pages) {
    await page.goto(path);
    await expect(ready).toBeVisible();
    await expectPhoneLayout(page, path);
  }

  await sidebar(page);
  await expectPhoneLayout(page, 'sidebar drawer');
  await closeSidebar(page);
  const workers = await openWorkers(page);
  await expect(workers.getByText('Ready for your next request')).toBeVisible();
  await expectPhoneLayout(page, 'GPU workers');
  await tab(workers, 'Add workers').click();
  await expect(workers.getByRole('checkbox', { name: /RTX PRO 6000/ })).toBeVisible();
  await expectPhoneLayout(page, 'Add workers');
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();
  await clickInSidebar(page, /^Activity/);
  const activity = page.getByRole('dialog', { name: 'Activity' });
  await expect(activity.getByText('Text to image').first()).toBeVisible();
  await expectPhoneLayout(page, 'Activity');
  await activity.getByRole('button', { name: 'Close Activity' }).click();

  await page.goto('/library');
  await page.getByRole('button', { name: 'Manage collections' }).click();
  await expect(page.getByRole('dialog', { name: 'Collections' })).toBeVisible();
  await expectPhoneLayout(page, 'Collections');
  await page.getByRole('button', { name: 'Close Collections' }).click();
  await page.getByRole('button', { name: 'Delete Generated image' }).first().click();
  await expect(page.getByText('Delete this image?')).toBeVisible();
  await expectPhoneLayout(page, 'delete confirmation');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  const preview = await openPreview(page, 'Generated image');
  await preview.getByRole('button', { name: 'Details' }).click();
  await expect(preview.getByRole('textbox', { name: 'Asset note' })).toBeVisible();
  await expectPhoneLayout(page, 'media preview');
});

test('the LoRA import form fits a phone @phone', async ({ page }) => {
  await page.goto('/admin?section=loras');
  await page.getByRole('button', { name: 'Add your first LoRA' }).click();
  await expect(page.getByLabel('Civitai URL')).toBeVisible();
  await expectPhoneLayout(page, 'LoRA import');
  // A two-file video LoRA shows a workflow choice for each file and the guidance fields.
  await page.getByLabel('Civitai URL').fill('https://civitai.com/models/6');
  await page.getByRole('button', { name: 'Look up' }).click();
  await expect(page.getByRole('combobox', { name: /tone-b/ })).toBeVisible();
  await expectPhoneLayout(page, 'LoRA file mapping');
});

test('a chat request and its review fit a phone @phone', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();
  await expectPhoneLayout(page, 'chat request');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Text to image' });
  await expect(review.getByRole('textbox', { name: 'Prompt' })).toBeVisible();
  await expectPhoneLayout(page, 'request review');
});

test('expanded reasoning with long words and code fits a phone @phone', async ({ page, seed }) => {
  const path = `/srv/${'render-pass-'.repeat(12)}final.exr`;
  seed.chat.say({
    reasoning: [
      `The source lives at ${path} and the job id is ${'f3a9c2'.repeat(10)}.`,
      '```json',
      JSON.stringify({ prompt: 'A quiet mountain lake at dawn', output: path }),
      '```',
      `    ${'indented preformatted line '.repeat(6)}`,
    ].join('\n'),
    text: 'Here is my plan.',
  });
  await page.goto('/chat');
  await send(page, 'Plan the render');
  await page.getByRole('button', { name: /^Worked for/ }).click();
  await expect(page.getByText(/^The source lives at/)).toBeVisible();
  await expectPhoneLayout(page, 'expanded reasoning');
});

test('swipe between files, pinch to zoom, pan and reset in the preview @phone', async ({
  page,
  seed,
}) => {
  await seed.create('text-to-image', 3);
  await page.goto('/library');
  const preview = await openPreview(page, 'Generated image');
  const image = preview.getByRole('img');
  await expect(preview.getByText('1 of 3')).toBeVisible();
  const touch = await page.context().newCDPSession(page);
  const box = await image.boundingBox();
  if (!box) throw new Error('The image is not on screen');
  const { x, y } = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const swipe = (by: number) => gesture(touch, [{ from: { x, y }, to: { x: x + by, y } }]);

  await swipe(-150);
  await expect(preview.getByText('2 of 3')).toBeVisible();
  const note = preview.getByRole('textbox', { name: 'Asset note' });
  await preview.getByRole('button', { name: 'Details' }).click();
  await note.fill('Use this one for the cover');
  await preview.getByRole('button', { name: 'Save note' }).click();
  await expect(note).toBeHidden();
  await swipe(150);
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await swipe(150); // Nothing before the first file.
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await swipe(-150);
  await preview.getByRole('button', { name: 'Details' }).click();
  await expect(note).toHaveValue('Use this one for the cover');
  const handle = await preview.getByRole('heading', { name: 'Details', exact: true }).boundingBox();
  if (!handle) throw Error('The sheet header is missing');
  const from = { x: handle.x + 12, y: handle.y + handle.height / 2 };
  await gesture(touch, [{ from, to: { x: from.x, y: from.y + 80 } }]);
  await expect(note).toBeHidden();

  // Pinch: two fingers move apart, so the image zooms in.
  await gesture(touch, [
    { from: { x: x - 20, y }, to: { x: x - 80, y } },
    { from: { x: x + 20, y }, to: { x: x + 80, y } },
  ]);
  const reset = preview.getByRole('button', { name: /^Reset zoom/ });
  await expect(reset).toHaveText(/Reset zoom · [2-6]\d\d%/);
  // While zoomed, a one-finger drag pans the image instead of changing the file.
  const before = await image.evaluate((element) => getComputedStyle(element).transform);
  await swipe(-100);
  await expect(image).not.toHaveCSS('transform', before);
  await expect(preview.getByText('2 of 3')).toBeVisible();
  await reset.click();
  await expect(reset).toBeHidden();
  await expect(image).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');

  // A double tap zooms in, and another zooms back out.
  const doubleTap = async () => {
    await page.touchscreen.tap(x, y);
    await page.touchscreen.tap(x, y);
  };
  await doubleTap();
  await expect(reset).toHaveText('Reset zoom · 250%');
  await page.waitForTimeout(600); // A pause, so the next taps are not a triple tap.
  await doubleTap();
  await expect(reset).toBeHidden();
  await swipe(-150);
  await expect(preview.getByText('3 of 3')).toBeVisible();
});
