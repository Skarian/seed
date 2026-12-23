import { WorkerHttpError } from '../server/worker/transfer.js';
import { it, expect } from 'vitest';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { createApp } from '../server/app/http.js';
import { Jobs } from '../server/jobs/jobs.js';
import { openDatabase } from '../server/core/db.js';
import { fakePool, tempStudio } from './fake-pool.js';

import { JobRecord, JobsPage } from '../shared/contracts/jobs.js';
import { PoolSnapshot } from '../shared/contracts/pool.js';
import { checked } from './jobs-fixture.js';

it('retries the same job, and accepts no replacement settings', async () => {
  const { root, paths } = tempStudio('recovery-http-');
  const db = openDatabase(paths.data),
    fake = fakePool(db, paths),
    jobs = new Jobs(db, paths, fake.pool);
  let app: Awaited<ReturnType<typeof createApp>> | undefined;

  try {
    await fake.ready();
    fake.worker.submit.mockRejectedValueOnce(new WorkerHttpError(422));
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
      url = '/api/v1/jobs/' + original!.id + '/retry';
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
    const repeat = url.replace(/retry$/, 'repeat');
    for (const payload of [undefined, {}, { request: {}, seed: '43' }]) {
      const refused = await app.inject({ method: 'POST', url: repeat, payload, headers });
      expect(refused.statusCode).toBe(400);
      expect(refused.body).not.toContain('Cannot read');
    }
    const result = await app.inject({ method: 'POST', url, headers, payload: {} });
    expect(result.statusCode).toBe(202);
    expect(checked(JobRecord, result.json())).toMatchObject({
      id: original?.id,
      seed: '42',
      state: 'queued',
      attempts: 1,
      retries_left: 3,
    });
    expect((await app.inject({ method: 'POST', url, headers, payload: {} })).statusCode).toBe(409);
  } finally {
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
    fake.worker.submit.mockRejectedValueOnce(new DOMException('Connection lost', 'TimeoutError'));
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
