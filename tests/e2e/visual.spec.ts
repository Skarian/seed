import path from 'node:path';
import type { Page } from '@playwright/test';
import sharp from 'sharp';
import type { ChatDetails } from '../../shared/contracts/chat.js';
import type { JobRecord } from '../../shared/contracts/jobs.js';
import { fixtureMedia } from './support/fixture-media.js';
import { test, expect } from './support/seed.js';
import { clickInSidebar, prompt, send, sidebar } from './support/ui.js';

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
    'Open on <image1>, holding the horizon level as the train clears the platform. ' +
    shot +
    '\n\nMatch the low winter light of <image2>. A porter crosses the foreground, briefly obscuring the station clock.' +
    '\n\nCut to <image3> as the signal changes. Hold on the empty tracks until the steam clears.';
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
  await page.getByRole('button', { name: 'Image to image' }).click();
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

async function captureChat(page: Page, state: string) {
  // The server measures the scripted turn on its own clock.
  await page
    .getByRole('button', { name: /^(Worked for|Stopped after)/ })
    .locator('span.tabular-nums')
    .evaluate((duration) => {
      duration.textContent = '0s';
    });
  await expect(page).toHaveScreenshot('chat-' + state + '.png');
}

test('pending messages after Stop', async ({ page, seed }) => {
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
  await page.mouse.move(0, 0);
  await captureChat(page, 'pending');
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toBeEnabled();
  await page.mouse.move(0, 0);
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
  const approve = card.getByRole('button', { name: 'Approve', exact: true });
  await expect(approve).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await captureChat(page, 'review');
  await approve.click();
  await page.getByRole('button', { name: 'Close GPU workers' }).click();
  await expect(card.getByRole('button', { name: 'View job details' })).toBeVisible();
  const url = '/api/v1/chats/' + new URL(page.url()).searchParams.get('chat');
  const chat = await seed.api<ChatDetails>('GET', url);
  expect(chat.jobs).toHaveLength(2);
  let jobs: JobRecord[] = [];
  await page.route('**' + url, (r) => r.fulfill({ json: { ...chat, jobs } }));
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
    const labels = {
      queued: 'Queued',
      loading: 'Loading models',
      generating: 'Generating · 42%',
      completed: 'Done',
      failed: 'Failed',
    };
    await expect(card.locator('header')).toContainText(labels[state]);
    await captureChat(page, state);
    if (state !== 'generating' && state !== 'completed') continue;
    if (state === 'generating') {
      const first = jobs[0];
      if (!first) throw Error('Missing batch fixture');
      jobs = [
        ...jobs,
        {
          ...first,
          id: 'saved-frame',
          submission_index: 2,
          state: 'completed',
          outputs: ids.slice(0, 1),
        },
      ];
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
});
