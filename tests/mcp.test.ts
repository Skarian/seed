import { request } from 'node:http';
import { it, expect, vi } from 'vitest';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fixtureMedia } from './e2e/support/fixture-media.js';
import { launch } from './e2e/support/backend.js';
import { matches } from '../server/core/storage.js';
import { Type } from 'typebox';
import { workflowIds } from '../shared/studio.js';

const result = Type.Object({
  jobs: Type.Array(Type.Object({ id: Type.String(), seed: Type.String() })),
});
it('serves MCP to non-browser clients and validates agent submissions', async () => {
  const seed = await launch();
  try {
    const client = await seed.mcp();
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args });
    expect((await client.listTools()).tools).toHaveLength(7);
    const remote = 'https://seed.example.test';
    await seed.api('PATCH', '/api/v1/admin/access', { publicOrigin: remote });
    const browsers: Record<string, string>[] = [
      { origin: 'https://evil.test' },
      { 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of browsers) {
      expect((await fetch(seed.url + '/mcp', { method: 'POST', headers })).status).toBe(403);
    }
    expect((await fetch(seed.url + '/api/v1/jobs', { method: 'POST' })).status).toBe(403);
    const hostStatus = await new Promise((resolve, reject) =>
      request(
        seed.url + '/mcp',
        { method: 'POST', headers: { host: 'seed.example.test' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      )
        .on('error', reject)
        .end(),
    );
    expect(hostStatus).not.toBe(403);
    for (const workflow of workflowIds) {
      const response = await call('guide', { workflow });
      expect(response.structuredContent).toMatchObject({ ready: false });
      expect(JSON.stringify(response.structuredContent)).not.toContain('Seed application rules');
      expect(JSON.stringify(response.structuredContent).length).toBeGreaterThan(1000);
    }
    const base = { request_id: 'first', prompt: 'synthetic', save_to: seed.root };
    const image = { ...base, aspect: '16:9' };
    expect(JSON.stringify((await call('generate_image', image)).content)).toContain(
      'Tell the user',
    );
    seed.local.status.installed = true;
    await seed.api('POST', '/api/v1/pool/local/actions', { action: 'enable' });
    for (const [name, args, field] of [
      ['generate_image', { ...image, aspect: 'square' }, 'aspect'],
      ['generate_video', { ...image, duration_seconds: 4 }, 'duration_seconds'],
      [
        'generate_video',
        { ...image, duration_seconds: 5, inputs: [{ path: 'relative', role: 'reference' }] },
        'input_1',
      ],
      ['generate_image', { ...image, save_to: path.join(seed.paths.config, 'new') }, 'save_to'],
      ...[
        'relative',
        '//server/share/file.png',
        seed.root,
        path.join(seed.paths.config, 'credentials.json'),
      ].map((p) => ['edit_image', { ...base, source: { path: p } }, 'source'] as const),
    ] as const) {
      const response = await call(name, args);
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response.content)).toContain(field);
    }
    expect(existsSync(path.join(seed.paths.config, 'new'))).toBe(false);
    await seed.api('POST', '/api/v1/pool/local/actions', { action: 'pause' });
    expect(JSON.stringify((await call('generate_image', image)).content)).toContain(
      'GPU is paused',
    );
    expect((await call('status')).structuredContent).toEqual({ jobs: [] });
  } finally {
    await seed.close();
  }
}, 20000);
it('reports a local GPU issue without exposing the job ahead', async () => {
  const seed = await launch();
  try {
    const client = await seed.mcp();
    seed.local.status.installed = true;
    await seed.api('POST', '/api/v1/pool/local/actions', { action: 'enable' });
    seed.gpu.scenario.generation = 'hold';
    await seed.api('POST', '/api/v1/jobs', {
      workflow: 'text-to-image',
      prompt: 'fixture',
      mode: 'sfw',
      target: 'local',
      output: { size: 'image-768', aspect: '16:9' },
    });
    await vi.waitFor(() => expect(seed.gpu.localAttempts).toHaveLength(1), { timeout: 12000 });
    await client.callTool({
      name: 'generate_image',
      arguments: { request_id: 'queued', prompt: 'fixture', aspect: '16:9', save_to: seed.root },
    });
    const status = async () => (await client.callTool({ name: 'status' })).structuredContent;
    await vi.waitFor(
      async () =>
        expect(await status()).toMatchObject({
          jobs: [{ state: 'queued', attempts: 0, waiting_reason: 'This PC is busy.', error: null }],
        }),
      { timeout: 6000 },
    );
    expect(JSON.stringify(await status())).not.toContain('advice');
    vi.spyOn(seed.gpu.runtime.connection(), 'json').mockRejectedValue(Error('unreachable'));
    await vi.waitFor(
      async () =>
        expect(await status()).toMatchObject({
          jobs: [{ state: 'queued', waiting_reason: 'This PC needs attention.' }],
        }),
      { timeout: 12000, interval: 250 },
    );
    const offline = JSON.stringify(await status());
    expect(offline).toContain('Tell the user');
    expect(offline).not.toContain('Cannot reach This PC');
  } finally {
    await seed.close();
  }
}, 20000);
it('isolates, retries and delivers jobs after a restart without polling', async () => {
  const seed = await launch();
  try {
    const client = await seed.mcp();
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })).structuredContent;
    seed.local.status.installed = true;
    await seed.api('POST', '/api/v1/pool/local/actions', { action: 'enable' });
    const owner = await seed.api<{ jobs: { id: string }[] }>('POST', '/api/v1/jobs', {
      workflow: 'text-to-image',
      prompt: 'fixture',
      mode: 'sfw',
      target: 'cloud',
      output: { size: 'image-768', aspect: '16:9' },
    });
    const ids = owner.jobs.map((j) => j.id);
    for (const name of ['status', 'cancel'])
      expect(await call(name, { ids })).toEqual({ jobs: [] });
    const args = {
      request_id: 'one',
      prompt: 'fixture',
      aspect: '16:9',
      save_to: path.join(seed.root, 'new', 'folder'),
      seed: '7',
    };
    seed.gpu.scenario.generation = 'hold';
    const first = await call('generate_image', args);
    if (!matches(result, first) || !first.jobs[0]) throw Error('Missing agent job');
    const { id } = first.jobs[0];
    expect(await call('generate_image', args)).toEqual(first);
    const file = path.join(args.save_to, id + '.png'),
      copy = path.join(args.save_to, id + '-1.png');
    writeFileSync(file, 'existing');
    await vi.waitFor(() => expect(seed.gpu.localAttempts).toHaveLength(1), { timeout: 12000 });
    await seed.restart();
    seed.gpu.scenario.generation = 'ok';
    await vi.waitFor(() => expect(existsSync(copy)).toBe(true), { timeout: 20000, interval: 250 });
    expect(seed.gpu.localAttempts).toHaveLength(1);
    expect(await call('generate_image', args)).toEqual(first);
    expect(readFileSync(file, 'utf8')).toBe('existing');
    expect(readFileSync(copy)).toEqual(readFileSync((await fixtureMedia()).image));
    expect(await call('status')).toMatchObject({
      jobs: [{ id, state: 'completed', attempts: 1, seed: '7', outputs: [copy] }],
    });
    expect(await seed.api('GET', '/api/v1/assets')).toMatchObject({ items: [] });
    expect(await seed.api('GET', '/api/v1/assets?agents=true')).toMatchObject({
      items: [{ id: id + '-0' }],
    });
    expect(await call('status', { ids: [id], wait: true })).toMatchObject({
      jobs: [{ id, state: 'completed' }],
    });
    const edit = await call('edit_image', {
      request_id: 'two',
      prompt: 'edit <Picture 1>',
      save_to: seed.root,
      source: { job: id },
      references: [{ path: copy }],
    });
    expect(edit).toMatchObject({ labels: { source: '<Picture 1>', references_1: '<Picture 2>' } });
    if (!matches(result, edit)) throw Error('Missing edit job');
    const editIds = edit.jobs.map((j) => j.id);
    const cancelled = await call('cancel', { ids: editIds });
    expect(cancelled).toMatchObject({ jobs: [{ state: 'cancelled' }] });
    const batch = await client.callTool({ name: 'retry', arguments: { ids: [...editIds, id] } });
    expect(batch.isError).toBe(true);
    expect(await call('status', { ids: editIds })).toEqual(cancelled);
    const skipped = [...ids, 'unknown'];
    seed.gpu.scenario.generation = 'hold';
    expect(await call('retry', { ids: [...editIds, ...skipped] })).toMatchObject({
      jobs: edit.jobs.map((j) => ({ ...j, state: 'queued' })),
      skipped: skipped.map((key) => ({ id: key, reason: 'Agent job not found.' })),
    });
    const status = () => call('status', { ids: editIds });
    await vi.waitFor(
      async () => expect(await status()).toMatchObject({ jobs: [{ state: 'running' }] }),
      { timeout: 10000 },
    );
    const waiting = call('status', { ids: editIds, wait: true });
    seed.gpu.scenario.phase = { phase: 'generating', percent: 42 };
    await vi.waitFor(
      async () => expect(await status()).toMatchObject({ jobs: [{ percent: 42 }] }),
      { timeout: 10000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    seed.gpu.scenario.generation = 'ok';
    expect(await waiting).toMatchObject({ jobs: [{ state: 'completed' }] });
    const repeated = await seed.api<{ jobs: { id: string }[] }>(
      'POST',
      '/api/v1/jobs/' + id + '/repeat',
      {
        request: {
          workflow: 'text-to-image',
          mode: 'sfw',
          target: 'cloud',
          prompt: 'fixture',
          output: { aspect: '16:9', size: 'image-768' },
        },
      },
    );
    expect(await call('status', { ids: repeated.jobs.map((j) => j.id) })).toEqual({ jobs: [] });
    seed.gpu.scenario.generation = 'failure';
    const video = await call('generate_video', {
      ...args,
      request_id: 'video',
      prompt: '<Picture 1>' + '\u96ea'.repeat(6000),
      duration_seconds: 5,
      inputs: [
        { job: id, role: 'reference' },
        {
          path: (await fixtureMedia()).video,
          role: 'reference',
          range: { start_seconds: 0, duration_seconds: 2 },
          include_audio: true,
        },
      ],
    });
    expect(video).toMatchObject({
      labels: { input_1: '<Picture 1>', input_2: '<Video 1>', 'input_2:audio': '<Audio 1>' },
    });
    if (!matches(result, video)) throw Error('Missing video job');
    const selection = { ids: video.jobs.map((j) => j.id) };
    await vi.waitFor(
      async () =>
        expect(await call('status', selection)).toMatchObject({
          jobs: [
            {
              state: 'failed',
              attempts: 1,
              failure: { code: 'unknown' },
              error: 'Generation failed before the output was ready.',
              advice: 'Tell the user about this problem. Do not operate or try to fix Seed.',
            },
          ],
        }),
      { timeout: 12000 },
    );
    expect(await call('retry', selection)).toMatchObject({
      jobs: video.jobs.map((j) => ({ ...j, state: 'queued' })),
    });
  } finally {
    await seed.close();
  }
}, 50000);
