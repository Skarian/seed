// Chat conversations: titles, streaming, attempts, provider context and nearby checks.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { it, expect } from 'vitest';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import { listAssets } from '../server/library/routes.js';
import { isRecord } from '../server/core/storage.js';
import { requestTools } from '../server/chat/request-actions.js';
import {
  preserveChatLabels,
  validateChatReferences,
  type ChatUpdate,
} from '../server/chat/store.js';
import { initializeChatPrompts, chatPromptSnapshot } from '../server/chat/prompts.js';
import { compactConversation, settingsOnlyMessage } from '../server/chat/context.js';
import {
  drafted,
  flatRequest,
  idle,
  request,
  scripted,
  sse,
  withChats,
  type ProviderBody,
} from './chat-fixture.js';

const titled = (body: ProviderBody) =>
  JSON.stringify(body.messages[0]).includes('Generate a concise chat title');
it('shipped prompt copies are editable, preserved and loaded next run', () =>
  withChats(({ paths }) => {
    const directory = initializeChatPrompts(paths),
      file = path.join(directory, 'chat/standard.md');
    const first = chatPromptSnapshot(paths, 'sfw', 'text-to-image');
    writeFileSync(file, 'My custom instructions');
    initializeChatPrompts(paths);
    const next = chatPromptSnapshot(paths, 'sfw', 'text-to-image');
    expect(readFileSync(file, 'utf8')).toBe('My custom instructions');
    expect(next.hash).not.toBe(first.hash);
    expect(next.system).toContain('My custom instructions');
    expect(first.system).not.toContain('My custom instructions');
  }));

it('filters exact modes before pagination and preserves media when deleting chat', () =>
  withChats(async ({ db, chats }) => {
    for (let i = 0; i < 70; i++)
      db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
        'asset-' + String(i),
        'image',
        'Image',
        'media/originals/' + String(i),
        JSON.stringify({ mode: i < 60 ? 'nsfw' : 'sfw' }),
        String(i).padStart(4, '0'),
      );
    expect(listAssets(db, '', 50, 'sfw')).toHaveLength(10);
    expect(listAssets(db, '', 50, 'nsfw')).toHaveLength(50);
    await chats.delete(chats.create('sfw').id);
    expect(listAssets(db, '', 100)).toHaveLength(70);
  }));

it('filters Library media type before pagination', () =>
  withChats(({ db }) => {
    for (let i = 0; i < 60; i++)
      db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
        'kind-' + String(i),
        i === 0 ? 'video' : 'image',
        'Media',
        'media/originals/' + String(i),
        '{}',
        String(i).padStart(4, '0'),
      );
    expect(listAssets(db, '', 50, 'sfw', 'video').map((a) => a.id)).toEqual(['kind-0']);
    expect(listAssets(db, '', 50, 'sfw', 'image')).toHaveLength(50);
  }));

it('late job saves cannot erase a chat cancellation fence', () =>
  withChats(async ({ jobs }) => {
    const result = await jobs.submit(
      { ...request, workflow: 'text-to-image', mode: 'sfw' },
      'fixture-submission-123',
    );
    const stale = jobs.get(result.jobs[0]!.id)!;
    jobs.stopJobs([stale.id]);
    stale.error = 'Late transfer response';
    jobs.save(stale);
    expect(jobs.get(stale.id)!.state).toBe('cancelled');
  }));

it('reference reordering preserves meaning and removal needs prompt correction', () => {
  const references = ['a', 'b'].map((id) => ({
    id,
    asset_id: id,
    kind: 'image' as const,
    role: 'reference' as const,
  }));
  const previous: GenerationRequest = {
    ...request,
    workflow: 'reference-to-video',
    mode: 'sfw',
    prompt: '<Picture 1> beside <Picture 2>',
    references,
  };
  expect(
    preserveChatLabels(previous, { ...previous, references: [...references].reverse() }).prompt,
  ).toBe('<Picture 2> beside <Picture 1>');
  const removed = preserveChatLabels(previous, { ...previous, references: references.slice(1) });
  expect(() => validateChatReferences(removed)).toThrow('missing reference');
});

