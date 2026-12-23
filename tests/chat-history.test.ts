// Chats in every shape a Seed release has saved, from the first Chat release (7d9ff5e,
// September 2026) through the snapshot on main (49c9a82 onwards). All content is synthetic.
import { it, expect } from 'vitest';
import { Diagnostics } from '../server/core/diagnostics.js';
import { Jobs } from '../server/jobs/jobs.js';
import { WorkerPool } from '../server/pool/pool.js';
import { Chats } from '../server/chat/service.js';
import { allCards } from '../server/chat/store.js';
import { withChats, type Studio } from './chat-fixture.js';
import { fakePool } from './fake-pool.js';

const at = '2026-09-13T10:00:00.000Z';
const accounting = {
  id: 'gen-1',
  provider: 'Synthetic',
  inputTokens: 900,
  outputTokens: 40,
  cost: 0.001,
};
const prompt = { system: 'Synthetic.', summarySystem: 'Synthetic.', files: [], hash: '0' };
const message = (id: string, role: string, text: string, extra: object = {}) => ({
  id,
  role,
  text,
  assets: [],
  created_at: at,
  ...extra,
});
const card = <T extends { workflow: string }>(id: string, request: T, extra: object = {}) => ({
  id,
  workflow: request.workflow,
  revisions: [{ number: 1, request, notes: {}, decision: 'undecided', job_ids: [], ...extra }],
});
const top = (id: string, workflow: string | null) => ({
  id,
  mode: 'sfw',
  title: 'Synthetic chat',
  workflow,
  version: 3,
  epoch: 0,
  reasoning: true,
  assets: ['still', 'clip'],
  activity: 'idle',
  error: null,
  created_at: at,
  updated_at: at,
});

/** Written by 7d9ff5e: no partial text, groups without a position, capability-stamped
 * requests with the old sizes, quality and image-sequence format, and bare messages. */
function firstRelease() {
  const base = { capabilities_revision: 'offline', prompt: 'A synthetic boat.', mode: 'sfw' };
  const video = { ...base, seed: 'random', count: 1, audio: { output: 'generated' } };
  return {
    ...top('first', 'reference-to-video'),
    summary: { through: 2, text: 'Synthetic summary.' },
    messages: [
      message('m1', 'event', 'Workflow: Animate image'),
      message('m2', 'user', 'Animate the boat.'),
      message('m3', 'assistant', 'Ready for review.'),
    ],
    groups: [
      {
        id: 'g1',
        workflow: 'text-to-image',
        state: 'released',
        cards: [
          card('c1', {
            ...base,
            workflow: 'text-to-image',
            output: { aspect: '16:9', size: '1mp' },
            seed: '7',
            count: 2,
          }),
        ],
      },
      {
        id: 'g2',
        workflow: 'text-to-video',
        state: 'reviewing',
        cards: [
          card('c2', {
            ...video,
            workflow: 'text-to-video',
            quality: 'high',
            references: [],
            output: { aspect: '9:16', size: 'native', duration_seconds: 5, format: 'images' },
          }),
          card('c3', {
            ...video,
            workflow: 'reference-to-video',
            quality: 'fast',
            output: { aspect: '16:9', size: '720p', duration_seconds: 6, format: 'video' },
            references: [
              {
                id: 'still',
                asset_id: 'still',
                kind: 'image',
                role: 'first_frame',
                framing: 'fit',
              },
              {
                id: 'clip',
                asset_id: 'clip',
                kind: 'video',
                role: 'reference',
                range: { start_seconds: 1, duration_seconds: 3 },
                include_audio: true,
              },
            ],
          }),
        ],
      },
    ],
    runs: [
      {
        id: 'r1',
        prompt,
        accounting: [accounting],
        messages: [{ role: 'user', content: 'Synthetic.', timestamp: 1 }],
        state: 'completed',
        summary: { through: 2, text: 'Synthetic summary.' },
      },
      { id: 'r2', prompt, accounting: [], messages: [], state: 'interrupted' },
    ],
  };
}

