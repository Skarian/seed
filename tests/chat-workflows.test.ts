// The agent chooses each request's workflow, loading one workflow guide at a time.
import { expect, it } from 'vitest';
import {
  addImage,
  idle,
  partText,
  sse,
  toolCalls,
  withChats,
  type ProviderBody,
} from './chat-fixture.js';

const names = (body: ProviderBody | undefined) =>
  body?.tools?.map((tool) => tool.function.name) ?? [];
const createSchema = (body: ProviderBody | undefined) =>
  body?.tools?.find((tool) => tool.function.name === 'create_request')?.function.parameters
    .properties ?? {};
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

it('starts with no workflow, and use_workflow loads one guide and switches the request tools', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async ({ chats }) => {
      const c = chats.create('sfw');
      chats.send(c.id, { version: c.version, text: 'Waves crashing on a lighthouse', assets: [] });
      const done = await idle(chats, c.id);
      expect(done.error).toBeNull();
      const [first, second] = requests;
      // No guide or request schema is loaded until the agent picks a workflow.
      expect(names(first)).toEqual(['use_workflow', 'create_request', 'edit_request']);
      expect(createSchema(first)).toEqual({});
      expect(partText(first!, 'system')).toContain('Workflows. Choose one');
      expect(partText(first!, 'system')).not.toContain(videoGuide);
      expect(partText(first!, 'system')).not.toContain(imageGuide);
      // The guide arrives as the tool result, and the next call offers that workflow's tools.
      expect(names(second)).toEqual(['use_workflow', 'create_request', 'edit_request']);
      expect(createSchema(second)).toHaveProperty('duration_seconds');
      expect(partText(second!, 'toolResult') + JSON.stringify(second!.messages)).toContain(
        videoGuide,
      );
      expect(JSON.stringify(second!.messages)).not.toContain(imageGuide);
      expect(done.groups[0]!.cards.map((card) => card.workflow)).toEqual(['text-to-video']);
    },
    script(requests, [
      call('use_workflow', { workflow: 'text-to-video' }),
      call('create_request', { prompt: 'Waves crash against a lighthouse at dusk.' }),
    ]),
  );
});

it('a request made in the same reply as use_workflow is saved in the new workflow', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async ({ chats }) => {
      const c = chats.create('sfw');
      chats.send(c.id, {
        version: c.version,
        text: 'A video of waves',
        assets: [],
        workflow: 'text-to-image',
      });
      const done = await idle(chats, c.id);
      expect(done.groups[0]!.cards.map((card) => card.workflow)).toEqual(['text-to-video']);
    },
    script(requests, [
      () =>
        toolCalls([
          { id: 'use', name: 'use_workflow', args: { workflow: 'text-to-video' } },
          { id: 'make', name: 'create_request', args: { prompt: 'Waves at dusk.' } },
        ]),
    ]),
  );
});

it('a slash command starts the message in its workflow with that guide loaded', () => {
  const requests: ProviderBody[] = [];
  return withChats(
    async ({ chats }) => {
      const c = chats.create('sfw');
      chats.send(c.id, {
        version: c.version,
        text: '/text-to-image a red kite',
        assets: [],
        workflow: 'text-to-image',
      });
      const done = await idle(chats, c.id);
      expect(names(requests[0])).toEqual(['use_workflow', 'create_request', 'edit_request']);
      expect(createSchema(requests[0])).not.toHaveProperty('duration_seconds');
      expect(partText(requests[0]!, 'system')).toContain(imageGuide);
      expect(partText(requests[0]!, 'system')).not.toContain(videoGuide);
      expect(done.groups[0]!.cards[0]!.workflow).toBe('text-to-image');
      // The command applies to that message only: the chat keeps no workflow of its own.
      expect(done).not.toHaveProperty('workflow');
    },
    script(requests, [call('create_request', { prompt: 'A red kite over green hills.' })]),
  );
});

