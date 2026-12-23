import path from 'node:path';
import type { Page } from '@playwright/test';
import sharp from 'sharp';
import type { ChatDetails } from '../../shared/contracts/chat.js';
import type { JobRecord } from '../../shared/contracts/jobs.js';
import { encodeFixture, fixtureMedia } from './support/fixture-media.js';
import { test, expect } from './support/seed.js';
import { clickInSidebar, gate, prompt, send, sidebar } from './support/ui.js';

const now = '2026-06-10T12:00:00Z';
const shot = 'The camera tracks along the empty platform as the last carriage slips out of frame.';
test.beforeEach(async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 384, height: 832 });
  await page.clock.setFixedTime(new Date(now));
});

test('Generate, sidebar, Library and the shot editor', async ({ page, seed }) => {
  await expect(prompt(page)).toBeVisible();
  await expect(page).toHaveScreenshot('generate.png');
  await expect(await sidebar(page)).toHaveScreenshot('sidebar.png');
  await seed.saveImages(3);
  await page.goto('/library');
  const tiles = page.getByRole('button', { name: /^Saved \d$/ });
  await expect(tiles).toHaveCount(3);
  await expect(tiles.getByRole('status')).toHaveCount(0);
  await expect(page).toHaveScreenshot('library.png');

  const text =
    'Open on <Picture 1>, holding the horizon level as the train clears the platform. ' +
    shot +
    '\n\nMatch the low winter light of <Picture 2>. A porter crosses the foreground, briefly obscuring the station clock.' +
    '\n\nCut to <Picture 3> as the signal changes. Hold on the empty tracks until the steam clears.';
  await page.evaluate(
    (value) =>
      localStorage.setItem(
        'seed.drafts.v3',
        JSON.stringify({
          'image-to-image': { request: { prompt: value } },
        }),
      ),
    text,
  );
  await page.goto('/');
  await clickInSidebar(page, 'Image to image');
  await page.getByRole('button', { name: 'Gallery' }).click();
  for (const i of [1, 2, 3]) await page.getByRole('button', { name: 'Select Saved ' + i }).click();
  await page.getByRole('button', { name: 'Select (3)' }).click();
  await page
    .getByRole('dialog', { name: 'Describe assets' })
    .getByRole('button', { name: 'Save', exact: true })
    .click();
  const editor = prompt(page);
  await expect(editor.locator('[contenteditable=false]')).toHaveCount(3);
  await editor.scrollIntoViewIfNeeded();
  await expect(page).toHaveScreenshot('prompt-editor.png');
});

test('seven mixed references', async ({ page, seed }) => {
  const { image, video } = await fixtureMedia();
  const audio = path.join(seed.paths.data, 'sound.wav');
  const clip = path.join(seed.paths.data, 'clip.webm');
  await encodeFixture(['-i', video, '-vn', audio, '-an', '-vf', 'scale=320:-2', clip]);
  await clickInSidebar(page, 'Reference to video');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add references' }).click();
  await (await chooser).setFiles([image, clip, image, audio, image, clip, image]);
  await page
    .getByRole('dialog', { name: 'Describe assets' })
    .getByRole('button', { name: 'Save', exact: true })
    .click();
  await expect(page.getByRole('button', { name: /^Preview / })).toHaveCount(7);
  const references = page.getByRole('region', { name: 'Video references' });
  for (const name of ['Image 1', 'Video 1', 'Audio 1'])
    await references.getByRole('button', { name, exact: true }).click();
  await prompt(page).blur();
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot('seven-inputs.png', { fullPage: true, maxDiffPixels: 4 });
});

test('Admin', async ({ page }) => {
  await page.goto('/admin');
  await expect(page.getByRole('tab', { name: 'Credentials' })).toBeVisible();
  await expect(page).toHaveScreenshot('admin.png');
});

async function captureChat(page: Page, state: string) {
  // The server measures the scripted turn on its own clock.
  await page
    .getByRole('button', { name: /^(Worked for|Stopped after|Working)/ })
    .locator('span.tabular-nums')
    .evaluateAll((durations) => {
      for (const duration of durations) duration.textContent = '0s';
    });
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot('chat-' + state + '.png');
}

