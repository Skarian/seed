import { library } from '../library.ts';
import { readStudy } from '../study.ts';
import { chromium, webkit } from '@playwright/test';
import { createServer } from 'vite';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({
  root,
  configFile: false,
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
const errors: string[] = [];
try {
  await server.listen();
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, hasTouch: true });
  const action = (id: string) => page.locator('[data-action="' + id + '"]').first();
  const select = (key: string) => page.locator('[data-joint="' + key + '"]');
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text().slice(0, 200));
  });
  page.setDefaultTimeout(12000);
  assert.ok(server.resolvedUrls);
  await page.goto(server.resolvedUrls.local[0]);
  const ready = () => page.locator('#loading').waitFor({ state: 'hidden', timeout: 30000 });
  await ready();
  assert.equal(
    await page
      .locator('#cards img')
      .evaluateAll(
        (imgs) => imgs.filter((i) => i instanceof HTMLImageElement && i.naturalWidth > 0).length,
      ),
    library.length,
  );
  await page.locator('[data-filter="Low"]').click();
  assert.equal(await page.locator('#cards button:visible').count(), 4);
  await page.locator('[data-pose="3"]').click();
  await page.locator('[data-filter="All"]').click();
  await page.locator('[data-pose="8"]').click();
  const marker = select('wrist.L');
  const center = () =>
    marker.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    });
  const box = await center();
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x - 20, box.y - 70, { steps: 6 });
  await page.mouse.up();
  assert.ok((await center()).y < box.y - 30);
  await action('undo').click();
  assert.ok(Math.abs((await center()).y - box.y) < 1);
  await action('redo').click();
  await action('pin').click();
  assert.equal(await marker.getAttribute('class'), 'marker pinned');
  await page.locator('[data-hand="Fist"]').click();
  await action('feet').click();
  await action('mirror').click();
  assert.ok(await select('wrist.R').evaluate((el) => el.classList.contains('pinned')));
  await action('add').click();
  await page.locator('#cast button:enabled').first().click();
  await page.locator('#title').fill('Test figure');
  await action('Stage').click();
  await page.locator('[data-color="Cobalt"]').click();
  await page.locator('[data-set="Arcade"]').click();
  await page.selectOption('#format', '4:5');
  await action('zoomIn').click();
  async function output(pass: string) {
    await action('export').click();
    await page.selectOption('#pass', pass);
    if (pass !== 'scene') await page.selectOption('#size', '1024');
    const pending = page.waitForEvent('download');
    await action('download').click();
    return readFile(await (await pending).path());
  }
  const snapshot = await output('scene');
  const data = readStudy(snapshot.toString());
  assert.equal(data.state.color, 'Cobalt');
  assert.ok(data.state.partner);
  await page.reload();
  await ready();
  const before = readStudy((await output('scene')).toString());
  assert.equal(before.title, 'Test figure');
  assert.ok(before.camera.position.every((v, i) => Math.abs(v - data.camera.position[i]) < 1e-5));
  for (const pass of ['studio', 'flat', 'cutout', 'depth']) {
    const png = await output(pass);
    assert.equal(png.toString('ascii', 1, 4), 'PNG');
    assert.equal(png.readUInt32BE(16), 819);
    assert.equal(png.readUInt32BE(20), 1024);
    const result = await page.evaluate(
      async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        if (!ctx) throw Error('Missing 2D context');
        ctx.drawImage(img, 0, 0);
        const pixels = ctx.getImageData(0, 0, c.width, c.height).data;
        const values = new Set();
        for (let i = 0; i < pixels.length; i += 64) values.add(pixels[i]);
        return { alpha: pixels[3], colors: values.size };
      },
      'data:image/png;base64,' + png.toString('base64'),
    );
    assert.equal(result.alpha, pass === 'cutout' ? 0 : 255);
    assert.ok(result.colors > 1);
  }
  await page.setInputFiles('#open', {
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{}'),
  });
  await page.getByText('Unable to open this study.').waitFor();
  await page.selectOption('#format', 'Free');
  await action('remove').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await action('Body').tap();
  // Play the figure live, change its build while it moves, then keep the pose.
  const live = (id: string) => page.locator('[data-live="' + id + '"]');
  const originalPose = readStudy((await output('scene')).toString()).state.pose;
  await action('live').tap();
  await page.locator('#stage[data-live]').waitFor({ timeout: 60000 });
  await page.locator('[data-motion="squat"]').tap();
  await live('throw').tap();
  await page.locator('[data-field="dial:0"]').fill('0.5');
  await page.waitForTimeout(2500);
  await live('pause').tap();
  assert.equal((await output('studio')).toString('ascii', 1, 4), 'PNG');
  await live('stop').tap();
  await action('live').waitFor();
  await action('live').tap();
  await page.locator('#stage[data-live]').waitFor({ timeout: 60000 });
  await page.locator('[data-motion="squat"]').tap();
  await page.waitForTimeout(2500);
  await live('keep').tap();
  await action('live').waitFor();
  const kept = readStudy((await output('scene')).toString()).state.pose;
  assert.notDeepEqual(kept.rotations, originalPose.rotations);
  await action('undo').tap();
  for (const [label, min, max] of [
    ['Tall', 8.2, 8.7],
    ['Athletic', 7.2, 7.7],
    ['Compact', 6.1, 6.5],
  ] as const) {
    await page.selectOption('#build', { label: 'Anime - ' + label });
    const heads = Number(await page.textContent('#head-count'));
    assert.ok(heads >= min && heads <= max, label + ' head count ' + heads);
  }
  await page.selectOption('#build', { label: 'Female - Middle' });
  const tape = page.locator('#tape');
  const previousTape = await tape.textContent();
  assert.match(previousTape ?? '', /95.8.*106.[34].*32.2/);
  await page.getByText('Fit by measurement', { exact: true }).tap();
  for (const [name, value] of Object.entries({ waist: 88, hip: 104, arm: 31 }))
    await page.locator('#measurements input[name=' + name + ']').fill(String(value));
  await page.getByRole('button', { name: 'Fit measurements' }).tap();
  await page.getByText('Measurements fitted', { exact: true }).waitFor();
  assert.notEqual(await tape.textContent(), previousTape);
  await action('undo').tap();
  assert.equal(await tape.textContent(), previousTape);
  await page.locator('summary').filter({ hasText: 'Face' }).tap();
  await page.getByLabel('Face profile').selectOption({ label: 'Angular' });
  await page.selectOption('#build', '9');
  assert.equal(
    await page.getByLabel('Face profile').locator('option:checked').textContent(),
    'Angular',
  );
  await page.getByLabel('Face profile').selectOption({ label: 'Reset region' });
  assert.equal(await page.inputValue('#build'), '9');
  const profile = page.getByLabel('Bust profile');
  await profile.selectOption({ label: 'Enhanced round' });
  assert.equal(await page.getByLabel('Projection', { exact: true }).inputValue(), '0.77');
  assert.equal(await profile.locator('option:checked').textContent(), 'Enhanced round');
  await page.getByRole('button', { name: 'Inspect Bust' }).tap();
  await page.locator('[data-view="2"]').tap();
  await action('fit').tap();
  await action('undo').tap();
  assert.equal(await page.getByLabel('Projection', { exact: true }).inputValue(), '0');
  await action('redo').tap();
  await profile.selectOption({ label: 'Reset region' });
  assert.equal(await page.inputValue('#build'), '9');
  await action('library').tap();
  await page.locator('[data-pose="1"]').tap();
  await action('library').tap();
  await action('Pose').tap();
  await action('inspect').tap();
  const hand = select('wrist.R');
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const start = await hand.boundingBox();
  assert.ok(start);
  const cdp = await page.context().newCDPSession(page);
  for (const [type, dy] of [
    ['touchStart', 0],
    ['touchMove', -20],
    ['touchMove', -60],
    ['touchEnd', 0],
  ] as const) {
    await cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints:
        type === 'touchEnd'
          ? []
          : [{ x: start.x + start.width / 2, y: start.y + start.height / 2 + dy }],
    });
  }

  await page.waitForFunction(
    (top) =>
      (document.querySelector('[data-joint="wrist.R"]')?.getBoundingClientRect().y ?? Infinity) <
      top - 20,
    start.y,
  );
  for (const [width, height] of [
    [320, 640],
    [360, 800],
    [844, 390],
    [1024, 768],
    [1440, 900],
  ] as const) {
    await page.setViewportSize({ width, height });
    await action('Body').tap();
    const ok = await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        (document.querySelector('header')?.scrollWidth ?? Infinity) <= innerWidth &&
        (document.querySelector('#stage')?.clientHeight ?? 0) > 140,
    );
    assert.ok(ok, 'layout ' + width + 'x' + height);
  }
  await page.setInputFiles('#open', {
    name: 'study.json',
    mimeType: 'application/json',
    buffer: snapshot,
  });
  await page.locator('[data-color="Cobalt"]').waitFor();
  await action('pair').click();
  const pair = readStudy((await output('scene')).toString());
  assert.equal(pair.state.joint, 'wrist.L');
  assert.equal(pair.state.partner?.joint, 'wrist.R');
  const safari = await webkit.launch();
  try {
    const phone = await safari.newPage({
      viewport: { width: 393, height: 852 },
      hasTouch: true,
      isMobile: true,
    });
    phone.on('pageerror', (e) => errors.push(e.message));
    await phone.goto(server.resolvedUrls.local[0] + '?study=lineup');
    await phone.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(await phone.inputValue('#lineup'), 'lineup3');
    for (let i = 0; i < 9; i++) {
      await phone.selectOption('#lineup', 'lineup' + i);
      assert.equal(await phone.inputValue('#lineup'), 'lineup' + i);
    }
    await phone.reload();
    await phone.locator('#loading').waitFor({ state: 'hidden' });
    assert.equal(await phone.inputValue('#lineup'), 'lineup8');
    await phone.goto(server.resolvedUrls.local[0] + '?pilot');
    await phone.locator('#loading').waitFor({ state: 'hidden' });
    for (let repeat = 0; repeat < 3; repeat++)
      for (const step of [
        'skin',
        'gravity',
        'support',
        'joints',
        'pressure',
        'folds',
        'cleanup',
        '',
      ])
        await phone.getByLabel('Surface stage').selectOption(step);
    for (const variant of [1, 2, 3, 0])
      await phone.getByLabel('Anatomy comparison').selectOption({ index: variant });
    for (const mode of [2, 1, 0])
      await phone.getByLabel('Inspection lighting').selectOption({ index: mode });
    for (const id of ['library', 'Body', 'Stage', 'add', 'pair'])
      await phone
        .locator('[data-action="' + id + '"]')
        .first()
        .tap();
    await phone.selectOption('#format', '9:16');
    const frame = phone.locator('#stage');
    await phone.waitForFunction(() => {
      const canvas = document.querySelector('canvas');
      return canvas && Math.abs(canvas.width / canvas.height - 9 / 16) < 0.01;
    });
    const shot = await frame.screenshot();
    assert.ok(shot.length > 9000, 'WebKit lost the figure after resizing');
    await phone.setViewportSize({ width: 852, height: 393 });
    await phone.selectOption('#format', '16:9');
    await phone.waitForFunction(() => {
      const canvas = document.querySelector('canvas');
      return canvas && Math.abs(canvas.width / canvas.height - 16 / 9) < 0.015;
    });
    assert.ok((await frame.screenshot()).length > 9000);
  } finally {
    await safari.close();
  }
  assert.deepEqual(errors, []);
  console.log('Desktop, touch, resize, history, study and four PNG passes passed.');
} finally {
  await browser.close();
  await server.close();
}
