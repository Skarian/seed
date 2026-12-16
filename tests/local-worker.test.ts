import { it, expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { LocalWorker } from '../server/local/worker.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import { Diagnostics } from '../server/core/diagnostics.js';
import { openDatabase } from '../server/core/db.js';
import {
  capabilities,
  catalog,
  deferred,
  fixture,
  loraEntry,
  workerStatus,
} from './local-fixture.js';
it('does not install, start, or reserve a device before explicit enablement', () =>
  fixture(async ({ local, runtime, request, job }) => {
    expect(local.get()).toBeNull();
    expect(local.claim(job(), request)).toBeNull();
    await local.tick();
    expect(runtime.start).not.toHaveBeenCalled();
    expect(runtime.installation).not.toHaveBeenCalled();
  }));
it('treats a job from a previous coordinator as interrupted without starting generation', () =>
  fixture(async ({ engine, local, db, paths, runtime, request, job, rewrite }) => {
    await local.enable(true);
    const id = job();
    local.claim(id, request);
    const legacy = {
      ...local.get(),
      ownership: { incarnation: 'old' },
      stop: { stop_id: 'old' },
      issue: { code: 'local_ownership_unknown', message: 'old', retryable: true },
    };
    rewrite(legacy);
    const restored = new LocalWorker(db, paths, { runtime: engine });
    expect(restored.get()).toMatchObject({
      current_job_id: id,
      interrupted: true,
      state: 'recovering',
    });
    expect(restored.get()?.issue).toBeUndefined();
    await restored.tick();
    expect(runtime.start).toHaveBeenLastCalledWith(true);
    // A damaged record must not stop startup or the pool; it reads as no device.
    rewrite({ id: legacy.id, state: 'lost' });
    expect(new LocalWorker(db, paths, { runtime: engine }).get()).toBeNull();
  }));
it('reports a damaged record once and refuses to enable over the job it may hold', () =>
  fixture(async ({ engine, local, db, paths, request, job, rewrite }) => {
    await local.enable(true);
    local.claim(job(), request);
    const damaged = { ...local.get(), state: 'lost' };
    rewrite(damaged);
    const diagnostics = new Diagnostics(db, paths);
    const event = vi.spyOn(diagnostics, 'event');
    const restored = new LocalWorker(db, paths, { runtime: engine, diagnostics });
    expect(restored.get()).toBeNull();
    await expect(restored.enable(true)).rejects.toThrow('damaged');
    expect(event).toHaveBeenCalledOnce();
    expect(event.mock.lastCall?.[0]).toMatchObject({ operation: 'local.damaged', level: 'error' });
    const saved = db.prepare<[], string>('SELECT snapshot_json FROM pool_workers').pluck().get();
    expect(saved).toBe(JSON.stringify(damaged));
  }));
it.each(['status', 'download'])('ignores a %s reply that settles after close', (stage) =>
  fixture(async ({ engine, paths, runtime, status, request, job }) => {
    const db = openDatabase(paths.data);
    const local = new LocalWorker(db, paths, { runtime: engine });
    const late = deferred<void>(),
      rejected = vi.fn();
    process.on('unhandledRejection', rejected);
    try {
      await local.enable(true);
      const loras = stage === 'download' ? catalog(paths, ['a']) : undefined;
      local.claim(job(), { ...request, loras });
      const reply = stage === 'status' ? status : runtime.prepareAdapters;
      if (stage === 'status') status.mockReturnValueOnce(late.promise.then(() => workerStatus()));
      else runtime.prepareAdapters.mockReturnValueOnce(late.promise.then(() => []));
      local.start();
      await vi.waitFor(() => expect(reply).toHaveBeenCalled());
      await local.close();
      db.close();
      late.resolve();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejected).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', rejected);
    }
  }),
);
it('keeps a stopping engine reserved until its exit is confirmed', () =>
  fixture(async ({ local, runtime, request, job }) => {
    await local.enable(true);
    const first = job();
    local.claim(first, request);
    await local.tick();
    local.complete(first);
    runtime.stop.mockResolvedValueOnce({ outcome: 'stop_pending' });
    await expect(local.sleep()).rejects.toThrow('stopping');
    expect(local.get()?.issue?.code).toBe('local_stop_pending');
    expect(local.claim(job(), request)).toBeNull();
    await expect(local.enable(true)).rejects.toThrow('shutdown');
    await local.tick();
    expect(local.get()?.issue?.code).toBe('local_stop_pending');
    await runtime.stop();
    await local.tick();
    expect(local.get()?.issue).toBeUndefined();
    expect(local.get()?.state).toBe('sleeping');
  }));
it('unloads through the normal stop only while no job runs', () =>
  fixture(async ({ local, runtime, request, job }) => {
    await local.enable(true);
    const id = job();
    local.claim(id, request);
    await local.tick();
    await expect(local.unload()).rejects.toThrow('reserved');
    expect(runtime.stop).not.toHaveBeenCalled();
    local.complete(id);
    expect(local.get()?.state).toBe('ready');
    await local.unload();
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(local.get()).toMatchObject({ state: 'sleeping', ready: false });
    expect(local.get()?.idle_deadline).toBeUndefined();
  }));
