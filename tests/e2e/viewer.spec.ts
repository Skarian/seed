import type { Locator, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Submission } from '../../shared/contracts/jobs.js';
import type { Backend } from './support/backend.js';
import { expect, test } from './support/seed.js';
import { clickInSidebar, openPreview } from './support/ui.js';

const shapes = [
  [320, 180],
  [180, 320],
  [96, 384],
] as const;

async function fixtures(seed: Backend) {
  const ids = await seed.saveImages(6);
  const ffmpeg: unknown = createRequire(import.meta.url)('ffmpeg-static');
  if (typeof ffmpeg !== 'string') throw Error('Missing fixture encoder');
  const db = new Database(path.join(seed.paths.data, 'studio.sqlite'));
  try {
    for (const [i, id] of ids.entries()) {
      const [width, height] = shapes[i % shapes.length] ?? shapes[0];
      const video = i >= shapes.length;
      const file = 'media/originals/' + id + (video ? '.mp4' : '.png');
      const target = path.join(seed.paths.data, file);
      const source = [
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=s=${width}x${height}:d=1`,
      ];
      const codec = video ? ['-c:v', 'libx264'] : ['-frames:v', '1'];
      execFileSync(ffmpeg, [...source, ...codec, target], { windowsHide: true });
      db.prepare('UPDATE assets SET kind=?, relative_path=?, metadata_json=? WHERE id=?').run(
        video ? 'video' : 'image',
        file,
        JSON.stringify({ width, height, mime_type: video ? 'video/mp4' : 'image/png' }),
        id,
      );
    }
  } finally {
    db.close();
  }
  return ids;
}

// The strip may scroll internally. Its selected slot and the viewer chrome must fit on screen.
async function geometry(dialog: Locator, strip: boolean) {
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

type Layout = Awaited<ReturnType<typeof geometry>>;

async function panels(dialog: Locator, baseline: Layout, shape?: readonly [number, number]) {
  const toggle = dialog.getByRole('button', { name: 'Details', exact: true });
  const stage = dialog.getByRole('group', { name: 'Media stage' });
  for (const open of [false, true]) {
    if (open) await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', String(open));
    if (open)
      await expect(dialog.getByRole('complementary', { name: 'File details' })).toBeInViewport();
    expect(await geometry(dialog, !!baseline)).toEqual(baseline);
    if (!shape) continue;
    const media = stage.locator('img,video');
    await expect
      .poll(() =>
        media.evaluate((e) =>
          e instanceof HTMLVideoElement
            ? [e.videoWidth, e.videoHeight]
            : e instanceof HTMLImageElement
              ? [e.naturalWidth, e.naturalHeight]
              : [],
        ),
      )
      .toEqual(shape);
    if (await stage.locator('img').count()) {
      if (await stage.getByRole('button', { name: 'Dismiss details and view media' }).isVisible())
        continue;
      await media.locator('..').dblclick();
      const reset = stage.getByRole('button', { name: 'Reset zoom' });
      await expect(reset).toBeInViewport();
      expect(await geometry(dialog, !!baseline)).toEqual(baseline);
      await reset.click();
    }
  }
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
}

// Hold a real response until the assertions on the intervening layout have finished.
async function hold(page: Page, url: string, fail = false) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    url,
    async (route) => {
      await gate;
      if (fail) await route.fulfill({ status: 503, body: 'Unavailable' });
      else await route.continue();
    },
    { times: 1 },
  );
  return release;
}

async function retryLoad(page: Page, dialog: Locator, url: string, baseline: Layout) {
  const retry = dialog.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeVisible();
  await panels(dialog, baseline);
  const release = await hold(page, url);
  const request = page.waitForRequest(url);
  await retry.click();
  await request;
  await panels(dialog, baseline);
  release();
}

for (const [width, height] of [
  [390, 844],
  [820, 900],
  [1440, 900],
  [844, 390],
  [1440, 800],
] as const) {
  test(`viewer geometry at ${width}x${height} ${width === 390 || width === 844 ? '@phone' : '@desktop'}`, async ({
    page,
    seed,
  }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width, height });
    const ids = await fixtures(seed);
    const {
      jobs: [job],
    } = await seed.api<Submission>('POST', '/api/v1/jobs', {
      workflow: 'text-to-image',
      prompt: 'Viewer shapes',
      mode: 'sfw',
      seed: '42',
      count: 1,
      output: { aspect: '16:9', size: 'image-768' },
    });
    if (!job) throw Error('Missing fixture job');
    const items = [...ids, 'running', 'failed'].map((id, i) => ({
      ...job,
      id: 'slot-' + i,
      submission_index: i,
      state: i < ids.length ? 'completed' : id,
      outputs: i < ids.length ? [id] : [],
    }));
    let visibleItems = items;
    await page.route('**/api/v1/jobs?mode=sfw', (r) =>
      r.fulfill({ json: { items: visibleItems, next_cursor: null } }),
    );
    const dialog = page.locator('.media-preview').last();
    const stage = dialog.getByRole('group', { name: 'Media stage' });
    for (const strip of [true, false]) {
      visibleItems = strip ? items : items.slice(0, 1);
      await page.reload();
      const asset = '**/assets/' + ids[1],
        content = asset + '/content';
      const release = await hold(page, asset, true);
      await page.route(content, (r) => r.abort(), { times: 1 });
      await clickInSidebar(page, /^Activity/);
      await page.getByRole('button', { name: 'Open details', exact: true }).first().click();
      await stage.locator('img').evaluate((e: HTMLImageElement) => e.decode());
      const baseline = await geometry(dialog, strip);
      for (const [i, item] of items.entries()) {
        if (strip) {
          if (i) await page.keyboard.press('ArrowRight');
          await expect(dialog.locator('nav [aria-current=true]')).toHaveAccessibleName(
            'View output ' + (i + 1),
          );
        } else if (i) {
          visibleItems = [item];
          await page.waitForResponse('**/api/v1/jobs?mode=sfw');
        }
        if (i === 1) {
          await expect(stage.getByRole('status', { name: /Loading preview/ })).toBeVisible();
          await panels(dialog, baseline);
          release();
          await retryLoad(page, dialog, asset, baseline);
          await retryLoad(page, dialog, content, baseline);
        }
        if (i < ids.length) {
          await panels(dialog, baseline, shapes[i % shapes.length]);
        } else {
          await expect(stage.getByRole('alert')).toContainText(
            item.state === 'failed' ? 'Failed' : 'Generating',
          );
          await panels(dialog, baseline);
        }
      }
    }
    await page.goto('/library');
    for (const [i, shape] of shapes.entries()) {
      await openPreview(page, 'Saved ' + (shapes.length + i + 1));
      await panels(dialog, null, shape);
      await dialog.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Pick frame' }).click();
      await dialog.getByRole('button', { name: 'Save frame' }).click();
      await dialog.getByRole('button', { name: 'View frame' }).click();
      await expect(dialog).toHaveAccessibleName('Picked frame');
      await expect(dialog.getByRole('button', { name: /^(Previous|Next) file$/ })).toHaveCount(0);
      await panels(dialog, null, shape);
      await dialog.getByRole('button', { name: 'Close preview' }).click();
      await expect(dialog).toHaveAccessibleName('Saved media');
      await dialog.getByRole('button', { name: 'Close preview' }).click();
      await expect(dialog).toHaveCount(0);
    }
  });
}
