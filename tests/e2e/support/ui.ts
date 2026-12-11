import { expect, type Locator, type Page } from '@playwright/test';

/** A view switcher tab. */
export const tab = (scope: Locator, name: string) => scope.getByRole('tab', { name, exact: true });

/** Below 1100 px wide (the app's `wideQuery`), the sidebar is a drawer behind a menu button. */
const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) < 1100;

const drawer = (page: Page) => page.getByRole('dialog', { name: 'Sidebar' });

/** The sidebar, opening the phone drawer first when it is closed. */
export async function sidebar(page: Page) {
  if (!isPhone(page)) return page.getByRole('complementary', { name: 'Sidebar' });
  if (!(await drawer(page).isVisible()))
    await page.getByRole('button', { name: 'Toggle sidebar' }).click();
  await expect(drawer(page)).toBeVisible();
  return drawer(page);
}

/** Closes the phone drawer if it is open, so the page behind it takes clicks again. */
export async function closeSidebar(page: Page) {
  if (!isPhone(page) || !(await drawer(page).isVisible())) return;
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(drawer(page)).toBeHidden();
}

/** Clicks a sidebar button, such as a page, Activity or a chat. */
export async function clickInSidebar(page: Page, name: string | RegExp) {
  const side = await sidebar(page);
  await side.getByRole('button', { name, exact: typeof name === 'string' }).click();
}

/** Opens an item's context menu: a right click on desktop, a touch long press on a phone. */
export async function openContextMenu(page: Page, target: Locator) {
  if (!isPhone(page)) return target.click({ button: 'right' });
  await target.click({ trial: true }); // Waits for the drawer to finish sliding in.
  const box = await target.boundingBox();
  if (!box) throw new Error('The menu target is not on screen');
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await expect(page.getByRole('menu')).toBeVisible();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch.detach();
}

/** Checks a chat in the sidebar's chat list, then closes the phone drawer again. */
export async function expectChat(page: Page, title: string, visible = true) {
  const chat = (await sidebar(page)).getByRole('button', { name: `Open chat: ${title}` });
  await (visible ? expect(chat).toBeVisible() : expect(chat).toBeHidden());
  await closeSidebar(page);
}

/** Opens the GPU workers dialog and returns it. */
export async function openWorkers(page: Page, view?: 'Add workers') {
  await clickInSidebar(page, /^GPU workers/);
  const dialog = page.getByRole('dialog', { name: 'GPU workers' });
  if (view) await tab(dialog, view).click();
  return dialog;
}

/** Closes the GPU workers dialog and checks the sidebar status line. */
export async function expectWorkerStatus(page: Page, text: string) {
  await expect(async () => {
    const close = page.getByRole('button', { name: 'Close GPU workers' });
    if (await close.isVisible()) await close.click();
    const status = (await sidebar(page)).getByRole('button', { name: /^GPU workers/ });
    await expect(status).toContainText(text, { timeout: 1000 });
  }).toPass();
  await closeSidebar(page);
}

/** Opens a Library item's preview. Cards may ignore clicks until their media loads. */
export async function openPreview(page: Page, name: string) {
  const preview = page.getByRole('dialog', { name: /Saved/ });
  await expect(async () => {
    await page.getByRole('button', { name, exact: true }).first().click();
    await expect(preview).toBeVisible({ timeout: 1000 });
  }).toPass();
  return preview;
}

/** Generate's prompt field: a text box, or a mention composer in workflows with inputs. */
export const prompt = (page: Page) =>
  page.getByRole('textbox', { name: 'Prompt' }).or(page.getByRole('combobox', { name: 'Prompt' }));

/** Sends a chat message, choosing a workflow with its slash command first. */
export async function send(page: Page, text: string, workflow = '/text-to-image') {
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.click();
  await composer.pressSequentially(workflow);
  await expect(page.getByRole('listbox', { name: 'Commands' })).toBeVisible();
  await composer.press('Enter');
  await composer.pressSequentially(text);
  await composer.press('Enter');
}
