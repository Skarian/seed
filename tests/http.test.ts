import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'fastify';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { openDatabase } from '../server/core/db.js';
import path from 'node:path';
import { createApp } from '../server/app/http.js';
import { resolvePaths } from '../server/core/storage.js';
import sharp from 'sharp';
import { Value } from 'typebox/value';
import { workflowIds } from '../shared/studio.js';
import { ClearedActivity, Submission } from '../shared/contracts/jobs.js';
import { ChatView } from '../shared/contracts/chat.js';

let app: Awaited<ReturnType<typeof createApp>>;
let root: string;
const host = '127.0.0.1:4311';
beforeEach(async () => {
  mkdirSync('.local/tests', { recursive: true });
  root = mkdtempSync(path.resolve('.local/tests/http-'));
  app = await createApp({
    paths: resolvePaths(root),
    port: 4311,
    webRoot: path.resolve('dist/web'),
  });
});
const status = async (options: InjectOptions) => (await app.inject(options)).statusCode;
const get = async (url: string): Promise<unknown> =>
  (await app.inject({ url, headers: { host } })).json();
/** The job ids a submission reply accepted. */
const submitted = (reply: { json: () => unknown }) => {
  const body = reply.json();
  if (!Value.Check(Submission, body)) throw Error('Not a submission: ' + JSON.stringify(body));
  return body.jobs.map((job) => job.id);
};
afterEach(async () => {
  await app.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  rmSync(root, { recursive: true, force: true });
});

