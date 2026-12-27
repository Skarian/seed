// What a chat turn sends the provider: images, prior attempts and mention bindings.
import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { registerChats } from '../server/chat/routes.js';
import {
  addImage,
  idle,
  images,
  partText,
  request,
  scripted,
  sse,
  toolCalls,
  withChats,
  type ProviderBody,
  type Studio,
} from './chat-fixture.js';

/** A reference-to-video chat, already titled, over these Library images. */
async function referenceChat(studio: Studio, ids: string[]) {
  for (const id of ids) await addImage(studio, id);
  const c = studio.chats.create('sfw');
  return studio.chats.settings(c.id, c.version, { title: 'Context fixture' });
}
it('keeps an attached picture in the conversation once, and shows an old request again each turn', () =>
  scripted(async (studio) => {
    const { chats, db, requests, store } = studio;
    let c = await referenceChat(studio, ['reference']);
    const stored = store.get(c.id);
    db.prepare(
      "UPDATE assets SET metadata_json=json_set(metadata_json,'$.prompt',?) WHERE id=?",
    ).run('Amber reeds in the foreground', 'reference');
    db.prepare('INSERT INTO asset_notes VALUES (?,?,0)').run('reference', 'Keep the crop wide');
    stored.groups = [
      {
        id: 'prior',
        state: 'released',
        after_message_id: null,
        cards: [
          {
            id: 'card',
            workflow: 'reference-to-video',
            revisions: [
              {
                number: 1,
                decision: 'approved',
                job_ids: [],
                notes: { reference: 'Green scene' },
                request: {
                  ...request,
                  mode: 'sfw',
                  workflow: 'reference-to-video',
                  references: [
                    { id: 'ref', asset_id: 'reference', kind: 'image', role: 'first_frame' },
                  ],
                },
              },
            ],
          },
        ],
      },
    ];
    db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(JSON.stringify(stored), c.id);
    const last = () => requests.at(-1)!;
    chats.send(c.id, { version: c.version, text: 'Add mist to the scene', assets: ['reference'] });
    c = await idle(chats, c.id);
    expect(c.error).toBeNull();
    expect(images(last())).toHaveLength(1);
    expect(c.asset_manifest[0]?.metadata).not.toHaveProperty('prompt');
    expect(c.asset_manifest[0]?.note).toBe('Keep the crop wide');
    expect(partText(last())).toContain('Amber reeds in the foreground');
    expect(partText(last())).toContain('Keep the crop wide');
    expect(partText(last())).toContain('first_frame');
    const attached = 'Attached file: ';
    for (const text of ['Make the background darker', 'Set seed to 42']) {
      chats.send(c.id, { version: c.version, text, assets: [] });
      c = await idle(chats, c.id);
      expect(images(last())).toHaveLength(1);
      expect(partText(last()).split(attached)).toHaveLength(2);
      expect(partText(last())).toContain('Add mist to the scene');
      expect(partText(last())).toContain('A quiet landscape');
      // Only the newest message carries the state of the chat.
      expect(partText(last()).split('Current state of the chat')).toHaveLength(2);
    }
  }));

it('a mentioned request brings only its own images, not those of the latest review', () =>
  scripted(async (studio) => {
    const { chats, db, requests, store } = studio;
    const ids = ['old', ...Array.from({ length: 9 }, (_, i) => `new${i}`)];
    let c = await referenceChat(studio, ids);
    const stored = store.get(c.id);
    const group = (id: string, assets: string[]) => ({
      id,
      state: 'released' as const,
      after_message_id: null,
      cards: [
        {
          id,
          workflow: 'reference-to-video' as const,
          revisions: [
            {
              number: 1,
              decision: 'approved' as const,
              job_ids: [],
              notes: {},
              request: {
                ...request,
                mode: 'sfw' as const,
                workflow: 'reference-to-video' as const,
                references: assets.map((asset) => ({
                  id: asset,
                  asset_id: asset,
                  kind: 'image' as const,
                  role: 'reference' as const,
                })),
              },
            },
          ],
        },
      ],
    });
    stored.groups = [group('first', ['old']), group('latest', ids.slice(1))];
    db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(JSON.stringify(stored), c.id);
    chats.send(c.id, { version: c.version, text: '[Request 1](request:first) Again', assets: [] });
    c = await idle(chats, c.id);
    expect(c.error).toBeNull();
    expect(images(requests.at(-1)!)).toHaveLength(1);
  }));

