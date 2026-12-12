import { videoColor } from '../../server/library/media.js';
import { exerciseScroll } from './support/ui.js';
import { encodeFixture } from './support/fixture-media.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { resolveDimensions } from '../../shared/resolution.js';
import { Previews } from '../../server/library/previews.js';
import { test, expect } from './support/seed.js';

declare global {
  interface Window {
    libraryPaints: WeakMap<Element, number>;
  }
}
for (const size of [500, 10_000, 100_000])
  test(`Library scroll benchmark at ${size}`, async ({ page, seed }, info) => {
    test.skip(!process.env.SEED_LIBRARY_BENCH, 'Opt-in local production-build benchmark');
    test.setTimeout(300_000);
    const media = new Map<
      number,
      { file: string; width: number; height: number; video: boolean; color?: string }
    >();
    const directory = path.join(seed.paths.data, 'media', 'originals');
    for (let i = 0; i < 6; i++) {
      const video = i === 4 || i === 5;
      const { width, height } =
        i === 2 || i === 3
          ? resolveDimensions(
              'image-to-image',
              '2mp',
              'source',
              i === 2 ? { width: 400, height: 1600 } : { width: 1600, height: 400 },
            )
          : resolveDimensions(
              video ? 'text-to-video' : 'text-to-image',
              video ? '480p' : '2mp',
              i % 2 ? '9:16' : '16:9',
            );
      const file = `texture-${i}.${video ? 'mp4' : 'jpg'}`;
      if (video)
        await encodeFixture([
          '-f',
          'lavfi',
          '-i',
          `testsrc2=size=${width}x${height}:rate=24`,
          '-vf',
          'noise=alls=9:allf=t',
          '-t',
          '8',
          '-preset',
          'ultrafast',
          '-c:v',
          'libx264',
          '-movflags',
          '+faststart',
          path.join(directory, file),
        ]);
      else
        await sharp(
          Buffer.from(
            `<svg width="${width}" height="${height}"><defs><filter id="grain"><feTurbulence type="fractalNoise" baseFrequency="0.008 0.019" numOctaves="6" seed="${i + 13}"/></filter></defs><rect width="100%" height="100%" fill="#536644"/><circle cx="36%" cy="45%" r="26%" fill="#b99657"/><rect width="100%" height="100%" filter="url(#grain)" opacity=".93"/></svg>`,
          ),
        )
          .jpeg({ quality: 94 })
          .toFile(path.join(directory, file));
      media.set(i, {
        file,
        width,
        height,
        video,
        color: video ? await videoColor(path.join(directory, file)) : undefined,
      });
    }
    const db = new Database(path.join(seed.paths.data, 'studio.sqlite'));
    const insert = db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)');
    const pattern = [0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 4, 4, 4, 2, 3, 5];
    const samples: Array<{ id: string; file: string }> = [];
    db.transaction(() => {
      for (let i = 0; i < size; i++) {
        const item = media.get(pattern[i % pattern.length] ?? 0);
        if (!item) throw Error('Missing media');
        const id = 'asset-' + i.toString().padStart(6, '0'),
          file = `media/originals/${id}/../${item.file}`;
        insert.run(
          id,
          item.video ? 'video' : 'image',
          'Benchmark ' + i,
          file,
          JSON.stringify({
            mode: 'sfw',
            dominant_color: item.color,
            mime_type: item.video ? 'video/mp4' : 'image/jpeg',
            width: item.width,
            height: item.height,
            duration: item.video ? 8 : undefined,
            prompt: 'synthetic benchmark '.repeat(200),
          }),
          new Date(Date.UTC(2026, 11, 12) - i * 1000).toISOString(),
        );
        if ((i < 650 || i > size - 320) && !item.video) samples.push({ id, file });
      }
    })();
    db.close();
    const colors = new Database(path.join(seed.paths.data, 'studio.sqlite'));
    const save = colors.prepare(
      "UPDATE assets SET metadata_json=json_set(metadata_json,'$.dominant_color',?) WHERE id=?",
    );
    const cache = new Previews(seed.paths.data, seed.paths.cache, (id, color) => {
      save.run(color, id);
    });
    const probe = samples.at(-1);
    if (probe) await cache.get(probe.id, probe.file, 384);
    await page.unrouteAll({ behavior: 'wait' });
    await page.addInitScript(() => {
      const paints = new WeakMap<Element, number>();
      window.libraryPaints = paints;
      document.addEventListener(
        'loadstart',
        (event) => {
          const video = event.target;
          if (video instanceof HTMLVideoElement)
            video.requestVideoFrameCallback((_, frame) =>
              paints.set(video, frame.expectedDisplayTime),
            );
        },
        true,
      );
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (
            'element' in e &&
            e.element instanceof Element &&
            'renderTime' in e &&
            typeof e.renderTime === 'number'
          )
            paints.set(e.element, e.renderTime);
        }
      }).observe({ type: 'element', buffered: true });
    });
    const cold = await page.goto('/library', { waitUntil: 'commit' });
    expect(cold?.ok()).toBe(true);
    const opening = async () =>
      page.evaluate(async () => {
        let first = 0;
        for (let n = 0; n < 1200; n++) {
          await new Promise(requestAnimationFrame);
          const imgs = Array.from(document.querySelectorAll('main img')).filter(
            (i) =>
              i instanceof HTMLImageElement &&
              i.getBoundingClientRect().height &&
              i.getBoundingClientRect().top < innerHeight,
          );
          const ready = imgs.filter(
            (i) =>
              i instanceof HTMLImageElement &&
              i.complete &&
              i.naturalWidth &&
              i.dataset.decoded === 'true',
          );
          if (ready.length && !first) first = performance.now();
          if (imgs.length && ready.length === imgs.length) {
            const urls = new Set(imgs.map((i) => i.getAttribute('src')));
            const entries = performance
              .getEntriesByType('resource')
              .filter(
                (e): e is PerformanceResourceTiming => e instanceof PerformanceResourceTiming,
              );
            return {
              first,
              visible: imgs.length,
              bytes: entries
                .filter((e) => urls.has(new URL(e.name).pathname))
                .reduce((v, e) => v + e.encodedBodySize, 0),
              transfer: entries
                .filter((e) => urls.has(new URL(e.name).pathname))
                .reduce((v, e) => v + e.transferSize, 0),
              list: entries.find((e) => e.name.includes('/api/v1/assets?'))?.duration,
            };
          }
        }
        throw Error('Screen did not decode');
      });
    const coldOpen = await opening();
    const generation: number[] = [];
    for (const sample of samples.slice(90)) {
      const start = performance.now();
      await cache.get(sample.id, sample.file, 384);
      generation.push(performance.now() - start);
    }
    for (const sample of samples.slice(0, 90)) await cache.get(sample.id, sample.file, 384);
    colors.close();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.clearBrowserCache');
    await page.reload({ waitUntil: 'commit' });
    const preGeneratedOpen = await opening();
    expect(preGeneratedOpen.transfer).toBeGreaterThan(0);
    await page.reload({ waitUntil: 'commit' });
    const warmOpen = await opening();
    await cdp.send('Performance.enable');
    const runs = [];
    const bounds = await page.getByRole('region', { name: 'Library media' }).boundingBox();
    if (!bounds) throw Error('Missing Library scrollport');
    const point = {
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    };
    await expect(page.locator(`[data-library-count="${size}"]`)).toHaveCount(1, {
      timeout: 180_000,
    });
    await page.evaluate(() => performance.setResourceTimingBufferSize(8000));
    const selectStart = performance.now();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('button', { name: /^Select all/ }).click();
    await expect(page.getByText(size + ' selected', { exact: true })).toBeVisible();
    const selectMs = performance.now() - selectStart;
    await page.getByRole('button', { name: 'Clear selection' }).click();
    for (const [name, speed] of [
      ['wheel', 720],
      ['trackpad', 1250],
      ['fling', 3000],
    ] as const) {
      const sample = page.evaluate(async () => {
        let missed = 0,
          max = 0,
          frames = 0,
          tiles = 0,
          peak = 0;
        const times: number[] = [];
        const firstVisible = new Map<Element, number>(),
          observedFrames: Array<{ time: number; images: (HTMLImageElement | HTMLVideoElement)[] }> =
            [];
        let maxOffset = 0;
        let empty = 0;
        let last = performance.now();
        while (!document.body.dataset.stop) {
          await new Promise(requestAnimationFrame);
          const now = performance.now();
          times.push(now - last);
          last = now;
          frames++;
          const visible: (HTMLImageElement | HTMLVideoElement)[] = [];
          maxOffset = Math.max(
            maxOffset,
            document.querySelector('[aria-label="Library media"]')?.scrollTop ?? 0,
          );
          let bad = 0,
            visibleCount = 0;
          const imgs = Array.from(
            document.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
              'main button :is(img,video)',
            ),
          );
          peak = Math.max(peak, imgs.length);
          const header =
            document
              .querySelector('header:has(+ [aria-label="Library media"])')
              ?.getBoundingClientRect().bottom ?? 0;
          for (const img of imgs) {
            const rect = img.getBoundingClientRect();
            if (rect.height && rect.top < innerHeight && rect.bottom > header) {
              visible.push(img);
              visibleCount++;
              tiles++;
              if (!firstVisible.has(img)) firstVisible.set(img, now);
              if (
                img instanceof HTMLImageElement &&
                (!img.complete || !img.naturalWidth || img.dataset.decoded !== 'true')
              )
                bad++;
            }
          }
          observedFrames.push({ time: now, images: visible });
          if (!visibleCount) empty++;
          if (bad) missed++;
          max = Math.max(max, bad);
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
        const absent = Array.from(firstVisible.keys()).filter(
          (el) => !window.libraryPaints.has(el),
        ).length;
        const late = observedFrames.filter((frame, i) =>
          frame.images.some(
            (el) =>
              (window.libraryPaints.get(el) ?? Infinity) >
              (observedFrames[i + 1]?.time ?? frame.time + 17) + 4,
          ),
        ).length;
        delete document.body.dataset.stop;
        return {
          frames,
          empty,
          late,
          absent,
          videos: [...firstVisible.keys()].filter((el) => el instanceof HTMLVideoElement).length,
          maxOffset,
          missed,
          max,
          tiles,
          peak,
          p95: times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)],
        };
      });
      const speeds = await exerciseScroll(page, cdp, point, name, speed, info.project.name);
      await page.evaluate(() => {
        document.body.dataset.stop = '1';
      });
      runs.push({ name, speeds, ...(await sample) });
    }
    const jump = await page.evaluate(async () => {
      const scroller = document.querySelector('[aria-label="Library media"]');
      if (!scroller) throw Error('Missing scroller');
      const jumpAt = performance.now(),
        ticks: number[] = [];
      let finalImages: (HTMLImageElement | HTMLVideoElement)[] = [];
      scroller.scrollTo(0, scroller.scrollHeight - scroller.clientHeight - 350);
      let firstColors = true,
        images = 0,
        frames = 0;
      for (; frames < 120; frames++) {
        await new Promise(requestAnimationFrame);
        const tiles = Array.from(
          document.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
            'main button :is(img,video)',
          ),
        ).filter((img) => {
          const r = img.getBoundingClientRect();
          return (
            r.height > 0 &&
            r.top < innerHeight &&
            r.bottom >
              (document
                .querySelector('header:has(+ [aria-label="Library media"])')
                ?.getBoundingClientRect().bottom ?? 0)
          );
        });
        ticks.push(performance.now());
        finalImages = tiles;
        if (!frames)
          firstColors =
            tiles.length > 0 &&
            tiles.every(
              (i) =>
                window.libraryPaints.has(i) ||
                !!i.closest<HTMLElement>('.group')?.style.backgroundColor,
            );
        images = tiles.length;
        if (images && tiles.every((i) => window.libraryPaints.has(i))) break;
      }
      // Element Timing can arrive several frames after decode resolves.
      for (let i = 0; i < 10; i++) {
        await new Promise(requestAnimationFrame);
        ticks.push(performance.now());
      }
      const painted = Math.max(
        ...finalImages.map((img) => window.libraryPaints.get(img) ?? Infinity),
      );
      const firstPaintFrame = ticks.findIndex((t, i) => painted <= (ticks[i + 1] ?? t + 17) + 4);
      return {
        frames: frames + 1,
        firstPaintFrame: firstPaintFrame < 0 ? null : firstPaintFrame + 1,
        paintedMs: painted - jumpAt,
        ticks: ticks.map((t) => t - jumpAt),
        bundleMs: performance
          .getEntriesByType('resource')
          .filter((e) => e.name.endsWith('/assets/previews'))
          .at(-1)?.duration,
        firstColors,
        images,
        extent: scroller.scrollHeight,
      };
    });
    const heap = (await cdp.send('Performance.getMetrics')).metrics.find(
      (i) => i.name === 'JSHeapUsedSize',
    )?.value;
    const result = {
      size,
      device: info.project.name,
      coldOpen,
      warmOpen,
      preGeneratedOpen,
      generationMs: generation.reduce((a, b) => a + b, 0) / generation.length,
      selectMs,
      jump,
      runs,
      heap,
    };
    mkdirSync('.local/library-review-benchmark', { recursive: true });
    writeFileSync(
      `.local/library-review-benchmark/${info.project.name}-${size}.json`,
      JSON.stringify(result, null, 2),
    );
    expect(runs.map((r) => r.missed + r.empty)).toEqual([0, 0, 0]);
    expect(runs.every((r) => r.videos > 0)).toBe(true);
    expect(runs.map((r) => r.late)).toEqual([0, 0, 0]);
    expect(runs.every((r) => r.maxOffset > 4000)).toBe(true);
    expect(runs.flatMap((r) => r.speeds)).toHaveLength(2);
    expect(runs.flatMap((r) => r.speeds).every((s) => s >= 2800 && s <= 3200)).toBe(true);
    expect(jump.firstColors).toBe(true);
    expect(jump.firstPaintFrame ?? Infinity).toBeLessThanOrEqual(2);
  });
