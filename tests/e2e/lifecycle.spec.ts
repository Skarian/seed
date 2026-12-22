import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { JobRecord, JobsPage, Submission } from '../../shared/contracts/jobs.js';
import type { LibraryPage } from '../../shared/contracts/library.js';
import type { LoraEntry } from '../../shared/contracts/loras.js';
import type { LocalPoolStatus } from '../../shared/contracts/pool.js';
import { workflowIds } from '../../shared/studio.js';
import type { Backend } from './support/backend.js';
import { test, expect } from './support/seed.js';
import { clickInSidebar } from './support/ui.js';

const jobs = '/api/v1/jobs';
const pc = '/api/v1/pool/local';
const image = {
  workflow: 'text-to-image',
  prompt: 'Fixture lake',
  mode: 'sfw',
  seed: '42',
  output: { aspect: '16:9', size: 'image-768' },
};
const video = {
  ...image,
  workflow: 'text-to-video',
  audio: { output: 'generated' },
  steps: 20,
  detail: 'standard',
  output: { aspect: '16:9', size: '768p', duration_seconds: 5 },
};

async function submit(seed: Backend, body: object = image, key?: string) {
  const {
    jobs: [job],
  } = await seed.api<Submission>('POST', jobs, body, key);
  if (!job) throw Error('No job returned');
  return job.id;
}
const jobAt = (seed: Backend, id: string) =>
  expect.poll(() => seed.api<JobRecord>('GET', jobs + '/' + id), { intervals: [100, 250, 500] });
const local = (seed: Backend, action: string) => seed.api('POST', pc + '/actions', { action });

