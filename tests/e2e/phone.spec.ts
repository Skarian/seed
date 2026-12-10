import type { CDPSession, Page } from '@playwright/test';
import { test, expect } from './support/seed.js';
import {
  clickInSidebar,
  closeSidebar,
  openPreview,
  openWorkers,
  sidebar,
  tab,
} from './support/ui.js';

// Phone-only journeys: the layout rules and the media preview's touch gestures.

/** No sideways scrolling, and every control is at least 44 × 44 CSS px. Elements behind an open
 *  dialog are aria-hidden and skipped. Links inside running text are exempt, as in WCAG 2.5.8. */
async function expectPhoneLayout(page: Page, where: string) {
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
  await preview.getByRole('button', { name: 'Edit note' }).click();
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

type Point = { x: number; y: number };
/** One finger dragged across the screen, or two fingers moved apart, as the touch screen sends
 *  them. Each finger moves from its start to its end point in a few steps. */
async function gesture(touch: CDPSession, fingers: Array<{ from: Point; to: Point }>) {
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
  await preview.getByRole('button', { name: 'Edit note' }).click();
  await note.fill('Use this one for the cover');
  await preview.getByRole('button', { name: 'Save note' }).click();
  await expect(note).toBeHidden();
  await swipe(150);
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await swipe(150); // Nothing before the first file.
  await expect(preview.getByText('1 of 3')).toBeVisible();
  await swipe(-150);
  await preview.getByRole('button', { name: 'Edit note' }).click();
  await expect(note).toHaveValue('Use this one for the cover');
  await preview.getByRole('button', { name: 'Edit note' }).click();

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
