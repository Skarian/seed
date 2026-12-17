import type { PreparedReference } from '../server/library/prepare.js';
import { graphFor } from '../server/jobs/graphs.js';
import { hardwareProfile } from '../shared/hardware.js';
import { Mode } from '../shared/contracts/common.js';
import { it, expect } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { imageRequest } from '../server/requests/workflows.js';
import { editDimensions } from '../shared/resolution.js';
import { prepareToolRequest } from '../server/chat/request-tools.js';
import { requestToolSchemas } from '../server/chat/prompts.js';
import { openDatabase } from '../server/core/db.js';
import { Jobs } from '../server/jobs/jobs.js';
import { fakePool, tempStudio } from './fake-pool.js';
import { inputLabels, remapReferences } from '../shared/reference-labels.js';
import { WorkerPool } from '../server/pool/pool.js';
import { Loras } from '../server/loras/loras.js';
const request = {
  workflow: 'image-to-image',
  mode: 'sfw',
  prompt: 'Make the sky pink, preserving the person.',
  references: [{ id: 'source', asset_id: 'photo', kind: 'image', role: 'source' }],
  output: { aspect: 'source', size: 'edit-4mp' },
  seed: '42',
  count: 1,
};
it('requires exactly one image source and rejects unsupported controls', () => {
  expect(imageRequest(request).workflow).toBe('image-to-image');
  const invalidInput = 'Choose a valid, distinct image input.',
    oneSource = 'Choose exactly one source image to edit.';
  for (const [change, message] of [
    [{ references: [] }, oneSource],
    [{ references: [{ ...request.references[0], kind: 'video' }] }, invalidInput],
    [{ references: [{ ...request.references[0], role: 'reference' }] }, oneSource],
    [{ audio: { output: 'silent' } }, 'Unsupported image editing setting.'],
    [{ output: { aspect: '16:9', size: 'image-768' } }, 'editing follows the source shape'],
    [{ references: [{ ...request.references[0], framing: 'fill' }] }, invalidInput],
    [{ count: 0 }, 'Choose a quantity from 1 to 16.'],
    [{ seed: '9007199254740991', count: 2 }, 'Choose a valid seed or Random.'],
  ] as const)
    expect(() => imageRequest({ ...request, ...change })).toThrow(message);
});
it('bounds image size without cropping and rejects extreme inputs', () => {
  expect(editDimensions(4000, 2000)).toEqual({ width: 4000, height: 1984 });
  expect(editDimensions(512, 512)).toEqual({ width: 512, height: 512 });
  for (const [w, h] of [
    [10, 10],
    [10000, 100],
    [20000, 20000],
  ])
    expect(() => editDimensions(w!, h!)).toThrow('Choose an image at least 32 pixels');
});
it('Chat uses image handles, preserves the source during reordering and rejects video assets', () => {
  const assets = [
    { handle: 'input1', asset_id: 'photo', kind: 'image' as const },
    { handle: 'input2', asset_id: 'style', kind: 'image' as const },
  ];
  const previous = prepareToolRequest(
    { workflow: 'image-to-image', mode: 'sfw', assets, referenceMode: 'stable' },
    {
      prompt: 'Change [[input1]] using [[input2]].',
      inputs: [
        { asset: 'input1', role: 'source' },
        { asset: 'input2', role: 'reference' },
      ],
    },
  );
  expect(previous.prompt).toBe('Change <Picture 1> using <Picture 2>.');
  expect(previous.output).toEqual({ aspect: 'source', size: 'edit-9mp' });
  const changed = prepareToolRequest(
    { workflow: 'image-to-image', mode: 'sfw', assets, previous, referenceMode: 'stable' },
    { request_id: 'card', inputs: [{ id: 'input2' }, { id: 'input1' }] },
  );
  expect(changed.references?.[0]?.role).toBe('source');
  expect(changed.prompt).toBe(previous.prompt);
  const schema = requestToolSchemas('image-to-image', 'sfw', true);
  expect(schema.create.properties).toHaveProperty('loras');
  expect(requestToolSchemas('image-to-image', 'sfw', false).create.properties).not.toHaveProperty(
    'loras',
  );
  expect(schema.create.properties).not.toHaveProperty('duration_seconds');
  expect(() =>
    prepareToolRequest(
      {
        workflow: 'image-to-image',
        mode: 'sfw',
        assets: [{ handle: 'input1', asset_id: 'video', kind: 'video' }],
      },
      { prompt: 'Edit', inputs: [{ asset: 'input1', role: 'source' }] },
    ),
  ).toThrow('Choose a valid, distinct image input.');
});
it('remaps source/reference mentions by identity when a new source is chosen', () => {
  const refs = [
    { id: 'a', asset_id: 'a', kind: 'image' as const, role: 'source' },
    { id: 'b', asset_id: 'b', kind: 'image' as const, role: 'reference' },
  ];
  expect(
    remapReferences(
      'Edit <Picture 1> using <Picture 2>.',
      inputLabels(refs),
      inputLabels(refs.map((r) => ({ ...r, role: r.id === 'b' ? 'source' : 'reference' }))),
    ),
  ).toBe('Edit <Picture 2> using <Picture 1>.');
});

