import { it, expect, vi } from 'vitest';
import { eventually, fakePool, poolFixture as fixture, rentalRecord } from './fake-pool.js';
import { fixture as localFixture } from './local-fixture.js';
import { publicWorker } from '../server/pool/rentals.js';
import { poolError } from '../server/worker/errors.js';
import { WorkerPool } from '../server/pool/pool.js';
import { Diagnostics } from '../server/core/diagnostics.js';
it('keeps Quit now available when instance access preparation fails', () =>
  fixture(async (f) => {
    Object.assign(f.providers.vast, {
      prepareAccess: vi.fn(() => Promise.reject(Error('Access pending'))),
    });
    const worker = (await f.ready())[0]!;
    expect(f.worker.prepare).not.toHaveBeenCalled();
    await f.pool.action(worker.id, 'quit');
    await eventually(() => f.pool.get(worker.id)!.state === 'released');
    expect(f.providers.vast.destroy).toHaveBeenCalledOnce();
  }));
it('retains idle workers and accrues startup and idle spend until provider deletion is confirmed', () =>
  fixture(async (f) => {
    await f.ready('image', 2);
    f.advance(3600000);
    await f.pool.tick();
    expect(f.pool.snapshot().summary).toMatchObject({
      active: 2,
      hourly: 2,
      estimated_spend: 2,
    });
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
    const first = f.pool.all()[0]!;
    await f.pool.action(first.id, 'quit');
    await eventually(() => f.pool.get(first.id)!.state === 'released');
    f.advance(3600000);
    expect(f.pool.snapshot().workers.find((w) => w.id === first.id)).toMatchObject({
      estimated_spend: 1,
    });
    expect(f.pool.snapshot().summary).toMatchObject({
      active: 1,
      hourly: 1,
      estimated_spend: 2,
    });
  }));
it('keeps release charges visible while termination is uncertain and retries only that owned rental', () =>
  fixture(async (f) => {
    await f.ready();
    const w = f.pool.all()[0]!;
    const remove = f.providers.vast.destroy.getMockImplementation()!;
    f.providers.vast.destroy.mockRejectedValueOnce(Error('transport lost'));
    await f.pool.action(w.id, 'quit');
    await eventually(() => Boolean(f.pool.get(w.id)!.issue));
    f.advance(1800000);
    expect(f.pool.snapshot().summary).toMatchObject({
      active: 1,
      hourly: 1,
      estimated_spend: 0.5,
    });
    f.providers.vast.destroy.mockImplementation(remove);
    await f.pool.tick();
    await eventually(() => f.pool.get(w.id)!.state === 'released');
    expect(f.providers.vast.create).toHaveBeenCalledTimes(1);
  }));
it('persists rejected-launch dismissal without altering diagnostics, billing or provider resources', () =>
  fixture(async (f) => {
    f.providers.runpod.create.mockRejectedValue(
      poolError('capacity_unavailable', 'This capacity is no longer available.', true),
    );
    await f.ready('video', 1, 'runpod');
    const id = f.pool.all()[0]!.id;
    expect(f.pool.snapshot().workers[0]).toMatchObject({
      state: 'released',
      create_rejected: true,
      estimated_spend: 0,
      actions: ['dismiss_launch_failure'],
    });
    const diagnostics = new Diagnostics(f.db, f.paths, f.pool.now);
    const restarted = new WorkerPool(f.db, f.loras, f.deps, diagnostics);
    const creates = f.providers.runpod.create.mock.calls.length,
      finds = f.providers.runpod.find.mock.calls.length;
    const first = await restarted.action(id, 'dismiss_launch_failure');
    f.advance(1000);
    const second = await restarted.action(id, 'dismiss_launch_failure');
    const dismissed = first.workers[0]!.launch_failure_dismissed_at;
    expect(dismissed).toBeTruthy();
    expect(second.workers[0]!.launch_failure_dismissed_at).toBe(dismissed);
    expect(second.workers[0]!.issue?.code).toBe('capacity_unavailable');
    expect(second.summary).toMatchObject({ active: 0, hourly: 0, estimated_spend: 0 });
    expect(second.workers[0]!.actions).toEqual([]);
    const restored = new WorkerPool(f.db, f.loras, f.deps, diagnostics);
    expect(restored.snapshot().workers[0]!.launch_failure_dismissed_at).toBe(dismissed);
    expect(diagnostics.history().items[0]).toMatchObject({
      outcome: 'rejected',
      issue: { code: 'capacity_unavailable' },
    });
    const actions = f.db
      .prepare<[string], { count: number }>(
        "SELECT COUNT(*) AS count FROM acquisition_events WHERE worker_id=? AND operation='user_action'",
      )
      .get(id);
    expect(actions?.count).toBe(1);
    expect(f.providers.runpod.create).toHaveBeenCalledTimes(creates);
    expect(f.providers.runpod.find).toHaveBeenCalledTimes(finds);
    expect(f.providers.runpod.destroy).not.toHaveBeenCalled();
  }));
