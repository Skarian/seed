import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerGeneratePreferences } from '../server/jobs/preferences.js';
import { createApp } from '../server/app/http.js';
import { Type } from 'typebox';
import { checked } from './jobs-fixture.js';
import { GeneratePreferences } from '../shared/contracts/generation.js';
import { tempStudio } from './fake-pool.js';

const faults = vi.hoisted(() => ({ file: '', operation: '' }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const fail = () => {
    throw Object.assign(Error('Injected storage failure'), { code: 'EACCES' });
  };
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (faults.operation === 'read' && String(args[0]) === faults.file) fail();
      return actual.readFileSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (faults.operation === 'write' && String(args[0]).startsWith(faults.file + '.')) fail();
      return actual.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (faults.operation === 'rename' && String(args[1]) === faults.file) fail();
      return actual.renameSync(...args);
    },
  };
});

const roots: string[] = [],
  apps: FastifyInstance[] = [];
const endpoint = '/api/v1/generate-preferences';
const defaults = { image: 'image-768', edit: 'edit-4mp', video: '768p' };
const Body = Type.Object({ preferences: GeneratePreferences, candidates: Type.Boolean() });
const Failure = Type.Object({ error: Type.Object({ code: Type.String() }) });
const current = async (app: FastifyInstance) => checked(Body, (await app.inject(endpoint)).json());
const update = async (app: FastifyInstance, payload: object) =>
  checked(Body, (await app.inject({ method: 'PATCH', url: endpoint, payload })).json());