async function setup() {
  const { root, paths } = tempStudio('h3-');
  const db = openDatabase(paths.data),
    fake = fakePool(db, paths, 'RTX 5090'),
    jobs = new Jobs(db, paths, fake.pool);
  const file = path.join(paths.data, 'media/originals/photo');
  mkdirSync(path.dirname(file), { recursive: true });
  await sharp({
    create: {
      width: 256,
      height: 128,
      channels: 4,
      background: { r: 10, g: 50, b: 90, alpha: 0.5 },
    },
  })
    .png()
    .toFile(file);
  db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
    'photo',
    'image',
    'Source photo',
    'media/originals/photo',
    JSON.stringify({ state: 'ready', sha256: 'fixture-photo', mode: 'sfw' }),
    new Date().toISOString(),
  );
  const settle = async () => {
    for (let i = 0; i < 5; i++) await jobs.reconcile();
  };
  const read = (id: string) => {
    const job = jobs.get(id);
    if (!job) throw Error('Missing job.');
    return job;
  };
  const one = async (body: unknown, key: string) => {
    const job = (await jobs.submit(body, key)).jobs[0];
    if (!job) throw Error('No job was submitted.');
    return job;
  };
  const preparedFile = (id: string) => {
    const prepared = read(id).prepared?.[0]?.file;
    if (!prepared) throw Error('Missing prepared input.');
    return prepared;
  };
  return { ...fake, root, jobs, db, paths, settle, read, one, preparedFile };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