it('one review holds requests from two workflows, and each is edited in its own', () => {
  const requests: ProviderBody[] = [];
  /** The still's id, read when the agent asks to edit it. */
  let stillId = () => '';
  return withChats(
    async ({ chats }) => {
      let c = chats.create('sfw');
      stillId = () => chats.view(c.id).groups[0]?.cards[0]?.id ?? '';
      chats.send(c.id, {
        version: c.version,
        text: 'A still and a clip of a fox',
        assets: [],
        workflow: 'text-to-image',
      });
      c = await idle(chats, c.id);
      expect(c.error).toBeNull();
      const [still, clip] = c.groups[0]!.cards;
      expect([still!.workflow, clip!.workflow]).toEqual(['text-to-image', 'text-to-video']);
      expect(c.groups[0]!.cards.map((card) => card.revisions[0]!.request.count)).toEqual([5, 3]);
      expect(c.groups).toHaveLength(1);
      const refused = JSON.stringify(requests.at(-1)!.messages);
      expect(refused).toContain('This request is text-to-image');
      expect(refused).not.toContain('or create a new request');
      expect(still!.revisions).toHaveLength(1);
    },
    script(requests, [
      call('create_request', { prompt: 'A red fox in snow.' }),
      call('use_workflow', { workflow: 'text-to-video' }),
      call('create_request', { prompt: 'A red fox trots through snow.' }),
      () =>
        toolCalls([
          {
            id: 'wrong-workflow',
            name: 'edit_request',
            args: { request_id: stillId(), prompt: 'A red fox in deep snow.' },
          },
        ]),
    ]),
  );
});

it.each([false, true])('keeps image edit feedback in its workflow (queued: %s)', (queued) => {
  const requests: ProviderBody[] = [];
  const video = { workflow: 'reference-to-video' as const };
  const inputs = [{ asset: 'input1' }];
  let id = '';
  return withChats(
    async (studio) => {
      const { chats, store } = studio;
      await addImage(studio, 'lake');
      let c = chats.create('sfw');
      chats.send(c.id, {
        version: c.version,
        text: 'Animate and edit',
        assets: ['lake'],
        ...video,
      });
      c = await idle(chats, c.id);
      const cards = c.groups[0]?.cards;
      expect(cards?.map((card) => card.workflow)).toEqual(['reference-to-video', 'image-to-image']);
      const image = cards?.[1];
      expect.assert(image);
      id = image.id;
      if (queued)
        c = chats.send(c.id, {
          version: c.version,
          text: 'Discuss the clip',
          assets: [],
          ...video,
        });
      chats.send(c.id, {
        version: c.version,
        text: `[Request 2](request:${id}) Make it darker`,
        assets: [],
      });
      c = await idle(chats, c.id);
      expect(store.get(c.id).runs.at(-1)?.workflow).toBe('image-to-image');
      expect(names(requests.at(-1))).not.toContain('use_workflow');
      expect(c.groups[0]?.cards[1]?.revisions.at(-1)).toMatchObject({
        number: 2,
        request: { workflow: 'image-to-image' },
      });
      chats.send(c.id, {
        version: c.version,
        text: `/reference-to-video [Request 2](request:${id}) Animate this`,
        assets: [],
        ...video,
      });
      await idle(chats, c.id);
      expect(store.get(c.id).runs.at(-1)?.workflow).toBe(video.workflow);
      expect(names(requests.at(-1))).toContain('use_workflow');
    },
    script(requests, [
      call('create_request', { prompt: 'Animate [[input1]]', inputs }),
      call('use_workflow', { workflow: 'image-to-image' }),
      call('create_request', { prompt: 'Add mist', inputs }),
      () => sse({ content: 'Ready' }),
      ...(queued ? [() => sse({ content: 'A clip' })] : []),
      call('use_workflow', video),
      () => call('edit_request', { request_id: id, prompt: 'Darker mist' })(),
    ]),
  );
});
