import { it, expect, vi } from 'vitest';
import { Chats } from '../server/chat/service.js';
import { partText, drafted, idle, request, scripted } from './chat-fixture.js';

const stale = 'Review the current completed proposal.';
/** A promise the test resolves, and one that settles when the code under test reaches it. */
function gate() {
  let open!: () => void, reached!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve)),
    arrived = new Promise<void>((resolve) => (reached = resolve));
  return { open, opened, reached, arrived };
}

it('starts each approved request at once, submits it once and closes the settled review', () =>
  scripted(async ({ chats, jobs, queue, requests }) => {
    let chat = chats.create('sfw');
    queue.push([
      { operation: 'create', request },
      { operation: 'create', request: { ...request, prompt: 'Another landscape' } },
    ]);
    chats.send(chat.id, {
      version: chat.version,
      text: 'Two ideas',
      assets: [],
      workflow: 'text-to-image',
    });
    chat = await idle(chats, chat.id);
    expect(chat.error).toBeNull();
    // use_workflow, create_request and edit_request.
    expect(requests.every((r) => r.tools?.length === 3)).toBe(true);
    expect(chat.groups[0]!.after_message_id).toBe(
      chat.messages.filter((m) => m.role === 'user').at(-1)!.id,
    );
    expect(chat.messages.filter((m) => m.role === 'assistant').at(-1)?.reasoning_text).toContain(
      'I will prepare the requested scene.',
    );
    const cards = chat.groups[0]!.cards;
    expect(cards).toHaveLength(2);
    expect(jobs.all()).toHaveLength(0);
    chat = await chats.decide(chat.id, cards[0]!.id, 1, 'approved');
    expect(jobs.all()).toHaveLength(1);
    expect(chat.groups[0]!.state).toBe('reviewing');
    chat = await chats.decide(chat.id, cards[1]!.id, 1, 'denied');
    expect(jobs.all()).toHaveLength(1);
    expect(chat.groups[0]!.state).toBe('released');
    await expect(chats.decide(chat.id, cards[0]!.id, 1, 'approved')).rejects.toThrow(stale);
    expect(jobs.all()).toHaveLength(1);
    chats.stop(chat.id);
    expect(jobs.all()[0]!.state).toBe('queued');
  }));

it('freezes batch seeds at approval and edits a running request without cancelling it', () =>
  scripted(async ({ chats, jobs, queue }) => {
    let chat = chats.create('sfw');
    queue.push([
      { operation: 'create', request: { ...request, count: 2 } },
      { operation: 'create', request },
    ]);
    chats.send(chat.id, {
      version: chat.version,
      text: 'Two requests',
      assets: [],
      workflow: 'text-to-image',
    });
    chat = await idle(chats, chat.id);
    const [first, second] = chat.groups[0]!.cards;
    chat = await chats.decide(chat.id, first!.id, 1, 'approved');
    const saved = chat.groups[0]!.cards[0]!.revisions[0]!.request.resolved_seeds!;
    expect(saved).toHaveLength(2);
    expect(jobs.all().map((j) => j.seed)).toEqual(saved);
    chat = await chats.decide(chat.id, second!.id, 1, 'denied');
    const job = jobs.all()[0]!;
    job.state = 'running';
    jobs.save(job);
    chat = chats.restore(chat.id, first!.id, 1, {
      ...request,
      prompt: 'Changed scene',
      count: 2,
      note: 'My note',
    });
    expect(chat.groups.at(-1)!.cards[0]!.revisions.at(-1)!.request.note).toBe('My note');
    expect(jobs.get(job.id)!.state).toBe('running');
    chats.stop(chat.id);
  }));

it('rejects stale versions, and Stop preserves the open review', () =>
  scripted(async (studio) => {
    const { chats } = studio;
    let c = await drafted(studio);
    const oldVersion = c.version;
    c = chats.settings(c.id, c.version, { title: 'Renamed' });
    expect(() => chats.send(c.id, { version: oldVersion, text: 'Hello', assets: [] })).toThrow(
      'another tab',
    );
    c = chats.stop(c.id);
    expect(c.groups[0]!.state).toBe('reviewing');
  }));

it('creates new revisions, retains sibling approvals and rejects stale edits', () =>
  scripted(async (studio) => {
    const { chats } = studio;
    let c = await drafted(studio, 'Two', [
      { operation: 'create', request },
      { operation: 'create', request },
    ]);
    const [a, b] = c.groups[0]!.cards;
    await chats.decide(c.id, a!.id, 1, 'approved');
    chats.revise(c.id, b!.id, 1, { ...request, prompt: 'Changed' });
    c = chats.view(c.id);
    expect(c.groups[0]!.cards[0]!.revisions[0]!.decision).toBe('approved');
    expect(c.groups[0]!.cards[1]!.revisions.at(-1)!.decision).toBe('undecided');
    expect(() => chats.revise(c.id, b!.id, 1, request)).toThrow('changed');
    expect(() => chats.revise(c.id, b!.id, 2, { ...request, mode: 'nsfw' })).toThrow('mode field');
  }));

