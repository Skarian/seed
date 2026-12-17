import type { Locator, Page } from '@playwright/test';
import { test, expect } from './support/seed.js';
import { fixtureMedia } from './support/fixture-media.js';
import {
  clickInSidebar,
  gate,
  expectChat,
  expectWorkerStatus,
  resizePrompt,
  send,
} from './support/ui.js';

// Writing in Chat: replies, Stop, drafts and workflow badges, input mentions, and requests
// branched from earlier outputs.

const composer = (page: Page) => page.getByRole('combobox', { name: 'Chat message' });
const welcome = 'What shall we create today?';

/** Attaches the fixture image from this device and dismisses the note dialog. */
async function attachImage(page: Page) {
  const { image } = await fixtureMedia();
  await page.getByRole('button', { name: 'Add attachments' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Add files' }).click();
  await (await chooser).setFiles(image);
  const notes = page.getByRole('dialog', { name: 'Describe assets' });
  await notes.getByRole('button', { name: 'Save' }).click();
  await expect(notes).toBeHidden();
}

/** Puts the caret at the end of a one-line editor: End on a keyboard, a tap there on a phone. */
async function toEnd(editor: Locator) {
  const box = await editor.boundingBox();
  if (!box) throw new Error('The editor is not on screen');
  if ((editor.page().viewportSize()?.width ?? 0) >= 1100) {
    await editor.focus();
    return editor.press('End');
  }
  await editor.click({ position: { x: box.width - 4, y: box.height - 4 } });
}

/** Types @ and picks the input with this label from the picker. */
async function mention(page: Page, editor: Locator, label: string) {
  await editor.pressSequentially('@');
  const picker = page.getByRole('listbox', { name: 'Input references' });
  await expect(picker.getByRole('option', { name: label })).toBeVisible();
  await picker.getByRole('option', { name: label }).click();
}

test('edit a queued mention in the composer and restore the previous draft', async ({
  page,
  seed,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 384, height: 832 });
  seed.chat.say('until stopped', { text: 'Resumed' });
  await page.goto('/chat');
  await send(page, 'Think about the scene');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await attachImage(page);
  const editor = composer(page);
  await editor.click();
  await mention(page, editor, 'Image 1');
  await editor.pressSequentially('in winter');
  await page.getByRole('button', { name: 'Steer' }).click();
  const queued = page.getByRole('group', { name: 'Queued message 1 of 1, not sent' });
  const edit = queued.getByRole('button', { name: 'Edit' });
  if (!isMobile) {
    await page.mouse.move(0, 0);
    await expect(edit.locator('..')).toHaveCSS('opacity', '0');
    await queued.hover();
  }
  await expect(edit.locator('..')).toHaveCSS('opacity', '1');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await editor.pressSequentially('Unsent draft');
  await edit.click();
  await expect(queued.getByText('Editing', { exact: true })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Image 1' })).toBeVisible();
  await expect(editor).not.toContainText('asset:');
  await queued.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor).toHaveText('Unsent draft');
  await edit.click();
  await expect(editor.getByRole('button', { name: 'Image 1' })).toBeVisible();
  await toEnd(editor);
  await editor.pressSequentially(' at dusk');
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(editor).toHaveText('Unsent draft');
  await expect(queued).toContainText('in winter at dusk');
  await editor.fill('');
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(page.getByText('Resumed', { exact: true })).toBeVisible();
  await expect(queued).toHaveCount(0);
});

test('steer up to an edit and wait for Update before delivering the rest', async ({
  page,
  seed,
}) => {
  const turn = gate(),
    next = gate();
  seed.chat.say(
    { workflow: 'text-to-image', wait: turn.wait },
    { text: 'First reply', wait: next.wait },
    { text: 'Updated reply' },
  );
  await page.goto('/chat');
  const queued = page.getByRole('group', { name: /Queued message/ });
  try {
    await send(page, 'Think about a lake');
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
    for (const text of ['More mist', 'A blue sky', 'At dusk']) await send(page, text);
    await expect(queued).toHaveCount(3);
    await queued.nth(1).getByRole('button', { name: 'Edit' }).click();
    await expect(composer(page)).toHaveText('A blue sky');
    await composer(page).fill('A grey sky');
    turn.release();
    await expect.poll(() => seed.chat.bodies.length).toBe(2);
    const context = JSON.stringify(seed.chat.bodies.at(-1)?.messages.at(-1));
    expect(context).toContain('More mist');
    expect(context).not.toMatch(/A blue sky|At dusk/);
    await expect(queued).toHaveCount(2);
    const work = page
      .locator('section')
      .filter({ has: page.getByRole('button', { name: /^Working/ }) })
      .last();
    await expect(work).toHaveText(/use_workflow[\s\S]*More mist/);
  } finally {
    turn.release();
    next.release();
  }
  await expect(page.getByText('First reply', { exact: true })).toBeVisible();
  await expect(page.getByText('More mist', { exact: true })).toBeVisible();
  await expect(queued).toHaveCount(2);
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.getByText('Updated reply', { exact: true })).toBeVisible();
  expect(seed.chat.bodies).toHaveLength(3);
  const context = JSON.stringify(seed.chat.bodies.at(-1)?.messages.at(-1));
  expect(context).toMatch(/A grey sky.*At dusk/);
  expect(context).not.toContain('A blue sky');
  await page.reload();
  await page
    .getByRole('button', { name: /^Worked for/ })
    .first()
    .click();
  await expect(page.locator('section').filter({ hasText: 'More mist' }).last()).toHaveText(
    /use_workflow[\s\S]*More mist/,
  );
});

