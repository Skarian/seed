import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from './support/seed.js';
import { clickInSidebar, openPreview, stepPreview } from './support/ui.js';

test('Retry requests the failed preview image again', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await page.goto('/library');
  await page.route('**/assets/*/content', (route) => route.abort(), { times: 1 });
  const preview = await openPreview(page, 'Generated image');
  await expect(preview.getByRole('alert')).toHaveText('Could not load this image.');
  const url = await preview
    .getByRole('link', { name: 'Download file' })
    .evaluate((a: HTMLAnchorElement) => a.href);
  const response = page.waitForResponse(url);
  await preview.getByRole('button', { name: 'Retry' }).click();
  expect((await response).ok()).toBe(true);
  await preview
    .getByRole('img', { name: 'Generated image', exact: true })
    .evaluate((img: HTMLImageElement) => img.decode());
});

test('favorite, collect and delete saved media', async ({ page, seed }) => {
  await seed.create('text-to-image', 2);
  await page.goto('/library');
  const cards = page.getByRole('button', { name: 'Generated image', exact: true });
  await expect(cards).toHaveCount(2);

  const select = async () => {
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await cards.first().click();
  };
  const day = page.getByRole('heading').getByRole('button', { name: /^Select / });
  await expect(day).toHaveCount(0);
  await select();
  await expect(day).toHaveAttribute('aria-pressed', 'mixed');
  await day.click();
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  await day.click();
  await expect(day).toHaveAttribute('aria-pressed', 'false');
  await cards.first().click();
  await page.getByRole('button', { name: 'Favorite', exact: true }).click();
  await clickInSidebar(page, /^Favorites/);
  await expect(cards).toHaveCount(1);
  await select();
  await page.getByRole('button', { name: 'Unfavorite', exact: true }).click();
  await expect(cards).toHaveCount(0);
  await clickInSidebar(page, /^All media/);
  await select();
  const add = page.getByRole('button', { name: /^Add to( collection)?$/ });
  await add.click();
  await page.getByRole('button', { name: /New collection\./ }).click();
  await page.getByRole('textbox', { name: 'Collection name' }).fill('Lakes');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/Added 1 item to Lakes/)).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await clickInSidebar(page, /^Lakes/);
  await expect(page.getByRole('heading', { name: 'No items in Lakes' })).toBeVisible();
  await clickInSidebar(page, /^All media/);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('button', { name: /^Select all/ }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete 2 items' }).click();
  await expect(cards).toHaveCount(0);
});

