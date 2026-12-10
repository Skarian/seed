import type { Page } from '@playwright/test';
import { test, expect } from './support/seed.js';
import { expectWorkerStatus } from './support/ui.js';

/** Sends a chat message, choosing a workflow with its slash command first. */
async function send(page: Page, text: string, workflow = '/text-to-image') {
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.click();
  await composer.pressSequentially(workflow);
  await expect(page.getByRole('listbox', { name: 'Commands' })).toBeVisible();
  await composer.press('Enter');
  await composer.pressSequentially(text);
  await composer.press('Enter');
}

test('describe an image, approve the request and get the result', async ({ page }) => {
  await page.goto('/chat');
  await expect(page.getByRole('heading', { name: 'What shall we create today?' })).toBeVisible();
  await send(page, 'A mountain lake at dawn please');
  await expect(page.getByText('I prepared the request.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open chat: Mountain lake' })).toBeVisible();

  await page.getByRole('button', { name: 'Approve' }).click();
  const workers = page.getByRole('dialog');
  await workers.getByRole('checkbox', { name: /RTX PRO 6000/ }).check();
  await workers.getByRole('button', { name: /Start 1 worker/ }).click();
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();

  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();
  await page.goto('/library');
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toBeVisible();
});

test('revise a request before deciding on it', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: 'Edit request' }).click();
  const review = page.getByRole('dialog');
  await review.getByRole('textbox', { name: 'Prompt' }).fill('A mountain lake at night');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review.getByText('2/2')).toBeVisible();
  await review.getByRole('button', { name: 'Close review' }).click();

  await page.getByRole('button', { name: 'Deny' }).click();
  await expect(page.getByText('Denied')).toBeVisible();
});

test('rename, switch and delete chats', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  const first = page.getByRole('button', { name: 'Open chat: Mountain lake' });
  await expect(first).toBeVisible();

  await first.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('Chat title').fill('Lakes');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: 'Open chat: Lakes' })).toBeVisible();

  await page.getByRole('button', { name: 'New chat' }).click();
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.pressSequentially('An unsent thought');
  await page.getByRole('button', { name: 'Open chat: Lakes' }).click();
  await expect(page.getByText('A mountain lake at dawn please')).toBeVisible();

  await page.getByRole('button', { name: 'Open chat: Lakes' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete chat' }).click();
  await expect(page.getByRole('button', { name: 'Open chat: Lakes' })).toBeHidden();
  await page.reload();
  await expect(page.getByRole('button', { name: /^Open chat:/ })).toHaveCount(0);
});

test('a chat has its own address that opens it in a new tab', async ({ page, seed }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await expect(page.getByRole('button', { name: 'Open chat: Mountain lake' })).toBeVisible();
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
  await expect(page.getByRole('button', { name: 'Cancelled' })).toBeVisible();
});

test('branch a finished request into Generate with the same seed', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();

  await page.getByRole('button', { name: 'Create another request' }).click();
  await page.getByRole('button', { name: 'Branch in Generate' }).click();
  await page.getByRole('button', { name: 'Same seed' }).click();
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

test('read what the assistant did and send feedback with the request', async ({ page }) => {
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: /^Worked for/ }).click();
  await page.getByText('Create request', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copy input' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy result' })).toBeVisible();

  await page.getByRole('button', { name: 'Edit request' }).click();
  await page.getByRole('button', { name: '↩ Provide feedback' }).click();
  await expect(page.getByRole('button', { name: 'View feedback request' })).toBeVisible();
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  await composer.pressSequentially('Make it warmer');
  await composer.press('Enter');
  await page.getByRole('button', { name: 'View attached request' }).click();
  await expect(page.getByText('Request sent with this message · revision 1')).toBeVisible();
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
