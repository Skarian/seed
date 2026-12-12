import type { ChatDetails } from '../../shared/contracts/chat.js';
import { test, expect } from './support/seed.js';
import {
  clickInSidebar,
  expectChat,
  expectWorkerStatus,
  openContextMenu,
  send,
  sidebar,
} from './support/ui.js';

test('describe an image, approve the request and get the result', async ({ page }) => {
  await page.goto('/chat');
  await expect(page.getByRole('heading', { name: 'What shall we create today?' })).toBeVisible();
  await send(page, 'A mountain lake at dawn please');
  await expect(page.getByText('I prepared the request.', { exact: false })).toBeVisible();
  await expectChat(page, 'Mountain lake');

  await page.getByRole('button', { name: 'Approve' }).click();
  const workers = page.getByRole('dialog', { name: 'GPU workers' });
  await workers.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await workers.getByRole('button', { name: /Start 1 worker/ }).click();
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();

  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();
  await openContextMenu(page, page.getByRole('article', { name: 'Text to image request' }));
  await page.getByRole('menuitem', { name: 'Mention in chat' }).click();
  const thumbnail = page.getByRole('button', { name: 'Preview output', exact: true });
  await expect(page.getByRole('form', { name: 'Message' }).locator(thumbnail)).toBeVisible();
  await send(page, 'Keep this composition');
  await expect(page.getByRole('button', { name: 'View attached request' })).toBeVisible();
  await expect(thumbnail).toBeVisible();
  await page.goto('/library');
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toBeVisible();
});

test('switching modes restores the chat for that mode', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await expect(page).toHaveURL(/chat\?chat=/);
  const original = page.url();
  const side = await sidebar(page);
  await side.getByRole('button', { name: 'Seed', exact: true }).click({ delay: 1000 });
  await expect(page).toHaveURL(/\/chat$/);
  await page.goto(original);
  await expect(page.getByRole('heading', { name: 'What shall we create today?' })).toBeVisible();
  await clickInSidebar(page, 'Return to Seed');
  await expect(page).toHaveURL(original);
});

test('revise a request before deciding on it', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const review = page.getByRole('dialog');
  await review.getByRole('textbox', { name: 'Prompt' }).fill('A mountain lake at night');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review.getByText('2/2')).toBeVisible();
  await review.getByRole('button', { name: 'Close review' }).click();

  // The card steps back to the revision it replaced, which can no longer be decided.
  const card = page.getByRole('article', { name: 'Text to image request' });
  await card.getByRole('button', { name: 'Previous request revision' }).click();
  await expect(card.getByText('1/2')).toBeVisible();
  await expect(card.locator('header').getByText('Replaced')).toBeVisible();
  await expect(card.locator('footer')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Deny' })).toBeHidden();
  await card.getByRole('button', { name: 'Next request revision' }).click();
  await expect(card.getByText('2/2')).toBeVisible();

  await card.getByRole('button', { name: 'Deny' }).click();
  await expect(card.getByText('Denied')).toBeVisible();
});

test('rename, switch and delete chats', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  const chat = async (title: string) =>
    (await sidebar(page)).getByRole('button', { name: `Open chat: ${title}` });

  // A right click on desktop, a long press on a phone.
  await openContextMenu(page, await chat('Mountain lake'));
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('Chat title').fill('Lakes');
  await page.getByRole('button', { name: 'Save' }).click();
  await expectChat(page, 'Lakes');

  await clickInSidebar(page, 'New chat');
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.pressSequentially('An unsent thought');
  await clickInSidebar(page, 'Open chat: Lakes');
  await expect(page.getByText('A mountain lake at dawn please')).toBeVisible();

  await openContextMenu(page, await chat('Lakes'));
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete chat' }).click();
  await expectChat(page, 'Lakes', false);
  await page.reload();
  await expect((await sidebar(page)).getByRole('button', { name: /^Open chat:/ })).toHaveCount(0);
});

test('a chat has its own address that opens it in a new tab', async ({ page, seed }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await expectChat(page, 'Mountain lake');
  const id = new URL(page.url()).searchParams.get('chat');
  expect(id).toBeTruthy();

  const tab = await page.context().newPage();
  await tab.goto(`${seed.url}/chat/${id}`);
  await expect(tab.getByText('A mountain lake at dawn please')).toBeVisible();
  await tab.reload();
  await expect(tab.getByText('A mountain lake at dawn please')).toBeVisible();
  await tab.close();
});

