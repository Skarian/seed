import type { Locator, Page } from '@playwright/test';
import type { ChatDetails } from '../../shared/contracts/chat.js';
import { test, expect } from './support/seed.js';
import { expectWorkerStatus, gate, send, stopReply } from './support/ui.js';

// Deciding on the requests the assistant prepares: several at once, starting them with or
// without GPU workers, a start that fails, and reads that arrive after a newer decision.

const request = (prompt: string) => ({
  request: { prompt, aspect_ratio: '16:9', seed: '42', batch_size: 1 },
});
const cards = (page: Page) => page.getByRole('article', { name: 'Text to image request' });

/** Holds the next read of the open chat until `release`, after the server has answered it.
 *  The read after it arrives 1.5 s late, so for that long nothing newer corrects the held one.
 *  The chat's event stream is closed first, so reads are the only updates. */
async function holdChatRead(page: Page) {
  let taken = () => {};
  let release = () => {};
  const read = new Promise<void>((resolve) => (taken = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  await page.route(
    /\/api\/v1\/chats\/[^/?]+$/,
    async (route) => {
      const response = await route.fetch();
      if (++reads === 1) {
        taken();
        await released;
      } else await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fulfill({ response });
    },
    { times: 2 },
  );
  return { read, release };
}

/** The chat's live updates are cut off, as on a flaky connection, so it relies on reads. */
const withoutLiveUpdates = (page: Page) =>
  page.route('**/api/v1/chats/*/events', (route) => route.abort());

/** Checks for a second that the shown state holds, rather than only that it appears. */
async function expectSteady(shown: Locator, gone: Locator) {
  for (let check = 0; check < 10; check++) {
    await expect(shown).toBeVisible({ timeout: 100 });
    await expect(gone).toBeHidden({ timeout: 100 });
    await shown.page().waitForTimeout(100);
  }
}

test('scroll to bottom resumes following the reply', async ({ page, seed, isMobile }) => {
  const { wait, release } = gate();
  seed.chat.say(
    { text: 'A long conversation.\n\n'.repeat(60) },
    { ...request('Lake'), wait },
    { text: 'The latest reply.' },
  );
  await page.goto('/chat');
  await send(page, 'Tell me a story');
  await expect(page.getByText('A long conversation.', { exact: true }).last()).toBeVisible();
  await send(page, 'Make a lake scene');
  const jump = page.getByRole('button', { name: 'Scroll to bottom' });
  const atBottom = () =>
    page.evaluate(() => innerHeight + scrollY >= document.documentElement.scrollHeight - 5);
  try {
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    await expect(jump).toBeHidden();
    await page.mouse.move(100, 200);
    await page.mouse.wheel(0, -5000);
    await expect(jump).toBeVisible();
    if (isMobile) await jump.tap();
    else await jump.click();
    await expect.poll(atBottom).toBe(true);
    await expect(jump).toBeHidden();
  } finally {
    release();
  }
  await expect(cards(page)).toBeInViewport();
  await expect(page.getByText('The latest reply.')).toBeInViewport();
  await expect.poll(atBottom).toBe(true);
  await expect(jump).toBeHidden();
});

test('Cancel keeps the reply running until it finishes', async ({ page, seed }) => {
  const turn = gate();
  seed.chat.say({ text: 'Finished reply', wait: turn.wait });
  await page.goto('/chat');
  await send(page, 'Think about a lake');
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  const dialog = page.getByRole('alertdialog', { name: 'Stop this reply?' });
  try {
    await stop.click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await stop.click();
    await expect(dialog).toBeVisible();
  } finally {
    turn.release();
  }
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Finished reply')).toBeVisible();
});

test('feedback holds only that request until the reply ends', async ({ page, seed }) => {
  seed.chat.say(request('Lake'), request('Forest'), { text: 'Two scenes.' }, 'until stopped');
  await page.goto('/chat');
  await send(page, 'Two scenes');
  const lake = cards(page).first(),
    forest = cards(page).last();
  await expect(forest.getByRole('button', { name: 'Approve all 2' })).toBeVisible();
  await lake.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Provide feedback' }).click();
  await send(page, 'More mist');
  await expect(lake.getByText('Revising')).toBeVisible();
  await expect(lake.getByRole('button', { name: /Approve|Deny/ })).toHaveCount(0);
  await expect(forest.getByRole('button', { name: /Approve all/ })).toHaveCount(0);
  const url = '/api/v1/chats/' + new URL(page.url()).searchParams.get('chat');
  const chat = await seed.api<ChatDetails>('GET', url);
  const card = chat.groups[0]?.cards[0];
  if (!card) throw Error('Missing request');
  for (const decision of ['approved', 'denied'])
    await expect(
      seed.api('POST', url + '/cards/' + card.id + '/decision', { revision: 1, decision }),
    ).rejects.toThrow('409');
  await forest.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByRole('button', { name: 'Close GPU workers' }).click();
  await expect(lake.getByText('Revising')).toBeVisible();
  await stopReply(page);
  await lake.getByRole('button', { name: 'Deny' }).click();
  await expect(lake.getByText('Denied')).toBeVisible();
});

test('decide on two requests one at a time, and retry the one that could not start', async ({
  page,
  seed,
}) => {
  seed.gpu.scenario.start = 'fail_once';
  seed.chat.say(request('A quiet mountain lake at dawn'), request('A pine forest in morning fog'), {
    text: 'I prepared two requests.',
  });
  await page.goto('/chat');
  await send(page, 'A lake and a forest, please');
  await expect(cards(page)).toHaveCount(2);
  const [lake, forest] = [cards(page).first(), cards(page).last()];
  // The last request waiting offers to approve both.
  await expect(forest.getByRole('button', { name: 'Approve all 2' })).toBeVisible();
  await expect(lake.getByRole('button', { name: 'Approve all 2' })).toBeHidden();
  await expect(forest.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();

  // No worker can take it yet, so approving offers GPU workers. It starts without waiting for
  // the lake, and starting fails once.
  await forest.getByRole('button', { name: 'Approve', exact: true }).click();
  const workers = page.getByRole('dialog', { name: 'GPU workers' });
  await expect(workers).toBeVisible();
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();
  await expect(forest.getByText('Couldn’t start')).toBeVisible();
  await expect(forest.getByText('Could not start this request. Try again.')).toBeVisible();
  await expect(lake.getByText('1 output')).toBeVisible();

  await lake.getByRole('button', { name: 'Review request' }).click();
  const review = page.getByRole('dialog', { name: 'Text to image' });
  await expect(review.getByRole('textbox', { name: 'Prompt' })).toHaveValue(
    'A quiet mountain lake at dawn',
  );
  await review.getByRole('button', { name: 'Approve' }).click();
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();
  await expect(review).toBeHidden();
  await expect(lake.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await expect(forest.getByText('Couldn’t start')).toBeVisible();

  await forest.getByRole('button', { name: 'Retry' }).click();
  await expect(workers).toBeVisible();
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();
  await expect(forest.getByText('Couldn’t start')).toBeHidden();
  await expect(forest.getByRole('button', { name: 'Cancel' })).toBeVisible();

  // Generating requests do not hold back the next message.
  seed.chat.say({ text: 'Both are on their way.' });
  await send(page, 'How long will these take?');
  await expect(page.getByText('Both are on their way.')).toBeVisible();
});

test('with a worker ready, an approved request starts and a slower read does not hide it', async ({
  page,
  seed,
}) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  await withoutLiveUpdates(page);
  seed.gpu.scenario.start = 'hold';
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await cards(page).getByRole('button', { name: 'Approve' }).click();
  const preparing = cards(page).getByText('Preparing');
  await expect(preparing).toBeVisible();

  // A read taken while the request is preparing comes back after the approval does.
  const held = await holdChatRead(page);
  await held.read;
  seed.gpu.scenario.start = 'ok';
  const started = cards(page).getByRole('button', { name: 'View job details' });
  await expect(started).toBeVisible();
  held.release();
  await expectSteady(started, preparing);
  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'GPU workers' })).toBeHidden();
});

