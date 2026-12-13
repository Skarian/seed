import { Mode } from '../shared/contracts/common.js';
import { createApp } from '../server/app/http.js';
import { checked } from './jobs-fixture.js';
import { Submission } from '../shared/contracts/jobs.js';
import { ChatView } from '../shared/contracts/chat.js';
import { afterEach, expect, it } from 'vitest';
import { rmSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Activity } from '../server/jobs/activity.js';
import type { Job } from '../server/jobs/store.js';
import type { LoraImportActivity } from '../shared/contracts/loras.js';
import {
  type ActivityWorker,
  visibleActivityJob,
  visibleActivityImport,
  visibleActivityWorker,
} from '../shared/activity.js';
import { tempStudio } from './fake-pool.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});
function fixture() {
  const { root, paths } = tempStudio('activity-');
  roots.push(root);
  const jobs: Job[] = (
    [
      'completed',
      'failed',
      'cancelled',
      'queued',
      'running',
      'copying',
      'cancel_requested',
      'blocked',
      'needs_attention',
    ] as const
  ).map((state, i) => ({
    id: 'job-' + i,
    submission_id: 'submission-' + i,
    submission_index: 0,
    state,
    seed: '1',
    outputs: state === 'completed' ? ['saved-media'] : [],
    error: null,
    created_at: '2026-10-25T00:00:00Z',
    updated_at: '2026-10-25T00:01:00Z',
    request: {
      workflow: 'text-to-image',
      mode: 'sfw',
      prompt: 'Keep my request',
      count: 1,
      seed: '1',
      output: { aspect: '16:9', size: 'image-768' },
    },
  }));
  jobs.push({ ...jobs[1]!, id: 'save-recovery', recovery_blocked: true });
  jobs.push({ ...jobs[0]!, id: 'private', request: { ...jobs[0]!.request, mode: 'nsfw' } });
  const imports: LoraImportActivity[] = (['ready', 'failed'] as const).map((state, i) => ({
    id: 'import-' + i,
    name: 'Keep adapter',
    state,
    created_at: 'before',
    updated_at: 'revision-1',
    files: [],
  }));
  const states = ['released', 'ready', 'releasing', 'needs_attention'] as const;
  const workers: ActivityWorker[] = states.map((state, i) => ({
    id: 'worker-' + i,
    state,
    created_at: 'before',
    released_at: state === 'released' ? 'release-1' : undefined,
  }));
  const sources = [
    { all: () => jobs },
    { list: () => imports },
    { snapshot: () => ({ workers }) },
  ] as const;
  return {
    paths,
    jobs,
    imports,
    workers,
    sources,
    activity: new Activity(paths, sources[0], sources[1]),
  };
}
it('persists cleared finished entries while preserving active work, recovery, other modes and original records', () => {
  const f = fixture(),
    original = JSON.stringify([f.jobs, f.imports, f.workers]);
  const cleared = f.activity.clear('sfw', ...f.sources);
  expect(Object.keys(cleared.jobs)).toEqual(['job-0', 'job-1', 'job-2']);
  expect(Object.keys(cleared.imports)).toEqual(['import-0', 'import-1']);
  expect(Object.keys(cleared.workers)).toEqual(['worker-0']);
  expect(JSON.stringify([f.jobs, f.imports, f.workers])).toBe(original);
  writeFileSync(
    path.join(f.paths.config, 'activity-cleared.json'),
    JSON.stringify({
      ...cleared,
      jobs: { ...cleared.jobs, private: 'old' },
      imports: { ...cleared.imports, unavailable: 'old' },
    }),
  );
  expect(new Activity(f.paths, f.sources[0], f.sources[1]).snapshot()).toEqual(cleared);
  expect(f.jobs.filter((j) => visibleActivityJob(j, cleared)).map((j) => j.id)).toContain(
    'save-recovery',
  );
  f.activity.clear('nsfw', ...f.sources);
  expect(new Activity(f.paths, f.sources[0], f.sources[1]).snapshot()).toEqual(cleared);
});
it('shows new events and updated or retried records after a clear', () => {
  const f = fixture(),
    cleared = f.activity.clear('sfw', ...f.sources);
  expect(visibleActivityJob(f.jobs[0]!, cleared)).toBe(false);
  expect(visibleActivityJob({ ...f.jobs[0]!, id: 'new' }, cleared)).toBe(true);
  expect(visibleActivityJob({ ...f.jobs[0]!, updated_at: 'new-revision' }, cleared)).toBe(true);
  expect(visibleActivityJob({ ...f.jobs[0]!, state: 'running' }, cleared)).toBe(true);
  expect(visibleActivityImport(f.imports[0]!, cleared)).toBe(false);
  expect(visibleActivityImport({ ...f.imports[0]!, updated_at: 'retry-finished' }, cleared)).toBe(
    true,
  );
  expect(visibleActivityWorker(f.workers[0]!, cleared)).toBe(false);
  expect(visibleActivityWorker({ ...f.workers[0]!, state: 'reconnecting' }, cleared)).toBe(true);
});
it('retains the last saved clear state when a write fails', () => {
  const f = fixture(),
    before = f.activity.clear('sfw', ...f.sources);
  const file = path.join(f.paths.config, 'activity-cleared.json'),
    original = readFileSync(file, 'utf8');
  renameSync(f.paths.config, f.paths.config + '-unavailable');
  try {
    expect(() => f.activity.clear('nsfw', ...f.sources)).toThrow('ENOENT');
    expect(f.activity.snapshot()).toEqual(before);
    expect(
      readFileSync(path.join(f.paths.config + '-unavailable', 'activity-cleared.json'), 'utf8'),
    ).toBe(original);
  } finally {
    renameSync(f.paths.config + '-unavailable', f.paths.config);
  }
});