it('refuses failure dismissal for uncertain creation and allocated or normally released rentals', () =>
  fixture(async (f) => {
    f.providers.vast.create.mockRejectedValueOnce(Error('fixture response lost'));
    const [uncertain] = await f.ready();
    await expect(f.pool.action(uncertain!.id, 'dismiss_launch_failure')).rejects.toThrow(
      'confirmed rejected',
    );
    const [allocated] = await f.ready('video', 1, 'runpod');
    await expect(f.pool.action(allocated!.id, 'dismiss_launch_failure')).rejects.toThrow(
      'confirmed rejected',
    );
    await f.pool.action(allocated!.id, 'quit');
    await eventually(() => f.pool.get(allocated!.id)!.state === 'released');
    await expect(f.pool.action(allocated!.id, 'dismiss_launch_failure')).rejects.toThrow(
      'confirmed rejected',
    );
    expect(f.pool.snapshot().summary.hourly).toBe(1);
  }));
it('Finish jobs drains already-approved work while excluding requests created after the cutoff', () =>
  fixture(async (f) => {
    await f.ready();
    const w = f.pool.all()[0]!;
    let pending = true;
    f.pool.bindJobs({ pending: () => pending, cancel: () => {} });
    await f.pool.action(w.id, 'finish');
    await f.pool.tick();
    expect(f.pool.get(w.id)!.state).toBe('finishing');
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
    const cutoff = f.pool.get(w.id)!.finish_before!;
    f.db
      .prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)')
      .run('existing-job', 'text-to-image', 'queued', '{}', cutoff, cutoff, 'fixture', 0);
    expect(
      f.pool.claim('new-job', 'image', [], new Date(Date.parse(cutoff) + 1).toISOString()),
    ).toBeNull();
    expect(
      f.pool.claim('existing-job', 'image', [], new Date(Date.parse(cutoff) - 1).toISOString())?.id,
    ).toBe(w.id);
    pending = false;
    await f.pool.tick();
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
    f.db
      .prepare(
        "UPDATE job_attempts SET ended_at='now',state='succeeded' WHERE job_id='existing-job'",
      )
      .run();
    await f.pool.tick();
    await eventually(() => f.pool.get(w.id)!.state === 'released');
  }));
it('Quit now during an unresolved create terminates the rental as soon as it appears', () =>
  fixture(async (f) => {
    let resolve!: () => void;
    const gate = new Promise<void>((done) => (resolve = done)),
      create = f.providers.vast.create.getMockImplementation()!;
    f.providers.vast.create.mockImplementation(async (...args) => {
      await gate;
      return create(...args);
    });
    await f.pool.offers('image');
    await f.pool.launch(
      { selections: [{ offer_id: 'vast-image', quantity: 1 }], max_hourly: 1 },
      'quit-unresolved-fixture',
    );
    await eventually(() => f.providers.vast.create.mock.calls.length === 1);
    const id = f.pool.all()[0]!.id;
    await f.pool.action(id, 'quit');
    await eventually(() => Boolean(f.pool.get(id)!.issue));
    expect(f.pool.get(id)!.state).toBe('releasing');
    resolve();
    await f.pool.tick();
    await eventually(() => f.pool.get(id)!.state === 'released');
    expect(f.providers.vast.create).toHaveBeenCalledTimes(1);
    expect(f.providers.vast.destroy).toHaveBeenCalledTimes(1);
    expect(f.resources.size).toBe(0);
  }));
it('preserves allocation spend and unresolved release charges across coordinator restarts', () =>
  fixture(async (f) => {
    await f.ready();
    const id = f.pool.all()[0]!.id;
    f.advance(3600000);
    f.providers.vast.destroy.mockRejectedValue(Error('delete response lost'));
    await f.pool.action(id, 'quit');
    await eventually(() => Boolean(f.pool.get(id)!.issue));
    f.advance(1800000);
    const restarted = new WorkerPool(f.db, f.loras, f.deps);
    try {
      expect(restarted.snapshot().workers[0]).toMatchObject({
        state: 'releasing',
        estimated_spend: 1.5,
        hourly: 1,
      });
      await restarted.tick();
      expect(f.providers.vast.create).toHaveBeenCalledTimes(1);
      expect(restarted.snapshot().summary.estimated_spend).toBe(1.5);
    } finally {
      await restarted.close();
    }
  }));