test('stop a request while it prepares, and a slower read does not undo the stop', async ({
  page,
  seed,
}) => {
  await withoutLiveUpdates(page);
  seed.gpu.scenario.start = 'hold';
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  const card = cards(page);
  await card.getByRole('button', { name: 'Approve' }).click();
  await expect(card.getByText('Preparing')).toBeVisible();

  const held = await holdChatRead(page);
  await held.read;
  // Cancellation remains available while approval waits for the start.
  await card.getByRole('button', { name: 'Cancel' }).click();
  const stopped = card.getByText('Denied');
  await expect(stopped).toBeVisible();
  seed.gpu.scenario.start = 'ok';
  held.release();
  await expectSteady(stopped, card.getByText('Preparing'));
  const composerStop = page.getByRole('form', { name: 'Message' }).getByRole('button', {
    name: 'Stop',
    exact: true,
  });
  await expect(composerStop).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'GPU workers' })).toBeHidden();
});

test('shows each phase once in portrait tiles', async ({ page, seed, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  const { scenario } = seed.gpu;
  scenario.generation = 'hold';
  seed.chat.say({
    request: { prompt: 'A quiet lake', aspect_ratio: '9:16', seed: '42', batch_size: 16 },
  });
  await page.goto('/chat');
  await send(page, 'A portrait of a quiet lake');
  const card = cards(page);
  await card.getByRole('button', { name: 'Approve' }).click();
  const tile = card.getByRole('button', { name: 'Running', exact: true });
  await expect(tile).toHaveText('Running');
  const clock = card.getByRole('button', { name: 'Queued' }).first().locator('svg');
  const size = (svg: SVGElement) => [svg.clientWidth, svg.clientHeight];
  expect(await clock.evaluate(size)).toEqual(await tile.locator('svg').evaluate(size));
  scenario.phase = { phase: 'loading' };
  const status = card.getByRole('status');
  await expect(status).toHaveText('Loading models');
  await expect(card.getByText('Loading models', { exact: true })).toHaveCount(1);
  const fits = () =>
    tile.evaluate(
      (button) =>
        button.clientHeight > button.clientWidth &&
        button.scrollHeight <= button.clientHeight &&
        (button.querySelector('[role="status"]')?.scrollWidth ?? Infinity) <= button.clientWidth,
    );
  expect(await fits()).toBe(true);
  scenario.phase = { phase: 'generating' };
  await expect(tile).toHaveText('Generating0%');
  scenario.phase = { phase: 'generating', percent: 42 };
  await expect(tile).toHaveText('Generating42%');
  await expect(card.locator('header')).not.toContainText(/Running|Generating|%/);
  expect(await fits()).toBe(true);
  scenario.phase = { phase: 'finishing' };
  await expect(card.getByText('Finishing', { exact: true })).toHaveCount(1);
});