for (const target of ['local', 'cloud'] as const)
  test.describe(target + ' lifecycle @desktop', () => {
    const isLocal = target === 'local';
    test.beforeEach(async ({ seed }) => {
      if (isLocal) {
        seed.local.status.installed = true;
        await local(seed, 'enable');
      } else await seed.rent('image');
    });

    test('all workflows publish to Library and Activity', async ({ seed, page }) => {
      test.setTimeout(60000);
      if (!isLocal) await seed.rent('video');
      const [asset_id] = await seed.saveImages(1);
      const input = { id: 'photo', asset_id, kind: 'image' };
      for (const request of [
        image,
        {
          ...image,
          workflow: 'image-to-image',
          output: { aspect: 'source', size: 'edit-4mp' },
          references: [{ ...input, role: 'source' }],
        },
        video,
        { ...video, workflow: 'reference-to-video', references: [{ ...input, role: 'reference' }] },
      ]) {
        const id = await submit(seed, { ...request, prompt: request.workflow });
        await jobAt(seed, id).toMatchObject({ state: 'completed', outputs: [expect.any(String)] });
        const {
          outputs: [output],
        } = await seed.api<JobRecord>('GET', jobs + '/' + id);
        expect(await seed.api('GET', '/api/v1/assets')).toMatchObject({
          items: expect.arrayContaining([
            expect.objectContaining({
              id: output,
              executor: target,
              kind: request.workflow.endsWith('video') ? 'video' : 'image',
            }),
          ]),
        });
      }
      await clickInSidebar(page, /^Activity/);
      const activity = page.getByRole('dialog', { name: 'Activity' });
      for (const workflow of workflowIds)
        await expect(activity.getByRole('article').filter({ hasText: workflow })).toContainText(
          '1 saved',
        );
    });

    test('key replay and batch order in a queue', async ({ seed }) => {
      test.setTimeout(45000);
      seed.gpu.scenario.generation = 'hold';
      const key = randomUUID();
      const first = await submit(seed, image, key);
      const { jobs: batch } = await seed.api<Submission>('POST', jobs, { ...image, count: 3 });
      expect(batch).toMatchObject(
        ['42', '43', '44'].map((value, submission_index) => ({ seed: value, submission_index })),
      );
      const ids = [first, ...batch.map((job) => job.id), await submit(seed)];
      expect(await submit(seed, image, key)).toBe(first);
      for (const [index, id] of ids.entries()) {
        await expect.poll(() => seed.gpu.submissions).toHaveLength(index + 1);
        await jobAt(seed, id).toMatchObject({ state: 'running' });
        seed.gpu.finishRunning();
        await jobAt(seed, id).toMatchObject({ state: 'completed', outputs: [expect.any(String)] });
      }
      expect(await submit(seed, image, key)).toBe(first);
      expect(seed.gpu.submissions).toHaveLength(ids.length);
      const { items } = await seed.api<JobsPage>('GET', jobs);
      expect(items).toHaveLength(ids.length);
      const outputs = items.flatMap((job) => job.outputs);
      expect(new Set(outputs).size).toBe(ids.length);
      const library = await seed.api<LibraryPage>('GET', '/api/v1/assets');
      expect(library.items.map((asset) => asset.id).sort()).toEqual(outputs.sort());
    });

    for (const restart of [true, false])
      test(
        restart
          ? 'restart saves the running output once and drains the queue'
          : 'engine failure leaves the worker available for the next job',
        async ({ seed }) => {
          seed.gpu.scenario.generation = 'hold';
          const first = await submit(seed);
          const next = await submit(seed);
          await expect.poll(() => seed.gpu.submissions).toHaveLength(1);
          await jobAt(seed, first).toMatchObject({ state: 'running' });
          await jobAt(seed, next).toMatchObject({ state: 'queued' });
          if (restart) await seed.restart();
          seed.gpu.finishRunning(restart ? 'ok' : 'failure');
          // A pooled HTTP connection can reset on the first read after restart.
          await expect(async () => {
            const job = await seed.api<JobRecord>('GET', jobs + '/' + first);
            expect(job).toMatchObject(
              restart
                ? { state: 'completed', outputs: [expect.any(String)] }
                : { state: 'failed', outputs: [] },
            );
            expect(await seed.api('GET', '/api/v1/assets')).toMatchObject({
              items: job.outputs.map((id) => ({ id })),
            });
          }).toPass({ timeout: 10000, intervals: [100, 250] });
          seed.gpu.scenario.generation = 'ok';
          await jobAt(seed, next).toMatchObject({
            state: 'completed',
            outputs: [expect.any(String)],
          });
          expect(seed.gpu.submissions).toHaveLength(2);
        },
      );

    test('queued and running cancellation free the worker for another job', async ({ seed }) => {
      seed.gpu.scenario.generation = 'hold';
      const id = await submit(seed);
      const queued = await submit(seed);
      await jobAt(seed, id).toMatchObject({ state: 'running' });
      await expect.poll(() => seed.gpu.submissions).toHaveLength(1);
      await jobAt(seed, queued).toMatchObject({ state: 'queued' });
      await seed.api('POST', jobs + '/' + queued + '/cancel');
      await jobAt(seed, queued).toMatchObject({ state: 'cancelled', outputs: [] });
      await seed.api('POST', jobs + '/' + id + '/cancel');
      await jobAt(seed, id).toMatchObject({ state: 'cancelled', outputs: [] });
      await expect.poll(() => seed.gpu.calls).toContain('cancel');
      seed.gpu.scenario.generation = 'ok';
      await jobAt(seed, await submit(seed)).toMatchObject({ state: 'completed' });
      expect(seed.gpu.submissions).toHaveLength(2);
      expect(await seed.api('GET', '/api/v1/assets')).toMatchObject({ items: [{ kind: 'image' }] });
    });

    test('progress reaches finishing but cancel discards a late output', async ({ seed }) => {
      seed.gpu.scenario.generation = 'hold';
      const id = await submit(seed);
      for (const progress of [
        { phase: 'loading' },
        { phase: 'generating', percent: 37 },
        { phase: 'finishing' },
      ] as const) {
        seed.gpu.scenario.phase = progress;
        await jobAt(seed, id).toMatchObject({ progress });
      }
      seed.gpu.scenario.finishOnCancel = true;
      await seed.api('POST', jobs + '/' + id + '/cancel');
      await expect.poll(() => seed.gpu.calls).toContain('cancel');
      seed.gpu.scenario.generation = 'ok';
      await jobAt(seed, await submit(seed)).toMatchObject({ state: 'completed' });
      await jobAt(seed, id).toMatchObject({ state: 'cancelled', outputs: [] });
      expect(await seed.api('GET', '/api/v1/assets')).toMatchObject({ items: [{ kind: 'image' }] });
    });

    for (const finish of [true, false])
      test(
        finish ? 'finish saves current work before stopping' : 'quit now cancels work',
        async ({ seed }) => {
          seed.gpu.scenario.generation = 'hold';
          const id = await submit(seed);
          await expect.poll(() => seed.gpu.submissions).toHaveLength(1);
          await jobAt(seed, id).toMatchObject({ state: 'running' });
          const next = await submit(seed);
          if (isLocal) await local(seed, finish ? 'pause' : 'cancel');
          else
            await seed.api('POST', '/api/v1/pool/actions', { action: finish ? 'finish' : 'quit' });
          seed.gpu.scenario.generation = 'ok';
          await jobAt(seed, id).toMatchObject(
            finish
              ? { state: 'completed', outputs: [expect.any(String)] }
              : { state: 'cancelled', outputs: [] },
          );
          if (isLocal) {
            await expect
              .poll(() => seed.api('GET', pc))
              .toMatchObject({ worker: { paused: true, state: 'disabled' } });
            await jobAt(seed, next).toMatchObject({ state: 'queued' });
            await local(seed, 'enable');
            await jobAt(seed, next).toMatchObject({ state: 'completed' });
          } else {
            await jobAt(seed, next).toMatchObject({ state: finish ? 'completed' : 'cancelled' });
            await expect.poll(() => seed.gpu.calls).toContain('destroy:runpod');
          }
        },
      );

    test('Library and Activity keep modes separate', async ({ seed }) => {
      for (const mode of ['sfw', 'nsfw']) {
        const id = await submit(seed, { ...image, mode });
        await expect
          .poll(() => seed.api('GET', jobs + '/' + id + '?mode=' + mode))
          .toMatchObject({ state: 'completed' });
      }
      for (const mode of ['sfw', 'nsfw']) {
        const { items } = await seed.api<JobsPage>('GET', jobs + '?mode=' + mode);
        expect(items).toMatchObject([{ request: { mode }, outputs: [expect.any(String)] }]);
        const other = mode === 'sfw' ? 'nsfw' : 'sfw';
        expect((await fetch(seed.url + jobs + '/' + items[0]?.id + '?mode=' + other)).status).toBe(
          404,
        );
        expect(await seed.api('GET', '/api/v1/assets?mode=' + mode)).toMatchObject({
          items: [{ id: items[0]?.outputs[0] }],
        });
      }
    });

    test('selected LoRA requires preparation on a compatible worker', async ({ seed }) => {
      if (!isLocal)
        await expect
          .poll(() => seed.api('GET', '/api/v1/pool'))
          .toMatchObject({ workers: [{ state: 'ready' }] });
      await seed.importLora();
      const {
        items: [lora],
      } = await seed.api<{ items: LoraEntry[] }>('GET', '/api/v1/loras');
      if (!lora) throw Error('Missing fixture LoRA');
      const selection = { id: lora.id, revision: lora.revision, scale: 1.2 };
      const id = await submit(seed, { ...image, loras: [selection] });
      if (isLocal) {
        await jobAt(seed, id).toMatchObject({
          progress: { phase: 'starting', preparing_loras: true },
        });
      } else {
        await jobAt(seed, await submit(seed)).toMatchObject({ state: 'completed' });
        await jobAt(seed, id).toMatchObject({ state: 'queued' });
        await seed.rent('image', 'vast');
      }
      await jobAt(seed, id).toMatchObject({ state: 'completed' });
      if (isLocal)
        expect(seed.gpu.runtime.prepareAdapters.mock.calls[0]?.[0]).toMatchObject([
          { id: lora.id, revision: lora.revision },
        ]);
      expect(seed.gpu.submissions.at(-1)?.loras).toMatchObject([
        { strength_model: selection.scale, sha256: lora.source?.sha256 },
      ]);
    });
  });

test('This PC sleeps at its idle deadline and wakes for new work @desktop', async ({ seed }) => {
  const clock = vi.spyOn(Date, 'now');
  try {
    // Start the server with the controllable clock, leaving real scheduler timers running.
    await seed.restart();
    seed.local.status.installed = true;
    await local(seed, 'enable');
    await jobAt(seed, await submit(seed)).toMatchObject({ state: 'completed' });
    await expect
      .poll(() => seed.api('GET', pc))
      .toMatchObject({ worker: { state: 'ready', idle_deadline: expect.any(String) } });
    const { worker } = await seed.api<LocalPoolStatus>('GET', pc);
    if (!worker?.idle_deadline) throw Error('Missing idle deadline');
    expect(Date.parse(worker.idle_deadline)).toBeGreaterThan(Date.now());
    clock.mockReturnValue(Date.parse(worker.idle_deadline) + 1);
    await expect.poll(() => seed.api('GET', pc)).toMatchObject({ worker: { state: 'sleeping' } });
  } finally {
    clock.mockRestore();
  }
  await jobAt(seed, await submit(seed)).toMatchObject({ state: 'completed' });
});