it('compacts older dialogue while retaining recent turns and the original history', async () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    text: String(i) + ': ' + 'x'.repeat(4000),
  }));
  const inputs: string[] = [];
  const result = await compactConversation(history, undefined, (input) => {
    inputs.push(input);
    return Promise.resolve(
      'Owner wants a blue landscape; approval must come from application state.',
    );
  });
  expect(inputs).toHaveLength(1);
  expect(inputs[0]).toContain('earlier_messages');
  expect(result.summary?.through).toBe(12);
  expect(result.recent).toEqual(history.slice(12));
  expect(history).toHaveLength(20);
  await compactConversation(history, result.summary, () =>
    Promise.reject(Error('Should reuse summary')),
  );
});

it('only skips images for unambiguous settings changes', () => {
  for (const text of [
    'Set seed to 42',
    'Please change the output count to 3.',
    'Generate 2 variations',
    'Change aspect ratio to 9:16',
  ])
    expect(settingsOnlyMessage(text)).toBe(true);
  for (const text of [
    'Set seed to 42 and add fog',
    'Make it brighter',
    'What was in that picture?',
    'Generate 2 variations of the face',
  ])
    expect(settingsOnlyMessage(text)).toBe(false);
});

it('generates a title in a separate tool-free call from only the first message', () =>
  scripted(async ({ chats, titleRequests }) => {
    let chat = chats.create('sfw');
    expect(chat.reasoning).toBe(false);
    chats.send(chat.id, {
      version: chat.version,
      text: 'Create a quiet mountain landscape',
      assets: [],
    });
    chat = await idle(chats, chat.id);
    expect(titleRequests).toHaveLength(1);
    const [title] = titleRequests;
    expect(title?.max_tokens).toBe(128);
    expect(title?.reasoning).toEqual({ enabled: false });
    expect(title?.tools ?? []).toHaveLength(0);
    expect(title?.messages).toHaveLength(2);
    expect(JSON.stringify(title?.messages[1])).toContain('Create a quiet mountain landscape');
    expect(chat.title).toBe('Quiet Mountain Landscape');
    chats.send(chat.id, { version: chat.version, text: 'Now add mist', assets: [] });
    await idle(chats, chat.id);
    expect(titleRequests).toHaveLength(1);
  }));

it('preserves a manual title set before the first message', () =>
  scripted(async ({ chats, titleRequests }) => {
    let chat = chats.create('sfw');
    chat = chats.settings(chat.id, chat.version, { title: 'My project' });
    chats.send(chat.id, { version: chat.version, text: 'Create a mountain', assets: [] });
    chat = await idle(chats, chat.id);
    expect(chat.title).toBe('My project');
    expect(titleRequests).toHaveLength(0);
  }));

it('a delayed title never overwrites a manual rename', () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return withChats(
    async ({ chats }) => {
      try {
        let chat = chats.create('sfw');
        chats.send(chat.id, { version: chat.version, text: 'First message', assets: [] });
        chat = await idle(chats, chat.id);
        chat = chats.settings(chat.id, chat.version, { title: 'Keep this name' });
        release();
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(chats.view(chat.id).title).toBe('Keep this name');
      } finally {
        release();
      }
    },
    async (body) => {
      const title = titled(body);
      if (title) await gate;
      return sse({ content: title ? 'Automatic title' : 'Answer' });
    },
  );
});

it('publishes incremental assistant text before the completed chat snapshot', () =>
  scripted(async ({ chats }) => {
    const c = chats.create('sfw');
    const updates: ChatUpdate[] = [];
    const off = chats.subscribe(c.id, (update) => updates.push(update));
    chats.send(c.id, { version: c.version, text: 'Hello', assets: [] });
    await idle(chats, c.id);
    off();
    expect(
      updates.some(
        (v) => v.activity === 'thinking' && v.stream_message?.text === 'Ready for review.',
      ),
    ).toBe(true);
    expect(updates.at(-1)).toMatchObject({ activity: 'idle', partial: '' });
  }));

it('keeps Seed field guidance in tool results without reflecting the submitted id', () =>
  scripted(async (studio) => {
    const marker = 'privateTool7462';
    const chat = await drafted(studio, 'Check the request', [
      { operation: 'revise', request_id: marker, changes: { prompt: marker } },
    ]);
    const step = chat.messages.at(-1)?.transcript?.steps.find((s) => s.kind === 'tool');
    const result = studio.store
      .get(chat.id)
      .runs.at(-1)
      ?.messages.filter(isRecord)
      .find((m) => m.role === 'toolResult');
    for (const value of [step?.result, result?.content]) {
      expect(JSON.stringify(value)).toContain('Request not found');
      expect(JSON.stringify(value)).not.toContain(marker);
    }
  }));
