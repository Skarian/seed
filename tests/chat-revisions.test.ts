import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { it, expect } from 'vitest';
import { requestTools } from '../server/chat/request-actions.js';
import { addImage, drafted, idle, request, scripted } from './chat-fixture.js';

it('Edit request on one output keeps the request quantity; a new edit request uses the default', () =>
  scripted(async (studio) => {
    const { chats, jobs, store } = studio;
    const chat = await drafted(studio, 'Four images', [
      { operation: 'create', request: { ...request, count: 4 } },
    ]);
    const card = chat.groups[0]?.cards[0];
    expect.assert(card);
    await chats.decide(chat.id, card.id, 1, 'approved');
    const job = jobs.all()[1];
    expect.assert(job);
    await addImage(studio, 'scene');
    jobs.save({ ...job, state: 'completed', outputs: ['scene'] });
    const draft = chats.branch([job.id], false, true);
    const branched = draft.groups.at(-1)?.cards[0]?.revisions[0]?.request;
    expect(branched).toMatchObject({ count: 4, seed: job.seed });
    expect(branched?.resolved_seeds).toBeUndefined();
    const current = store.get(chat.id);
    store.collectOutputs(current);
    store.save(current);
    const tools = requestTools(store, { id: chat.id, epoch: chat.epoch, runId: 'edit' }, [
      { handle: 'input1', kind: 'image', asset_id: 'scene' },
    ]);
    const [blank] = tools('text-to-image');
    expect.assert(blank);
    expect((await blank.execute('new', { prompt: 'A lake' })).details.request.batch_size).toBe(5);
    const args = { prompt: 'Add mist', inputs: [{ asset: 'input1' }] };
    const [create] = tools('image-to-image');
    expect.assert(create);
    expect((await create.execute('edit', args)).details.request.batch_size).toBe(5);
    expect(
      (await create.execute('override', { ...args, batch_size: 1 })).details.request.batch_size,
    ).toBe(1);
  }));

it('restoring an old revision keeps prior copies and requires new approval', () =>
  scripted(async (studio) => {
    const { chats } = studio;
    let c = await drafted(studio);
    const card = c.groups[0]!.cards[0]!;
    chats.revise(c.id, card.id, 1, { ...request, prompt: 'Second revision' });
    await chats.decide(c.id, card.id, 2, 'denied');
    c = chats.restore(c.id, card.id, 1, request);
    const restored = c.groups.at(-1)!.cards[0]!;
    expect(c.groups.at(-1)!.after_message_id).toBe(c.messages.at(-1)!.id);
    expect(restored.revisions).toHaveLength(3);
    expect(restored.revisions.at(-1)).toMatchObject({
      number: 3,
      decision: 'undecided',
      request: { prompt: request.prompt },
    });
    expect(c.groups[0]!.cards[0]!.revisions).toHaveLength(2);
  }));

it('retries only the selected output as an unsubmitted chat review', () =>
  scripted(async (studio) => {
    const { chats, jobs } = studio;
    let c = await drafted(studio, 'Two images', [
      { operation: 'create', request: { ...request, count: 2 } },
    ]);
    const card = c.groups[0]!.cards[0]!;
    await chats.decide(c.id, card.id, 1, 'approved');
    const original = jobs.all()[1]!;
    original.state = 'failed';
    jobs.save(original);
    c = chats.repeat(c.id, card.id, { revision: 1, fresh: false, job_id: original.id });
    const revision = c.groups.at(-1)!.cards[0]!.revisions[0]!;
    expect(revision.request.count).toBe(1);
    expect(revision.request.seed).toBe(original.seed);
    expect(revision.request.resolved_seeds).toEqual([original.seed]);
    expect(revision.decision).toBe('undecided');
    expect(revision.job_ids).toEqual([]);
    expect(jobs.all()).toHaveLength(2);
    // A retry while a review is open joins that review.
    c = chats.repeat(c.id, card.id, { revision: 1, fresh: true, job_id: original.id });
    expect(c.groups).toHaveLength(2);
    expect(c.groups.at(-1)!.cards[1]!.revisions[0]!.request.seed).toBe('random');
    expect(jobs.all()).toHaveLength(2);
  }));

