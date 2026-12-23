import { it, expect } from 'vitest';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { createApp } from '../server/app/http.js';
import { Jobs } from '../server/jobs/jobs.js';
import { openDatabase } from '../server/core/db.js';
import { fakePool, tempStudio } from './fake-pool.js';
import { jobNeedsAttention } from '../shared/jobs.js';
import { JobRecord, JobsPage, StudioSnapshot } from '../shared/contracts/jobs.js';
import { PoolSnapshot } from '../shared/contracts/pool.js';
import { checked } from './jobs-fixture.js';

it('serves recovery immediately, projects its state, and accepts no replacement settings', async () => {
  const { root, paths } = tempStudio('recovery-http-');
  const db = openDatabase(paths.data),
    fake = fakePool(db, paths),
    jobs = new Jobs(db, paths, fake.pool);
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let release: () => void = () => {};
  try {
    await fake.ready();
    fake.worker.submit.mockRejectedValueOnce(Error('Submission transport unavailable.'));
    const {
      jobs: [original],
    } = await jobs.submit(
      {
        workflow: 'text-to-image',
        prompt: 'Public test fixture',
        mode: 'sfw',
        output: { aspect: '16:9', size: 'image-768' },
        seed: '42',
        count: 1,
      },
      'http-recovery-fixture',
    );
    await jobs.reconcile();
    await jobs.reconcile();
    await jobs.close();
    app = await createApp({
      paths,
      port: 4311,
      webRoot: path.resolve('dist/web'),
      poolDependencies: fake.deps,
    });
    const host = '127.0.0.1:4311',
      headers = { host, origin: 'http://' + host },
      url = '/api/v1/jobs/' + original!.id + '/recover';
    expect(
      (await app.inject({ method: 'POST', url, payload: {}, headers: { host } })).statusCode,
    ).toBe(403);
    for (const payload of [
      { seed: '43' },
      { worker_id: 'another' },
      { request: { prompt: 'replacement' } },
    ])
      expect((await app.inject({ method: 'POST', url, payload, headers })).statusCode).toBe(400);
    // Repeat requires its request; a missing body is a validation error, not an internal one.
    const repeat = url.replace(/recover$/, 'repeat');
    for (const payload of [undefined, {}, { request: {}, seed: '43' }]) {
      const refused = await app.inject({ method: 'POST', url: repeat, payload, headers });
      expect(refused.statusCode).toBe(400);
      expect(refused.body).not.toContain('Cannot read');
    }
    const probe = fake.worker.probe.getMockImplementation()!;
    const held = new Promise<void>((resolve) => (release = resolve));
    fake.worker.probe.mockImplementationOnce(async (worker) => {
      await held;
      return probe(worker);
    });
    const response = await app.inject({ method: 'POST', url, payload: {}, headers });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      id: original!.id,
      recovery: { pending: true, worker_id: jobs.get(original!.id)!.worker!.id },
    });
    const get = async (target: string) =>
      (await app!.inject({ url: target, headers })).json<unknown>();
    const job = async () => checked(JobRecord, await get('/api/v1/jobs/' + original!.id));
    const second = await app.inject({ method: 'POST', url, payload: {}, headers });
    expect(checked(JobRecord, second.json()).recovery?.pending).toBe(true);
    const listed = checked(JobsPage, await get('/api/v1/jobs?mode=sfw')).items[0];
    const single = await job();
    expect(listed?.recovery?.pending).toBe(true);
    expect(single.recovery?.pending).toBe(true);
    expect(jobNeedsAttention(single)).toBe(true);
    const studio = checked(StudioSnapshot, await get('/api/v1/studio'));
    expect(studio.activity.needs_attention).toBe(1);
    expect(checked(PoolSnapshot, await get('/api/v1/pool')).workers[0]).toMatchObject({
      state: 'needs_attention',
      current_activity: 'Checking request…',
    });
    expect(fake.worker.submit).toHaveBeenCalledTimes(1);
    release();
    let completed = single;
    for (let i = 0; i < 200 && completed.state !== 'completed'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      completed = await job();
    }
    expect(completed.state).toBe('completed');
    expect(completed.recovery).toBeUndefined();
    expect(fake.worker.submit).toHaveBeenCalledTimes(2);
    expect(fake.worker.submit.mock.calls[1]![1]).toEqual(fake.worker.submit.mock.calls[0]![1]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM jobs').get()).toEqual({ n: 1 });
  } finally {
    release();
    await app?.close();
    await jobs.close();
    await jobs.media.close();
    await fake.pool.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps paging, polls and the pool working around a damaged job', async () => {
  const { root, paths } = tempStudio('damaged-job-http-');
  const db = openDatabase(paths.data),
    fake = fakePool(db, paths),
    jobs = new Jobs(db, paths, fake.pool);
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    // A job assigned to a worker that is damaged after it was saved.
    await fake.ready();
    fake.worker.submit.mockRejectedValueOnce(Error('Submission transport unavailable.'));
    const request = {
      workflow: 'text-to-image',
      prompt: 'Synthetic paging fixture',
      mode: 'sfw',
      output: { aspect: '16:9', size: 'image-768' },
      seed: '42',
      count: 1,
    };
    const assigned = (await jobs.submit(request, 'damaged-assigned-fixture')).jobs[0]!;
    await jobs.reconcile();
    await jobs.close();
    expect(fake.pool.all()[0]?.current_job_id).toBe(assigned.id);
    const saved = (id: string) =>
      db
        .prepare<[string], { snapshot_json: string }>('SELECT snapshot_json FROM jobs WHERE id=?')
        .get(id)?.snapshot_json ?? '';
    const template = saved(assigned.id);
    const insert = db.prepare("INSERT INTO jobs VALUES (?,'text-to-image','completed',?,?,?,?,0)");
    for (let i = 0; i < 60; i++) {
      const id = 'paged-' + String(i).padStart(2, '0'),
        at = new Date(Date.UTC(2030, 0, 1, 0, i)).toISOString();
      insert.run(id, template.replaceAll(assigned.id, id), at, at, id);
    }
    const damage = db.prepare('UPDATE jobs SET snapshot_json=\'{"id":1}\' WHERE id=?');
    damage.run('paged-55');
    damage.run(assigned.id);
    app = await createApp({
      paths,
      port: 4311,
      webRoot: path.resolve('dist/web'),
      poolDependencies: fake.deps,
    });
    const host = '127.0.0.1:4311',
      headers = { host, origin: 'http://' + host };
    const ids: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const response = await app.inject({ url: '/api/v1/jobs?cursor=' + cursor, headers });
      const page: JobsPage = checked(JobsPage, response.json());
      ids.push(...page.items.map((job) => job.id));
      cursor = page.next_cursor;
    }
    expect(ids).toHaveLength(59);
    expect(new Set(ids).size).toBe(59);
    expect(ids).not.toContain('paged-55');
    const opened = await app.inject({ url: '/api/v1/jobs/paged-55', headers });
    expect(opened.statusCode).toBe(409);
    expect(opened.json()).toMatchObject({
      error: { message: 'This saved job is damaged and cannot be opened.' },
    });
    for (const url of ['/api/v1/studio', '/api/v1/pool'])
      expect((await app.inject({ url, headers })).statusCode, url).toBe(200);
    expect(
      checked(PoolSnapshot, (await app.inject({ url: '/api/v1/pool', headers })).json()).workers,
    ).toHaveLength(1);
    const clear = { method: 'POST' as const, url: '/api/v1/activity/clear', headers };
    expect((await app.inject({ ...clear, payload: { mode: 'sfw' } })).statusCode).toBe(200);
    expect(saved(assigned.id)).toBe('{"id":1}');
  } finally {
    await app?.close();
    await jobs.media.close();
    await fake.pool.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
