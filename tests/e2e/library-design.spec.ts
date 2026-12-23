import { openPreview } from './support/ui.js';
import { copyFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { test, expect } from './support/seed.js';
import { fixtureMedia, encodeFixture } from './support/fixture-media.js';

test('mixed tiles use stills and stored duration, and retry a failed preview', async ({
  page,
  seed,
}) => {
  await seed.create('text-to-image');
  await seed.create('text-to-video');
  const audio = 'media/originals/tone.wav';
  await encodeFixture(['-f', 'lavfi', '-i', 'sine=duration=3', path.join(seed.paths.data, audio)]);
  const db = new Database(path.join(seed.paths.data, 'studio.sqlite'));
  db.prepare("INSERT INTO assets VALUES ('tone','audio','Tone',?,?,?)").run(
    audio,
    JSON.stringify({ duration: 3, mime_type: 'audio/wav' }),
    new Date().toISOString(),
  );
  const rows = db
    .prepare<[], { id: string; kind: string }>("SELECT id,kind FROM assets WHERE kind!='audio'")
    .all();
  db.close();
  expect(rows).toHaveLength(2);
  for (const { id, kind } of rows) {
    const file = path.join(seed.paths.cache, 'previews', id + '-384.webp');
    await expect.poll(() => existsSync(file)).toBe(true);
    if (kind === 'video') {
      unlinkSync(file);
      const response = await page.request.get('/api/v1/assets/' + id + '/preview?size=384');
      expect(response.headers()['content-type']).toBe('image/webp');
      expect(existsSync(file)).toBe(true);
    }
  }
  let loads = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/content')) loads++;
  });
  let attempts = 0;
  await page.route('**/assets/*/preview', (route) =>
    ++attempts === 1 ? route.abort() : route.continue(),
  );
  await page.goto('/library');
  await expect(page.locator('main img[data-decoded="true"]')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Tone', exact: true })).toHaveText('0:03');
  await expect(page.locator('main video, main audio')).toHaveCount(0);
  expect(loads).toBe(0);
  expect(attempts).toBe(3);
  const dialog = await openPreview(page, 'Generated video');
  await expect(dialog.locator('video').first()).toBeVisible();
  await expect.poll(() => loads).toBeGreaterThan(0);
});

for (const [device, width, height] of [
  ['phone', 390, 844],
  ['ipad-portrait', 820, 1180],
  ['ipad-landscape', 1180, 820],
  ['desktop', 1440, 900],
] as const) {
  test.describe(device, () => {
    test.use({
      deviceScaleFactor: 2,
      colorScheme: 'dark',
      viewport: { width, height },
      hasTouch: device !== 'desktop',
    });
    test('library design captures @desktop', async ({ page, seed }) => {
      test.skip(!process.env.LIBRARY_CAPTURES, 'Opt-in visual inventory');
      test.setTimeout(120000);
      const dir = path.resolve('.local/library-design/screenshots', device);
      mkdirSync(dir, { recursive: true });
      const shot = async (name: string) => {
        await page.mouse.move(0, 0);
        await page.locator('img').evaluateAll(async (images) => {
          await Promise.all(
            images
              .filter((img) => img.getBoundingClientRect().top < innerHeight)
              .filter((img) => img instanceof HTMLImageElement)
              .map((img) => img.decode()),
          );
        });
        await page.screenshot({ path: path.join(dir, name + '.png'), animations: 'disabled' });
      };
      const ids = await seed.saveImages(35);
      const db = new Database(path.join(seed.paths.data, 'studio.sqlite'));
      const video = (await fixtureMedia()).video;
      const names = [
        'Harbor lights',
        'After the ferry',
        'Signal tower',
        'Breakwater',
        'North channel',
        'Night crossing',
        'Edit source',
      ];
      const palettes = [
        ['#e4bd8c', '#486566'],
        ['#c7c8b4', '#304749'],
        ['#859ba2', '#343e4b'],
        ['#e4aaa1', '#765548'],
      ];
      try {
        for (const [i, id] of ids.entries()) {
          const batch = 6 - Math.floor(i / 5),
            take = i % 5;
          const [w, h] =
            batch === 6
              ? take % 2
                ? [320, 1280]
                : [1280, 320]
              : batch % 2
                ? [768, 1344]
                : [1344, 768];
          const [sky, land] = palettes[batch % 4] ?? ['#c7c8b4', '#304749'];
          const clip = batch === 4;
          const file = 'media/originals/' + id + (clip ? '.mp4' : '.png');
          const target = path.join(seed.paths.data, file);
          if (clip) copyFileSync(video, target);
          else
            await sharp(
              Buffer.from(
                `<svg width="${w}" height="${h}" viewBox="0 0 400 225" preserveAspectRatio="xMidYMid slice"><rect width="400" height="225" fill="${sky}"/><circle cx="${100 + take * 40}" cy="76" r="20" fill="#f6e4be"/><path d="M0 145L85 86 140 120 260 65 400 152V225H0" fill="${land}"/><path d="M0 153Q120 136 240 155T400 142V225H0" fill="#243f49"/><path d="M145 160h82l-10 6h-65z" fill="#dfceb3"/></svg>`,
              ),
            )
              .png()
              .toFile(target);
          db.prepare(
            'UPDATE assets SET kind=?, name=?, relative_path=?, metadata_json=?,created_at=? WHERE id=?',
          ).run(
            clip ? 'video' : 'image',
            names[batch] + ' · ' + (take + 1),
            file,
            JSON.stringify({
              width: w,
              height: h,
              duration: clip ? 2 : undefined,
              mime_type: clip ? 'video/mp4' : 'image/png',
            }),
            new Date(
              Date.now() - (34 - i) * 60_000 - Math.floor((34 - i) / 12) * 86400_000,
            ).toISOString(),
            id,
          );
        }
      } finally {
        db.close();
      }
      const collections = [];
      for (const name of ['Coast unit', 'Vertical selects', 'Uncut'])
        collections.push(
          await seed.api<{ id: string }>('POST', '/api/v1/collections', { name, mode: 'sfw' }),
        );
      for (const [i, id] of ids.entries()) {
        for (const c of collections.slice(0, i < 25 ? 1 : 2))
          await seed.api('PUT', '/api/v1/assets/' + id + '/collections/' + c.id, {
            included: true,
          });
        if (i % 4 === 0)
          await seed.api('PUT', '/api/v1/assets/' + id + '/favorite', { favorite: true });
      }
      await page.goto('/library');
      const first = page.getByRole('button', { name: 'Harbor lights · 5', exact: true });
      await expect(first).toBeVisible();
      await page
        .locator('img')
        .first()
        .evaluate((img: HTMLImageElement) => img.decode());
      await shot('browse');
      const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
      if (await toggle.isVisible()) {
        await toggle.click();
        await shot('drawer');
      }
      await page.getByRole('button', { name: /^Coast unit/ }).click();
      await shot('collection');
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      for (const tile of (
        await page
          .locator('main button')
          .filter({ has: page.locator('img,video') })
          .all()
      ).slice(0, 7))
        await tile.click();
      await page.evaluate(() =>
        document.querySelector('[aria-label="Library media"]')?.scrollTo(0, 0),
      );
      await expect(page.getByText('7 selected')).toBeVisible();
      await shot('select');
      await page.getByRole('button', { name: /^Add to( collection)?$/ }).click();
      await expect(page.getByRole('textbox', { name: 'Find a collection' })).toBeVisible();
      await shot('add');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByRole('alertdialog')).toBeVisible();
      await shot('delete');
    });
  });
}