it('remembers a rejected call, its reason and the picture in later messages', () => {
  const requests: ProviderBody[] = [];
  const invalid = {
    workflow: 'reference-to-video',
    prompt: 'privateChat7462 [[input1]]',
    size: '720p',
    inputs: [{ asset: 'input1' }],
  };
  return withChats(
    async (studio) => {
      const { chats } = studio;
      let chat = await referenceChat(studio, ['person']);
      const turn = async (text: string, assets: string[] = []) => {
        chats.send(chat.id, { version: chat.version, text, assets });
        chat = await idle(chats, chat.id);
        return requests.at(-1)!;
      };
      await turn('Animate the person waving', ['person']);
      expect(chat.groups.flatMap((g) => g.cards)).toEqual([]);
      expect(
        chat.messages
          .at(-1)
          ?.transcript?.steps.some((s) => s.kind === 'tool' && s.state === 'failed'),
      ).toBe(true);
      const retry = await turn('Try again');
      expect(images(retry)).toHaveLength(1);
      expect(partText(retry)).toContain('Input input1:');
      expect(partText(retry, 'tool')).toContain('size');
      expect(partText(retry, 'tool')).not.toContain('privateChat7462');
      expect(partText(retry, 'assistant')).toContain('I could not save the request.');
    },
    (body) => {
      requests.push(body);
      return requests.length === 1
        ? toolCalls([{ id: 'rejected-create', name: 'create_request', args: invalid }])
        : sse({ content: 'I could not save the request.' });
    },
  );
});

it('skips chat updates between response end and close and releases the subscription', () =>
  withChats(async ({ chats }) => {
    const chat = chats.create('sfw');
    const app = Fastify();
    const subscribe = chats.subscribe.bind(chats);
    const released = vi.fn<() => void>();
    vi.spyOn(chats, 'subscribe').mockImplementation((id, listener) =>
      released.mockImplementation(subscribe(id, listener)),
    );
    registerChats(app, chats, () => true);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const response = new Promise<import('node:http').ServerResponse>((resolve) =>
        app.server.once('request', (_, res) => resolve(res)),
      );
      const client = await fetch(address + '/api/v1/chats/' + chat.id + '/events');
      const stream = await response;
      const error = vi.fn();
      stream.on('error', error);
      const write = vi.spyOn(stream, 'write');
      const updated = chats.settings(chat.id, chat.version, { title: 'Updated' });
      expect(write).toHaveBeenCalledOnce();
      stream.end();
      chats.settings(chat.id, updated.version, { title: 'Saved after end' });
      await client.text();

      expect(error).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledOnce();
      expect(released).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  }));

it('accepts UI mention bindings over HTTP, retains history and resolves source tokens in the real provider context', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async (studio) => {
      const { chats } = studio;
      const chat = await referenceChat(studio, ['first', 'second']);
      const app = Fastify();
      registerChats(app, chats, () => true);
      const text = 'Move [Picture 1](asset:second) toward [Picture 2](asset:first).';
      try {
        const response = await app.inject({
          method: 'POST',
          url: `/api/v1/chats/${chat.id}/messages`,
          payload: {
            version: chat.version,
            text,
            assets: ['first', 'second'],
            mention_bindings: [
              { token: '[Picture 1](asset:second)', asset_id: 'second' },
              { token: '[Picture 2](asset:first)', asset_id: 'first' },
            ],
          },
        });
        expect(response.statusCode).toBe(200);
        const user = (await idle(chats, chat.id)).messages.find((m) => m.role === 'user');
        expect(user?.text).toBe(text);
        expect(user?.mention_bindings?.map((b) => b.asset_id)).toEqual(['second', 'first']);
        const provider = requests.at(-1)!;
        expect(partText(provider)).toContain('Move [[input2]] toward [[input1]].');
        expect(images(provider)).toHaveLength(2);
      } finally {
        await app.close();
      }
    },
    (body) => {
      requests.push(body);
      return sse({ content: 'References understood.' });
    },
  );
});

it('steers with a new attachment and its input handle before the next model call', async () => {
  const calls: ProviderBody[] = [];
  let follow = () => {},
    save = () => {},
    saved = '';
  await withChats(
    async (studio) => {
      const chat = await referenceChat(studio, ['lake']);
      const { chats } = studio;
      save = () => (saved = JSON.stringify(studio.store.get(chat.id).runs[0]?.history));
      follow = () =>
        chats.send(chat.id, {
          version: chats.view(chat.id).version,
          text: 'Use [Picture 1](asset:lake)',
          assets: ['lake'],
        });
      chats.send(chat.id, { version: chat.version, text: 'Start', assets: [] });
      const done = await idle(chats, chat.id);
      expect(done.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant']);
      const second = calls[1];
      if (!second) throw Error('Missing second model call');
      expect(images(second)).toHaveLength(1);
      expect(partText(second)).toContain('Use [[input1]]');
      // Saved while the turn still ran, so a restart would not lose it.
      expect(saved).toContain('Use [[input1]]');
    },
    (body) => {
      calls.push(body);
      save();
      if (calls.length > 1) return sse({ content: 'Done' });
      follow();
      return toolCalls([{ id: 'guide', name: 'load_edit_guide', args: {} }]);
    },
  );
});
