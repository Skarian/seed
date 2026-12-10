import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { it, expect } from 'vitest';
import { Chats } from '../server/chat/service.js';
import { allCards } from '../server/chat/store.js';
import { drafted, idle, request, scripted, withChats } from './chat-fixture.js';

it('restoring an old revision keeps prior copies and requires new approval', () =>
  scripted(async (studio) => {
    const { chats } = studio;
    let c = await drafted(studio);
    const card = c.groups[0]!.cards[0]!;
    chats.revise(c.id, card.id, 1, { ...request, prompt: 'Second revision' });
    chats.stop(c.id);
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
    expect(() =>
      chats.repeat(c.id, card.id, { revision: 1, fresh: true, job_id: original.id }),
    ).toThrow('Resolve or stop');
    c = chats.stop(c.id);
    c = chats.repeat(c.id, card.id, { revision: 1, fresh: true, job_id: original.id });
    expect(c.groups.at(-1)!.cards[0]!.revisions[0]!.request.seed).toBe('random');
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
    expect(created.workflow).toBe('text-to-image');
    expect(jobs.all()).toHaveLength(1);
    const c = await drafted(studio, 'An image');
    await chats.decide(c.id, c.groups[0]!.cards[0]!.id, 1, 'approved');
    const fromChat = jobs.all().find((j) => j.source?.chat_id === c.id)!;
    const branched = chats.branch([fromChat.id], true);
    expect(branched.id).toBe(c.id);
    expect(branched.groups.at(-1)!.cards[0]!.revisions[0]!.request.seed).toBe('random');
    expect(() => chats.branch([fromChat.id], true)).toThrow('Resolve or stop');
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
    queue.push([{ operation: 'create', request: { ...request, prompt: 'Updated scene' } }]);
    chats.send(c.id, {
      version: c.version,
      text: 'Change this scene',
      assets: [],
      card_id: a!.id,
      revision: 1,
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
    expect(jobs.all()).toHaveLength(0);
    c = chats.revise(c.id, a!.id, 2, { ...request, prompt: 'Manual change' });
    expect(c.groups[0]!.cards[0]!.revisions[2]!.after_message_id).toBe(c.messages.at(-1)!.id);
    await chats.decide(c.id, a!.id, 3, 'approved');
    expect(jobs.all()).toHaveLength(2);
    chats.stop(c.id);
  }));

it('explains reference labels and ids instead of leaving the model to guess', () =>
  scripted(async (studio) => {
    const { chats } = studio,
      c = await drafted(studio),
      previous = c.groups[0]!.cards[0]!.revisions[0]!.request;
    expect(() =>
      chats.request(
        chats.get(c.id),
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
    ).toThrow('input mapping');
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
      text: 'Soften the lighting',
      assets: [],
      card_id: card.id,
      revision: 1,
    });
    c = await idle(chats, c.id);
    expect(c.groups[0]!.cards[0]!.revisions.at(-1)!.request).toMatchObject({
      ...request,
      output: { aspect: '16:9', size: 'image-768' },
      prompt: 'A softly lit landscape',
    });
  }));

it('persists the sent request snapshot independently of later revisions', () =>
  scripted(async (studio) => {
    const { chats, queue } = studio;
    let c = await drafted(studio, 'Create a scene');
    const card = c.groups[0]!.cards[0]!;
    queue.push([
      { operation: 'revise', request_id: card.id, changes: { prompt: 'A misty landscape' } },
    ]);
    chats.send(c.id, {
      version: c.version,
      text: 'Add mist',
      assets: [],
      card_id: card.id,
      revision: 1,
      attach_request: true,
    });
    c = await idle(chats, c.id);
    const message = c.messages.filter((m) => m.role === 'user').at(-1)!;
    expect(message.request_attachment).toMatchObject({
      card_id: card.id,
      revision: 1,
      request: { prompt: request.prompt },
    });
    expect(c.groups[0]!.cards[0]!.revisions.at(-1)!.request.prompt).toBe('A misty landscape');
    c = chats.revise(c.id, card.id, 2, { ...request, prompt: 'Another edit' });
    expect(c.messages.find((m) => m.id === message.id)!.request_attachment!.request.prompt).toBe(
      request.prompt,
    );
    expect(() =>
      chats.send(c.id, {
        version: c.version,
        text: 'Missing target',
        assets: [],
        attach_request: true,
      }),
    ).toThrow('Choose the request');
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
    chat = chats.settings(chat.id, chat.version, { workflow: 'text-to-image' });
    queue.push([
      {
        operation: 'create',
        request: { ...request, loras: [{ id: 'watercolor', revision: 'v1', scale: 0.8 }] },
      },
    ]);
    chats.send(chat.id, { version: chat.version, text: 'A watercolor landscape', assets: [] });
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
  }));

it('opens chats saved by the first release and skips a damaged one', () =>
  withChats(({ db, paths, jobs, chats }) => {
    // Synthetic cards and runs in the shapes the first release (September 2026) wrote.
    const card = (id: string, workflow: string, output: object) => ({
      id,
      workflow,
      revisions: [
        {
          number: 1,
          request: {
            workflow,
            prompt: 'Synthetic boat.',
            mode: 'sfw',
            output,
            seed: '7',
            count: 1,
          },
          notes: {},
          decision: 'undecided',
          job_ids: [],
        },
      ],
    });
    const video = { aspect: '9:16', duration_seconds: 5 };
    const prompt = { system: 'Synthetic.', summarySystem: 'Synthetic.', files: [], hash: '0' };
    const { id, ...created } = chats.create('sfw');
    db.prepare('DELETE FROM chats WHERE id=?').run(id);
    const chat = {
      ...created,
      runs: [{ id: 'run', prompt, accounting: [], messages: [], state: 'interrupted' }],
      groups: [
        {
          id: 'g1',
          workflow: 'text-to-image',
          state: 'released',
          cards: [card('c0', 'text-to-image', { aspect: '16:9', size: '1mp' })],
        },
        {
          id: 'g2',
          workflow: 'text-to-video',
          state: 'reviewing',
          cards: [
            card('c1', 'text-to-video', { ...video, size: 'native', format: 'images' }),
            card('c2', 'text-to-video', { ...video, size: '720p', format: 'video' }),
          ],
        },
      ],
    };
    const insert = db.prepare('INSERT INTO chats VALUES (?,?,?)');
    insert.run('old', 'sfw', JSON.stringify({ ...chat, id: 'old' }));
    insert.run('damaged', 'sfw', JSON.stringify({ ...chat, id: 'damaged', runs: undefined }));
    const restarted = new Chats(db, paths, jobs);
    const outputs = allCards(restarted.view('old')).map((c) => c.revisions[0]!.request.output);
    expect(outputs.map((o) => [o.size, o.format])).toEqual([
      ['image-768', undefined],
      ['768p', 'video'],
      ['768p', 'video'],
    ]);
    expect(restarted.list('sfw').map((c) => c.id)).toEqual(['old']);
    expect(() => restarted.view('damaged')).toThrow('This chat record is damaged.');
  }));