it('a request that fails to start admits no jobs until retried, and leaves started ones', () =>
  scripted(async (studio) => {
    const { chats, jobs } = studio;
    const c = await drafted(studio, 'Two', [
      { operation: 'create', request },
      { operation: 'create', request },
    ]);
    const [a, b] = c.groups[0]!.cards;
    await chats.decide(c.id, a!.id, 1, 'approved');
    expect(jobs.all()).toHaveLength(1);
    const prepare = jobs.prepareSubmission.bind(jobs);
    let attempts = 0,
      preparing = 0;
    jobs.prepareSubmission = (...args) => {
      preparing = chats.view(c.id).version;
      return ++attempts === 1 ? Promise.reject(Error('private-start-7462')) : prepare(...args);
    };
    await chats.decide(c.id, b!.id, 1, 'approved');
    expect(jobs.all()).toHaveLength(1);
    const failed = chats.view(c.id),
      savedSeeds = failed.groups[0]!.cards.flatMap(
        (card) => card.revisions.at(-1)!.request.resolved_seeds!,
      );
    const failure = 'Could not start this request. Check the inputs and retry.';
    expect(failed.groups[0]!.cards[1]!.revisions[0]!.start_error).toBe(failure);
    // Each outcome is a new version, so a read taken while preparing cannot replace it.
    expect(failed.version).toBeGreaterThan(preparing);
    expect(failed.error).toBeNull();
    // The request that started is still generating.
    expect(failed.activity).toBe('generating');
    expect(chats.list('sfw')[0]!.error).toBe(failure);
    const retried = await chats.decide(c.id, b!.id, 1, 'approved');
    expect(retried.groups[0]!.cards[1]!.revisions[0]!.start_error).toBeUndefined();
    expect(retried.groups[0]!.state).toBe('released');
    expect(retried.version).toBeGreaterThan(preparing);
    expect(jobs.all().map((job) => job.seed)).toEqual(savedSeeds);
    await expect(chats.decide(c.id, b!.id, 1, 'approved')).rejects.toThrow(stale);
    expect(jobs.all()).toHaveLength(2);
  }));

it('finishes an approved submission before deleting its chat and keeps the job', () =>
  scripted(async (studio) => {
    const { chats, jobs } = studio;
    const chat = await drafted(studio);
    const card = chat.groups[0]?.cards[0];
    if (!card) throw Error('Missing request');
    const approval = chats.decide(chat.id, card.id, 1, 'approved');
    const deletion = chats.delete(chat.id);
    expect(chats.view(chat.id).activity).toBe('preparing');
    const [submitted] = await Promise.all([approval, deletion]);
    expect(submitted.jobs).toHaveLength(1);
    expect(jobs.all().map((job) => job.id)).toEqual(submitted.jobs.map((job) => job.id));
    expect(() => chats.view(chat.id)).toThrow('Chat not found.');
  }));

it('expires an abandoned edit and delivers the waiting queue in order', () =>
  scripted(async ({ chats }) => {
    const { id } = chats.create('sfw');
    const send = (text: string) =>
      chats.send(id, { version: chats.view(id).version, text, assets: [] });
    send('Think');
    const first = send('First').queued?.[0];
    if (!first) throw Error('Missing queued message');
    chats.stop(id);
    await idle(chats, id);
    vi.useFakeTimers();
    try {
      const edit = { id: first.id, token: 'owner' };
      chats.queue.hold(id, edit);
      expect(() => chats.queue.hold(id, { ...edit, token: 'other' })).toThrow('Already');
      send('Second');
      vi.advanceTimersByTime(120000);
      chats.queue.hold(id, edit);
      vi.advanceTimersByTime(120000);
      expect(chats.view(id).queued?.map((m) => m.text)).toEqual(['First', 'Second']);
      vi.advanceTimersByTime(60000);
      expect(
        chats
          .view(id)
          .messages.slice(-3, -1)
          .map((m) => m.text),
      ).toEqual(['First', 'Second']);
    } finally {
      vi.useRealTimers();
    }
    await idle(chats, id);
  }));