test('stopping a chat cancels its running jobs', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  seed.gpu.scenario.generation = 'hold';
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByText('Stop this chat?')).toBeVisible();
  await page.getByRole('button', { name: 'Stop chat and jobs' }).click();
  const card = page.getByRole('article', { name: 'Text to image request' });
  await expect(card.locator('header').getByText('Cancelled', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Cancelled' })).toHaveCount(0);
});

test('edit an output in Chat or branch its request into Generate', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();

  // Edit on an output stays in Chat and attaches a draft of its request to the next message.
  await page.getByRole('img', { name: 'Generated output' }).click();
  await page
    .getByRole('dialog', { name: 'Saved image' })
    .getByRole('button', { name: /^Edit/ })
    .click();
  await page.getByRole('menuitem', { name: /Edit in Chat.*same seed/ }).click();
  await expect(page.getByText('Draft · same seed · not sent')).toBeVisible();

  await page.getByRole('button', { name: 'Edit request' }).click();
  const choices = page.getByRole('dialog', { name: 'Edit request' });
  await choices.getByRole('button', { name: 'Generate' }).click();
  await choices.getByRole('button', { name: 'Same seed' }).click();
  await expect(page.getByRole('textbox', { name: 'Prompt' })).toHaveValue(
    'A quiet mountain lake at dawn',
  );
  await expect(page.getByRole('combobox', { name: 'Seed mode' })).toHaveValue('fixed');
  await expect(page.getByRole('textbox', { name: 'Starting seed' })).toHaveValue('42');
});

test.describe('without an OpenRouter key', () => {
  test.use({ keys: { openrouterApiKey: null } });

  test('Chat explains how to connect', async ({ page }) => {
    await page.goto('/chat');
    await expect(page.getByText('Add your OpenRouter key in', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: /Admin/ }).last().click();
    await expect(page.getByRole('heading', { name: 'Admin' })).toBeVisible();
  });
});

test('read what the assistant did and mention the request in a message', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: /^Worked for/ }).click();
  await page.getByText('Create request', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copy input' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy result' })).toBeVisible();

  for (let mention = 0; mention < 2; mention++) {
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('button', { name: 'Mention in chat' }).click();
  }
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  const tile = page.getByRole('button', { name: 'View feedback request' });
  await expect(tile).toHaveText(/Text to image\s*1 output/);
  await composer.pressSequentially('Make it warmer');
  await page.reload();
  await expect(tile).toBeVisible();
  await expect(composer).toHaveText('Make it warmer');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('button', { name: 'View attached request', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Text to image' })).toBeVisible();
});

test('Chat says when it cannot reach Seed and reconnects', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();
  const lost = (route: { abort: () => Promise<void> }) => route.abort();
  await page.route('**/api/v1/chats/*', lost);
  await page.route('**/api/v1/chat-config', lost);
  await expect(page.getByText('Can’t reach Seed')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByText('Can’t reach Seed')).toBeVisible();

  await page.unrouteAll();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
});
test('the previous history group keeps focus and open reasoning when a new group starts', async ({
  page,
  seed,
}) => {
  const chat = await seed.api<ChatDetails>('POST', '/api/v1/chats', { mode: 'sfw' });
  const messages: ChatDetails['messages'] = Array.from({ length: 13 }, (_, index) => ({
    id: String(index),
    role: 'assistant',
    text: 'Reply ' + index,
    reasoning_text: 'Reason ' + index,
    assets: [],
    created_at: chat.created_at,
  }));
  let length = 13;
  await page.route('**/api/v1/chats/' + chat.id, (route) =>
    route.fulfill({ json: { ...chat, messages: messages.slice(0, length) } }),
  );
  // Hold intersection delivery so this also exercises a group that becomes the tail
  // before the browser has classified it as visible.
  await page.addInitScript(() => {
    window.IntersectionObserver = class extends IntersectionObserver {
      override observe() {}
    };
  });
  await page.goto('/chat/' + chat.id);
  await expect(page.getByText('Reply 12', { exact: true })).toBeVisible();
  length = 12;
  const summary = page.locator('details summary').last();
  await expect(page.getByText('Reply 11', { exact: true })).toBeVisible();
  await summary.click();
  await expect(page.getByText('Reason 11', { exact: true })).toBeVisible();
  await summary.focus();
  length = 13;
  await expect(page.getByText('Reply 12', { exact: true })).toBeVisible();
  await expect(page.getByText('Reason 11', { exact: true })).toBeVisible();
  await expect(page.locator('details[open] summary')).toBeFocused();
});
