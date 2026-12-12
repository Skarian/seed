import { expect, type CDPSession, type Locator, type Page } from '@playwright/test';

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
  await expect(page.getByRole('alertdialog')).toBeHidden();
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

/** No sideways scrolling, and every control is at least 44 × 44 CSS px. Elements behind an open
 *  dialog are aria-hidden and skipped. Links inside running text are exempt, as in WCAG 2.5.8. */
export async function expectPhoneLayout(page: Page, where: string) {
  const screen = page.viewportSize()?.width ?? 0;
  const problems = await page.evaluate(async (width) => {
    // Dialogs grow from 98 % as they open. Spinners and pulses never finish.
    const opening = document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.allSettled(opening.map((animation) => animation.finished));
    const found: string[] = [];
    // Not innerWidth: a phone widens its layout viewport to fit content that overflows.
    if (document.documentElement.scrollWidth > width)
      found.push(`the page is ${document.documentElement.scrollWidth}px wide`);
    for (const element of document.querySelectorAll<HTMLElement>('body *')) {
      const { overflowX } = getComputedStyle(element);
      const scrolls = overflowX === 'auto' || overflowX === 'scroll';
      if (scrolls && element.scrollWidth > element.clientWidth + 1)
        found.push(`${element.tagName} "${element.className}" scrolls sideways`);
    }
    const controls =
      'button, a[href], input, select, textarea, summary, [role=tab], [role=menuitem]';
    for (const control of document.querySelectorAll<HTMLElement>(controls)) {
      if (control.closest('[aria-hidden=true]')) continue;
      if (control.tagName === 'A' && getComputedStyle(control).display === 'inline') continue;
      // A checkbox's target is its label.
      const box = (control.closest('label') ?? control).getBoundingClientRect();
      if (!box.width || !box.height) continue; // Not shown.
      // 43.5: at the Pixel 7's 2.625 device pixel ratio, 44 px can snap to 43.8.
      if (box.width < 43.5 || box.height < 43.5) {
        const name = control.getAttribute('aria-label') ?? control.textContent?.trim();
        found.push(
          `${control.tagName} "${name}" is ${Math.round(box.width)}×${Math.round(box.height)}`,
        );
      }
    }
    return found;
  }, screen);
  expect(problems, where).toEqual([]);
}

type Point = { x: number; y: number };
/** One finger dragged across the screen, or two fingers moved apart, as the touch screen sends
 *  them. Each finger moves from its start to its end point in a few steps. */
export async function gesture(touch: CDPSession, fingers: Array<{ from: Point; to: Point }>) {
  const at = (t: number) =>
    fingers.map(({ from, to }, id) => ({
      id,
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
    }));
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
  for (const t of [0.25, 0.5, 0.75, 1])
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(t) });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** Moves the open preview to the previous or next file: a swipe on a phone, where the arrow
 *  buttons are hidden, and the arrow button on desktop. */
export async function stepPreview(page: Page, preview: Locator, noun: string, by: -1 | 1) {
  if (!isPhone(page))
    return preview.getByRole('button', { name: `${by < 0 ? 'Previous' : 'Next'} ${noun}` }).click();
  const { width = 0, height = 0 } = page.viewportSize() ?? {};
  const from = { x: width / 2, y: height / 2 };
  const touch = await page.context().newCDPSession(page);
  await gesture(touch, [{ from, to: { x: from.x - 150 * by, y: from.y } }]);
  await touch.detach();
}

/** Sends a chat message. The assistant picks the workflow unless a slash command names one. */
export async function send(page: Page, text: string, workflow?: string) {
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.click();
  if (workflow) {
    await composer.pressSequentially(workflow);
    await expect(page.getByRole('listbox', { name: 'Commands' })).toBeVisible();
    await composer.press('Enter');
  }
  await composer.pressSequentially(text);
  await composer.press('Enter');
}
