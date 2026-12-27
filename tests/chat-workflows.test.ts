// The agent names each request's workflow. Its instructions and tools stay the same in a chat.
import { expect, it } from 'vitest';
import {
  addImage,
  idle,
  partText,
  sse,
  toolCalls,
  withChats,
  type ProviderBody,
  type Studio,
} from './chat-fixture.js';

const names = (body: ProviderBody | undefined) =>
  body?.tools?.map((tool) => tool.function.name) ?? [];
/** Answers the agent's model calls in order, then replies in text. */
function script(requests: ProviderBody[], replies: Array<() => Response>) {
  return (body: ProviderBody) => {
    // The title request has no tools.
    if (!body.tools?.length) return sse({ content: 'Synthetic title' });
    requests.push(body);
    return (replies[requests.length - 1] ?? (() => sse({ content: 'Ready to review.' })))();
  };
}
const call = (name: string, args: unknown) => () =>
  toolCalls([{ id: `${name}-${Math.random()}`, name, args }]);
const videoGuide = 'Write a video prompt for MiniMax H3';
const imageGuide = 'Write the Prompt field for Krea 2 Turbo';
const editGuide = 'Prompt guide for image-to-image';
const still = { workflow: 'text-to-image', prompt: 'A red fox in snow.' };
const clip = { workflow: 'text-to-video', prompt: 'A red fox trots through snow.' };
/** Sends a message and waits for the agent. */
async function say({ chats }: Studio, id: string, text: string, assets: string[] = []) {
  chats.send(id, { version: chats.view(id).version, text, assets });
  const chat = await idle(chats, id);
  expect(chat.error).toBeNull();
  return chat;
}

it('sends the same instructions and tools in every call, and only adds to the conversation', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async (studio) => {
      const { id } = studio.chats.create('sfw');
      await say(studio, id, 'A fox');
      await say(studio, id, 'Now a video of it');
      await say(studio, id, 'Thanks');
      const [first, ...rest] = requests;
      expect.assert(first);
      expect(names(first)).toEqual([
        'create_request',
        'edit_request',
        'read_request',
        'load_edit_guide',
        'read_input',
      ]);
      for (const guide of [imageGuide, videoGuide])
        expect(partText(first, 'system')).toContain(guide);
      expect(partText(first, 'system')).not.toContain(editGuide);
      expect(rest).toHaveLength(2);
      for (const later of rest) {
        expect(later.messages[0]).toEqual(first.messages[0]);
        expect(later.tools).toEqual(first.tools);
      }
      const [, last] = rest;
      expect.assert(last);
      // What the user said, the calls and their results are all still there, in order.
      expect(last.messages.map((m) => m.role)).toEqual([
        'system',
        'user',
        'assistant',
        'tool',
        'user',
        'assistant',
        'tool',
        'user',
      ]);
      expect(JSON.stringify(last.messages.slice(0, 7))).toContain(clip.prompt);
    },
    script(requests, [
      call('create_request', { ...still, reply: 'A fox is ready.' }),
      call('create_request', { ...clip, reply: 'The video is ready.' }),
    ]),
  );
});

it('ends the turn with the reply of the last call, and one review holds both workflows', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async (studio) => {
      const { id } = studio.chats.create('sfw');
      const chat = await say(studio, id, 'A still and a clip of a fox');
      expect(requests).toHaveLength(1);
      expect(chat.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Both are ready.' });
      expect(chat.groups).toHaveLength(1);
      const cards = chat.groups[0]?.cards ?? [];
      expect(cards.map((c) => [c.workflow, c.revisions[0]?.request.count])).toEqual([
        ['text-to-image', 5],
        ['text-to-video', 3],
      ]);
    },
    script(requests, [
      () =>
        toolCalls([
          { id: 'one', name: 'create_request', args: still },
          { id: 'two', name: 'create_request', args: { ...clip, reply: 'Both are ready.' } },
        ]),
    ]),
  );
});

it('goes on when a call fails, and never leaves a saved request without a reply', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async (studio) => {
      const { id } = studio.chats.create('sfw');
      const chat = await say(studio, id, 'Two foxes');
      expect(requests).toHaveLength(3);
      expect(chat.messages.at(-1)?.text).toBe('Ready for you to review.');
      expect(chat.messages.at(-1)?.transcript?.state).toBe('completed');
    },
    script(requests, [
      () =>
        toolCalls([
          { id: 'bad', name: 'create_request', args: { ...still, seed: 'fox' } },
          { id: 'good', name: 'create_request', args: { ...clip, reply: 'Both are ready.' } },
        ]),
      call('create_request', still),
      () => sse({ content: '' }),
    ]),
  );
});