test('removing an edit in another tab leaves the edited text as a draft', async ({
  page,
  seed,
}) => {
  seed.chat.say('until stopped');
  await page.goto('/chat');
  await send(page, 'Think');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await send(page, 'A blue sky');
  const queued = page.getByRole('group', { name: /Queued message/ });
  await queued.getByRole('button', { name: 'Edit' }).click();
  await expect(composer(page)).toHaveText('A blue sky');
  await composer(page).fill('A grey sky');
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  await tab.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(queued).toHaveCount(0);
  await tab.close();
  await expect(page.getByRole('button', { name: 'Steer' })).toBeEnabled();
  await expect(composer(page)).toHaveText('A grey sky');
  await page.reload();
  await expect(composer(page)).toHaveText('A grey sky');
  await expect(queued).toHaveCount(0);
});

test('typing during Send survives chat creation and a failed send restores the draft', async ({
  page,
  seed,
}) => {
  seed.chat.say({ text: 'Received' });
  await page.goto('/chat');
  const first = gate(),
    editor = composer(page);
  await page.route(
    '**/chats/*/messages*',
    async (route) => {
      await first.wait;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await send(page, 'First message');
    await expect(editor).toHaveText('');
    await expect(editor).toBeFocused();
    await page.keyboard.type('Next draft');
  } finally {
    first.release();
  }
  await expect(page.getByText('Received', { exact: true })).toBeVisible();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('Next draft');
  await page.route('**/chats/*/messages*', (route) => route.fulfill({ status: 503 }), { times: 1 });
  await send(page);
  await expect(page.getByText(/Couldn.t send/)).toBeVisible();
  await expect(editor).toHaveText('Next draft');
});

test('send a two-line chat message', async ({ page, seed, hasTouch }) => {
  seed.chat.say({ text: 'Received both lines.' });
  await page.goto('/chat');
  const editor = composer(page);
  await editor.pressSequentially('First line');
  await editor.press(hasTouch ? 'Enter' : 'Shift+Enter');
  await editor.pressSequentially('Second line');
  await expect(editor).toHaveJSProperty('textContent', 'First line\nSecond line');
  if (hasTouch) await page.getByRole('button', { name: 'Send', exact: true }).click();
  else await editor.press('Enter');
  await expect(page.getByText('Received both lines.')).toBeVisible();
});

test('read a reply, stop one, and keep a draft with a workflow badge across chats', async ({
  page,
  seed,
}) => {
  seed.chat.say({
    text:
      'See [the guide](https://example.test/guide), [write to us](mailto:team@example.test) ' +
      'or open [your Library](/library). [Run this](javascript:alert(1)) <b>not bold</b>',
  });
  await page.goto('/chat');
  const reasoning = page.getByRole('button', { name: /^Reasoning (On|Off)$/ });
  await expect(reasoning).toHaveAttribute('aria-pressed', 'false');
  await reasoning.click();
  await send(page, 'Where do I find my images?');
  const reply = page.getByRole('main');
  await expect(reply.getByRole('link', { name: 'the guide' })).toHaveAttribute(
    'href',
    'https://example.test/guide',
  );
  await expect(reply.getByRole('link', { name: 'write to us' })).toHaveAttribute(
    'href',
    'mailto:team@example.test',
  );
  await expect(reply.getByRole('link', { name: 'your Library' })).toHaveAttribute(
    'href',
    '/library',
  );
  await expect(reply.getByText('Run this')).toBeVisible();
  await expect(reply.getByRole('link', { name: 'Run this' })).toHaveCount(0);
  await expect(reply.getByText('<b>not bold</b>')).toBeVisible();
  const first = new URL(page.url()).searchParams.get('chat') ?? '';
  const { version } = await seed.api<{ version: number }>('GET', `/api/v1/chats/${first}`);
  await seed.api('PATCH', `/api/v1/chats/${first}`, { version, title: 'Questions' });
  await expectChat(page, 'Questions');

  // A reply that is still being written stops at once: there is nothing else to cancel.
  seed.chat.say('until stopped');
  await clickInSidebar(page, 'New chat');
  await expect(reasoning).toHaveAttribute('aria-pressed', 'false');
  await send(page, 'A pine forest in fog');
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await stop.click();
  await expect(stop).toBeHidden();
  await expect(page.getByText('Stop this chat?')).toBeHidden();
  await expectChat(page, 'Mountain lake');

  // A workflow typed mid-sentence becomes a badge, and the draft outlives a reload.
  await composer(page).click();
  await composer(page).pressSequentially('Make it a /text-to-image');
  await expect(page.getByRole('listbox', { name: 'Commands' })).toBeVisible();
  await composer(page).pressSequentially(' with snow');
  const badge = composer(page).getByRole('button', { name: 'Remove Text to image' });
  await expect(badge).toBeVisible();
  await page.reload();
  await expect(composer(page)).toContainText('with snow');
  await expect(badge).toBeVisible();
  await badge.click();
  await expect(badge).toBeHidden();
  await expect(composer(page)).toContainText('Make it a with snow');

  // Switching chats shows the chat or a loading state, never the new-chat welcome.
  await page.evaluate((heading) => {
    new MutationObserver(() => {
      if (document.body.textContent?.includes(heading)) document.body.dataset.welcomed = 'yes';
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }, welcome);
  await clickInSidebar(page, 'Open chat: Questions');
  await expect(page.getByRole('link', { name: 'the guide' })).toBeVisible();
  await expect(reasoning).toHaveAttribute('aria-pressed', 'true');
  await clickInSidebar(page, 'Open chat: Mountain lake');
  await expect(composer(page)).toContainText('Make it a with snow');
  await expect(page.getByText('A pine forest in fog')).toBeVisible();
  expect(await page.evaluate(() => document.body.dataset.welcomed)).toBeUndefined();
});

test('mention inputs in a message and in a request, then branch it with the same input', async ({
  page,
  seed,
}) => {
  await seed.rent('image');
  await expectWorkerStatus(page, '1 ready');
  await page.goto('/chat');
  await composer(page).click();
  await composer(page).pressSequentially('/image-to-image');
  await composer(page).press('Enter');
  await attachImage(page);
  await composer(page).click();
  await composer(page).pressSequentially('Make the sky in ');
  await mention(page, composer(page), 'Image 1');
  const sendButton = page.getByRole('button', { name: 'Send' });
  await expect(sendButton).toBeEnabled();

  // Removing the file leaves its mention as a missing input, which holds the message back.
  await page.getByRole('button', { name: 'Remove output.png' }).click();
  const missing = composer(page).getByRole('button', { name: 'Missing input' });
  await expect(missing).toBeVisible();
  await expect(page.getByText('Remove or replace the missing input mentions.')).toBeVisible();
  await expect(sendButton).toBeDisabled();
  await toEnd(composer(page));
  await composer(page).press('Backspace');
  await expect(missing).toBeHidden();
  await attachImage(page);
  await toEnd(composer(page));
  await mention(page, composer(page), 'Image 1');
  await composer(page).pressSequentially('pink');
  await sendButton.click();

  // The request's prompt takes mentions too; a removed input leaves one missing.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Image to image' });
  const prompt = review.getByRole('combobox', { name: 'Prompt' });
  await expect(prompt.getByRole('button', { name: 'Image 1' })).toBeVisible();
  await resizePrompt(prompt);
  const footer = review.locator('footer');
  await expect(footer).toBeInViewport({ ratio: 1 });
  expect(
    await footer.evaluate(
      (el) =>
        (el.previousElementSibling?.getBoundingClientRect().bottom ?? Infinity) <=
        el.getBoundingClientRect().top + 1,
    ),
  ).toBe(true);
  expect(
    await review.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await toEnd(prompt);
  await prompt.pressSequentially(' like ');
  await mention(page, prompt, 'Image 1');
  await expect(prompt.getByRole('button', { name: 'Image 1' })).toHaveCount(2);
  await review.getByRole('button', { name: 'Preview output.png' }).click();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete file' }).click();
  await expect(prompt.getByRole('button', { name: 'Missing input' })).toHaveCount(2);
  // Adding the file back is a new input: the prompt still names the one that was removed.
  await review.getByRole('button', { name: 'Add from this chat' }).click();
  await page
    .getByRole('dialog', { name: 'Add input' })
    .getByRole('button', { name: /^Add / })
    .click();
  await page
    .getByRole('dialog', { name: 'Describe assets' })
    .getByRole('button', { name: 'Save' })
    .click();
  await expect(
    review.getByText('Edit the prompt to replace or remove its missing reference.'),
  ).toBeVisible();
  // Saving would only be refused, so Save waits for the prompt to be fixed.
  await expect(review.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await expect(review.getByRole('button', { name: 'Previous revision' })).toBeHidden();
  await review.getByRole('button', { name: 'Close review' }).click();

  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('img', { name: 'Generated output' })).toBeVisible();

  // A branch draft offers the request's input, and the message mentions the branched request
  // and binds the input mention to it.
  await page.getByRole('button', { name: 'Edit request' }).click();
  await page.getByRole('menuitem', { name: 'Same seed' }).click();
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(page.getByText('Draft · same seed')).toBeVisible();
  await composer(page).click();
  await composer(page).pressSequentially('Again, with ');
  await mention(page, composer(page), 'Image 1');
  const message = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/messages'),
  );
  await send(page);
  const body: unknown = (await message).postDataJSON();
  expect(body).toMatchObject({
    text: expect.stringMatching(/^\[Request 2\]\(request:[^)]+\) Again, with /),
    mention_bindings: [{ token: expect.stringContaining('[Image 1]'), input_id: 'input1' }],
  });
  await expect(
    page.getByRole('button', { name: 'View attached request', exact: true }),
  ).toBeVisible();
});

test('branch a Generate output into a new chat, keeping the draft across a reload', async ({
  page,
  seed,
}) => {
  await seed.create();
  await clickInSidebar(page, /^Activity/);
  const activity = page.getByRole('dialog', { name: 'Activity' });
  await activity.getByRole('button', { name: /^Text to image/ }).click();
  await page.getByRole('button', { name: 'Edit request' }).click();
  await page.getByRole('menuitem', { name: 'Same seed in Chat' }).click();
  const draft = page.getByRole('button', { name: 'View draft request' });
  const thumbnail = page.getByRole('button', { name: 'Preview output', exact: true });
  await expect(thumbnail).toBeVisible();
  await expect(draft).toHaveText(/Text to image\s*1 output/);
  await page.reload();
  await draft.click();
  const details = page.getByRole('dialog', { name: 'Text to image' });
  await expect(details.getByText('A quiet mountain lake at dawn')).toBeVisible();
  await details.getByText('Settings').click();
  await expect(details.getByText('42', { exact: true })).toBeVisible();
  await details.getByRole('button', { name: /^Close/ }).click();

  seed.chat.say({ text: 'Here is the same scene again.' });
  await send(page, 'The same scene in winter');
  await expectChat(page, 'Mountain lake');
  await expect(page.getByRole('article', { name: 'Text to image request' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'View attached request', exact: true }),
  ).toBeVisible();
  await expect(draft).toBeHidden();

  // A draft whose output is gone says so, and can be removed.
  await page.goto('/chat?fromJob=gone&seed=same&outputs=gone');
  await expect(page.getByText('An original output is no longer available.')).toBeVisible();
  await page.getByRole('button', { name: 'Remove draft request' }).click();
  await expect(page.getByText('An original output is no longer available.')).toBeHidden();
});