/** Written from b6d5601 to main: reasoning, transcripts with steps, mention bindings, request
 * attachments, title bookkeeping, scoped runs and the revision timeline. */
function mainRelease() {
  const edit = {
    workflow: 'image-to-image',
    prompt: 'Make [[still]] dusk.',
    mode: 'sfw',
    output: { aspect: 'source', size: 'edit-4mp' },
    seed: '11',
    count: 1,
    note: 'Synthetic note.',
    references: [{ id: 'still', asset_id: 'still', kind: 'image', role: 'source' }],
  };
  const video = {
    workflow: 'reference-to-video',
    prompt: 'The boat in <Video 1> drifts.',
    mode: 'sfw',
    output: { aspect: '16:9', size: '768p', duration_seconds: 5, format: 'video' },
    seed: '5',
    count: 2,
    resolved_seeds: ['5', '6'],
    steps: 20,
    detail: 'standard',
    target: 'auto',
    loras: [{ id: 'synthetic', revision: 'v1', scale: 0.8 }],
    audio: { output: 'silent' },
    references: [
      {
        id: 'clipA',
        asset_id: 'clip',
        kind: 'video',
        role: 'reference',
        range: { start_seconds: 0, duration_seconds: 4 },
        include_audio: false,
      },
    ],
  };
  const transcript = {
    started_at: at,
    ended_at: at,
    state: 'completed',
    steps: [
      {
        id: 'message-0-0',
        kind: 'reasoning',
        text: 'Synthetic thought.',
        started_at: at,
        ended_at: at,
      },
      {
        id: 'call-1',
        kind: 'tool',
        name: 'create_request',
        input: { prompt: 'Synthetic.' },
        result: { content: [{ type: 'image', mimeType: 'image/png' }], details: { ok: true } },
        state: 'succeeded',
        started_at: at,
        ended_at: at,
      },
      { id: 'message-1-0', kind: 'text', text: 'Ready.', started_at: at, ended_at: at },
    ],
  };
  const binding = {
    token: '[Video 1](asset:clip)',
    asset_id: 'clip',
    input_id: 'clipA',
    channel: 'audio',
    card_id: 'c2',
    revision: 1,
    input_settings: {
      role: 'reference',
      start_seconds: 0,
      duration_seconds: 4,
      include_audio: false,
    },
  };
  return {
    ...top('main', 'reference-to-video'),
    partial: '',
    partial_reasoning: '',
    title_manual: true,
    title_accounting: [accounting],
    title_error: 'Title generation returned no title.',
    messages: [
      message('m1', 'user', 'Make it dusk.', { mention_bindings: [] }),
      message('r1', 'assistant', 'Ready.', { reasoning_text: 'Synthetic thought.', transcript }),
      message('m2', 'user', 'Use [Video 1](asset:clip).', {
        assets: ['clip'],
        mention_bindings: [binding, { token: '[Picture 1](asset:still)', asset_id: 'still' }],
        request_attachment: { card_id: 'c2', revision: 1, request: video, notes: { clip: '' } },
      }),
      message('r2', 'assistant', '', {
        transcript: {
          started_at: at,
          ended_at: at,
          state: 'failed',
          steps: [],
          error: 'Synthetic.',
        },
      }),
    ],
    groups: [
      {
        id: 'g1',
        after_message_id: null,
        workflow: 'image-to-image',
        state: 'released',
        cards: [
          card('c1', edit, {
            decision: 'approved',
            approved_snapshot: true,
            job_ids: ['missing-job'],
            after_message_id: 'r1',
            run_id: 'r1',
            estimate: { total: 0 },
          }),
        ],
      },
      {
        id: 'g2',
        after_message_id: 'r1',
        workflow: 'reference-to-video',
        state: 'reviewing',
        submission_error: 'These approved requests did not start. Retry to continue.',
        cards: [
          {
            ...card('c2', video, { source_job_id: 'job-0', decision: 'approved', job_ids: [] }),
            timeline_start: 1,
          },
        ],
      },
    ],
    runs: [
      {
        id: 'r1',
        workflow: null,
        source_assets: [],
        prompt: { ...prompt, version: 'request-tools-v4' },
        accounting: [accounting],
        messages: [],
        state: 'completed',
      },
      {
        id: 'r2',
        workflow: 'reference-to-video',
        source_assets: ['clip'],
        target_request_id: 'c2',
        prompt,
        accounting: [],
        messages: [],
        state: 'failed',
      },
    ],
  };
}