it('keeps preparing an approval across Stop and manual queue delivery', () =>
  scripted(async (studio) => {
    const { chats, jobs, queue } = studio;
    const c = await drafted(studio),
      card = c.groups[0]!.cards[0]!,
      prepared = gate();
    const prepare = jobs.prepareSubmission.bind(jobs);
    jobs.prepareSubmission = async (...args) => {
      prepared.reached();
      await prepared.opened;
      return prepare(...args);
    };
    const approval = chats.decide(c.id, card.id, 1, 'approved');
    await prepared.arrived;
    const send = (text: string) =>
      chats.send(c.id, { version: chats.view(c.id).version, text, assets: [] });
    send('Think');
    const running = send('Make another version');
    expect(chats.send(c.id)).toEqual(running);
    const queued = running.queued?.[0];
    if (!queued) throw Error('Missing queued message');
    queue.push([
      { operation: 'revise', request_id: card.id, changes: { prompt: 'Another version' } },
    ]);
    chats.stop(c.id);
    try {
      await expect.poll(() => chats.view(c.id).activity).toBe('preparing');
      expect(chats.view(c.id).queued).toEqual([queued]);
      const resumed = send('And keep the colors');
      expect(resumed.messages.slice(-3, -1).map((m) => m.text)).toEqual([
        queued.text,
        'And keep the colors',
      ]);
      await expect.poll(() => chats.view(c.id).activity).toBe('preparing');
      const current = chats.view(c.id);
      expect(chats.removePending(c.id, queued.id)).toEqual(current);
      expect(chats.send(c.id)).toEqual(current);
    } finally {
      prepared.open();
    }
    const after = await approval;
    expect(after.groups[0]!.cards).toHaveLength(2);
    expect(after.groups[0]!.cards[0]!.revisions).toHaveLength(1);
    expect(after.jobs).toHaveLength(1);
  }));

it.each(['resolve', 'reject'])(
  'Cancelling the card fences %s of delayed preparation without a late error',
  (outcome) =>
    scripted(async (studio) => {
      const { chats, jobs } = studio;
      const c = await drafted(studio),
        prepared = gate();
      const prepare = jobs.prepareSubmission.bind(jobs);
      jobs.prepareSubmission = async (...args) => {
        const result = await prepare(...args);
        prepared.reached();
        await prepared.opened;
        if (outcome === 'reject') throw Error('Late preparation failure');
        return result;
      };
      const approval = chats.decide(c.id, c.groups[0]!.cards[0]!.id, 1, 'approved');
      await prepared.arrived;
      await chats.decide(c.id, c.groups[0]!.cards[0]!.id, 1, 'denied');
      await expect(chats.decide(c.id, c.groups[0]!.cards[0]!.id, 1, 'approved')).rejects.toThrow(
        'Wait for the approved request to start.',
      );
      prepared.open();
      await approval;
      const after = chats.view(c.id);
      expect(jobs.all()).toHaveLength(0);
      expect(after.groups[0]!.state).toBe('released');
      expect(after.groups[0]!.cards[0]!.revisions[0]!.start_error).toBeUndefined();
      expect(after.error).toBeNull();
      expect(after.activity).toBe('idle');
      expect(studio.store.get(c.id).activity).toBe('idle');
    }),
);

it('persists the preparing handoff and recovers it without automatically admitting jobs', () =>
  scripted(async (studio) => {
    const { chats, jobs, db, paths } = studio;
    const c = await drafted(studio, 'Two images', [
        { operation: 'create', request: { ...request, count: 2 } },
      ]),
      prepared = gate();
    const prepare = jobs.prepareSubmission.bind(jobs);
    jobs.prepareSubmission = async (...args) => {
      prepared.reached();
      await prepared.opened;
      return prepare(...args);
    };
    const card = c.groups[0]!.cards[0]!,
      approval = chats.decide(c.id, card.id, 1, 'approved');
    await prepared.arrived;
    const snapshot = db
        .prepare<[string], { body_json: string }>('SELECT body_json FROM chats WHERE id=?')
        .get(c.id)?.body_json,
      stored = studio.store.get(c.id);
    expect(stored.activity).toBe('preparing');
    expect(stored.groups[0]!.cards[0]!.revisions[0]!.decision).toBe('approved');
    expect(chats.view(c.id).activity).toBe('preparing');
    expect(jobs.all()).toHaveLength(0);
    await expect(chats.decide(c.id, card.id, 1, 'approved')).rejects.toThrow('Wait');
    // Drain the old instance, then restore the exact pre-commit bytes a new process would read.
    await chats.decide(c.id, card.id, 1, 'denied');
    prepared.open();
    await approval;
    jobs.prepareSubmission = prepare;
    db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(snapshot, c.id);
    const restarted = new Chats(db, paths, jobs);
    try {
      const recovered = restarted.view(c.id);
      expect(recovered.activity).toBe('idle');
      expect(recovered.groups[0]!.cards[0]!.revisions[0]!.start_error).toContain(
        'interrupted by server restart',
      );
      expect(jobs.all()).toHaveLength(0);
      await restarted.decide(c.id, card.id, 1, 'approved');
      expect(jobs.all().map((job) => job.seed)).toEqual(
        stored.groups[0]!.cards[0]!.revisions[0]!.request.resolved_seeds,
      );
      const afterCommit = new Chats(db, paths, jobs);
      try {
        expect(afterCommit.view(c.id).groups[0]!.cards[0]!.revisions[0]!.job_ids).toEqual(
          jobs.all().map((job) => job.id),
        );
        await expect(afterCommit.decide(c.id, card.id, 1, 'approved')).rejects.toThrow(stale);
        expect(jobs.all()).toHaveLength(2);
      } finally {
        await afterCommit.close();
      }
    } finally {
      await restarted.close();
    }
  }));