for (const edit of [true, false]) {
  test('request feedback ' + (edit ? 'revised' : 'unchanged'), async ({ page, seed, isMobile }) => {
    await page.goto('/chat');
    await send(page, 'Frame a mountain lake.');
    const cards = page.getByRole('article', { name: 'Text to image request' });
    const original = cards.first();
    const idle = page.getByRole('button', { name: 'Open chat: Mountain lake', exact: true });
    await expect(original.getByText('Needs approval')).toBeVisible();
    if (!isMobile) await expect(idle).toBeVisible();
    if (edit) await captureChat(page, 'feedback-review');
    const url = '/api/v1/chats/' + new URL(page.url()).searchParams.get('chat');
    const chat = await seed.api<ChatDetails>('GET', url);
    const card = chat.groups[0]?.cards[0];
    if (!card) throw Error('Missing request');
    const reply = gate();
    if (edit)
      seed.chat.say(
        {
          wait: reply.wait,
          request: { request_id: card.id, prompt: 'A quiet mountain lake at sunset' },
        },
        { text: 'I changed the light.' },
      );
    else seed.chat.say({ wait: reply.wait, text: 'What time of day would you like?' });
    try {
      await original.getByRole('button', { name: 'Edit', exact: true }).click();
      await page.getByRole('button', { name: 'Provide feedback' }).click();
      await expect(original.getByRole('button', { name: 'Approve' })).toBeEnabled();
      await send(page, edit ? 'Make it sunset.' : 'Change the light.');
      await expect(original.getByText('Revising')).toBeVisible();
      if (!isMobile)
        await expect(page.getByRole('button', { name: /Open chat: .*Working/ })).toBeVisible();
      if (edit) await captureChat(page, 'feedback-revising');
    } finally {
      reply.release();
    }
    await expect(
      page.getByText(edit ? 'I changed the light.' : 'What time of day would you like?'),
    ).toBeVisible();
    await expect(cards.last().getByText('Needs approval')).toBeVisible();
    await expect(cards).toHaveCount(edit ? 2 : 1);
    if (edit) await expect(original.getByText('Replaced')).toBeVisible();
    if (!isMobile) await expect(idle).toBeVisible();
    await captureChat(page, edit ? 'feedback-revised' : 'feedback-unchanged');
  });
}