function fixture() {
  const { root, paths } = tempStudio('generate-preferences-');
  roots.push(root);
  const start = () => {
    const app = Fastify();
    registerGeneratePreferences(app, paths);
    apps.push(app);
    return app;
  };
  const app = start();
  return { root, paths, app, start, file: path.join(paths.config, 'generate-preferences.json') };
}
afterEach(async () => {
  faults.file = '';
  faults.operation = '';
  for (const app of apps.splice(0)) await app.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('installation Generate preferences', () => {
  it('accepts every approved choice without a flag and replaces a retired saved size', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '');
    const { app, file } = fixture();
    writeFileSync(file, JSON.stringify({ image: '1mp', edit: 'edit-4mp', video: '768p' }));
    expect((await current(app)).preferences).toEqual({
      image: 'image-768',
      edit: 'edit-4mp',
      video: '768p',
    });
    for (const image of ['image-480', 'image-768', '2mp', 'image-1440']) {
      const response = await app.inject({ method: 'PATCH', url: endpoint, payload: { image } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        preferences: { image, edit: 'edit-4mp', video: '768p' },
        candidates: false,
      });
    }
    expect((await update(app, { video: '480p' })).preferences).toEqual({
      image: 'image-1440',
      edit: 'edit-4mp',
      video: '480p',
    });
  });
  it('returns released defaults for an absent file without writing settings', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '');
    const { app, file } = fixture();
    const response = await app.inject(endpoint);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ preferences: defaults, candidates: false });
    expect(existsSync(file)).toBe(false);
    expect(
      (
        await app.inject({ method: 'PATCH', url: endpoint, payload: { image: 'image-768' } })
      ).json(),
    ).toEqual({ preferences: defaults, candidates: false });
  });

  it('accepts exactly one family and rejects wrong-family and unknown values', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', 'true');
    const { app, file } = fixture();
    for (const payload of [
      {},
      [],
      { edit: 'edit-9mp' },
      { edit: 'image-768' },
      { image: 'unknown' },
      { image: '768p' },
      { video: '1mp' },
      { video: '720p' },
      { image: null },
      { image: 1 },
      defaults,
      { image: '1mp', extra: true },
      { preferences: defaults },
    ]) {
      const response = await app.inject({ method: 'PATCH', url: endpoint, payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(checked(Failure, response.json()).error.code).toBe('invalid_generate_preferences');
    }
    expect(existsSync(file)).toBe(false);
    expect((await current(app)).candidates).toBe(false);
  });

  it('commits different-family updates and the last same-family update, surviving restart', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '1');
    const { app, file, start } = fixture();
    const changes = [{ image: 'image-480' }, { video: '480p' }, { image: '2mp' }];
    const results = await Promise.all(
      changes.map((payload) => app.inject({ method: 'PATCH', url: endpoint, payload })),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(results.map((r) => r.json<unknown>())).toEqual([
      { preferences: { image: 'image-480', edit: 'edit-4mp', video: '768p' }, candidates: true },
      { preferences: { image: 'image-480', edit: 'edit-4mp', video: '480p' }, candidates: true },
      { preferences: { image: '2mp', edit: 'edit-4mp', video: '480p' }, candidates: true },
    ]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      image: '2mp',
      edit: 'edit-4mp',
      video: '480p',
    });
    await app.close();
    const restarted = start();
    expect((await restarted.inject(endpoint)).json()).toEqual({
      preferences: { image: '2mp', edit: 'edit-4mp', video: '480p' },
      candidates: true,
    });
    expect((await update(restarted, { video: '768p' })).preferences).toEqual({
      image: '2mp',
      edit: 'edit-4mp',
      video: '768p',
    });
    expect((await update(restarted, { image: 'image-768' })).preferences).toEqual(defaults);
    expect((await update(restarted, { edit: 'edit-9mp' })).preferences).toEqual({
      ...defaults,
      edit: 'edit-9mp',
    });
    await restarted.close();
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '');
    expect((await start().inject(endpoint)).json()).toEqual({
      preferences: defaults,
      candidates: false,
    });
  });

  it('uses defaults for unsupported saved sizes', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '');
    const { app, file } = fixture();
    for (const raw of [
      '{}',
      '{"image":"1mp"}',
      '{"image":"768p","video":"1mp"}',
      '{"image":"unknown","video":"768p"}',
      '{"image":"0.5mp","video":"768p","extra":1}',
    ]) {
      writeFileSync(file, raw);
      const read = await app.inject(endpoint);
      expect(read.statusCode, raw).toBe(200);
      expect(read.json()).toMatchObject({ preferences: defaults });
    }
  });

  it('treats malformed saved data as corruption, preserving it on PATCH', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '');
    const { app, file } = fixture();
    for (const raw of ['{broken', 'null', '[]']) {
      writeFileSync(file, raw);
      const read = await app.inject(endpoint);
      expect(read.statusCode, raw).toBe(503);
      expect(read.json()).not.toHaveProperty('preferences');
      const patch = await app.inject({
        method: 'PATCH',
        url: endpoint,
        payload: { image: 'image-768' },
      });
      expect(patch.statusCode).toBe(503);
      expect(readFileSync(file, 'utf8')).toBe(raw);
    }
  });

  it.each(['read', 'write', 'rename'])(
    'keeps the committed pair on %s failure and permits a later retry',
    async (operation) => {
      vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '1');
      const { app, file, paths, start } = fixture();
      writeFileSync(file, JSON.stringify(defaults));
      faults.file = file;
      faults.operation = operation;
      const first = await app.inject(endpoint);
      expect(first.statusCode).toBe(operation === 'read' ? 503 : 200);
      const response = await app.inject({
        method: 'PATCH',
        url: endpoint,
        payload: { image: '2mp' },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).not.toHaveProperty('preferences');
      faults.operation = '';
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(defaults);
      expect(readdirSync(paths.config)).toEqual(['generate-preferences.json']);
      await app.close();
      const restarted = start();
      expect((await current(restarted)).preferences).toEqual(defaults);
      expect(
        (await restarted.inject({ method: 'PATCH', url: endpoint, payload: { video: '480p' } }))
          .statusCode,
      ).toBe(200);
      expect((await update(restarted, { image: '2mp' })).preferences).toEqual({
        image: '2mp',
        edit: 'edit-4mp',
        video: '480p',
      });
    },
  );

  it('isolates preference failures from app startup, studio, jobs and Chat routes', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '');
    const { root, paths, file } = fixture();
    writeFileSync(file, '{broken');
    const webRoot = path.join(root, 'web');
    mkdirSync(webRoot);
    writeFileSync(path.join(webRoot, 'index.html'), '<p>Isolated test app</p>');
    const app = await createApp({ paths, port: 4311, webRoot });
    apps.push(app);
    const host = '127.0.0.1:4311',
      headers = { host, origin: `http://${host}` };
    const status = async (
      method: 'PATCH' | 'POST',
      url: string,
      payload: object,
      sent: Record<string, string> = headers,
    ) => (await app.inject({ method, url, headers: sent, payload })).statusCode;
    expect((await app.inject({ url: endpoint, headers })).statusCode).toBe(503);
    expect(await status('PATCH', endpoint, { image: 'image-768' })).toBe(503);
    for (const url of ['/', '/api/v1/studio', '/api/v1/jobs'])
      expect((await app.inject({ url, headers })).statusCode).toBe(200);
    expect(await status('POST', '/api/v1/chats', { mode: 'sfw' })).toBe(200);
    expect(await status('PATCH', endpoint, { image: 'image-768' }, { host })).toBe(403);
    writeFileSync(file, JSON.stringify(defaults));
    faults.file = file;
    faults.operation = 'rename';
    expect(await status('PATCH', endpoint, { image: 'image-768' })).toBe(503);
    expect((await app.inject({ url: '/api/v1/studio', headers })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/jobs', headers })).statusCode).toBe(200);
  });
});
