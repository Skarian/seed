import type { Locator, Page } from '@playwright/test';
import { test, expect } from './support/seed.js';
import { expectWorkerStatus, send } from './support/ui.js';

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
  await expect(forest.getByText('The queue could not take this request.')).toBeVisible();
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
  await page.getByRole('button', { name: 'Stop chat and jobs' }).click();
  const stopped = card.getByText('Stopped');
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

test('shows worker phases in the badge and four-column portrait output tiles', async ({
  page,
  seed,
  isMobile,
}) => {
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
  const initialBadge = card.locator('header').getByText('Running', { exact: true });
  await expect(initialBadge).toBeVisible();
  const observed = await initialBadge.evaluateHandle((element) => {
    const labels = [element.textContent];
    const observer = new MutationObserver(() => {
      if (labels.at(-1) !== element.textContent) labels.push(element.textContent);
    });
    observer.observe(element, { subtree: true, childList: true, characterData: true });
    return labels;
  });
  scenario.phase = { phase: 'loading' };
  const status = card.getByRole('status');
  await expect(status).toHaveText('Loading models');
  await expect(card.getByText('Loading models', { exact: true })).toHaveCount(2);
  const fits = () =>
    status.evaluate((label) => {
      const tile = label.closest('button')?.getBoundingClientRect();
      if (!tile) return false;
      const text = document.createRange();
      text.selectNodeContents(label);
      return (
        tile.height > tile.width &&
        [...text.getClientRects()].every(
          (r) =>
            r.left >= tile.left &&
            r.right <= tile.right &&
            r.top >= tile.top &&
            r.bottom <= tile.bottom,
        )
      );
    });
  expect(await fits()).toBe(true);
  scenario.phase = { phase: 'generating' };
  const badge = card.getByText(/Generating ·/);
  await expect(badge).toHaveText('Generating · 0%');
  const bounds = await badge.boundingBox();
  scenario.phase = { phase: 'generating', percent: 42 };
  await expect(badge).toHaveText('Generating · 42%');
  expect(await badge.boundingBox()).toEqual(bounds);
  await expect(status).toHaveText('Generating');
  expect(await fits()).toBe(true);
  scenario.phase = { phase: 'finishing' };
  await expect(card.getByText('Finishing', { exact: true })).toHaveCount(2);
  expect(await observed.jsonValue()).toEqual([
    'Running',
    'Loading models',
    'Generating · 0%',
    'Generating · 42%',
    'Finishing',
  ]);
});