async function fixture(run: (f: Fixture) => Promise<void>) {
  const f = await setup();
  try {
    await run(f);
  } finally {
    await f.jobs.close();
    await f.pool.close();
    await f.jobs.media.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
}
it('waits for an editing-capable worker, preserves alpha and saves results with lineage', () =>
  fixture(async (f) => {
    const { items } = await f.pool.offers('image');
    expect(items.find((o) => o.ram_gb === 48)?.model_download_bytes).toBe(0);
    expect(items.find((o) => o.ram_gb === 64)?.model_download_bytes).toBeGreaterThan(0);
    await f.ready();
    const job = await f.one(request, 'h3-idempotent-test');
    await f.settle();
    expect(f.read(job.id).state).toBe('queued');
    expect(f.worker.submit).not.toHaveBeenCalled();
    const original = f.worker.prepare.getMockImplementation();
    if (!original) throw Error('Missing prepare mock.');
    f.worker.prepare.mockImplementation(async (w) => ({
      ...(await original(w)),
      workflows: ['text-to-image', 'image-to-image'],
    }));
    await f.pool.tick();
    await f.settle();
    const complete = f.read(job.id);
    expect(complete.state).toBe('completed');
    expect(f.worker.submit.mock.calls[0]?.[1].route).toBe('edit');
    const input = await sharp(f.preparedFile(job.id)).metadata();
    expect(input.hasAlpha).toBe(true);
    expect(f.jobs.media.get(complete.outputs[0] ?? '')?.metadata).toMatchObject({
      source_asset_id: 'photo',
      runtime_profile: 'h3-image-edit-int8-v1',
      resolved_width: 256,
      resolved_height: 128,
    });
    expect((await f.one(request, 'h3-idempotent-test')).id).toBe(job.id);
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
  }));
it('cancels queued edits without acquiring compute', () =>
  fixture(async (f) => {
    const job = await f.one(request, 'h3-cancellation-test');
    f.jobs.cancel(job.id);
    await f.settle();
    expect(f.read(job.id).state).toBe('cancelled');
    expect(f.providers.vast.create).not.toHaveBeenCalled();
  }));
it('rejects unavailable and hidden source assets before accepting a job', () =>
  fixture(async (f) => {
    await expect(
      f.jobs.submit(
        { ...request, references: [{ ...request.references[0], asset_id: 'gone' }] },
        'h3-missing-input-test',
      ),
    ).rejects.toThrow('This input is unavailable.');
    for (const mode of Mode.enum.filter((value) => value !== 'sfw'))
      await expect(f.jobs.submit({ ...request, mode }, 'mismatched-reference')).rejects.toThrow(
        'unavailable',
      );
    f.db
      .prepare('UPDATE assets SET metadata_json=? WHERE id=?')
      .run(JSON.stringify({ state: 'ready', mode: 'nsfw' }), 'photo');
    await expect(f.jobs.submit(request, 'h3-hidden-input-test')).rejects.toThrow('unavailable');
    expect(f.jobs.all()).toHaveLength(0);
  }));

async function editingWorker(f: Fixture) {
  const original = f.worker.prepare.getMockImplementation();
  if (!original) throw Error('Missing prepare mock.');
  f.worker.prepare.mockImplementation(async (w) => ({
    ...(await original(w)),
    workflows: ['text-to-image', 'image-to-image'],
  }));
  const [worker] = await f.ready();
  if (!worker) throw Error('No worker became ready.');
  return worker;
}
it('routes Krea, quantity-four edits, and Krea again without leaking graph or seed state', () =>
  fixture(async (f) => {
    await editingWorker(f);
    const krea = {
      workflow: 'text-to-image',
      mode: 'sfw',
      prompt: 'A mountain lake.',
      output: { aspect: '16:9', size: 'image-768' },
      seed: '100',
      count: 1,
    };
    await f.jobs.submit(krea, 'krea-before-edit-test');
    await f.settle();
    const batch = await f.jobs.submit({ ...request, count: 4 }, 'four-h3-edits-test');
    await f.settle();
    await f.jobs.submit(krea, 'krea-after-edit-test');
    await f.settle();
    expect(f.jobs.all().every((j) => j.state === 'completed')).toBe(true);
    expect(batch.jobs.map((j) => j.seed)).toEqual(['42', '43', '44', '45']);
    expect(f.worker.submit.mock.calls.map((c) => c[1].route)).toEqual([
      'image',
      'edit',
      'edit',
      'edit',
      'edit',
      'image',
    ]);
    expect(f.pool.all()[0]?.state).toBe('ready');
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
  }));
it('keeps a preparing Image worker for its accepted edits when finishing', () =>
  fixture(async (f) => {
    const worker = await editingWorker(f);
    f.db.prepare('UPDATE pool_workers SET snapshot_json=? WHERE id=?').run(
      JSON.stringify({
        ...f.pool.get(worker.id),
        ready: false,
        ready_at: undefined,
        workflows: undefined,
        state: 'preparing',
      }),
      worker.id,
    );
    const accepted = await f.one(request, 'edit-before-finish');
    f.advance(1000);
    await f.pool.action(worker.id, 'finish');
    await f.pool.tick();
    expect(f.pool.get(worker.id)?.state).not.toBe('released');
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
    await f.settle();
    expect(f.read(accepted.id).state).toBe('completed');
    await f.pool.tick();
    expect(f.pool.get(worker.id)?.state).toBe('released');
  }));
it('reconciles an accepted edit receipt after server restart without resubmission', () =>
  fixture(async (f) => {
    await editingWorker(f);
    const receipt = f.worker.receipt.getMockImplementation();
    if (!receipt) throw Error('Missing receipt mock.');
    f.worker.receipt.mockImplementation(() =>
      Promise.resolve({ submission: { graph_digest: 'fixture' } }),
    );
    const accepted = await f.one(request, 'restart-h3-edit-test');
    await f.settle();
    expect(f.read(accepted.id).state).toBe('running');
    await f.jobs.close();
    await f.pool.close();
    f.worker.receipt.mockImplementation(receipt);
    const pool = new WorkerPool(f.db, new Loras(f.paths), f.deps),
      jobs = new Jobs(f.db, f.paths, pool);
    try {
      await pool.tick();
      for (let i = 0; i < 5; i++) await jobs.reconcile();
      expect(jobs.get(accepted.id)?.state).toBe('completed');
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
    } finally {
      await jobs.close();
      await jobs.media.close();
      await pool.close();
    }
  }));
it('prepares EXIF-rotated inputs with a separate image editing cache recipe', () =>
  fixture(async (f) => {
    const file = path.join(f.paths.data, 'media/originals/photo');
    await sharp({ create: { width: 256, height: 128, channels: 3, background: '#123456' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(file + '.jpg');
    f.db
      .prepare('UPDATE assets SET relative_path=? WHERE id=?')
      .run('media/originals/photo.jpg', 'photo');
    await editingWorker(f);
    const accepted = await f.one(request, 'rotate-h3-edit-test');
    await f.settle();
    const job = f.read(accepted.id);
    expect(job.state).toBe('completed');
    expect(await sharp(f.preparedFile(job.id)).metadata()).toMatchObject({
      width: 128,
      height: 256,
    });
  }));

it.each([1, 2, 10, 16])('wires %i ordered pictures into the H3 edit template', (count) => {
  const refs = Array.from({ length: count }, (_, i): PreparedReference => ({
    id: String(i),
    kind: 'image',
    asset_id: 'asset',
    role: i ? 'reference' : 'source',
    filename: i + '.png',
    file: 'fixture',
    sha256: 'fixture',
    width: 2048,
    height: 2048,
  }));
  const hardware = hardwareProfile('RTX 5090');
  const graph = graphFor(imageRequest(request), 'job', '42', [], refs, hardware);
  const adapters = [0.6, 1.2].map((strength_model, i) => ({
    filename: i + '.safetensors',
    strength_model,
    sha256: String(i),
  }));
  expect(graphFor(imageRequest(request), 'job', '42', adapters, refs, hardware)).toMatchObject({
    '30': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], strength_model: 0.6 } },
    '31': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['30', 0], strength_model: 1.2 } },
    '7': { inputs: { model: ['31', 0] } },
  });
  expect(graph).toMatchObject({
    '1': {
      class_type: 'UNETLoader',
      inputs: {
        unet_name: 'minimax_h3_image_pruned_int8_convrot.safetensors',
        weight_dtype: 'default',
      },
    },
    '2': { class_type: 'CLIPLoader', inputs: { type: 'minimax' } },
    '3': { inputs: { vae_name: 'minimax_h3_image_vae_fp16.safetensors' } },
    '4': {
      class_type: 'MiniMaxH3ImageConditioning',
      inputs: { width: 2048, height: 2048, clip: ['2', 0], vae: ['3', 0], prompt: request.prompt },
    },
    '5': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['4', 1],
        steps: 6,
        sampler_name: 'euler',
        scheduler: 'simple',
        cfg: 1,
        denoise: 1,
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0] } },
  });
  refs.forEach(({ filename }, i) => {
    const key = String(i + 100);
    expect(graph['4']?.inputs['images.image_' + (i + 1)]).toEqual([key, 0]);
    expect(graph[key]).toEqual({
      class_type: 'LoadImage',
      inputs: { image: 'seed/job/' + filename },
    });
  });
});
