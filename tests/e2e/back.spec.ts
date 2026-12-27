import type { Locator, Page } from '@playwright/test';
import { test, expect } from './support/seed.js';
import {
  clickInSidebar,
  expectChat,
  gate,
  openContextMenu,
  openPreview,
  openWorkers,
  send,
  sidebar,
} from './support/ui.js';

// Back closes only the topmost popup. The next Back leaves the page.

const admin = /\/admin/;
/** Opens a page inside the app from Admin, so that Back has a page to return to. */
async function from(page: Page, name: 'Generate' | 'Chat' | 'Library') {
  await page.goto('/admin');
  await clickInSidebar(page, name);
  await expect(page).not.toHaveURL(admin);
  const close = page.getByRole('button', { name: 'Close sidebar' });
  if (await close.isVisible()) await close.click();
  await expect(page.getByRole('dialog', { name: 'Sidebar' })).toBeHidden();
}
/** Goes back once for each layer, from the top, then once more to leave the page. */
async function unwind(page: Page, ...layers: Locator[]) {
  for (const layer of layers) await expect(layer).toBeVisible();
  const url = page.url();
  for (const [index, layer] of layers.entries()) {
    await page.goBack();
    await expect(layer).toBeHidden();
    await expect(page).toHaveURL(url);
    for (const below of layers.slice(index + 1)) await expect(below).toBeVisible();
  }
  await page.goBack();
  await expect(page).toHaveURL(admin);
}

test('Back closes the popups of a chat request', async ({ page }) => {
  await from(page, 'Chat');
  await send(page, 'A mountain lake at dawn please');
  const card = page.getByRole('article', { name: 'Text to image request' });
  await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();
  await expect(page).toHaveURL(/chat=/);
  const url = page.url();
  await openContextMenu(page, card);
  await page.goBack();
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(page).toHaveURL(url);
  await card.getByRole('button', { name: 'Review request' }).click();
  await unwind(page, page.getByRole('dialog', { name: 'Text to image' }));
});

test('Back closes the sidebar, its menus and the dialogs they open @phone', async ({ page }) => {
  await from(page, 'Chat');
  await send(page, 'A mountain lake at dawn please');
  await expectChat(page, 'Mountain lake');
  const drawer = await sidebar(page);
  const chat = drawer.getByRole('button', { name: 'Open chat: Mountain lake' });
  await openContextMenu(page, chat);
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const rename = page.getByRole('alertdialog', { name: 'Rename chat' });
  await expect(rename).toBeVisible();
  await page.goBack();
  await expect(rename).toBeHidden();
  await sidebar(page);
  await openContextMenu(page, chat);
  await unwind(page, page.getByRole('menu'), drawer);
});

test('Back closes GPU workers, and job details before Activity', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await from(page, 'Library');
  const url = page.url();
  const workers = await openWorkers(page);
  await expect(workers).toBeVisible();
  await page.goBack();
  await expect(workers).toBeHidden();
  await expect(page).toHaveURL(url);
  await clickInSidebar(page, /^Activity/);
  const activity = page.getByRole('dialog', { name: 'Activity' });
  await activity.getByRole('button', { name: /^Text to image/ }).click();
  await expect(page.getByRole('dialog', { name: 'Text to image' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('dialog', { name: 'Text to image' })).toBeHidden();
  await expect(activity).toBeVisible();
  await page.goBack();
  await expect(activity).toBeHidden();
  await expect(page).toHaveURL(url);
});

test('Back closes what is open above the viewer, then the viewer', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await from(page, 'Library');
  const viewer = await openPreview(page, 'Generated image');
  const more = viewer.getByRole('button', { name: 'More actions' });
  await more.click();
  await page.goBack();
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(viewer).toBeVisible();
  await more.click();
  await page.getByRole('menuitem', { name: 'Add to collection' }).click();
  await page.goBack();
  await expect(page.getByRole('dialog', { name: 'Add to collection' })).toBeHidden();
  await expect(viewer).toBeVisible();
  await more.click();
  await page.getByRole('menuitem', { name: 'Delete file' }).click();
  const behind = page.getByRole('dialog', { name: /Saved/, includeHidden: true });
  await unwind(page, page.getByRole('alertdialog'), behind);
});

test('Back closes the delete confirmation, then clears the selection', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await from(page, 'Library');
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('button', { name: 'Generated image', exact: true }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const clear = page.getByRole('button', { name: 'Clear selection', includeHidden: true });
  await unwind(page, page.getByRole('alertdialog'), clear);
});

test('Back closes the gallery and the asset limits', async ({ page, seed }) => {
  await seed.saveImages(1);
  await from(page, 'Generate');
  await clickInSidebar(page, 'Image to image');
  await page.getByRole('button', { name: /limit/i }).first().click();
  const limits = page.getByRole('dialog', { name: 'Asset limits' });
  await expect(limits).toBeVisible();
  await page.goBack();
  await expect(limits).toBeHidden();
  await page.getByRole('button', { name: 'Gallery' }).click();
  await unwind(page, page.getByRole('dialog', { name: 'Choose from gallery' }));
});

test('Back leaves a confirmation open while it works', async ({ page, seed }) => {
  await seed.create('text-to-image');
  await from(page, 'Library');
  const url = page.url();
  const viewer = await openPreview(page, 'Generated image');
  await viewer.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete file' }).click();
  const reply = gate();
  await page.route(/\/api\/v1\/assets\/[^/]+$/, async (route) => {
    if (route.request().method() === 'DELETE') await reply.wait;
    await route.continue();
  });
  const confirm = page.getByRole('alertdialog');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirm.getByRole('button', { name: 'Working…' })).toBeVisible();
  await page.goBack();
  await expect(confirm).toBeVisible();
  reply.release();
  await expect(confirm).toBeHidden();
  await expect(viewer).toBeHidden();
  await expect(page).toHaveURL(url);
  await page.goBack();
  await expect(page).toHaveURL(admin);
});

test('a chat created behind the open sidebar keeps its address @phone', async ({ page }) => {
  await from(page, 'Chat');
  const created = gate();
  await page.route(/\/api\/v1\/chats/, async (route) => {
    if (route.request().method() === 'POST') await created.wait;
    await route.continue();
  });
  await send(page, 'A mountain lake at dawn please');
  const drawer = await sidebar(page);
  created.release();
  await expect(page).toHaveURL(/chat=/);
  await unwind(page, drawer);
});

test('choosing a page in the sidebar, then Back, returns to the page before @phone', async ({
  page,
}) => {
  await from(page, 'Library');
  await clickInSidebar(page, 'Generate');
  const drawer = page.getByRole('dialog', { name: 'Sidebar' });
  await drawer.getByRole('button', { name: 'Text to video', exact: true }).click();
  await expect(drawer).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(/\/library$/);
  await page.goBack();
  await expect(page).toHaveURL(admin);
});

test('a reload with a dialog open leaves no extra step', async ({ page }) => {
  await from(page, 'Library');
  await openWorkers(page);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(admin);
});

test('the sidebar stays open when reopened as it closes @phone', async ({ page }) => {
  await from(page, 'Library');
  const drawer = await sidebar(page);
  await page.evaluate(async () => {
    const press = (name: string) =>
      document.querySelector<HTMLElement>(`[aria-label="${name}"]`)?.click();
    press('Close sidebar');
    await Promise.resolve();
    press('Toggle sidebar');
  });
  await expect(drawer.getByRole('button', { name: 'Close sidebar' })).toBeVisible();
  await page.waitForTimeout(200); // Past the step back that closing started.
  await unwind(page, drawer);
});
