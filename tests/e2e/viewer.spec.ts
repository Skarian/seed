import type { Locator, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import Database from 'better-sqlite3';
import { resolveDimensions } from '../../shared/resolution.js';
import type { Submission } from '../../shared/contracts/jobs.js';
import type { Backend } from './support/backend.js';
import { expect, test } from './support/seed.js';
import {
  expectLibrarySelectionLayout,
  clickInSidebar,
  gesture,
  openPreview,
  viewerGeometry as geometry,
} from './support/ui.js';

const orientations = ['16:9', '9:16'] as const;
const images = [
  ...orientations.map((aspect) => resolveDimensions('text-to-image', '2mp', aspect)),
  resolveDimensions('image-to-image', '2mp', 'source', { width: 320, height: 1280 }),
];
const videos = orientations.map((aspect) => resolveDimensions('text-to-video', '480p', aspect));
const shapes = [...images, ...videos];

async function fixtures(seed: Backend) {
  const files = await seed.saveImages(shapes.length + 1);
  const ids = files.slice(0, -1);
  const source = files.at(-1);
  if (!source) throw Error('Missing edit source');
  const ffmpeg: unknown = createRequire(import.meta.url)('ffmpeg-static');
  if (typeof ffmpeg !== 'string') throw Error('Missing fixture encoder');
  const db = new Database(path.join(seed.paths.data, 'studio.sqlite'));
  try {
    for (const [i, id] of files.entries()) {
      const shape = id === source ? images[2] : shapes[i];
      if (!shape) throw Error('Missing fixture dimensions');
      const { width, height } = shape;
      const video = id !== source && i >= images.length;
      const file = 'media/originals/' + id + (video ? '.mp4' : '.png');
      const target = path.join(seed.paths.data, file);
      const inputArgs = [
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=s=${width}x${height}:d=1`,
      ];
      const codec = video ? ['-c:v', 'libx264'] : ['-frames:v', '1'];
      execFileSync(ffmpeg, [...inputArgs, ...codec, target], { windowsHide: true });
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
  return { ids, source };
}

type Layout = Awaited<ReturnType<typeof geometry>>;

async function exerciseZoom(dialog: Locator, baseline: Layout, image: Locator) {
  const page = dialog.page();
  const surface = image.locator('..');
  const box = await surface.boundingBox();
  if (!box) throw Error('Missing image surface');
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  const reset = dialog.getByRole('button', { name: 'Reset zoom' });
  await expect(reset).toBeHidden();
  const phone = await page.evaluate(() => navigator.maxTouchPoints > 0);
  if (phone) {
    const touch = await page.context().newCDPSession(page);
    await gesture(
      touch,
      [-1, 1].map((sign) => ({
        from: { x: x + sign * 15, y },
        to: { x: x + sign * 45, y },
      })),
    );
    await gesture(touch, [{ from: { x, y }, to: { x: x + 80, y } }]);
    await touch.detach();
    expect(await page.evaluate(() => visualViewport?.scale)).toBe(1);
  } else {
    await surface.click();
    await expect(reset).toHaveText(/200%/);
    await page.mouse.down();
    await page.mouse.move(x + 32, y);
    await page.mouse.move(x + 1, y);
    await page.mouse.up();
    await expect(reset).toHaveText(/200%/);
    await page.mouse.wheel(0, -200);
    await expect(reset).toHaveText(/600%/);
    for (const direction of [-1, 1]) {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + direction * box.width * 6, y + direction * box.height * 6);
      await page.mouse.up();
      const actual = await image.evaluate((img: HTMLImageElement) => {
        const fit = Math.min(
          img.clientWidth / img.naturalWidth,
          img.clientHeight / img.naturalHeight,
        );
        const transform = new DOMMatrix(getComputedStyle(img).transform);
        return [
          [transform.e, Math.max(0, (img.naturalWidth * fit * 6 - img.clientWidth) / 2)],
          [transform.f, Math.max(0, (img.naturalHeight * fit * 6 - img.clientHeight) / 2)],
        ] as const;
      });
      for (const [offset, limit] of actual) expect(offset).toBeCloseTo(direction * limit, 1);
      expect(await geometry(dialog, !!baseline)).toEqual(baseline);
    }
  }
  await expect(reset).toBeInViewport();
  expect(await geometry(dialog, !!baseline)).toEqual(baseline);
  if (phone) await reset.click();
  else await surface.click();
  await expect(reset).toBeHidden();
  expect(await geometry(dialog, !!baseline)).toEqual(baseline);
}

async function panels(
  dialog: Locator,
  baseline: Layout,
  shape?: { width: number; height: number },
) {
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
      .toEqual([shape.width, shape.height]);
    if (await stage.locator('img').count()) {
      if (await stage.getByRole('button', { name: 'Dismiss details and view media' }).isVisible())
        continue;
      await exerciseZoom(dialog, baseline, media);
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
    const { ids, source } = await fixtures(seed);
    const saved = await Promise.all(
      ids.map(async (id, i) => {
        const video = i >= images.length,
          edit = i === 2;
        const workflow = video ? 'text-to-video' : edit ? 'image-to-image' : 'text-to-image';
        const aspect = edit ? 'source' : orientations[video ? i - images.length : i];
        const {
          jobs: [job],
        } = await seed.api<Submission>('POST', '/api/v1/jobs', {
          workflow,
          prompt: 'Viewer shapes',
          mode: 'sfw',
          seed: '42',
          count: 1,
          output: {
            aspect,
            size: video ? '480p' : '2mp',
            ...(video ? { duration_seconds: 5 } : {}),
          },
          ...(video ? { steps: 20, detail: 'standard', audio: { output: 'silent' } } : {}),
          ...(edit
            ? { references: [{ id: 'input1', asset_id: source, kind: 'image', role: 'source' }] }
            : {}),
        });
        if (!job) throw Error('Missing fixture job');
        expect(job.output_dimensions).toEqual(shapes[i]);
        return { ...job, state: 'completed', outputs: [id] };
      }),
    );
    const first = saved[0];
    if (!first) throw Error('Missing fixture batch');
    const items = [
      ...saved,
      ...['running', 'failed'].map((state) => ({ ...first, id: state, state, outputs: [] })),
    ].map((job, i) => ({ ...job, submission_id: first.submission_id, submission_index: i }));
    const pending = items.map((job, i) =>
      i > 0 && i < shapes.length
        ? {
            ...job,
            state: 'running',
            output_dimensions: undefined,
            outputs: [],
            progress: { phase: 'generating' as const, percent: 100, since: job.created_at },
          }
        : job,
    );
    let visibleItems = items;
    await page.route('**/api/v1/jobs?mode=sfw', (r) =>
      r.fulfill({ json: { items: visibleItems, next_cursor: null } }),
    );
    const dialog = page.locator('.media-preview').last();
    const stage = dialog.getByRole('group', { name: 'Media stage' });
    for (const strip of [true, false]) {
      visibleItems = strip ? pending : items.slice(0, 1);
      await page.reload();
      const asset = '**/assets/' + ids[1],
        content = asset + '/content';
      const release = await hold(page, asset, true);
      await page.route(content, (r) => r.abort(), { times: 1 });
      await clickInSidebar(page, /^Activity/);
      await page.getByRole('button', { name: 'Open details', exact: true }).first().click();
      await stage.locator('img').evaluate((e: HTMLImageElement) => e.decode());
      await expect(dialog.getByRole('button', { name: 'Close preview' })).toBeFocused();
      const baseline = await geometry(dialog, strip);
      if (strip) {
        const slots = dialog.locator('nav button > span:first-child');
        for (const [i, shape] of shapes.entries()) {
          const box = await slots.nth(i).boundingBox();
          if (!box) throw Error('Missing filmstrip slot');
          expect(box.width / box.height).toBeCloseTo(shape.width / shape.height, 1);
        }
        visibleItems = items;
        await expect(slots.nth(1).locator('img')).toBeVisible();
        expect(await geometry(dialog, strip)).toEqual(baseline);
      }
      if (width < 640) {
        const info = dialog.getByRole('button', { name: 'Details', exact: true });
        await info.click();
        const handle = dialog.getByRole('button', { name: 'Dismiss details', exact: true });
        const box = await handle.boundingBox();
        if (!box) throw Error('Missing phone sheet handle');
        const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const touch = await page.context().newCDPSession(page);
        await gesture(touch, [{ from, to: { x: from.x, y: from.y + 80 } }]);
        await touch.detach();
        await expect(handle).toBeHidden();
        await expect(info).toHaveAttribute('aria-expanded', 'false');
        expect(await geometry(dialog, strip)).toEqual(baseline);
      }
      for (const [i, item] of items.entries()) {
        if (strip) {
          if (i) {
            await dialog.locator('nav [aria-current=true]').click();
            await page.keyboard.press('ArrowRight');
            await expect(dialog.locator('nav [aria-current=true]')).toBeFocused();
          }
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
          await panels(dialog, baseline, shapes[i]);
          if (strip && i < images.length) {
            await stage.locator('img').locator('..').click();
            await expect(stage.getByRole('button', { name: 'Reset zoom' })).toBeVisible();
          }
        } else {
          await expect(stage.getByRole('alert')).toContainText(
            item.state === 'failed' ? 'Failed' : 'Running',
          );
          await panels(dialog, baseline);
        }
      }
    }
    await page.goto('/library');
    for (const [i, shape] of videos.entries()) {
      await openPreview(page, 'Saved ' + (images.length + i + 1));
      await panels(dialog, null, shape);
      await dialog.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Pick frame' }).click();
      await dialog.getByRole('button', { name: 'Save frame' }).click();
      await dialog.getByRole('button', { name: 'View frame' }).click();
      await expect(dialog).toHaveAccessibleName('Picked frame');
      await expect(dialog.getByRole('button', { name: /^(Previous|Next) file$/ })).toHaveCount(0);
      await panels(dialog, null, shape);
      await stage.click({ position: { x: 2, y: 2 } });
      await expect(dialog).toHaveAccessibleName('Saved media');
      await dialog.getByRole('button', { name: 'Close preview' }).click();
      await expect(dialog).toHaveCount(0);
    }
  });
}

for (const viewportWidth of [390, 820, 1440])
  test.describe(`Library at ${viewportWidth}`, () => {
    test.use({ hasTouch: viewportWidth < 1440 });
    test(`Library reserves aspect-correct tiles at ${viewportWidth} @desktop for film images, videos and edit sources`, async ({
      page,
      seed,
    }) => {
      await page.setViewportSize({ width: viewportWidth, height: 900 });
      const { ids, source } = await fixtures(seed);
      const releases = await Promise.all(
        [...ids, source].map((id, i) =>
          hold(
            page,
            '**/assets/' + id + (i >= images.length && i < shapes.length ? '/content' : '/preview'),
          ),
        ),
      );
      await page.goto('/library', { waitUntil: 'domcontentloaded' });
      const tiles = page.getByRole('button', { name: /^Saved \d+$/ });
      await expect(tiles).toHaveCount(shapes.length + 1);
      const measure = () =>
        tiles.evaluateAll((buttons) =>
          buttons.map((button) => {
            const media = button.querySelector('img,video');
            if (!media) throw Error('Missing tile media');
            const { x, y, width, height } = media.getBoundingClientRect();
            return { x, y, width, height, name: button.getAttribute('aria-label') };
          }),
        );
      await expect(tiles.getByRole('status')).toHaveCount(shapes.length + 1);
      const before = await measure();
      for (const tile of before) {
        const shape = shapes[Number(tile.name?.split(' ').at(-1)) - 1] ?? images[2];
        if (!shape) throw Error('Missing fixture shape');
        expect(Math.abs(tile.width - (tile.height * shape.width) / shape.height)).toBeLessThan(1);
      }
      const groups = await tiles.first().evaluate((button) => {
        const grid = button.closest('[data-library-count]');
        if (!grid) throw Error('Missing grid');
        return Array.from(grid.children, (row) => {
          const strip = row.lastElementChild;
          if (!strip) throw Error('Missing row');
          const children = Array.from(strip.children);
          return {
            width: strip.clientWidth,
            span:
              (children.at(-1)?.getBoundingClientRect().right ?? 0) -
              (children[0]?.getBoundingClientRect().left ?? 0),
          };
        });
      });
      for (const row of groups.slice(0, -1)) expect(Math.abs(row.width - row.span)).toBeLessThan(1);
      releases.forEach((release) => release());
      await expect(tiles.getByRole('status')).toHaveCount(0);
      await expect(tiles).toHaveCount(shapes.length + 1);
      expect(await measure()).toEqual(before);
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      await tiles.first().click();
      await expect(page.getByText('1 selected')).toBeVisible();
      await expectLibrarySelectionLayout(page, tiles, viewportWidth);
    });
  });