it('surfaces rejected tool calls even when the model falsely claims success', () =>
  scripted(async (studio) => {
    const c = await drafted(studio, 'A candid puppy photo', [
      { operation: 'create', request: { ...request, seed: 'puppy_snapshot_01' } },
    ]);
    expect(c.groups).toHaveLength(0);
    expect(studio.jobs.all()).toHaveLength(0);
    expect(c.error).toBeNull();
    expect(c.messages.at(-1)?.transcript?.state).toBe('failed');
    expect(
      c.messages.at(-1)?.transcript?.steps.some((s) => s.kind === 'tool' && s.state === 'failed'),
    ).toBe(true);
    expect(c.messages.some((m) => m.role === 'event' && m.text.includes('tool failed'))).toBe(
      false,
    );
    const tools = studio.requests[0]?.tools ?? [];
    for (const tool of tools)
      expect(tool.function.parameters.properties).not.toHaveProperty('size');
    const { properties } = tools.find((t) => t.function.name === 'create_request')!.function
      .parameters;
    expect(properties).not.toHaveProperty('duration_seconds');
    expect(properties.seed?.pattern).toContain('random');
  }));

it('records rejected and successful attempts separately with exact arguments and timings', () =>
  scripted(async ({ chats, queue, store }) => {
    let c = chats.create('sfw');
    const invalid = { ...request, seed: 'invalid' };
    queue.push([{ operation: 'create', request: invalid }], [{ operation: 'create', request }]);
    chats.send(c.id, {
      version: c.version,
      text: 'Prepare a landscape',
      assets: [],
      workflow: 'text-to-image',
    });
    c = await idle(chats, c.id);
    const turn = c.messages.at(-1)!.transcript!,
      tools = turn.steps.filter((s) => s.kind === 'tool');
    expect(turn.state).toBe('completed');
    expect(Date.parse(turn.ended_at!)).toBeGreaterThanOrEqual(Date.parse(turn.started_at));
    expect(tools.map((s) => s.state)).toEqual(['failed', 'succeeded']);
    expect(tools[0]!.input).toEqual(flatRequest(invalid));
    expect(tools[1]!.input).toEqual(flatRequest(request));
    expect(tools.every((s) => s.ended_at && s.result)).toBe(true);
    expect(c.messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
    expect(c.messages.some((m) => m.text.includes('A request tool failed'))).toBe(false);
    expect(c.error).toBeNull();
    expect(store.get(c.id).messages.at(-1)?.transcript).toEqual(turn);
  }));

it('keeps a saved proposal reviewable when the model response times out', () =>
  scripted(async ({ chats, queue, store }) => {
    let c = chats.create('sfw');
    queue.push(
      [{ operation: 'create', request }],
      new Error('Request timed out. private-provider-7462'),
    );
    chats.send(c.id, {
      version: c.version,
      text: 'Create a scene',
      assets: [],
      workflow: 'text-to-image',
    });
    c = await idle(chats, c.id);
    expect(c.error).toContain('timed out');
    expect(c.error).not.toContain('configuration');
    expect(JSON.stringify(store.get(c.id))).not.toContain('private-provider-7462');
    expect(c.groups[0]!.state).toBe('reviewing');
    expect(c.groups[0]!.cards[0]!.revisions).toHaveLength(1);
  }));

it('a failed stream observer cannot turn a committed request into a failed tool save', () =>
  withChats(async ({ chats, store }) => {
    let chat = chats.create('sfw');
    chat = chats.settings(chat.id, chat.version, { title: 'Save fixture' });
    const turn = { id: chat.id, epoch: chat.epoch, runId: 'test-run' };
    const [create] = requestTools(store, turn, [])('text-to-image');
    const unsubscribe = store.subscribe(chat.id, () => {
      throw Error('Stream consumer disconnected');
    });
    const result = await create!.execute('save-once', { prompt: 'A red fox in a forest.' });
    unsubscribe();
    expect(chats.view(chat.id).groups.flatMap((g) => g.cards)).toHaveLength(1);
    expect(result.details).toMatchObject({ ok: true, saved: true, revision: 1 });
  }));
