import { test, expect } from './support/seed.js';
import { expectWorkerStatus, openPreview, prompt } from './support/ui.js';

test('create images: the request waits for a worker, then lands in the Library', async ({
  page,
}) => {
  await prompt(page).fill('A lighthouse on a cliff at dusk');
  await page.getByLabel('Quantity').selectOption('2');
  await page.getByRole('combobox', { name: 'Seed mode' }).selectOption({ label: 'Fixed' });
  await page.getByLabel('Starting seed').fill('7');
  await page.getByRole('button', { name: 'Create 2 images ↗' }).click();
  await expect(page.getByText('Request submitted · 2 images')).toBeVisible();

  // No worker can take it yet, so Seed offers to start one.
  const workers = page.getByRole('dialog');
  await expect(workers.getByText('Image worker', { exact: false }).first()).toBeVisible();
  await workers.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await workers.getByRole('button', { name: /Start 1 worker/ }).click();
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();

  await expect(page.getByText('2 images saved to Library').first()).toBeVisible();
  await page.getByRole('button', { name: 'Library ↗' }).click();
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toHaveCount(2);
});

test('drafts survive a reload and the remembered resolution applies everywhere', async ({
  page,
}) => {
  await prompt(page).fill('Fog over a pine forest');
  await page.getByLabel('Resolution').selectOption({ label: '1920 × 1080' });
  await expect(page.getByText('Saved.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Text to video' }).click();
  await expect(prompt(page)).toHaveValue('');
  await prompt(page).fill('Rain on a window');

  await page.reload();
  await expect(prompt(page)).toHaveValue('Fog over a pine forest');
  await expect(page.getByLabel('Resolution')).toHaveValue('2mp');
  await page.getByRole('button', { name: 'Text to video' }).click();
  await expect(prompt(page)).toHaveValue('Rain on a window');

  await page.getByRole('button', { name: 'Reset form' }).click();
  await expect(prompt(page)).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Create video ↗' })).toBeDisabled();
});

test('a repeated request keeps its legacy size until another is chosen', async ({ page }) => {
  const request = { workflow: 'text-to-image', prompt: 'Old canvas', output: { size: '1mp' } };
  await page.evaluate(
    (saved) => {
      localStorage.setItem('seed.drafts.v3', JSON.stringify({ 'text-to-image': saved }));
    },
    { sourceJob: 'historic-job', request },
  );
  await page.reload();
  const resolution = page.getByLabel('Resolution');
  await expect(resolution).toHaveValue('1mp');
  await expect(resolution.getByRole('option', { name: '1280 × 720' })).toHaveCount(1);
  await resolution.selectOption({ label: '1920 × 1080' });
  await expect(resolution.getByRole('option', { name: '1280 × 720' })).toHaveCount(0);
});

test('a failed generation explains itself', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.generation = 'failure';
  await prompt(page).fill('A red kite in the wind');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('Generation needs attention').first()).toBeVisible();
  await page.getByRole('button', { name: 'View issue' }).click();
  const details = page.getByRole('dialog', { name: 'Text to image', exact: true });
  await expect(details.getByRole('heading', { name: 'Failed' })).toBeVisible();
  seed.gpu.scenario.generation = 'ok';
  await details.getByRole('button', { name: 'Retry' }).click();
  // Retry reloads the form with the same request and seed.
  await expect(prompt(page)).toHaveValue('A red kite in the wind');
  await expect(page.getByRole('combobox', { name: 'Seed mode' })).toHaveValue('fixed');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
});

test('edit a saved image from its Library preview', async ({ page, seed }) => {
  await seed.create();
  await page.goto('/library');
  await openPreview(page, 'Generated image');
  await page.getByRole('button', { name: /^Edit/ }).last().click();
  await page.getByRole('menuitem', { name: /Edit in Generate.*same seed/ }).click();

  await expect(prompt(page)).toHaveValue('A quiet mountain lake at dawn');
  await prompt(page).fill('Make the sky pink');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
});

