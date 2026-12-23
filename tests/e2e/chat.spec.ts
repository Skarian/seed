import type { ChatDetails } from '../../shared/contracts/chat.js';
import { test, expect } from './support/seed.js';
import {
  clickInSidebar,
  gate,
  expectChat,
  expectWorkerStatus,
  openContextMenu,
  prompt,
  send,
  stopReply,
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
  await workers.getByRole('button', { name: 'Start', exact: true }).click();
  await workers.getByRole('button', { name: 'Close GPU workers' }).click();

  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();
  await openContextMenu(page, page.getByRole('article', { name: 'Text to image request' }));
  await page.getByRole('menuitem', { name: 'Provide feedback' }).click();
  const thumbnail = page.getByRole('button', { name: 'Preview output', exact: true });
  await expect(page.getByRole('form', { name: 'Message' }).locator(thumbnail)).toBeVisible();
  await send(page, 'Keep this composition');
  await expect(page.getByRole('button', { name: 'View attached request' })).toBeVisible();
  await expect(thumbnail).toBeVisible();
  await page.goto('/library');
  await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toBeVisible();
});

test('switching modes restores the chat for that mode', async ({ page }) => {
  await prompt(page).fill('Standard draft');
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await expect(page).toHaveURL(/chat\?chat=/);
  const original = page.url();
  // Switching reloads the page and keeps the phone drawer open.
  const logo = async () => (await sidebar(page)).getByRole('button', { name: 'Seed', exact: true });
  let reload = page.waitForEvent('load');
  await (await logo()).click({ delay: 1000 });
  await reload;
  await expect(page.getByRole('button', { name: 'Seed', exact: true })).toBeVisible();
  await expect(await logo()).toContainText('🌶️');
  await expect(page).toHaveURL(/\/chat$/);
  await page.goto('/');
  await expect(prompt(page)).toHaveValue('');
  await page.goto(original);
  await expect(page.getByRole('heading', { name: 'What shall we create today?' })).toBeVisible();
  reload = page.waitForEvent('load');
  await (await logo()).press('Enter', { delay: 1000 });
  await reload;
  await expect(await logo()).not.toContainText('🌶️');
  await expect(page).toHaveURL(original);
  await page.goto('/');
  await expect(prompt(page)).toHaveValue('Standard draft');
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

  const card = page.getByRole('article', { name: 'Text to image request' });
  await expect(card).toHaveCount(1);
  await expect(card).not.toContainText('2/2');
  await card.getByRole('button', { name: 'Review request' }).click();
  await review.getByRole('button', { name: 'Previous revision' }).click();
  await review.getByRole('button', { name: 'Restore revision' }).click();
  await card.getByRole('button', { name: 'Review request' }).click();
  await expect(review.getByText('3/3')).toBeVisible();
  await review.getByRole('button', { name: 'Close review' }).click();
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

test.describe('while a request is generating', () => {
  test.beforeEach(async ({ page, seed, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 384, height: 824 });
    await seed.rent('image');
    await expectWorkerStatus(page, '1 ready');
    seed.gpu.scenario.generation = 'hold';
    await page.goto('/chat');
    await send(page, 'A mountain lake at dawn please');
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(
      page.getByRole('article').getByRole('button', { name: 'Running', exact: true }),
    ).toBeVisible();
  });

  for (const steer of [true, false])
    test(
      steer
        ? 'steer between tool and model calls'
        : 'deliver pending messages together after the turn ends',
      async ({ page, seed }) => {
        const { wait, release } = gate();
        seed.chat.say(steer ? { workflow: 'text-to-image', wait } : { text: 'First reply', wait }, {
          text: 'Batch reply',
        });
        const before = seed.chat.bodies.length;
        const pending = page.getByRole('button', { name: 'Remove', exact: true });
        try {
          await send(page, 'Think about the next scene');
          for (const text of ['Green trees', 'More mist', 'At sunset']) await send(page, text);
          await expect(pending).toHaveCount(3);
          await send(page, 'Discard this');
          await expect(pending).toHaveCount(4);
          await expect(
            page.getByRole('group', { name: 'Queued message 4 of 4, not sent' }),
          ).toBeVisible();
          await page.reload();
          await pending.last().click();
          const second = page.getByRole('group', { name: 'Queued message 2 of 3, not sent' });
          await second.getByRole('button', { name: 'Edit' }).click();
          const editor = page.getByRole('combobox', { name: 'Chat message' });
          await expect(editor).toHaveText('More mist');
          await editor.press('End');
          await editor.pressSequentially(' at dawn');
          await page.getByRole('button', { name: 'Update', exact: true }).click();
          await expect(second).toContainText('More mist at dawn');
          await expect(pending).toHaveCount(3);
          expect(seed.chat.bodies.length).toBe(before + 1);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
        } finally {
          release();
        }
        await expect(page.getByText('Batch reply')).toBeVisible();
        await expect(pending).toHaveCount(0);
        expect(seed.chat.bodies.length).toBe(before + 2);
        const messages = seed.chat.bodies.at(-1)?.messages ?? [];
        const context = JSON.stringify(messages.at(-1));
        expect(context).toMatch(/Green trees.*More mist at dawn.*At sunset/);
        expect(context).not.toContain('Discard this');
        expect(messages.at(-2)?.role === 'tool').toBe(steer);
        await expect(page.getByRole('button', { name: /^Worked for/ })).toHaveCount(steer ? 2 : 3);
        await page
          .getByRole('article')
          .getByRole('button', { name: 'Cancel', exact: true })
          .click();
        await expect(
          page.getByRole('article').getByRole('button', { name: 'Cancelled', exact: true }),
        ).toBeVisible();
      },
    );

  test('Stop leaves messages pending until Resume and the job completes', async ({
    page,
    seed,
  }) => {
    const before = seed.chat.bodies.length;
    seed.chat.say('until stopped', { text: 'Resumed reply' });
    await send(page, 'Consider another scene');
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    const submit = page.getByRole('button', { name: 'Steer', exact: true });
    await expect(stop).toBeVisible();
    await expect(submit).toHaveCount(0);
    await page.getByRole('combobox', { name: 'Chat message' }).pressSequentially('Keep the water');
    await expect(stop).toHaveCount(0);
    await submit.click();
    await send(page, 'Remove this one');
    const pending = page.getByRole('button', { name: 'Remove', exact: true });
    await expect(pending).toHaveCount(2);
    const stopRequest = gate();
    await page.route('**/chats/*/stop', async (route) => {
      await stopRequest.wait;
      await route.continue();
    });
    await stopReply(page);
    try {
      await expect(page.getByRole('button', { name: 'Stopping…' })).toBeDisabled();
    } finally {
      stopRequest.release();
    }
    await expect(page.getByRole('button', { name: 'Resume' })).toBeEnabled();
    await page.reload();
    await expect(pending).toHaveCount(2);
    await pending.last().click();
    await expect(pending).toHaveCount(1);
    expect(seed.chat.bodies.length).toBe(before + 1);
    await expect(
      page.getByRole('group', { name: 'Queued message 1 of 1, not sent' }),
    ).toBeVisible();
    await page
      .getByRole('form', { name: 'Message' })
      .getByRole('button', { name: 'Resume' })
      .click();
    await expect(page.getByText('Resumed reply')).toBeVisible();
    await expect(pending).toHaveCount(0);
    const context = JSON.stringify(seed.chat.bodies.at(-1)?.messages);
    expect(context).toContain('Keep the water');
    expect(context).not.toContain('Remove this one');
    await expect(
      page.getByRole('article').getByRole('button', { name: 'Running', exact: true }),
    ).toBeVisible();
    seed.gpu.scenario.generation = 'ok';
    await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();
  });

  test('delete while thinking and receive the running output in Library', async ({
    page,
    seed,
  }) => {
    seed.chat.say('until stopped');
    await send(page, 'Consider another angle');
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    await send(page, 'Keep the lake');
    await expect(page.getByRole('group', { name: /Queued message/ })).toBeVisible();
    const calls = seed.chat.bodies.length;
    await openContextMenu(
      page,
      (await sidebar(page)).getByRole('button', { name: /Open chat: Mountain lake/ }),
    );
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Delete chat' }).click();
    await expectChat(page, 'Mountain lake', false);
    seed.gpu.scenario.generation = 'ok';
    await page.goto('/library');
    await expect(page.getByRole('button', { name: 'Generated image', exact: true })).toBeVisible();
    expect(seed.chat.bodies).toHaveLength(calls);
  });
});

test('branch from a chat output or its request card', async ({ page, seed }) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  await page.goto('/chat');
  await send(page, 'A mountain lake at dawn please');
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();

  const { wait, release } = gate();
  seed.chat.say({ text: 'Thinking it over', wait });
  await send(page, 'Think about the next scene');
  try {
    await page.getByRole('button', { name: 'Edit request' }).click();
    await page.getByRole('menuitem', { name: 'New seed' }).click();
    await expect(page.getByText(/Wait for the current turn/)).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByText('Draft · new seed')).toBeVisible();
  await page.getByRole('button', { name: 'Remove draft request' }).click();
  await send(page, 'A second scene');
  const approvals = page.getByRole('button', { name: 'Approve', exact: true });
  await expect(approvals).toBeVisible();

  // Edit on an output stays in Chat and attaches a draft of its request to the next message.
  await page.getByRole('img', { name: 'Generated output' }).click();
  await page
    .getByRole('dialog', { name: 'Saved image' })
    .getByRole('button', { name: /^Edit/ })
    .click();
  await page.getByRole('menuitem', { name: 'Same seed' }).click();
  await expect(page.getByText('Draft · same seed')).toBeVisible();

  await page.getByRole('button', { name: 'Edit request' }).click();
  const choices = page.getByRole('menu');
  await expect(choices.getByRole('menuitem')).toHaveCount(2);
  await choices.getByRole('menuitem', { name: 'New seed' }).click();
  await expect(page.getByText('Draft · new seed')).toBeVisible();
  seed.chat.say({ text: 'Ready for review.' });
  const message = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith('/messages'),
  );
  await send(page, 'Keep this version');
  expect((await message).postDataJSON()).toMatchObject({
    text: expect.stringMatching(/^\[Request 3\]\(request:/),
  });
  await expect(approvals).toHaveCount(2);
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
    await page.getByRole('button', { name: 'Provide feedback' }).click();
  }
  const composer = page.getByRole('combobox', { name: 'Chat message' });
  const tile = page.getByRole('button', { name: 'View feedback request' });
  await expect(tile).toHaveText(/Text to image\s*1 output/);
  await composer.pressSequentially('Make it warmer');
  await page.reload();
  await expect(tile).toBeVisible();
  await expect(composer).toHaveText('Make it warmer');
  await send(page);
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