const unprepared = 'The selected input could not be prepared.';
it.each([
  ['unstarted', 'approved', undefined, 'This approved request did not start. Retry to continue.'],
  ['failed', 'approved', unprepared, unprepared],
  ['all-denied', 'denied', undefined, undefined],
  ['undecided', 'undecided', undefined, undefined],
] as const)('recovers %s review records conservatively', (state, decision, error, recovered) =>
  scripted(async (studio) => {
    const { jobs, db, paths } = studio;
    const c = await drafted(studio),
      stored = studio.store.get(c.id),
      group = stored.groups[0]!;
    group.cards[0]!.revisions[0]!.decision = decision;
    if (error) group.cards[0]!.revisions[0]!.start_error = error;
    stored.error = 'An earlier agent error';
    db.prepare('UPDATE chats SET body_json=? WHERE id=?').run(JSON.stringify(stored), c.id);
    const restarted = new Chats(db, paths, jobs);
    try {
      const view = restarted.view(c.id),
        saved = view.groups[0]!;
      expect(jobs.all()).toHaveLength(0);
      expect(view.error).toBe('An earlier agent error');
      expect(saved.cards[0]!.revisions[0]!.start_error).toBe(recovered);
      expect(saved.state).toBe(state === 'all-denied' ? 'released' : 'reviewing');
    } finally {
      await restarted.close();
    }
  }),
);

it('clears preparation errors on new revisions and closes all-denied reviews without preparation', () =>
  scripted(async (studio) => {
    const { chats, jobs } = studio;
    let c = await drafted(studio);
    let attempts = 0;
    jobs.prepareSubmission = () => {
      attempts++;
      return Promise.reject(Error('Input preparation failed'));
    };
    const card = c.groups[0]!.cards[0]!;
    await chats.decide(c.id, card.id, 1, 'approved');
    expect(chats.view(c.id).groups[0]!.cards[0]!.revisions[0]!.start_error).toBeTruthy();
    c = chats.revise(c.id, card.id, 1, { ...request, prompt: 'Changed landscape' });
    expect(c.groups[0]!.cards[0]!.revisions.at(-1)!.start_error).toBeUndefined();
    await expect(chats.decide(c.id, card.id, 1, 'approved')).rejects.toThrow(stale);
    expect(attempts).toBe(1);
    await chats.decide(c.id, card.id, 2, 'approved');
    expect(chats.view(c.id).groups[0]!.cards[0]!.revisions[1]!.start_error).toBeTruthy();
    c = await chats.decide(c.id, card.id, 2, 'denied');
    expect(c.groups[0]!.state).toBe('released');
    expect(c.groups[0]!.cards[0]!.revisions[1]!.start_error).toBeUndefined();
    expect(c.activity).toBe('idle');
    expect(attempts).toBe(2);
    expect(jobs.all()).toHaveLength(0);
  }));

it('reports current job states each turn and leaves jobs alone on Stop and deletion', () =>
  scripted(async (studio) => {
    const { chats, jobs, requests } = studio;
    let c = await drafted(studio);
    c = await chats.decide(c.id, c.groups[0]!.cards[0]!.id, 1, 'approved');
    const job = jobs.all()[0]!;
    for (const state of ['running', 'completed', 'failed', 'cancelled'] as const) {
      job.state = state;
      jobs.save(job);
      chats.send(c.id, { version: c.version, text: 'How is it going?', assets: [] });
      c = await idle(chats, c.id);
      const body = requests.at(-1);
      if (!body) throw Error('Missing provider request');
      expect(partText(body)).toContain(JSON.stringify({ id: job.id, state, outputs: [] }));
    }
    job.state = 'running';
    jobs.save(job);
    chats.send(c.id, { version: c.version, text: 'Follow up', assets: [] });
    chats.stop(c.id);
    await idle(chats, c.id);
    await chats.delete(c.id);
    expect(jobs.get(job.id)?.state).toBe('running');
  }));
