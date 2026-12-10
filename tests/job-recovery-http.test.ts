import { it, expect } from 'vitest';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app/http.js';
import { Jobs } from '../server/jobs/jobs.js';
import { openDatabase } from '../server/core/db.js';
import { fakePool, tempStudio } from './fake-pool.js';
import { jobNeedsAttention } from '../shared/jobs.js';
import { JobRecord, JobsPage, StudioSnapshot } from '../shared/contracts/jobs.js';
import { PoolSnapshot } from '../shared/contracts/pool.js';
import { Value } from 'typebox/value';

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
    const job = async () => Value.Parse(JobRecord, await get('/api/v1/jobs/' + original!.id));
    const second = await app.inject({ method: 'POST', url, payload: {}, headers });
    expect(Value.Parse(JobRecord, second.json()).recovery?.pending).toBe(true);
    const listed = Value.Parse(JobsPage, await get('/api/v1/jobs?mode=sfw')).items[0];
    const single = await job();
    expect(listed?.recovery?.pending).toBe(true);
    expect(single.recovery?.pending).toBe(true);
    expect(jobNeedsAttention(single)).toBe(true);
    const studio = Value.Parse(StudioSnapshot, await get('/api/v1/studio'));
    expect(studio.activity.needs_attention).toBe(1);
    expect(Value.Parse(PoolSnapshot, await get('/api/v1/pool')).workers[0]).toMatchObject({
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
    rmSync(root, { recursive: true, force: true });
  }
});
