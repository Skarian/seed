import { expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { allCards, latest } from '../server/chat/store.js';
import { loraEntry } from './local-fixture.js';
import {
  addImage,
  drafted,
  idle,
  images,
  partText,
  request,
  scripted,
  sse,
  toolCalls,
  withChats,
  type ProviderBody,
} from './chat-fixture.js';

const answer = (content: string, id?: string) => sse({ content }, 'stop', id);
const create = (prompt: string) => ({ id: prompt, name: 'create_request', args: { prompt } });
it('keeps a large reply ordered and accounts for each call once', () => {
  let calls = 0;
  return withChats(
    async ({ chats, store }) => {
      const chat = chats.create('sfw');
      chats.send(chat.id, {
        version: chat.version,
        text: 'Ten landscapes',
        workflow: 'text-to-image',
        assets: [],
      });
      const done = await idle(chats, chat.id);
      expect(done.error).toBeNull();
      expect(allCards(done).map((c) => latest(c).request.prompt)).toEqual(
        Array.from({ length: 10 }, (_, i) => 'Scene ' + i + '.'),
      );
      const { accounting } = store.get(chat.id).runs[0] ?? {};
      expect(accounting?.map((a) => a.id)).toEqual(['start', 'end']);
      expect(accounting?.[1]?.outputTokens).toBe(8);
    },
    (body) => {
      if (!body.tools?.length) return answer('Title');
      if (calls++ === 0)
        return toolCalls(
          Array.from({ length: 10 }, (_, i) => create('Scene ' + i + '.')),
          'start',
        );
      const chunks = [
        {
          choices: [{ index: 0, delta: { content: 'Ready' }, finish_reason: 'stop' }],
        },
        { id: 'end', choices: [], usage: { completion_tokens: 8 } },
      ];
      return new Response(
        chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  );
});

it('uses the chosen older card for feedback and questions a dropped thing', () => {
  let first = '',
    stage = 0;
  const turns: ProviderBody[] = [];
  return withChats(
    async ({ chats }) => {
      let c = chats.create('sfw');
      const send = async (text: string) => {
        chats.send(c.id, { version: c.version, text, workflow: 'text-to-image', assets: [] });
        c = await idle(chats, c.id);
        expect(c.error).toBeNull();
      };
      await send('A cat in a red coat');
      const card = allCards(c)[0];
      expect.assert(card);
      first = card.id;
      c = await chats.decide(c.id, first, 1, 'approved');
      await send('Give it a blue hat');
      await send('[Request 1](request:' + first + ') Where is the cat?');
      const newest = allCards(c).at(-1);
      expect.assert(newest);
      expect(newest.based_on?.card_id).toBe(first);
      expect(latest(newest).request.prompt).toBe('A cat in full view in a red coat.');
      expect(partText(requiredTurn(turns, 4)).split('"feedback":').at(-1)).toContain(first);
      expect(partText(requiredTurn(turns, 4)).split('"feedback":').at(-1)).not.toContain(
        'blue hat',
      );
      expect(JSON.stringify(turns[5]?.messages)).toContain('your new prompt drops it');
    },
    (body) => {
      if (!body.tools?.length) return answer('Title');
      turns.push(body);
      const n = stage++;
      if (n === 0) return toolCalls([create('A cat in a red coat.')]);
      if (n === 2 || n === 4 || n === 5)
        return toolCalls([
          {
            id: 'edit' + n,
            name: 'edit_request',
            args: {
              request_id: first,
              prompt:
                n === 2
                  ? 'A cat in a red coat and a blue hat.'
                  : n === 4
                    ? 'A red coat.'
                    : 'A cat in full view in a red coat.',
            },
          },
        ]);
      return answer('Ready');
    },
  );
});
function requiredTurn(turns: ProviderBody[], index: number) {
  const turn = turns[index];
  expect.assert(turn);
  return turn;
}

it('includes the first trigger of a selected LoRA once, when it fits', () => {
  let index = 0;
  return withChats(
    async ({ chats, paths }) => {
      const entry = { ...loraEntry('ink', 'image', 'a'), trigger_words: ['inkstyle', 'other'] };
      writeFileSync(path.join(paths.config, 'loras.json'), JSON.stringify([entry]));
      const c = chats.create('sfw');
      chats.send(c.id, {
        version: c.version,
        text: 'Ink drawing',
        assets: [],
        workflow: 'text-to-image',
      });
      const done = await idle(chats, c.id);
      expect(allCards(done).map((card) => latest(card).request.prompt)).toEqual([
        'inkstyle, Landscape.',
        'INKSTYLE, a river.',
        'x'.repeat(5000),
      ]);
    },
    (body) => {
      if (!body.tools?.length) return answer('Title');
      if (index++ === 0)
        return toolCalls([
          {
            id: 'ink',
            name: 'create_request',
            args: {
              prompt: 'Landscape.',
              loras: [{ id: 'ink', revision: 'a'.repeat(64), scale: 1 }],
            },
          },
        ]);
      if (index === 2) return toolCalls([create('INKSTYLE, a river.'), create('x'.repeat(5000))]);
      return answer('Done');
    },
  );
});

it('labels each discussed result in card order and shares the twelve-picture budget', () =>
  scripted(async (studio) => {
    const { chats, jobs, requests } = studio;
    let c = await drafted(studio, 'Many pictures', [
      { operation: 'create', request: { ...request, count: 13 } },
    ]);
    const first = allCards(c)[0];
    expect.assert(first);
    c = await chats.decide(c.id, first.id, 1, 'approved');
    const approved = allCards(c)[0];
    expect.assert(approved);
    for (const [i, id] of latest(approved).job_ids.entries()) {
      const job = jobs.get(id);
      expect.assert(job);
      const asset = 'output-' + i;
      await addImage(studio, asset);
      jobs.save({ ...job, state: 'completed', outputs: [asset] });
    }
    chats.send(c.id, {
      version: c.version,
      text: '[Request 1](request:' + first.id + ') Check the results',
      assets: [],
    });
    c = await idle(chats, c.id);
    const body = requests.at(-1);
    expect.assert(body);
    expect(images(body)).toHaveLength(12);
    const content = body.messages.find((m) => m.role === 'user')?.content;
    expect.assert(Array.isArray(content));
    for (let i = 0; i < 12; i++) {
      expect(content[2 * i + 1]?.text).toContain(
        'Finished result ' + (i + 1) + ' of 13 of request ' + first.id + ' (input' + (i + 1) + ')',
      );
      expect(content[2 * i + 2]?.type).toBe('image_url');
    }
    expect(partText(body)).toContain('"reason":"visual_budget"');
    chats.send(c.id, {
      version: c.version,
      text: '[Request 1](request:' + first.id + ') Set seed to 42',
      assets: [],
    });
    await idle(chats, c.id);
    expect(images(requiredTurn(requests, requests.length - 1))).toHaveLength(0);
  }));