it('limits activity, chat and job access and remembered sizes to the request mode', async () => {
  const { root, paths } = tempStudio('scope-');
  roots.push(root);
  const app = await createApp({ paths, port: 4311 });
  const host = '127.0.0.1:4311',
    headers = { host, origin: 'http://' + host };
  try {
    const create = async (url: string, payload: object) =>
      (
        await app.inject({
          url: '/api/v1/' + url,
          headers: { ...headers, 'idempotency-key': 'test-scope-submission' },
          method: 'POST',
          payload,
        })
      ).json<unknown>();
    const chat = checked(ChatView, await create('chats', { mode: 'sfw' }));
    const job = checked(
      Submission,
      await create('jobs', {
        workflow: 'text-to-image',
        mode: 'sfw',
        prompt: 'Test',
        output: { aspect: '16:9', size: 'image-768' },
        seed: '1',
        count: 1,
      }),
    ).jobs[0];
    if (!job) throw Error('Missing job');
    const preferences = '/api/v1/generate-preferences';
    expect(
      (await app.inject({ method: 'PATCH', url: preferences, headers, payload: { video: '480p' } }))
        .statusCode,
    ).toBe(200);
    for (const mode of Mode.enum.filter((value) => value !== 'sfw')) {
      const scoped = { ...headers, 'x-seed-mode': mode };
      const get = (suffix: string) => app.inject({ url: '/api/v1/' + suffix, headers: scoped });
      expect((await get('jobs')).json()).toMatchObject({ items: [] });
      expect((await get('studio')).json()).toMatchObject({
        activity: { waiting: 0, active: 0, needs_attention: 0 },
      });
      expect((await get('generate-preferences')).json()).toHaveProperty(
        'preferences.video',
        '768p',
      );
      for (const endpoint of [
        'jobs/' + job.id,
        'jobs/' + job.id + '/status',
        'chats/' + chat.id,
        'chats/' + chat.id + '/events',
      ])
        expect((await get(endpoint)).statusCode).toBe(404);
      for (const action of ['cancel', 'branch-chat', 'repeat'])
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/api/v1/jobs/' + job.id + '/' + action,
              headers: scoped,
              payload: {},
            })
          ).statusCode,
        ).toBe(404);
    }
  } finally {
    await app.close();
  }
});