it('keeps Windows awake only while a job is assigned', () =>
  fixture(async ({ local, runtime, request, job }) => {
    await local.enable(true);
    await local.tick();
    expect(runtime.keepAwake).toHaveBeenLastCalledWith(false);
    const id = job();
    local.claim(id, request);
    await local.tick();
    expect(runtime.keepAwake).toHaveBeenLastCalledWith(true);
    local.complete(id);
    await local.tick();
    expect(runtime.keepAwake).toHaveBeenLastCalledWith(false);
  }));
it('runs video LoRAs for their own route and never for image editing', () =>
  fixture(async ({ local, paths, request, job }) => {
    await local.enable(true);
    const fl = loraEntry('fl', 'fl', 'a'),
      ref = loraEntry('ref', 'ref', 'b'),
      edit = loraEntry('edit', 'edit', 'c');
    writeFileSync(path.join(paths.config, 'loras.json'), JSON.stringify([fl, ref, edit]));
    const select = (entry: { id: string; revision: string }) => [
      { id: entry.id, revision: entry.revision, scale: 0.8 },
    ];
    const video: GenerationRequest = {
      ...request,
      workflow: 'text-to-video',
      output: { size: '768p', aspect: '16:9', duration_seconds: 5 },
    };
    const reference: GenerationRequest = {
      ...video,
      workflow: 'reference-to-video',
      references: [{ id: 'r', asset_id: 'asset', kind: 'image', role: 'reference' }],
    };
    expect(local.supports({ ...video, loras: select(fl) })).toBe(true);
    expect(local.supports({ ...reference, loras: select(ref) })).toBe(true);
    expect(local.supports({ ...video, loras: select(ref) })).toBe(false);
    expect(local.supports({ ...reference, loras: select(fl) })).toBe(false);
    const editing: GenerationRequest = {
      ...request,
      workflow: 'image-to-image',
      output: { size: 'edit-4mp', aspect: 'source' },
    };
    expect(local.supports({ ...editing, loras: select(fl) })).toBe(false);
    expect(local.supports({ ...editing, loras: select(edit) })).toBe(true);
    const claimed = local.claim(job(), { ...video, loras: select(fl) });
    expect(claimed?.state).toBe('preparing');
    expect(claimed?.worker_class).toBe('video');
    expect(claimed?.adapter_sources?.map((item) => item.route)).toEqual(['fl']);
  }));
it('never force-stops: cancellation keeps the job until the engine confirms its exit', () =>
  fixture(async (f) => {
    await f.local.enable(true);
    const id = f.job();
    f.local.claim(id, f.request);
    await f.local.tick();
    f.runtime.stop.mockResolvedValueOnce({ outcome: 'stop_pending' });
    const cancel = vi.fn(() => f.local.complete(id));
    await expect(f.local.cancelNow(cancel)).rejects.toThrow('stopping');
    expect(f.local.get()).toMatchObject({
      current_job_id: id,
      state: 'needs_attention',
      issue: { code: 'local_stop_pending' },
    });
    expect(cancel).not.toHaveBeenCalled();
    await f.local.cancelNow(cancel);
    expect(cancel).toHaveBeenCalledOnce();
    expect(f.local.get()).toMatchObject({ paused: true, state: 'disabled' });
    expect(f.local.get()?.current_job_id).toBeUndefined();
  }));
it('reserves the physical device before startup and holds it through saving', () =>
  fixture(async ({ local, runtime, request, job, advance, db }) => {
    await local.enable(true);
    const first = job(),
      second = job();
    const reserved = local.claim(first, request);
    expect(reserved?.state).toBe('starting');
    expect(runtime.start).not.toHaveBeenCalled();
    expect(local.claim(second, request)).toBeNull();
    await local.tick();
    local.saving(first);
    advance(300000);
    await local.tick();
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) n FROM job_attempts WHERE state='active'").get()).toEqual({
      n: 1,
    });
    local.complete(first);
    advance(20 * 60_000 - 1);
    await local.tick();
    expect(runtime.stop).not.toHaveBeenCalled();
    advance(1);
    await local.tick();
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(local.get()?.state).toBe('sleeping');
    expect(local.claim(second, request)?.id).toBe(reserved?.id);
  }));