it('branches Generate into a new chat and Chat back into its original conversation', () =>
  scripted(async (studio) => {
    const { chats, jobs } = studio;
    const submitted = await jobs.submit(
      { ...request, workflow: 'text-to-image', mode: 'sfw' },
      'branch-generated-123',
    );
    const job = submitted.jobs[0]!;
    const created = chats.branch([job.id], false);
    expect(created.groups[0]!.cards[0]!.revisions[0]).toMatchObject({
      decision: 'undecided',
      job_ids: [],
      request: { count: 1, seed: job.seed },
    });
    expect(jobs.all()).toHaveLength(1);
    const c = await drafted(studio, 'An image');
    await chats.decide(c.id, c.groups[0]!.cards[0]!.id, 1, 'approved');
    const fromChat = jobs.all().find((j) => j.source?.chat_id === c.id)!;
    const branched = chats.branch([fromChat.id], true);
    expect(branched.id).toBe(c.id);
    expect(branched.groups.at(-1)!.cards[0]!.revisions[0]!.request.seed).toBe('random');
    chats.send(c.id, { version: branched.version, text: 'Hold on', assets: [] });
    const branch = () => chats.branch([fromChat.id], false);
    expect(branch).toThrow('Wait for the current turn');
    await idle(chats, c.id);
    const group = branched.groups.at(-1);
    const appended = branch().groups.at(-1);
    expect(appended?.id).toBe(group?.id);
    expect(appended?.cards[0]).toEqual(group?.cards[0]);
    expect(appended?.cards[1]?.revisions[0]?.request.seed).toBe(fromChat.seed);
    for (let i = 2; i < 16; i++) branch();
    expect(branch).toThrow('Review full');
    expect(chats.view(c.id).groups.at(-1)?.cards).toHaveLength(16);
    expect(jobs.all()).toHaveLength(2);
  }));

it('anchors replacements below replies and keeps only the latest revision approvable', () =>
  scripted(async (studio) => {
    const { chats, queue, jobs } = studio;
    let c = await drafted(studio, 'Two scenes', [
      { operation: 'create', request },
      { operation: 'create', request: { ...request, prompt: 'Sibling' } },
    ]);
    const [a, b] = c.groups[0]!.cards;
    const originalAnchor = a!.revisions[0]!.after_message_id;
    expect(originalAnchor).toBe(c.messages.at(-1)!.id);
    await chats.decide(c.id, b!.id, 1, 'approved');
    c = chats.view(c.id);
    queue.push([{ operation: 'revise', request_id: a!.id, changes: { prompt: 'Updated scene' } }]);
    chats.send(c.id, {
      version: c.version,
      text: `[Request 1](request:${a!.id}) Change this scene`,
      assets: [],
    });
    c = await idle(chats, c.id);
    expect(c.groups[0]!.cards).toHaveLength(2);
    const revised = c.groups[0]!.cards[0]!;
    expect(revised.revisions).toHaveLength(2);
    expect(revised.revisions[0]!.after_message_id).toBe(originalAnchor);
    expect(revised.revisions[1]!.after_message_id).toBe(c.messages.at(-1)!.id);
    expect(c.groups[0]!.cards[1]!.revisions[0]!.decision).toBe('approved');
    await expect(chats.decide(c.id, a!.id, 1, 'approved')).rejects.toThrow(
      'Review the current completed proposal.',
    );
    // The approved sibling started at once.
    expect(jobs.all()).toHaveLength(1);
    c = chats.revise(c.id, a!.id, 2, { ...request, prompt: 'Manual change' });
    expect(c.groups[0]!.cards[0]!.revisions[2]!.after_message_id).toBe(c.messages.at(-1)!.id);
    await chats.decide(c.id, a!.id, 3, 'approved');
    expect(jobs.all()).toHaveLength(2);
    chats.stop(c.id);
  }));

it('explains reference labels and ids instead of leaving the model to guess', () =>
  scripted(async (studio) => {
    const { store } = studio,
      c = await drafted(studio),
      previous = c.groups[0]!.cards[0]!.revisions[0]!.request;
    expect(() =>
      store.request(
        store.get(c.id),
        'reference-to-video',
        {
          ...request,
          prompt: 'Use <Picture 1>',
          output: { aspect: '16:9', size: '768p', duration_seconds: 5 },
          references: [
            { id: 'image1', asset_id: 'i', kind: 'image', role: 'first_frame' },
            {
              id: 'video1',
              asset_id: 'v',
              kind: 'video',
              role: 'reference',
              range: { start_seconds: 0, duration_seconds: 3 },
            },
          ],
        },
        previous,
      ),
    ).toThrow('Valid prompt labels are <Video 1>');
  }));

