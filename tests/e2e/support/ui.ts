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
      // The request JSON preserves formatting and scrolls inside its own column.
      if (element.matches('pre[aria-label="Request JSON"]')) continue;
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

/** Step using the visible arrow at every viewport width. */
export async function stepPreview(preview: Locator, noun: string, by: -1 | 1) {
  await preview.getByRole('button', { name: `${by < 0 ? 'Previous' : 'Next'} ${noun}` }).click();
}

export function gate() {
  let release = () => {};
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}

export async function stopReply(page: Page) {
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop' }).click();
}

/** Sends a chat message. The assistant picks the workflow unless a slash command names one. */
export async function send(page: Page, text = '', workflow?: string) {
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.click();
  if (workflow) {
    await composer.pressSequentially(workflow);
    await expect(page.getByRole('listbox', { name: 'Commands' })).toBeVisible();
    await composer.press('Enter');
  }
  if (text) await composer.pressSequentially(text);
  await page.getByRole('button', { name: /^(Send|Steer)$/ }).click();
}

// The strip may scroll internally. Its selected slot and the viewer chrome must fit on screen.
export async function viewerGeometry(dialog: Locator, strip: boolean) {
  return dialog.evaluate((el, hasStrip) => {
    const bounds = (selector: string) => {
      const node = el.querySelector(selector);
      if (!node) throw Error('Missing ' + selector);
      return node.getBoundingClientRect();
    };
    const inside = (r: DOMRect, left = 0, right = innerWidth) =>
      r.width > 0 &&
      r.height > 0 &&
      r.left >= left - 1 &&
      r.right <= right + 1 &&
      r.top >= -1 &&
      r.bottom <= innerHeight + 1;
    const stage = bounds('[aria-label="Media stage"]');
    const header = bounds(':scope > header'),
      footer = bounds('footer');
    const overlaps = (r: DOMRect) =>
      stage.left < r.right && stage.right > r.left && stage.bottom > r.top && stage.top < r.bottom;
    if (
      !inside(bounds('[aria-label="Close preview"]')) ||
      !inside(bounds('[aria-label="Details"]'))
    )
      throw Error('Hidden header action');
    const download = [...el.querySelectorAll('[aria-label="Download file"]')].find(
      (node) => node.getClientRects().length,
    );
    if (!download || !inside(download.getBoundingClientRect()))
      throw Error('Missing download action');
    const controls = el.querySelectorAll(':scope > header :is(button,a),footer :is(button,a)');
    for (const node of controls)
      if (node.getClientRects().length && !inside(node.getBoundingClientRect()))
        throw Error('Clipped action: ' + (node.getAttribute('aria-label') ?? node.textContent));
    if (![stage, header, footer].every((r) => inside(r)) || overlaps(header) || overlaps(footer))
      throw Error('Viewer regions overlap or overflow');
    if (
      [el, document.documentElement, ...el.querySelectorAll(':scope > header,footer,aside')].some(
        (node) => node.scrollWidth > node.clientWidth + 1,
      )
    )
      throw Error('Horizontal page overflow');
    const nav = el.querySelector('nav');
    if (!!nav !== hasStrip) throw Error('Unexpected filmstrip presence');
    if (!nav) return null;
    nav.querySelectorAll('button > [aria-hidden=true]').forEach((label) => {
      const rect = label.getBoundingClientRect(),
        button = label.parentElement?.getBoundingClientRect();
      if (
        !button ||
        rect.left < button.left - 1 ||
        rect.right > button.right + 1 ||
        label.scrollWidth > label.clientWidth + 1
      )
        throw Error('Filmstrip status overflows its slot');
    });
    const highlighted = [...nav.querySelectorAll('button')].filter((slot) => {
      const css = getComputedStyle(slot.firstElementChild ?? slot);
      return (
        css.borderTopColor !== 'rgba(0, 0, 0, 0)' ||
        (slot.matches(':focus-visible') && css.outlineStyle !== 'none')
      );
    });
    if (highlighted.length !== 1 || highlighted[0] !== nav.querySelector('[aria-current=true]'))
      throw Error('Expected exactly one highlighted slot');
    const bar = nav.getBoundingClientRect(),
      selected = bounds('nav [aria-current=true]');
    if (!inside(bar) || overlaps(bar) || !inside(selected, bar.left, bar.right))
      throw Error('Filmstrip or selection out of bounds');
    return [
      bar.bottom,
      bar.height,
      ...Array.from(nav.children, (slot) => {
        const r = slot.getBoundingClientRect();
        return [r.width, r.height];
      }),
    ];
  }, strip);
}