describe('local studio boundary', () => {
  it('exposes job status without prompts, images, graphs or freeform errors', async () => {
    const headers = { host, origin: `http://${host}` };
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      headers: { ...headers, 'idempotency-key': 'private-status-fixture' },
      payload: {
        workflow: 'text-to-image',
        prompt: 'PRIVATE_SYNTHETIC_FIXTURE',
        mode: 'sfw',
        output: { aspect: '16:9', size: 'image-768' },
        seed: '1',
        count: 1,
      },
    });
    const [id] = submitted(accepted);
    const response = await app.inject({ url: `/api/v1/jobs/${id}/status`, headers });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('PRIVATE_SYNTHETIC_FIXTURE');
    expect(Object.keys(response.json()).sort()).toEqual(
      [
        'id',
        'state',
        'workflow',
        'created_at',
        'updated_at',
        'output_count',
        'has_error',
        'executor',
        'execution_id',
        'selected_lora_count',
      ].sort(),
    );
    expect((await app.inject({ url: '/api/v1/jobs/missing/status', headers })).statusCode).toBe(
      404,
    );
  });
  it('clears finished activity with same-origin protection without deleting requests or cancelling queued work', async () => {
    const headers = { host, origin: `http://${host}` };
    const body = {
      workflow: 'text-to-image',
      prompt: 'Keep this request',
      mode: 'sfw',
      output: { aspect: '16:9', size: 'image-768' },
      seed: '1',
      count: 2,
    };
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs',
      headers: { ...headers, 'idempotency-key': 'activity-test-submission' },
      payload: body,
    });
    expect(accepted.statusCode).toBe(202);
    const [first, second] = submitted(accepted);
    await app.inject({
      method: 'POST',
      url: `/api/v1/jobs/${first}/cancel`,
      headers,
      payload: {},
    });
    expect(
      await status({
        method: 'POST',
        url: '/api/v1/activity/clear',
        headers: { host },
        payload: { mode: 'sfw' },
      }),
    ).toBe(403);
    expect(
      await status({
        method: 'POST',
        url: '/api/v1/activity/clear',
        headers,
        payload: { mode: 'bad' },
      }),
    ).toBe(400);
    const cleared = await app.inject({
      method: 'POST',
      url: '/api/v1/activity/clear',
      headers,
      payload: { mode: 'sfw' },
    });
    expect(cleared.statusCode).toBe(200);
    const clearedBody: unknown = cleared.json();
    const jobs = Value.Check(ClearedActivity, clearedBody) && Object.keys(clearedBody.jobs);
    expect(jobs).toEqual([first]);
    expect(await get('/api/v1/activity/cleared')).toEqual(clearedBody);
    expect(await get(`/api/v1/jobs/${first}`)).toHaveProperty('state', 'cancelled');
    expect(await get(`/api/v1/jobs/${second}`)).toHaveProperty('state', 'queued');
  });
  it('requires a same-origin request to delete a LoRA group and persists the deletion', async () => {
    const file = path.join(resolvePaths(root).config, 'loras.json');
    writeFileSync(
      file,
      JSON.stringify(
        ['fl', 'ref'].map((route) => ({
          id: route,
          group_id: 'adapter',
          name: 'Adapter',
          revision: 'sha',
          route,
        })),
      ),
    );
    const url = '/api/v1/admin/loras/adapter';
    expect(await status({ method: 'DELETE', url, headers: { host } })).toBe(403);
    expect(
      await status({ method: 'DELETE', url, headers: { host, origin: 'https://other.test' } }),
    ).toBe(403);
    expect(await get('/api/v1/loras')).toHaveProperty('items.length', 2);
    for (let i = 0; i < 2; i++)
      expect(
        (
          await app.inject({ method: 'DELETE', url, headers: { host, origin: `http://${host}` } })
        ).json(),
      ).toEqual({ deleted: true });
    expect(await get('/api/v1/admin/loras')).toHaveProperty('items', []);
    expect(await get('/api/v1/loras')).toHaveProperty('items', []);
  });
  it('reads only the saved startup record and keeps internal collection fields private', async () => {
    const db = openDatabase(resolvePaths(root).data);
    try {
      db.prepare('INSERT INTO worker_startup_logs VALUES (?,?)').run(
        'fixture-worker',
        JSON.stringify({
          worker_id: 'fixture-worker',
          revision: 2,
          phase: 'complete',
          collection: 'sealed',
          availability: 'available',
          truncated: false,
          cursor: 'PRIVATE_CURSOR',
          resource_id: 'PRIVATE_PROVIDER_ID',
          progress_key: 'PRIVATE_HASH',
          provider_closed: true,
          sections: [
            { source: 'Vast startup', captured_at: '2026-09-25T00:00:00Z', text: 'Pull complete' },
          ],
        }),
      );
      const response = await app.inject({
        url: '/api/v1/pool/workers/fixture-worker/startup-logs',
        headers: { host },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('Pull complete');
      expect(response.body).not.toContain('PRIVATE_');
      expect(
        await status({ url: '/api/v1/pool/workers/missing/startup-logs', headers: { host } }),
      ).toBe(404);
    } finally {
      db.close();
    }
  });
  it('takes a workflow with a message, never as a chat setting', async () => {
    const headers = { host, origin: `http://${host}` };
    const inject = (method: 'POST' | 'PATCH', url: string, payload: object) =>
      app.inject({ method, url: '/api/v1/chats' + url, headers, payload });
    const chat: unknown = (await inject('POST', '', { mode: 'sfw' })).json();
    if (!Value.Check(ChatView, chat)) throw Error('Not a chat');
    const invalid = { error: { code: 'invalid_request' } };
    const body = { version: 0, workflow: 'text-to-image' };
    expect((await inject('PATCH', '/' + chat.id, body)).json()).toMatchObject(invalid);
    const message = async (workflow: string) =>
      (await inject('POST', `/${chat.id}/messages`, { ...body, workflow, text: 'A', assets: [] }))
        .body;
    // Every workflow passes the schema; this studio then refuses the message for lacking a key.
    for (const workflow of workflowIds)
      expect(await message(workflow)).toContain('Add your OpenRouter key');
    expect(JSON.parse(await message('text-to-audio'))).toMatchObject(invalid);
  });
  it('serves the entry page uncached and hashed scripts compressed and cached', async () => {
    // The entry page carries a per-load style nonce, so it is never served precompressed.
    const response = await app.inject({ url: '/', headers: { host, 'accept-encoding': 'gzip' } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-cache');
    const html = response.body,
      script = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1] ?? '';
    expect(script).toBeTruthy();
    const asset = await app.inject({ url: script, headers: { host, 'accept-encoding': 'gzip' } });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-encoding']).toBe('gzip');
    expect(asset.headers['cache-control']).toContain('immutable');
  });
  it('filters Spicy-only catalog entries and persists availability', async () => {
    const file = path.join(resolvePaths(root).config, 'loras.json');
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'adapter',
          name: 'Private adapter',
          revision: 'sha',
          route: 'image',
          availability: 'spicy',
        },
      ]),
    );
    const standard = () => app.inject({ url: '/api/v1/loras', headers: { host } });
    expect((await standard()).json()).toHaveProperty('items', []);
    expect(await get('/api/v1/loras?mode=nsfw')).toHaveProperty('items.length', 1);
    expect(
      await status({
        method: 'PATCH',
        url: '/api/v1/loras/adapter',
        headers: { host },
        payload: { availability: 'all' },
      }),
    ).toBe(403);
    expect(
      await status({
        method: 'PATCH',
        url: '/api/v1/loras/adapter',
        headers: { host, origin: `http://${host}` },
        payload: { availability: 'all' },
      }),
    ).toBe(200);
    expect((await standard()).json()).toHaveProperty('items.0.availability', 'all');
  });
  it('lists saved images and deletes each through the asset endpoint', async () => {
    const paths = resolvePaths(root),
      db = openDatabase(paths.data),
      headers = { host, origin: `http://${host}` };
    const bytes = await sharp({
      create: { width: 1344, height: 768, channels: 3, background: '#345678' },
    })
      .png()
      .toBuffer();
    for (let i = 0; i < 3; i++) {
      writeFileSync(path.join(paths.data, `media/outputs/frame${i}.png`), bytes);
      db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
        'frame' + i,
        'image',
        'Frame',
        `media/outputs/frame${i}.png`,
        JSON.stringify({ width: 1344, height: 768 }),
        new Date().toISOString(),
      );
    }
    expect(await get('/api/v1/assets?kind=image')).toHaveProperty('items.length', 3);
    const preview = await app.inject({ url: '/api/v1/assets/frame0/preview', headers: { host } });
    expect(preview.statusCode).toBe(200);
    expect((await sharp(preview.rawPayload).metadata()).width).toBe(384);
    expect(preview.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(preview.headers.etag).toBe('"frame0-384"');
    const revalidated = await app.inject({
      url: '/api/v1/assets/frame0/preview',
      headers: { host, 'if-none-match': '"frame0-384"' },
    });
    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.rawPayload).toHaveLength(0);
    const missing = await app.inject({ url: '/api/v1/assets/nope/preview', headers: { host } });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    expect(
      (await app.inject({ url: '/api/v1/assets/frame0/content', headers: { host } })).rawPayload,
    ).toEqual(bytes);
    expect(await status({ method: 'DELETE', url: '/api/v1/assets/frame0', headers })).toBe(204);
    expect(await status({ url: '/api/v1/assets/frame0/content', headers: { host } })).toBe(404);
    expect(
      (await app.inject({ url: '/api/v1/assets/frame1/content', headers: { host } })).rawPayload,
    ).toEqual(bytes);
    expect(await get('/api/v1/assets?kind=image')).toHaveProperty('items.length', 2);
    for (const id of ['frame1', 'frame2'])
      expect(await status({ method: 'DELETE', url: '/api/v1/assets/' + id, headers })).toBe(204);
    expect(await get('/api/v1/assets')).toHaveProperty('items.length', 0);
    db.close();
  });
  it('deletes a saved file and record, permits retry, and rejects paths outside storage', async () => {
    const paths = resolvePaths(root),
      db = openDatabase(paths.data);
    const file = path.join(paths.data, 'media/outputs/test.png');
    writeFileSync(file, 'image');
    const insert = db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)');
    insert.run(
      'test',
      'image',
      'Test image',
      'media/outputs/test.png',
      '{}',
      new Date().toISOString(),
    );
    const headers = { host, origin: `http://${host}` };
    expect(await status({ method: 'DELETE', url: '/api/v1/assets/test', headers: { host } })).toBe(
      403,
    );
    expect(existsSync(file)).toBe(true);
    expect(await status({ method: 'DELETE', url: '/api/v1/assets/test', headers })).toBe(204);
    expect(existsSync(file)).toBe(false);
    expect(db.prepare('SELECT id FROM assets WHERE id=?').get('test')).toBeUndefined();
    expect(await status({ method: 'DELETE', url: '/api/v1/assets/test', headers })).toBe(204);
    const outside = path.join(root, 'keep.txt');
    writeFileSync(outside, 'keep');
    insert.run('outside', 'video', 'Outside', '../keep.txt', '{}', new Date().toISOString());
    expect(await status({ method: 'DELETE', url: '/api/v1/assets/outside', headers })).toBe(409);
    expect(existsSync(outside)).toBe(true);
    db.close();
  });
  it('reports server-owned worker capacity and queue state', async () => {
    const result = await app.inject({ url: '/api/v1/studio', headers: { host } });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      pool: { active: 0, hourly: 0, estimated_spend: 0 },
      activity: { active: 0, waiting: 0, needs_attention: 0 },
    });
    expect(result.headers['cache-control']).toBe('no-store');
  });
  it('rejects rebinding hosts, hostile origins and cross-site reads', async () => {
    for (const headers of [
      { host: 'evil.test:4311' },
      { host, origin: 'https://evil.test' },
      { host, 'sec-fetch-site': 'cross-site' },
    ]) {
      const result = await app.inject({ url: '/api/v1/assets', headers });
      expect(result.statusCode).toBe(403);
      expect(result.headers['access-control-allow-origin']).toBeUndefined();
    }
  });
  it('requires same origin for recovery and removes global queue controls', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs/missing/continue',
      payload: {},
      headers: { host },
    });
    expect(missing.statusCode).toBe(403);
    const headers = { host, origin: `http://${host}` };
    for (const action of ['pause', 'resume'])
      expect(
        await status({ method: 'POST', url: '/api/v1/queue/' + action, payload: {}, headers }),
      ).toBe(404);
    const unexpected = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs/missing/continue',
      payload: { unexpected: true },
      headers,
    });
    expect(unexpected.statusCode).toBe(400);
    const resume = await app.inject({
      method: 'POST',
      url: '/api/v1/jobs/missing/continue',
      payload: {},
      headers,
    });
    expect(resume.statusCode).toBe(409);
    expect(resume.json()).toHaveProperty('error.code', 'recovery_failed');
  });
  it('does not serve private config or disguise unknown APIs as HTML', async () => {
    for (const url of ['/api/v1/connection', '/server/db.ts']) {
      const response = await app.inject({ url, headers: { host } });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toHaveProperty('error.code', 'not_found');
    }
    const secret = await app.inject({ url: '/.env', headers: { host } });
    expect(secret.statusCode).toBe(403);
    expect(secret.json()).toHaveProperty('error.code', 'invalid_request');
  });
});