it('edits prompts with a full replacement while preserving other settings', () =>
  scripted(async (studio) => {
    const { chats, queue } = studio;
    let c = await drafted(studio, 'A scene');
    const card = c.groups[0]!.cards[0]!;
    queue.push([
      { operation: 'revise', request_id: card.id, changes: { prompt: 'A softly lit landscape' } },
    ]);
    chats.send(c.id, {
      version: c.version,
      text: `[Request 1](request:${card.id}) Soften the lighting`,
      assets: [],
    });
    c = await idle(chats, c.id);
    expect(c.groups[0]!.cards[0]!.revisions.at(-1)!.request).toMatchObject({
      ...request,
      output: { aspect: '16:9', size: 'image-768' },
      prompt: 'A softly lit landscape',
    });
  }));

it('makes a change to a request that already ran a new request based on it, with a new seed', () =>
  scripted(async (studio) => {
    const { chats, queue, jobs } = studio;
    let c = await drafted(studio, 'Create a scene', [
      { operation: 'create', request: { ...request, seed: '7' } },
    ]);
    const card = c.groups[0]!.cards[0]!;
    await chats.decide(c.id, card.id, 1, 'approved');
    for (const job of jobs.all()) jobs.save({ ...job, state: 'failed' });
    c = chats.view(c.id);
    queue.push([
      { operation: 'revise', request_id: card.id, changes: { prompt: 'A misty landscape' } },
    ]);
    chats.send(c.id, {
      version: c.version,
      text: `[Request 1](request:${card.id}) Add mist`,
      assets: [],
    });
    c = await idle(chats, c.id);
    expect(c.groups[0]!.cards[0]!.revisions).toHaveLength(1);
    const derived = c.groups.at(-1)!.cards[0]!;
    expect(derived.based_on).toEqual({ card_id: card.id, revision: 1 });
    expect(derived.revisions[0]!.request).toMatchObject({
      prompt: 'A misty landscape',
      seed: 'random',
    });
    expect(() =>
      chats.send(c.id, {
        version: c.version,
        text: '[Request 9](request:gone) Again',
        assets: [],
      }),
    ).toThrow('A mentioned request is not in this chat.');
  }));

it('Chat supplies owner LoRA guidance and approves without a pricing service', () =>
  scripted(async ({ chats, jobs, queue, requests, paths }) => {
    writeFileSync(
      path.join(paths.config, 'loras.json'),
      JSON.stringify([
        {
          id: 'watercolor',
          revision: 'v1',
          name: 'Watercolor',
          route: 'image',
          availability: 'all',
          description: 'Soft landscapes. Use 0.8 to preserve detail.',
          default_scale: 0.8,
          trigger_words: ['watercolor'],
          source: {
            provider: 'civitai',
            model_id: 5,
            version_id: 10,
            file_id: 20,
            url: 'https://civitai.com/api/download/models/10',
            sha256: 'a'.repeat(64),
            size_bytes: 1000,
          },
        },
        {
          id: 'hidden',
          revision: 'v2',
          name: 'Private adapter',
          route: 'image',
          availability: 'spicy',
        },
      ]),
    );
    let chat = chats.create('sfw');
    queue.push([
      {
        operation: 'create',
        request: { ...request, loras: [{ id: 'watercolor', revision: 'v1', scale: 0.8 }] },
      },
    ]);
    chats.send(chat.id, {
      version: chat.version,
      text: 'A watercolor landscape',
      assets: [],
      workflow: 'text-to-image',
    });
    chat = await idle(chats, chat.id);
    const context = JSON.stringify(requests[0]);
    expect(context).toContain('Soft landscapes. Use 0.8');
    expect(context).toContain('default_scale');
    expect(context).not.toContain('Private adapter');
    expect(chat.error).toBeNull();
    const card = chat.groups[0]!.cards[0]!,
      proposal = card.revisions[0]!.request;
    expect(proposal.loras).toEqual([{ id: 'watercolor', revision: 'v1', scale: 0.8 }]);
    expect(jobs.all()).toHaveLength(0);
    await chats.decide(chat.id, card.id, 1, 'approved');
    expect(jobs.all()[0]).toMatchObject({ request: { loras: proposal.loras } });
    expect(jobs.all()[0]).not.toHaveProperty('estimate');
    queue.push([
      { operation: 'create', request },
      { operation: 'create', request: { ...request, loras: [] } },
      { operation: 'create', request },
    ]);
    chats.send(chat.id, {
      version: chats.view(chat.id).version,
      text: 'Three more shots',
      assets: [],
      workflow: 'text-to-image',
    });
    chat = await idle(chats, chat.id);
    expect(
      chat.groups
        .at(-1)
        ?.cards.slice(-3)
        .map((c) => c.revisions[0]?.request.loras),
    ).toEqual([proposal.loras, [], []]);
  }));