it('disconnects a worker when the provider confirms it was removed externally', () =>
  fixture(async (f) => {
    await f.ready();
    const worker = f.pool.all()[0]!;
    f.resources.clear();
    f.advance(15_000);
    await f.pool.tick();
    expect(f.pool.get(worker.id)!.state).toBe('released');
    expect(f.worker.disconnect).toHaveBeenCalledWith(expect.objectContaining({ id: worker.id }));
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
  }));
it('uses one cutoff for a pool-wide finish request', () =>
  fixture(async (f) => {
    await f.ready('image', 3);
    f.pool.bindJobs({ pending: () => true, cancel: () => {} });
    await f.pool.actionAll('finish');
    const workers = f.pool.all();
    expect(new Set(workers.map((w) => w.finish_before)).size).toBe(1);
    expect(workers.every((w) => w.quit_mode === 'finish')).toBe(true);
  }));
it('disconnects local work without waiting for an unresponsive delete request', () =>
  fixture(async (f) => {
    await f.ready();
    const worker = f.pool.all()[0]!;
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => (resume = resolve));
    const destroy = f.providers.vast.destroy.getMockImplementation()!;
    f.providers.vast.destroy.mockImplementation(async (w) => {
      await wait;
      await destroy(w);
    });
    try {
      await f.pool.action(worker.id, 'quit');
      await eventually(() => f.providers.vast.destroy.mock.calls.length === 1);
      expect(f.worker.disconnect).toHaveBeenCalledWith(expect.objectContaining({ id: worker.id }));
      expect(f.pool.get(worker.id)!.state).toBe('releasing');
    } finally {
      resume();
      await eventually(() => f.pool.get(worker.id)!.state === 'released');
    }
  }));
it('does not resurrect a released worker when preparation retry returns late', () =>
  fixture(async (f) => {
    const prepare = f.worker.prepare.getMockImplementation()!;
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => (resume = resolve));
    let retryStarted = false;
    f.worker.prepare.mockImplementation(async (w, options) => {
      if (options?.retry) {
        retryStarted = true;
        await wait;
      }
      return { ...(await prepare(w)), ready: false };
    });
    await f.ready();
    const id = f.pool.all()[0]!.id;
    const retry = f.pool.action(id, 'retry_preparation');
    try {
      await eventually(() => retryStarted);
      await f.pool.action(id, 'quit');
      await eventually(() => f.pool.get(id)!.state === 'released');
      resume();
      await retry;
      expect(f.pool.get(id)!.state).toBe('released');
      expect(f.providers.vast.create).toHaveBeenCalledTimes(1);
    } finally {
      resume();
      await retry;
    }
  }));
it('shows a rental with an unreadable date without changing its record or exposing other fields', () =>
  fixture(async (f) => {
    // Saved records can hold fields the public view does not name.
    const issue = { code: 'fixture', message: 'Synthetic issue.', retryable: true, detail: 'kept' };
    const odd = rentalRecord({
      id: 'odd',
      state: 'released',
      create_sent: true,
      released_at: 'not a date',
      current_job_id: 'job',
      current_phase: { phase: 'generating', percent: 5 },
      issue,
    });
    f.db
      .prepare('INSERT INTO pool_workers(id,snapshot_json) VALUES (?,?)')
      .run(odd.id, JSON.stringify(odd));
    await f.pool.tick();
    const shown: unknown = JSON.parse(JSON.stringify(f.pool.snapshot()));
    expect(shown).toMatchObject({
      workers: [{ id: 'odd', estimated_spend: null, elapsed_seconds: null }],
    });
    const before = structuredClone(odd),
      view = publicWorker(odd, '2026-01-01T01:00:00.000Z', false);
    expect(odd).toEqual(before);
    expect(view).not.toHaveProperty('current_phase');
    expect(view).not.toHaveProperty('offer');
  }));
it('starts no worker checks while This PC shuts down', () =>
  localFixture(async ({ local, db, paths }) => {
    const cloud = fakePool(db, paths);
    cloud.pool.local = local;
    await cloud.ready();
    cloud.providers.vast.find.mockClear();
    let finishLocal = () => {};
    vi.spyOn(local, 'close').mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishLocal = resolve;
      }),
    );
    const closed = cloud.pool.close();
    cloud.advance(60_000);
    await cloud.pool.tick();
    expect(cloud.providers.vast.find).not.toHaveBeenCalled();
    finishLocal();
    await closed;
  }));