test('create a video with sound, then pick a frame from it', async ({ page, seed }) => {
  await seed.rent('video');
  await expectWorkerStatus(page, '1 ready');
  await page.getByRole('button', { name: 'Text to video' }).click();
  await prompt(page).fill('Waves rolling onto a beach');
  await page.getByLabel('Length').selectOption('8');
  await page.getByLabel('Soundtrack').selectOption({ label: 'Generated' });
  await page.getByRole('button', { name: 'Create video ↗' }).click();
  await expect(page.getByText('1 video saved to Library').first()).toBeVisible();

  await page.goto('/library');
  await openPreview(page, 'Generated video');
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Pick frame' }).click();
  await page.getByRole('slider', { name: 'Frame position' }).press('ArrowRight');
  await page.getByRole('button', { name: 'Save frame' }).click();
  await page.getByRole('button', { name: 'Close preview' }).click();
  await page.getByRole('button', { name: 'Images', exact: true }).click();
  // One step right is one real frame of the 12 fps clip.
  await expect(
    page.getByRole('button', { name: 'Generated video · 0.08s', exact: true }),
  ).toBeVisible();
});

test('use an imported LoRA at a chosen strength', async ({ page, seed }) => {
  await seed.importLora();
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  await page.reload();
  const loras = page.getByRole('group', { name: /LoRAs/ });
  await loras.getByRole('checkbox', { name: /Watercolor study/ }).check();
  await expect(loras.getByRole('spinbutton')).toHaveValue('0.8');
  await loras.getByRole('spinbutton').fill('1.2');
  await prompt(page).fill('A watercolor harbour');

  // The chosen strength is part of the draft, so a reload keeps it.
  await page.reload();
  await expect(loras.getByRole('checkbox', { name: /Watercolor study/ })).toBeChecked();
  await expect(loras.getByRole('spinbutton')).toHaveValue('1.2');
  const sent = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/api/v1/jobs'),
  );
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  expect((await sent).postDataJSON()).toMatchObject({ loras: [{ scale: 1.2 }] });
  await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
});

test('a lost reply is checked as the same submission, so it makes one job', async ({
  page,
  seed,
}) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  // The server takes the first request, but its reply never reaches the browser.
  let replies = 0;
  await page.route('**/api/v1/jobs', async (route) => {
    if (route.request().method() !== 'POST' || replies++) return route.fallback();
    await route.fetch();
    await route.abort('connectionreset');
  });
  await prompt(page).fill('A lantern on a jetty');
  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(
    page.getByText('Seed is unavailable. Reconnecting… Retrying will check the same submission.'),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Create image ↗' }).click();
  await expect(page.getByText('1 image saved to Library').first()).toBeVisible();
  const { items } = await seed.api<{ items: unknown[] }>('GET', '/api/v1/jobs');
  expect(items).toHaveLength(1);
  await page.goto('/library');
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toHaveCount(1);
});

test('a resolution that could not be remembered can be saved again', async ({ page }) => {
  const preferences = '**/api/v1/generate-preferences';
  await page.route(preferences, (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 503, json: { error: { message: 'Selection not remembered.' } } })
      : route.fallback(),
  );
  await page.getByLabel('Resolution').selectOption({ label: '1920 × 1080' });
  await expect(page.getByText('Selection not remembered.', { exact: false })).toBeVisible();

  await page.unroute(preferences);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('Saved.', { exact: false })).toBeVisible();
  // After a reload, a fresh form starts from the size Seed remembered, not the default.
  await page.reload();
  await page.getByRole('button', { name: 'Reset form' }).click();
  await expect(page.getByLabel('Resolution')).toHaveValue('2mp');
});

test('the prompt field grows with its resize grip', async ({ page }) => {
  const field = page.getByRole('textbox', { name: 'Prompt' });
  const grip = page.getByRole('button', { name: 'Resize field' });
  const height = async () => (await field.boundingBox())?.height ?? 0;
  const before = await height();
  await grip.scrollIntoViewIfNeeded();
  const box = await grip.boundingBox();
  if (!box) throw new Error('The grip is not on screen');
  const { x, y } = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  if (test.info().project.name === 'phone') {
    // One finger, as the touch screen sends it.
    const touch = await page.context().newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (const by of [30, 60, 80])
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: y + by }],
      });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 80, { steps: 4 });
    await page.mouse.up();
  }
  await expect.poll(height).toBeCloseTo(before + 80, 0);
  await grip.press('ArrowUp');
  await expect.poll(height).toBeCloseTo(before + 56, 0);
});