it.each(['status', 'capabilities'])(
  'ignores a late %s response after the output releases its reservation',
  (stage) =>
    fixture(async ({ local, status, json, request, job }) => {
      await local.enable(true);
      const first = job(),
        second = job();
      local.claim(first, request);
      await local.tick();
      const late = deferred<void>();
      const busy = workerStatus({
        state: 'busy',
        active_prompt_id: 'old-attempt',
        execution_activity: { phase: 'editing', percent: 99 },
      });
      if (stage === 'status') status.mockImplementationOnce(() => late.promise.then(() => busy));
      else json.mockImplementationOnce(() => late.promise.then(() => capabilities));
      const polling = local.tick();
      await vi.waitFor(() => expect(stage === 'status' ? status : json).toHaveBeenCalledTimes(2));
      local.saving(first);
      local.complete(first);
      const deadline = local.get()?.idle_deadline;
      late.resolve();
      await polling;
      expect(local.get()).toMatchObject({ state: 'ready', ready: true, idle_deadline: deadline });
      expect(local.get()?.current_job_id).toBeUndefined();
      expect(local.get()?.current_activity).toBeUndefined();
      expect(local.claim(second, request)?.current_job_id).toBe(second);
    }),
);
it('ignores a late status error after the output has already completed', () =>
  fixture(async ({ local, status, request, job }) => {
    await local.enable(true);
    const first = job();
    local.claim(first, request);
    await local.tick();
    const late = deferred<null>();
    status.mockReturnValueOnce(late.promise);
    const polling = local.tick();
    local.complete(first);
    late.reject(Error('old request failed'));
    await polling;
    expect(local.get()).toMatchObject({ state: 'ready', ready: true });
    expect(local.get()?.issue).toBeUndefined();
  }));
it('serves image and video from one engine without a restart', () =>
  fixture(async ({ local, runtime, request, job }) => {
    await local.enable(true);
    const first = job(),
      second = job();
    local.claim(first, request);
    await local.tick();
    const video: GenerationRequest = {
      ...request,
      workflow: 'text-to-video',
      output: { size: '480p', aspect: '16:9', duration_seconds: 5 },
    };
    expect(local.claim(second, video)).toBeNull();
    local.complete(first);
    expect(local.claim(second, video)?.state).toBe('generating');
    await local.tick();
    expect(runtime.start).toHaveBeenCalledOnce();
    expect(runtime.stop).not.toHaveBeenCalled();
  }));
it('pauses after the current output', () =>
  fixture(async ({ local, runtime, request, job }) => {
    await local.enable(true);
    const first = job();
    local.claim(first, request);
    await local.tick();
    await local.pause();
    expect(runtime.stop).not.toHaveBeenCalled();
    local.complete(first);
    await local.tick();
    expect(local.get()?.state).toBe('disabled');
    expect(local.claim(job(), request)).toBeNull();
  }));
it('keeps the assignment during brief gateway loss and requires recovery after prolonged loss', () =>
  fixture(async ({ local, runtime, status, request, job, advance }) => {
    await local.enable(true);
    const id = job();
    local.claim(id, request);
    await local.tick();
    status.mockResolvedValue(null);
    await local.tick();
    advance(29000);
    await local.tick();
    expect(local.get()?.issue).toBeUndefined();
    expect(local.get()?.current_job_id).toBe(id);
    advance(1000);
    await local.tick();
    expect(local.get()?.state).toBe('needs_attention');
    expect(local.get()?.current_job_id).toBe(id);
    expect(runtime.stop).not.toHaveBeenCalled();
  }));
it('times only continuous preparation, so a ready engine survives a brief preparing status', () =>
  fixture(async ({ local, runtime, status, request, job, advance }) => {
    await local.enable(true);
    const id = job();
    local.claim(id, request);
    await local.tick();
    advance(1200000);
    await local.tick();
    status.mockResolvedValue(workerStatus({ state: 'preparing', engine_session_id: null }));
    await local.tick();
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(local.get()?.current_job_id).toBe(id);
    advance(179000);
    await local.tick();
    expect(runtime.stop).not.toHaveBeenCalled();
    advance(2000);
    await local.tick();
    expect(runtime.stop).toHaveBeenCalledOnce();
  }));
it('stops an engine that never becomes ready while preserving its assignment for recovery', () =>
  fixture(async ({ local, runtime, status, request, job, advance }) => {
    status.mockResolvedValue(workerStatus({ state: 'preparing', engine_session_id: null }));
    await local.enable(true);
    const id = job();
    local.claim(id, request);
    await local.tick();
    advance(180001);
    await local.tick();
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(local.get()).toMatchObject({
      state: 'needs_attention',
      current_job_id: id,
      ready: false,
    });
  }));

it('shows the engine phase of its own attempt only', () =>
  fixture(async ({ local, status, request, job }) => {
    await local.enable(true);
    const id = job();
    local.claim(id, request);
    const attempt = local.get()?.attempt_id;
    status.mockResolvedValue(
      workerStatus({
        state: 'busy',
        active_prompt_id: attempt,
        execution_activity: { phase: 'generating', percent: 42 },
      }),
    );
    await local.tick();
    expect(local.get()).toMatchObject({
      current_phase: { phase: 'generating', percent: 42 },
      current_activity: 'Generating · 42%',
    });
    status.mockResolvedValue(
      workerStatus({
        state: 'busy',
        active_prompt_id: attempt,
        execution_activity: { phase: 'finishing' },
      }),
    );
    await local.tick();
    expect(local.get()).toMatchObject({
      current_phase: { phase: 'finishing' },
      current_activity: 'Finishing',
    });
    status.mockResolvedValue(
      workerStatus({
        state: 'busy',
        active_prompt_id: 'another-attempt',
        execution_activity: { phase: 'generating', percent: 99 },
      }),
    );
    await local.tick();
    expect(local.get()?.current_phase).toBeUndefined();
    expect(local.get()?.current_activity).toBeUndefined();
  }));