test('delete a large selection before the server replies', async ({ page, seed }) => {
  const ids = await seed.saveImages(230);
  await page.goto('/library');
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('button', { name: /^Select all/ }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  await page.route('**/assets/selection', async (route) => {
    if (route.request().postData()?.includes('"delete"')) {
      requests++;
      await hold;
    }
    await route.continue();
  });
  const empty = page.getByRole('heading', { name: 'No media yet' });
  try {
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete 230 items' }).click();
    await expect(empty).toBeVisible();
    await expect(page.getByRole('button', { name: 'Select', exact: true })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByText('Deleted 230 items')).toBeVisible();
  expect(requests).toBe(1);
  await page.reload();
  await expect(empty).toBeVisible();
  await expect
    .poll(() =>
      ids.some((id) => existsSync(path.join(seed.paths.data, 'media/originals', id + '.png'))),
    )
    .toBe(false);
});

for (const [busy, other, message] of [
  [2, 0, 'Deleted 2 items. 2 are in use and were kept.'],
  [1, 0, 'Deleted 3 items. 1 is in use and was kept.'],
  [0, 1, "Deleted 3 items. 1 couldn't be deleted."],
  [1, 1, "Deleted 2 items. 2 couldn't be deleted."],
  [4, 0, '4 are in use and were kept.'],
] as const)
  test(`partial delete reports ${message} @desktop`, async ({ page, seed }) => {
    const ids = await seed.saveImages(4);
    await page.goto('/library');
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('button', { name: /^Select all/ }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    const count = 4 - busy - other;
    await page.route('**/assets/selection', (route) =>
      route.request().postData()?.includes('"delete"')
        ? route.fulfill({
            json: { count, inUse: ids.slice(0, busy), failed: ids.slice(busy, busy + other) },
          })
        : route.continue(),
    );
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete 4 items' }).click();
    await expect(page.getByText(message, { exact: true })).toBeVisible();
  });

test('a failed delete restores the selected tile', async ({ page, seed }) => {
  await seed.saveImages(2);
  await page.goto('/library');
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  const tile = page.getByRole('button', { name: 'Saved 1', exact: true });
  await tile.click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.route('**/assets/selection', (route) =>
    route.request().postData()?.includes('"delete"') ? route.abort() : route.continue(),
  );
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete 1 item' }).click();
  await expect(page.getByText("Couldn't delete these items.")).toBeVisible();
  await expect(tile).toBeVisible();
  await expect(page.getByRole('button', { name: 'Saved 2', exact: true })).toBeVisible();
});

test('browse previews with the keyboard and keep a note @desktop', async ({ page, seed }) => {
  await seed.create('text-to-image', 3);
  await page.goto('/library');
  const preview = await openPreview(page, 'Generated image');
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(preview.getByText('2 of 3')).toBeVisible();

  const note = preview.getByRole('textbox', { name: 'Asset note' });
  await preview.getByRole('button', { name: 'Details' }).click();
  await note.fill('Use this one for the cover');
  await preview.getByRole('button', { name: 'Save note' }).click();
  await expect(note).toBeHidden();
  await preview.getByRole('button', { name: 'Previous file' }).click();
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await preview.getByRole('button', { name: 'Details' }).click();
  await expect(note).toHaveValue('');
  await preview.getByRole('button', { name: 'Next file' }).click();
  await preview.getByRole('button', { name: 'Details' }).click();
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

test('Details shows file dimensions, and Back closes the preview', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await Promise.all([page.waitForRequest(/\/preview$/), page.goto('/library')]); // Small tiles.
  const preview = await openPreview(page, 'Generated image');

  await preview.getByRole('button', { name: 'Details' }).click();
  const information = preview.getByRole('complementary', { name: 'File details' });
  await expect(information).toContainText('1344 × 768');

  const toggle = preview.getByRole('button', { name: 'Details', exact: true });
  if (await information.getByRole('button', { name: 'Dismiss details' }).isVisible()) {
    await toggle.press('Enter');
    await expect(information).toBeHidden();
    await toggle.press('Space');
    await preview.getByRole('button', { name: 'Dismiss details and view media' }).tap();
    await expect(information).toBeHidden();
    await toggle.click();
    await page.goBack();
    await expect(information).toBeHidden();
    await expect(preview).toBeVisible();
  }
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
  await expect(page.getByText('No audio yet')).toBeVisible();
});

test('the preview steps onto older pages, and Load more recovers from a failed page', async ({
  page,
  seed,
}) => {
  await seed.saveImages(52); // A page holds 50.
  const cards = page.getByRole('button', { name: /^Saved \d+$/ });
  const olderPages = '**/api/v1/assets?*cursor=*';
  await page.route(olderPages, (route) => route.fulfill({ status: 500, json: {} }));

  await page.goto('/library');
  await expect(cards).toHaveCount(50);
  await cards.nth(49).click();
  const preview = page.getByRole('dialog', { name: 'Saved image' });
  await expect(preview.getByText('50 of 50+')).toBeVisible();
  await stepPreview(preview, 'file', 1);
  await expect(preview.getByText('Could not load older media. Try again.')).toBeVisible();
  await expect(preview.getByText('50 of 50+')).toBeVisible();
  await page.unroute(olderPages);
  await stepPreview(preview, 'file', 1);
  await expect(preview.getByText('51 of 52')).toBeVisible();
  await expect(preview.getByText('Saved 2', { exact: true })).toBeVisible();
  await expect(preview.getByText('Could not load older media. Try again.')).toBeHidden();
  await page.getByRole('button', { name: 'Close preview' }).click();
  await expect(cards).toHaveCount(52);

  // A reload starts from the newest page again. The next one loads on demand.
  await page.route(olderPages, (route) => route.fulfill({ status: 500, json: {} }));
  await page.reload();
  await expect(cards).toHaveCount(50);
  const more = page.getByRole('button', { name: 'Load more' });
  await more.click();
  await expect(page.getByText('Could not load older media. Try again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
  await page.unroute(olderPages);
  await more.click();
  await expect(cards).toHaveCount(52);
  await expect(more).toBeHidden();
});

test('unfavoriting the file on screen in Favorites moves to the next favorite', async ({
  page,
  seed,
}) => {
  await seed.create('text-to-image', 3);
  await page.goto('/library');
  const cards = page.getByRole('button', { name: 'Generated image', exact: true });
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  for (const index of [0, 1]) await cards.nth(index).click();
  await page.getByRole('button', { name: 'Favorite', exact: true }).click();
  await clickInSidebar(page, /^Favorites/);
  await expect(cards).toHaveCount(2);

  const preview = await openPreview(page, 'Generated image');
  await expect(preview.getByText('1 of 2')).toBeVisible();
  await preview.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Remove from favorites' }).click();
  // The other favorite takes its place; the preview never shows a file outside the filter.
  await expect(preview.getByText('1 of 2')).toBeHidden();
  await preview.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Remove from favorites' }).click();
  await expect(preview).toBeHidden();
  await expect(page.getByText('No items in Favorites', { exact: false })).toBeVisible();
});

test('scrolling a large Library reaches the oldest file and returns to the newest', async ({
  page,
  seed,
}) => {
  await seed.saveImages(151, { warmPreviews: true });
  await page.goto('/library');
  const oldest = page.getByRole('button', { name: 'Saved 1', exact: true });
  await expect(async () => {
    await page.evaluate(() =>
      document.querySelector('[aria-label="Library media"]')?.scrollTo(0, 1e9),
    );
    expect(await oldest.count()).toBe(1);
  }).toPass({ timeout: 10000 });
  await expect(oldest).toBeInViewport();
  await oldest.click();
  await expect(page.getByText('151 of 151')).toBeVisible();
  await page.getByRole('button', { name: 'Close preview' }).click();
  await page.evaluate(() => document.querySelector('[aria-label="Library media"]')?.scrollTo(0, 0));
  await expect(page.getByRole('button', { name: 'Saved 151', exact: true })).toBeInViewport();
  await expect(oldest).toHaveCount(0);
});

test('range selection crosses unmounted rows @desktop', async ({ page, seed }) => {
  await seed.saveImages(230, { warmPreviews: true });
  await page.goto('/library');
  await page.getByRole('button', { name: 'Select Saved 230', exact: true }).click();
  const oldest = page.getByRole('button', { name: 'Saved 1', exact: true });
  await expect(async () => {
    await page.evaluate(() =>
      document.querySelector('[aria-label="Library media"]')?.scrollTo(0, 1e9),
    );
    expect(await oldest.count()).toBe(1);
  }).toPass();
  await expect(page.getByRole('button', { name: 'Saved 230', exact: true })).toHaveCount(0);
  await oldest.click({ modifiers: ['Shift'] });
  await expect(page.getByText('230 selected')).toBeVisible();
});
test('touch long press selects, then taps toggle @phone', async ({ page, seed }) => {
  await seed.saveImages(151);
  await page.goto('/library');
  const tile = page.getByRole('button', { name: 'Saved 151', exact: true });
  await expect(tile).toBeVisible();
  const box = await tile.boundingBox();
  if (!box) throw Error('Missing tile');
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  });
  await expect(page.getByText('1 selected')).toBeVisible();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await tile.tap();
  await expect(page.getByText('0 selected')).toBeVisible();
  await page.getByRole('button', { name: /^Select all/ }).tap();
  await expect(page.getByText('151 selected')).toBeVisible();
  await touch.detach();
});

test('legacy dimensions and a missing original in a preview batch @desktop', async ({
  page,
  seed,
}) => {
  const [good, missing] = await seed.saveImages(2);
  if (!good || !missing) throw Error('Missing fixture');
  await page.goto('/library');
  await expect(page.locator('main img[data-decoded="true"]')).toHaveCount(2);
  const list = await seed.api<{ items: { width: number; height: number }[] }>(
    'GET',
    '/api/v1/assets',
  );
  expect(list.items).toHaveLength(2);
  for (const item of list.items) expect(item).toMatchObject({ width: 1344, height: 768 });
  unlinkSync(path.join(seed.paths.data, 'media', 'originals', missing + '.png'));
  const batch = await seed.api<{ images: Record<string, string> }>(
    'POST',
    '/api/v1/assets/previews',
    { ids: [good, missing] },
  );
  expect(Object.keys(batch.images)).toEqual([good]);
});

test('a checked collection removes the selection and Undo restores it @phone', async ({
  page,
  seed,
}) => {
  const ids = await seed.saveImages(2);
  const collection = await seed.api<{ id: string }>('POST', '/api/v1/collections', {
    name: 'Coast',
    mode: 'sfw',
  });
  for (const id of ids)
    await seed.api('PUT', `/api/v1/assets/${id}/collections/${collection.id}`, { included: true });
  await page.goto('/library');
  await clickInSidebar(page, /^Coast/);
  await page.getByRole('button', { name: 'Select', exact: true }).tap();
  await page.getByRole('button', { name: 'Saved 2', exact: true }).tap();
  await page.getByRole('button', { name: 'Add to', exact: true }).tap();
  const choice = page
    .getByRole('dialog', { name: 'Add to collection' })
    .getByRole('button', { name: /^Coast/ });
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await choice.tap();
  await expect(page.getByText(/Removed 1 item from Coast/)).toBeVisible();
  await expect(page.getByText('1 item', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Saved 2', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).tap();
  await expect(page.getByText('2 items', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Saved 2', exact: true })).toBeVisible();
});

test('agent jobs appear in Activity and their outputs only in Agents', async ({ page, seed }) => {
  seed.local.status.installed = true;
  await seed.api('POST', '/api/v1/pool/local/actions', { action: 'enable' });
  const client = await seed.mcp();
  const result = await client.callTool({
    name: 'generate_image',
    arguments: { request_id: 'one', prompt: 'fixture', aspect: '16:9', save_to: seed.root },
  });
  expect(result.isError).toBeFalsy();
  await clickInSidebar(page, /^Activity/);
  await expect(
    page.getByRole('dialog', { name: 'Activity' }).getByRole('button', { name: /^Text to image/ }),
  ).toBeVisible();
  await expect
    .poll(() => seed.api('GET', '/api/v1/assets/count?agents=true'), { timeout: 15000 })
    .toEqual({ count: 1 });
  await page.goto('/library');
  const cards = page.getByRole('button', { name: 'Generated image', exact: true });
  await expect(cards).toHaveCount(0);
  await clickInSidebar(page, /^Agents/);
  await expect(cards).toHaveCount(1);
  await clickInSidebar(page, /^All media/);
  await expect(cards).toHaveCount(0);
});