export async function resizePrompt(field: Locator) {
  const page = field.page();
  const grip = page.getByRole('button', { name: 'Resize field' });
  const height = async () => (await field.boundingBox())?.height ?? 0;

  await grip.scrollIntoViewIfNeeded();
  const before = await height();
  const scroll = () =>
    field.evaluate((el) => {
      const offsets = [];
      for (let ancestor = el.parentElement; ancestor; ancestor = ancestor.parentElement)
        offsets.push(ancestor.scrollTop);
      return offsets;
    });
  const offsets = await scroll();
  const box = await grip.boundingBox();
  if (!box) throw new Error('The grip is not on screen');
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  const { x, y } = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  if (isPhone(page)) {
    // One finger, as the touch screen sends it.
    const touch = await page.context().newCDPSession(page);
    await gesture(touch, [{ from: { x, y }, to: { x, y: y + 80 } }]);
    await touch.detach();
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 80, { steps: 4 });
    await page.mouse.up();
  }
  await expect.poll(height).toBeCloseTo(before + 80, 0);
  expect(await scroll()).toEqual(offsets);
  await grip.press('ArrowUp');
  await expect.poll(height).toBeCloseTo(before + 56, 0);
}

export async function expectLibrarySelectionLayout(
  page: Page,
  tiles: Locator,
  viewportWidth: number,
) {
  const bounds = await page.getByRole('region', { name: 'Library media' }).boundingBox();
  const header = await page.locator('header:has(+ [aria-label="Library media"])').boundingBox();
  if (!bounds || !header) throw Error('Missing Library layout');
  expect(bounds.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
  if (viewportWidth < 640) {
    const footer = await page
      .getByRole('button', { name: 'Favorite', exact: true })
      .locator('..')
      .boundingBox();
    if (!footer) throw Error('Missing action bar');
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(footer.y + 1);
  }
  if (viewportWidth < 1440)
    for (const rect of await tiles.evaluateAll((nodes) =>
      nodes.map((n) => {
        const r = n.getBoundingClientRect();
        return { w: r.width, h: r.height };
      }),
    )) {
      expect(rect.w).toBeGreaterThanOrEqual(43.5);
      expect(rect.h).toBeGreaterThanOrEqual(43.5);
    }
}

export async function exerciseScroll(
  page: Page,
  cdp: CDPSession,
  point: { x: number; y: number },
  name: string,
  speed: number,
  device: string,
) {
  if (name === 'fling')
    return page
      .getByRole('region', { name: 'Library media' })
      .evaluate(async (scroller, targetSpeed) => {
        const speeds: number[] = [];
        scroller.scrollTop = 0;
        for (const target of [4500, 0]) {
          const origin = scroller.scrollTop;
          const start = performance.now();
          while (scroller.scrollTop !== target) {
            await new Promise(requestAnimationFrame);
            const distance = Math.min(
              Math.abs(target - origin),
              ((performance.now() - start) * targetSpeed) / 1000,
            );
            scroller.scrollTop = origin + Math.sign(target - origin) * distance;
            if (performance.now() - start > 5000) throw Error('Scroll stalled');
          }
          speeds.push((Math.abs(scroller.scrollTop - origin) * 1000) / (performance.now() - start));
        }
        return speeds;
      }, speed);
  for (const sign of [-1, 1]) {
    if (device === 'phone') {
      for (let stroke = 0; stroke < 15; stroke++) {
        const start = { x: point.x, y: point.y - sign * 150 };
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        const steps = Math.ceil(300 / (speed / 60));
        for (let step = 1; step <= steps; step++) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: point.x, y: start.y + (sign * 300 * step) / steps }],
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }
    } else if (name === 'wheel') {
      for (let step = 0; step < 38; step++) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          ...point,
          deltaX: 0,
          deltaY: -sign * 120,
        });
        await new Promise((resolve) => setTimeout(resolve, 120000 / speed));
      }
    } else
      await cdp.send('Input.synthesizeScrollGesture', {
        ...point,
        yDistance: sign * 4500,
        speed,
        gestureSourceType: 'mouse',
        preventFling: true,
      });
  }
  return [];
}
