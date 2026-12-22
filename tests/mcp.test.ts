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
it('keeps MCP local and validates agent submissions', async () => {
  const seed = await launch();
  try {
    const client = await seed.mcp();
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args });
    expect((await client.listTools()).tools).toHaveLength(6);
    const remote = 'https://seed.example.test';
    await seed.api('PATCH', '/api/v1/admin/access', { publicOrigin: remote });
    const refused: Record<string, string>[] = [
      { origin: remote },
      { 'cf-ray': 'proxy' },
      { 'cf-connecting-ip': '127.0.0.1' },
      { 'x-forwarded-for': '127.0.0.1' },
    ];
    for (const headers of refused) {
      expect((await fetch(seed.url + '/mcp', { method: 'POST', headers })).status).toBe(403);
    }
    expect((await fetch(seed.url + '/api/v1/jobs', { method: 'POST' })).status).toBe(403);
    const hostStatus = await new Promise((resolve, reject) =>
      request(
        seed.url + '/mcp',
        { method: 'POST', headers: { host: 'seed.example.test', origin: remote } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      )
        .on('error', reject)
        .end(),
    );
    expect(hostStatus).toBe(403);
    for (const workflow of workflowIds) {
      const response = await call('guide', { workflow });
      expect(response.structuredContent).toMatchObject({ ready: false });
      expect(JSON.stringify(response.structuredContent)).not.toContain('Seed application rules');
      expect(JSON.stringify(response.structuredContent).length).toBeGreaterThan(1000);
    }
    const base = { request_id: 'first', prompt: 'synthetic', save_to: seed.root };
    const image = { ...base, aspect: '16:9' };
    expect(JSON.stringify((await call('generate_image', image)).content)).toContain(
      'Enable This PC',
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
      ['generate_image', { ...image, save_to: seed.paths.config }, 'save_to'],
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
    await seed.api('POST', '/api/v1/pool/local/actions', { action: 'pause' });
    expect(JSON.stringify((await call('generate_image', image)).content)).toContain(
      'Resume This PC',
    );
    expect((await call('status')).structuredContent).toEqual({ jobs: [] });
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
      save_to: seed.root,
      seed: '7',
    };
    seed.gpu.scenario.generation = 'hold';
    const first = await call('generate_image', args);
    if (!matches(result, first) || !first.jobs[0]) throw Error('Missing agent job');
    const { id } = first.jobs[0];
    expect(await call('generate_image', args)).toEqual(first);
    const file = path.join(seed.root, id + '.png'),
      copy = path.join(seed.root, id + '-1.png');
    writeFileSync(file, 'existing');
    await vi.waitFor(() => expect(seed.gpu.localAttempts).toHaveLength(1), { timeout: 12000 });
    await seed.restart();
    seed.gpu.scenario.generation = 'ok';
    await vi.waitFor(() => expect(existsSync(copy)).toBe(true), { timeout: 20000, interval: 250 });
    expect(seed.gpu.localAttempts).toHaveLength(1);
    expect(await call('generate_image', args)).toEqual(first);
    expect(readFileSync(file, 'utf8')).toBe('existing');
    expect(await call('status')).toMatchObject({
      jobs: [{ id, state: 'done', seed: '7', outputs: [copy] }],
    });
    expect(await seed.api('GET', '/api/v1/assets')).toMatchObject({ items: [] });
    expect(await seed.api('GET', '/api/v1/assets?agents=true')).toMatchObject({
      items: [{ id: id + '-0' }],
    });
    const start = Date.now();
    const waiting = call('status', { ids: [id], wait: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start + 56000);
    try {
      expect(await waiting).toMatchObject({ jobs: [{ id, state: 'done' }] });
    } finally {
      clock.mockRestore();
    }
    const edit = await call('edit_image', {
      request_id: 'two',
      prompt: 'edit <Picture 1>',
      save_to: seed.root,
      source: { job: id },
      references: [{ path: copy }],
    });
    expect(edit).toMatchObject({ labels: { source: '<Picture 1>', references_1: '<Picture 2>' } });
    if (!matches(result, edit)) throw Error('Missing edit job');
    expect(await call('cancel', { ids: edit.jobs.map((j) => j.id) })).toMatchObject({
      jobs: [{ state: 'cancelled' }],
    });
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
  } finally {
    await seed.close();
  }
}, 35000);