/** Chats over a job pool that records diagnostics, as the server builds them. */
function diagnosedChats({ db, paths }: Studio) {
  const { loras, deps } = fakePool(db, paths),
    pool = new WorkerPool(db, loras, deps, new Diagnostics(db, paths));
  return new Chats(db, paths, new Jobs(db, paths, pool));
}

it('opens chats in every saved shape and reports a damaged one once, by id only', () =>
  withChats(async (studio) => {
    const { db } = studio;
    const insert = db.prepare('INSERT INTO chats VALUES (?,?,?)');
    insert.run('first', 'sfw', JSON.stringify(firstRelease()));
    insert.run('main', 'sfw', JSON.stringify(mainRelease()));
    const damaged = { ...firstRelease(), id: 'damaged', messages: [{ text: 'Private words.' }] };
    insert.run('damaged', 'sfw', JSON.stringify(damaged));
    insert.run('unreadable', 'sfw', '{"id":"unreadable","title":"Private words');
    // A damaged job of a chat is reported by the job store and must not hide the chat.
    db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)').run(
      'missing-job',
      'image-to-image',
      'completed',
      '{}',
      at,
      at,
      'submission',
      0,
    );
    const chats = diagnosedChats(studio);
    try {
      const listed = () => chats.list('sfw').map((c) => c.id);
      expect(listed().sort()).toEqual(['first', 'main']);
      expect(listed().sort()).toEqual(['first', 'main']);
      const first = chats.view('first');
      expect(first.messages.map((m) => m.role)).toEqual(['event', 'user', 'assistant']);
      expect(allCards(first).map((c) => c.revisions[0]!.request.output)).toEqual([
        { aspect: '16:9', size: '1mp' },
        { aspect: '9:16', size: '768p', duration_seconds: 5, format: 'video' },
        { aspect: '16:9', size: '768p', duration_seconds: 6, format: 'video' },
      ]);
      expect(first.accounting).toEqual([accounting]);
      const main = chats.view('main');
      expect(main.messages).toEqual(mainRelease().messages);
      // An approved request that never started now carries its own error.
      const [released, open] = mainRelease().groups;
      const start_error = 'This approved request did not start. Retry to continue.';
      expect(main.groups).toEqual([
        released,
        {
          ...open!,
          cards: [
            { ...open!.cards[0]!, revisions: [{ ...open!.cards[0]!.revisions[0]!, start_error }] },
          ],
        },
      ]);
      expect(main.jobs).toEqual([]);
      expect(main.accounting).toEqual([accounting, accounting]);
      for (const id of ['damaged', 'unreadable'])
        expect(() => chats.view(id)).toThrow('This chat record is damaged.');
      expect(() => chats.branch(['missing-job'], true)).toThrow(
        'This saved job is damaged and cannot be opened.',
      );
      const reports = db
        .prepare<[], { data_json: string }>(
          "SELECT data_json FROM diagnostic_events WHERE operation='chat.damaged'",
        )
        .all()
        .map((row) => row.data_json);
      expect(reports).toEqual([
        JSON.stringify({ chat_id: 'damaged' }),
        JSON.stringify({ chat_id: 'unreadable' }),
      ]);
      // The damaged records are kept as they were saved.
      const saved = db
        .prepare<[], { body_json: string }>("SELECT body_json FROM chats WHERE id='damaged'")
        .get();
      expect(saved?.body_json).toBe(JSON.stringify(damaged));
    } finally {
      await chats.close();
    }
  }));