it('gives the edit guide once, and takes a missing picture list from the prompt', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async (studio) => {
      await addImage(studio, 'lake');
      await addImage(studio, 'boat');
      const { id } = studio.chats.create('sfw');
      let chat = await say(studio, id, 'Put the boat on the lake', ['lake', 'boat']);
      expect(chat.groups[0]?.cards[0]?.revisions[0]?.request.references).toMatchObject([
        { asset_id: 'lake', role: 'source' },
        { asset_id: 'boat', role: 'reference' },
      ]);
      chat = await say(studio, id, 'Darker');
      expect(chat.groups[0]?.cards[0]).toMatchObject({
        workflow: 'image-to-image',
        revisions: [{ number: 1 }, { number: 2 }],
      });
      expect(requests).toHaveLength(2);
      for (const body of requests) expect(partText(body).split(editGuide)).toHaveLength(2);
    },
    script(requests, [
      call('create_request', {
        workflow: 'image-to-image',
        prompt: 'The lake of [[input1]] with the boat of [[input2]].',
        reply: 'Ready.',
      }),
      () =>
        call('edit_request', {
          request_id: requestId(requests),
          prompt: 'The lake of [[input1]] with the boat of [[input2]] at night.',
          reply: 'Darker now.',
        })(),
    ]),
  );
});
/** The id of the first request in the newest state of the chat. */
const requestId = (requests: ProviderBody[]) =>
  /"requests":\[\{"id":"([^"]+)"/.exec(
    partText(requests.at(-1)!).split('Current state').at(-1)!,
  )?.[1];

it('asks the agent to read an edit guide or an old request before it writes the prompt', () => {
  const requests: ProviderBody[] = [];
  let first = '';
  return withChats(
    async (studio) => {
      const { chats, store } = studio;
      const { id } = chats.create('sfw');
      let chat = await say(studio, id, 'A fox');
      first = chat.groups[0]?.cards[0]?.id ?? '';
      await chats.decide(id, first, 1, 'approved');
      // As after a restart: the conversation has no calls, only words.
      const saved = store.get(id);
      for (const run of saved.runs) delete run.history;
      store.save(saved);
      chat = await say(studio, id, 'A dog');
      const dog = chat.groups.at(-1)?.cards[0]?.id ?? '';
      await chats.decide(id, dog, 1, 'approved');
      chat = await say(studio, id, 'The fox again, but at night');
      expect(partText(requests.at(-1)!, 'tool')).toContain('Not saved yet');
      expect(chat.groups.at(-1)?.cards[0]).toMatchObject({
        based_on: { card_id: first },
        revisions: [{ request: { prompt: 'A red fox in snow at night.' } }],
      });
    },
    script(requests, [
      call('create_request', { ...still, reply: 'Ready.' }),
      call('create_request', { ...still, prompt: 'A dog.', reply: 'Ready.' }),
      ...[1, 2].map(
        () => () =>
          call('edit_request', {
            request_id: first,
            prompt: 'A red fox in snow at night.',
            reply: 'Ready.',
          })(),
      ),
    ]),
  );
});

it('summarizes the older part of a long conversation and keeps the recent part word for word', () => {
  const requests: ProviderBody[] = [],
    summaries: ProviderBody[] = [];
  let summary = '';
  const long = (n: number) => `Message ${n}. ` + 'x'.repeat(15_000);
  return withChats(
    async (studio) => {
      const { id } = studio.chats.create('sfw');
      for (let n = 1; n <= 16; n++) await say(studio, id, long(n));
      expect(summaries).toHaveLength(0);
      // A failed summary leaves the whole conversation in place.
      await say(studio, id, long(17));
      expect(partText(requests.at(-1)!)).toContain('Message 1.');
      summary = 'The user wants ink drawings.';
      await say(studio, id, 'And now?');
      const sent = partText(requests.at(-1)!);
      expect(sent).toContain(summary);
      expect(sent).not.toContain('Message 1.');
      expect(sent).toContain('Message 17.');
      expect(partText(summaries.at(-1)!)).toContain('Message 1.');
      await say(studio, id, 'Thanks');
      expect(summaries).toHaveLength(2);
      expect(partText(requests.at(-1)!)).toContain(summary);
      expect(studio.chats.view(id).messages.filter((m) => m.role === 'user')).toHaveLength(19);
    },
    (body) => {
      if (JSON.stringify(body.messages[0]).includes('Summarize the earlier Seed conversation')) {
        summaries.push(body);
        return sse({ content: summary });
      }
      return script(requests, [])(body);
    },
  );
});