test('pending messages after Stop', async ({ page, seed, isMobile }) => {
  seed.chat.say('until stopped');
  await page.goto('/chat');
  await send(page, 'Frame a lake at dawn.');
  await expect(page.getByRole('button', { name: /^Working/ })).toBeVisible();
  await send(page, 'Add a wooden canoe near the shore.');
  await send(page, 'Keep the water still.');
  await expect(page.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(2);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Queued message 2 of 2, not sent' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeEnabled();
  await captureChat(page, 'pending');
  const actions = page.getByRole('button', { name: 'Edit', exact: true }).first().locator('..');
  await expect(actions).toHaveCSS('opacity', isMobile ? '1' : '0');
  if (!isMobile) {
    await actions.hover();
    await expect(actions).toHaveCSS('opacity', '1');
  }
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeEnabled();
  await captureChat(page, 'editing');
});

test('request cards and batch viewer', async ({ page, seed }) => {
  const ids = await seed.saveImages(2);
  const portrait = ids[1];
  if (!portrait) throw Error('Missing portrait fixture');
  await sharp((await fixtureMedia()).image)
    .resize(432, 768)
    .png()
    .toFile(path.join(seed.paths.data, 'media/originals', portrait + '.png'));
  seed.chat.say({ request: { prompt: shot, aspect_ratio: '16:9', seed: '42', batch_size: 2 } });
  await page.goto('/chat');
  await send(page, 'Frame the departing train.');
  const card = page.getByRole('article', { name: 'Text to image request' });
  const cardWidth = await card.evaluate((el) => el.clientWidth);
  const approve = card.getByRole('button', { name: 'Approve', exact: true });
  await expect(card.getByText('Needs approval')).toBeVisible();
  if (test.info().project.name === 'phone') {
    await expect(approve).toHaveCSS('height', '44px');
    await expect(approve.locator('span')).toHaveCSS('height', '36px');
  }
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await captureChat(page, 'review');
  await approve.click();
  await page.getByRole('button', { name: 'Close GPU workers' }).click();
  await expect(card.getByRole('button', { name: 'View job details' })).toBeVisible();
  const url = '/api/v1/chats/' + new URL(page.url()).searchParams.get('chat');
  const chat = await seed.api<ChatDetails>('GET', url);
  const [sample] = chat.jobs;
  let jobs: JobRecord[] = [];
  const revision = chat.groups[0]?.cards[0]?.revisions[0];
  if (!sample || !revision) throw Error('Missing batch fixture');
  await page.route('**' + url, (r) => {
    revision.job_ids = jobs.filter((j) => j.id !== 'saved-frame').map((j) => j.id);
    revision.request.count = revision.job_ids.length;
    return r.fulfill({ json: { ...chat, activity: 'idle', jobs } });
  });
  await page.route('**' + url + '/events', (r) => r.abort());
  await page.route('**/api/v1/jobs?mode=sfw', (r) =>
    r.fulfill({ json: { items: jobs, next_cursor: null } }),
  );
  for (const state of ['queued', 'loading', 'generating', 'completed', 'failed'] as const) {
    jobs = chat.jobs.map((job, i) => ({
      ...job,
      created_at: now,
      updated_at: now,
      output_dimensions: i ? { width: 432, height: 768 } : { width: 1344, height: 768 },
      state: state === 'loading' || state === 'generating' ? 'running' : state,
      progress:
        state === 'loading' || state === 'generating'
          ? { phase: state, since: now, percent: 42 }
          : undefined,
      outputs: state === 'completed' ? ids.slice(i, i + 1) : [],
    }));
    await page.reload();
    const name = state === 'completed' ? 'Open details' : state === 'queued' ? 'Queued' : 'Running';
    if (state === 'failed') await expect(card.locator('header')).toContainText('Failed');
    else {
      const tiles = card.getByRole('button', { name, exact: true });
      await expect(tiles).toHaveCount(2);
      expect(await tiles.evaluateAll((ts) => new Set(ts.map((t) => t.clientHeight)).size)).toBe(1);
    }
    expect(await card.evaluate((el) => el.clientWidth)).toBe(cardWidth);
    await captureChat(page, state);
    if (state !== 'generating' && state !== 'completed') continue;
    if (state === 'generating') {
      const saved = { id: 'saved-frame', submission_index: 2, outputs: ids.slice(0, 1) };
      jobs.push({ ...sample, ...saved, state: 'completed' });
      await page.reload();
    }
    await clickInSidebar(page, /^Activity/);
    await page
      .getByRole('dialog', { name: 'Activity' })
      .getByRole('button', { name: 'Open details', exact: true })
      .first()
      .click();
    const dialog = page.locator('.media-preview').last();
    for (const [i, orientation] of ['landscape', 'portrait'].entries()) {
      await dialog.getByRole('button', { name: 'View output ' + (i + 1) }).click();
      const stage = dialog.getByRole('group', { name: 'Media stage' });
      if (state === 'completed')
        await stage.locator('img').evaluate((e: HTMLImageElement) => e.decode());
      else await expect(dialog.getByText(/Output .*42%/)).toBeVisible();
      await expect(page).toHaveScreenshot('viewer-' + state + '-' + orientation + '.png');
    }
  }
  const [first, second] = jobs;
  if (!first || !second) throw Error('Missing batch fixture');

  jobs = [
    { ...first, state: 'running', progress: { phase: 'starting', since: '2026-06-10T11:59:48Z' } },
    { ...second, state: 'queued' },
    { ...first, id: 'third', submission_index: 2, state: 'queued' },
  ];
  await page.reload();
  await expect(card.getByText('Starting engine')).toHaveCount(1);
  await expect(card.getByText('12s')).toBeVisible();
  await expect(card.getByText('Queued')).toHaveCount(2);
  const active = card.getByRole('button', { name: 'Running' });
  expect(await active.evaluate((b) => b.scrollHeight <= b.clientHeight)).toBe(true);
  const heights = await card
    .getByRole('button', { name: /^(Running|Queued)$/ })
    .evaluateAll((tiles) => tiles.map((t) => t.clientHeight));
  expect(heights).toEqual(Array(3).fill(heights[0]));
  await expect(card).toHaveScreenshot('chat-mixed.png');

  jobs = [first, { ...second, state: 'cancelled' }];
  await page.reload();
  await expect(card.locator('header')).toContainText('1 of 2 failed');
  await expect(card.getByRole('button', { name: 'Failed' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Cancelled' })).toBeVisible();

  for (const ratio of [9 / 16, 16 / 9, 1 / 4, 4]) {
    const progress = { phase: 'generating' as const, since: now, percent: 42 };
    const output_dimensions = { width: ratio * 144, height: 144 };
    jobs = [{ ...first, state: 'running', progress, output_dimensions }];
    await page.reload();
    const tile = card.getByRole('button', { name: 'Running' });
    const { width: w, height: h } = await tile.evaluate((b) => b.getBoundingClientRect());
    const label = await tile.getByRole('status').evaluate((el) => el.getBoundingClientRect());
    expect(w - label.width).toBeGreaterThanOrEqual(12);
    expect(h).toBeLessThanOrEqual(288);
    expect(Math.abs(w - h * ratio)).toBeLessThanOrEqual(2);
    expect(await card.evaluate((c) => c.scrollWidth <= c.clientWidth)).toBe(true);
  }
});
