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
  turnPayload,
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
/** The provider answers the first turn with this rejected create, then replies. */
function rejectedFirst(requests: ProviderBody[], args: unknown) {
  return (body: ProviderBody) => {
    requests.push(body);
    return requests.length === 1
      ? toolCalls([{ id: 'rejected-create', name: 'create_request', args }])
      : sse({ content: 'I could not save the request.' });
  };
}

it('reattaches request images on follow-ups, deduplicates them, and retains settings without images', () =>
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
    expect(partText(last())).toContain('Green scene');
    expect(partText(last())).toContain('first_frame');
    chats.send(c.id, { version: c.version, text: 'Make the background darker', assets: [] });
    c = await idle(chats, c.id);
    expect(images(last())).toHaveLength(1);
    expect(partText(last())).not.toContain('Amber reeds in the foreground');
    chats.send(c.id, { version: c.version, text: 'Set seed to 42', assets: [] });
    c = await idle(chats, c.id);
    expect(images(last())).toHaveLength(0);
    expect(partText(last())).toContain('Green scene');
    expect(partText(last())).toContain('A quiet landscape');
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

it('a follow-up after rejected create restores real images and the failed attempt, while settings-only keeps the context without images', () => {
  const requests: ProviderBody[] = [];
  const invalid = {
    prompt: 'privateChat7462 [[input1]]',
    size: '720p',
    inputs: [{ asset: 'input1' }],
  };
  const attempt = { tool: 'create_request', input: invalid, saved: false };
  return withChats(
    async (studio) => {
      const { chats } = studio;
      let chat = await referenceChat(studio, ['person']);
      const turn = async (text: string, assets: string[] = []) => {
        const index = requests.length;
        chats.send(chat.id, {
          version: chat.version,
          text,
          assets,
          workflow: 'reference-to-video',
        });
        chat = await idle(chats, chat.id);
        return requests[index]!;
      };
      const first = await turn('Animate the person waving', ['person']);
      expect(chat.groups.flatMap((g) => g.cards)).toEqual([]);
      expect(
        chat.messages
          .at(-1)
          ?.transcript?.steps.some((s) => s.kind === 'tool' && s.state === 'failed'),
      ).toBe(true);
      expect(images(first)).toHaveLength(1);
      const retry = await turn('Try again');
      expect(images(retry)).toHaveLength(1);
      const context = turnPayload(retry);
      expect(partText(retry)).toContain('Input input1:');
      expect(context.visual_evidence_in_order).toEqual([{ asset_id: 'person', type: 'image' }]);
      expect(context.last_attempt).toMatchObject(attempt);
      expect(JSON.stringify(context.last_attempt?.result)).toContain('size');
      expect(JSON.stringify(context.last_attempt?.result)).not.toContain('privateChat7462');
      expect(chat.groups.flatMap((g) => g.cards)).toEqual([]);
      expect(turnPayload(await turn('Please try once more')).last_attempt).toMatchObject(attempt);
      const settings = await turn('Set seed to 42');
      expect(images(settings)).toEqual([]);
      expect(turnPayload(settings).visual_evidence_in_order).toEqual([]);
      expect(turnPayload(settings).assets.some((a) => a.id === 'person')).toBe(true);
      expect(turnPayload(settings).conversation.some((m) => m.text === 'Set seed to 42')).toBe(
        true,
      );
    },
    rejectedFirst(requests, invalid),
  );
});

it('does not resurrect an old failed request after a new attachment conversation boundary', () => {
  const requests: ProviderBody[] = [];
  const old = { prompt: 'Old photo.', size: '720p', inputs: [{ asset: 'input1' }] };
  return withChats(
    async (studio) => {
      const { chats } = studio;
      let chat = await referenceChat(studio, ['old', 'new']);
      for (const [text, assets] of [
        ['Animate this old photo.', ['old']],
        ['Different idea. Look at this new photo and wait for my scene.', ['new']],
        ['Now animate that new photo with a gentle camera push.', []],
      ] as const) {
        chats.send(chat.id, {
          version: chat.version,
          text,
          assets: [...assets],
          workflow: 'reference-to-video',
        });
        chat = await idle(chats, chat.id);
      }
      const next = turnPayload(requests.at(-1)!);
      expect(next.visual_evidence_in_order).toEqual([{ asset_id: 'new', type: 'image' }]);
      expect(next.last_attempt).toBeUndefined();
    },
    rejectedFirst(requests, old),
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
        const sent = turnPayload(provider).conversation.find((m) => m.role === 'user');
        expect(sent?.text).toBe('Move [[input2]] toward [[input1]].');
        expect(sent?.mention_bindings?.map((b) => b.source_handle)).toEqual(['input2', 'input1']);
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
  let follow = () => {};
  await withChats(
    async (studio) => {
      const chat = await referenceChat(studio, ['lake']);
      const { chats } = studio;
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
    },
    (body) => {
      calls.push(body);
      if (calls.length > 1) return sse({ content: 'Done' });
      follow();
      return toolCalls([
        { id: 'workflow', name: 'use_workflow', args: { workflow: 'image-to-image' } },
      ]);
    },
  );
});
