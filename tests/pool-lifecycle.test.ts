import { it, expect, vi } from 'vitest';
import { eventually, poolFixture as fixture, rentalRecord } from './fake-pool.js';
import { poolError, WorkerStarting } from '../server/worker/errors.js';
import { WorkerPool } from '../server/pool/pool.js';
it('includes the role-specific base model download size in offers', () =>
  fixture(async (f) => {
    f.deps.releases!.image!.manifest = [
      { path: 'model', url: 'https://example.test/model', sha256: 'a'.repeat(64), size: 123456 },
    ];
    expect(
      (await f.pool.offers('image')).items.every((o) => o.model_download_bytes === 123456),
    ).toBe(true);
  }));
it('keeps a bounded initial SSH wait in startup, then records a real connection failure', () =>
  fixture(async (f) => {
    f.worker.prepare.mockRejectedValueOnce(new WorkerStarting('SSH tunnel is connecting.'));
    const worker = (await f.ready())[0]!;
    expect(f.pool.get(worker.id)!.state).toBe('starting');
    expect(f.pool.get(worker.id)!.issue).toBeUndefined();
    f.worker.prepare.mockRejectedValueOnce(Error('SSH tunnel did not become reachable.'));
    await f.pool.tick();
    expect(f.pool.get(worker.id)!.state).toBe('needs_attention');
    await f.pool.tick();
    expect(f.pool.get(worker.id)!.state).toBe('ready');
  }));
it('reconnect replaces the owned transport without retiring or renting a worker', () =>
  fixture(async (f) => {
    await f.ready();
    const first = f.pool.all()[0]!;
    await f.pool.action(first.id, 'reconnect');
    expect(f.worker.reconnect).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }));
    expect(f.worker.disconnect).not.toHaveBeenCalled();
    expect(f.providers.vast.create).toHaveBeenCalledOnce();
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
    expect(f.pool.get(first.id)!.resource!.id).toBe(first.resource!.id);
  }));
it('persists instance access preparation and does not prepare it again after restart', () =>
  fixture(async (f) => {
    const prepareAccess = vi.fn(async () => {});
    Object.assign(f.providers.vast, { prepareAccess });
    const worker = (await f.ready())[0]!;
    expect(prepareAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: worker.id }),
      'fixture-public',
    );
    expect(f.pool.get(worker.id)!.access_prepared).toBe(true);
    const restarted = new WorkerPool(f.db, f.loras, f.deps);
    try {
      await restarted.tick();
      expect(prepareAccess).toHaveBeenCalledOnce();
    } finally {
      await restarted.close();
    }
  }));
it('defers instance SSH registration until container startup exposes SSH', () =>
  fixture(async (f) => {
    const access = vi.fn(async () => {});
    Object.assign(f.providers.vast, { prepareAccess: access });
    f.providers.vast.find.mockImplementation((rental) => {
      const r = f.resources.get(rental.id);
      return Promise.resolve(r ? { ...r, ssh: undefined } : null);
    });
    const w = (await f.ready())[0]!;
    expect(access).not.toHaveBeenCalled();
    expect(f.worker.prepare).not.toHaveBeenCalled();
    f.providers.vast.find.mockImplementation((rental) =>
      Promise.resolve(f.resources.get(rental.id) ?? null),
    );
    f.advance(15000);
    await f.pool.tick();
    expect(access).toHaveBeenCalledOnce();
    expect(f.pool.get(w.id)!.state).toBe('ready');
  }));
it('freezes sources per launch and includes the new catalog only on later workers', () =>
  fixture(async (f) => {
    const first = (await f.ready())[0]!;
    f.loras.applySources(
      'fixture-group',
      [
        {
          name: 'arbitrary.safetensors',
          route: 'image',
          source: {
            provider: 'civitai',
            model_id: 5,
            version_id: 10,
            file_id: 20,
            url: 'https://civitai.com/api/download/models/10',
            sha256: 'a'.repeat(64),
            size_bytes: 1000,
          },
        },
      ],
      {
        name: 'Watercolor',
        description: 'Gentle',
        default_scale: 1,
        trigger_words: [],
        availability: 'all',
        enabled: true,
      },
    );
    await f.pool.tick();
    expect(f.pool.get(first.id)!.requested_loras).toEqual([]);
    await f.ready();
    expect(f.pool.all()[1]!.installed_loras).toHaveLength(1);
    expect(f.pool.get(first.id)!.installed_loras).toEqual([]);
  }));
it('keeps successful capacity when the other provider definitively rejects a launch', () =>
  fixture(async (f) => {
    f.providers.runpod.create.mockRejectedValue(
      poolError('insufficient_funds', 'Insufficient provider balance.', false, {
        provider: 'runpod',
      }),
    );
    const offers = await f.pool.offers('image');
    await f.pool.launch(
      {
        selections: offers.items.map((o) => ({ offer_id: o.id, quantity: 1 })),
        max_hourly: 3,
      },
      'partial-launch-fixture',
    );
    await f.pool.tick();
    expect(f.pool.all().find((w) => w.provider === 'vast')!.state).toBe('ready');
    expect(f.pool.all().find((w) => w.provider === 'runpod')!.state).toBe('released');
    expect(f.pool.snapshot().summary.hourly).toBe(1);
    expect(f.providers.vast.destroy).not.toHaveBeenCalled();
    f.advance(3600000);
    expect(f.pool.snapshot().workers.find((w) => w.provider === 'runpod')!.estimated_spend).toBe(0);
    expect(f.pool.snapshot().summary.estimated_spend).toBe(1);
  }));
it('holds ambiguous creation for reconciliation instead of renting a duplicate', () =>
  fixture(async (f) => {
    f.providers.vast.create.mockRejectedValue(Error('response lost'));
    await f.ready();
    await f.pool.tick();
    await f.pool.tick();
    expect(f.providers.vast.create).toHaveBeenCalledTimes(1);
    expect(f.pool.all()[0]!.state).toBe('needs_attention');
    expect(f.pool.snapshot().summary.hourly).toBe(1);
  }));
it('validates provider replacements against owned workers and prevents credential removal', () =>
  fixture(async (f) => {
    await f.ready();
    const change = (field: 'vastApiKey' | 'civitaiKey', next: string | null) =>
      f.pool.withCredentialChange(field, next, () => {});
    await expect(change('vastApiKey', null)).rejects.toThrow('Quit all workers');
    await change('vastApiKey', 'replacement');
    expect(f.providers.vast.validateCredential).toHaveBeenCalledWith(
      'replacement',
      expect.arrayContaining([expect.objectContaining({ provider: 'vast' })]),
    );
    await expect(change('civitaiKey', null)).resolves.toBeUndefined();
    expect(f.providers.runpod.validateCredential).not.toHaveBeenCalled();
  }));
it('waits for an in-flight purchase before allowing credential replacement', () =>
  fixture(async (f) => {
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve)),
      create = f.providers.vast.create.getMockImplementation()!;
    let committed = false;
    f.providers.vast.create.mockImplementation(async (...args) => {
      await held;
      return create(...args);
    });
    await f.pool.offers('image');
    await f.pool.launch(
      { selections: [{ offer_id: 'vast-image', quantity: 1 }], max_hourly: 1 },
      'rotation-in-flight-fixture',
    );
    await eventually(() => f.providers.vast.create.mock.calls.length === 1);
    f.providers.vast.validateCredential.mockRejectedValueOnce(Error('different account'));
    const replacement = f.pool.withCredentialChange('vastApiKey', 'other-account', () => {
      committed = true;
    });
    const failure = replacement.then(
      () => null,
      (error: unknown) => error,
    );
    try {
      await Promise.resolve();
      expect(committed).toBe(false);
      expect(f.providers.vast.validateCredential).not.toHaveBeenCalled();
      resume();
      expect(await failure).toEqual(Error('different account'));
      expect(committed).toBe(false);
      const [key, workers] = f.providers.vast.validateCredential.mock.calls[0]!;
      expect(key).toBe('other-account');
      expect(workers.some((w) => typeof w.resource?.id === 'string')).toBe(true);
    } finally {
      resume();
    }
  }));
it('pauses new purchases during credential validation while Quit now remains available', () =>
  fixture(async (f) => {
    await f.ready();
    const existing = f.pool.all()[0]!;
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve));
    let committed = false;
    f.providers.vast.validateCredential.mockImplementation(async () => {
      await held;
    });
    const replacement = f.pool.withCredentialChange('vastApiKey', 'replacement', () => {
      committed = true;
    });
    try {
      await eventually(() => f.providers.vast.validateCredential.mock.calls.length === 1);
      await f.pool.offers('image');
      await f.pool.launch(
        {
          selections: [{ offer_id: 'vast-image', quantity: 1 }],
          max_hourly: 1,
        },
        'rotation-paused-launch-fixture',
      );
      await f.pool.tick();
      expect(f.providers.vast.create).toHaveBeenCalledTimes(1);
      await f.pool.action(existing.id, 'quit');
      await eventually(() => f.pool.get(existing.id)!.state === 'released');
      expect(committed).toBe(false);
      resume();
      await replacement;
      await f.pool.tick();
      expect(committed).toBe(true);
      expect(f.providers.vast.create).toHaveBeenCalledTimes(2);
    } finally {
      resume();
    }
  }));
it('stops assigning work after engine readiness is lost while keeping adapter installation frozen', () =>
  fixture(async (f) => {
    await f.ready();
    const id = f.pool.all()[0]!.id,
      prepare = f.worker.prepare.getMockImplementation()!;
    f.worker.prepare.mockImplementation(async (w) => ({
      ...(await prepare(w)),
      ready: false,
    }));
    await f.pool.tick();
    const worker = f.pool.get(id)!;
    expect(worker.ready).toBe(false);
    expect(worker.adapters_frozen).toBe(true);
    expect(f.pool.compatible(worker, 'image', [], worker.created_at)).toBeFalsy();
    await expect(f.pool.action(id, 'retry_preparation')).rejects.toThrow('frozen');
  }));
it('does not advertise a worker as available while a foreign execution is running', () =>
  fixture(async (f) => {
    await f.ready();
    const prepare = f.worker.prepare.getMockImplementation()!;
    f.worker.prepare.mockImplementation(async (w) => ({
      ...(await prepare(w)),
      busy: true,
      active_job_id: 'unowned-request',
    }));
    await f.pool.tick();
    const worker = f.pool.all()[0]!;
    expect(worker).toMatchObject({
      ready: false,
      state: 'needs_attention',
      issue: { code: 'worker_busy' },
    });
    expect(f.pool.compatible(worker, 'image', [], worker.created_at)).toBeFalsy();
  }));
it('offers base-model fallback only before readiness and can quit while that transfer is in flight', () =>
  fixture(async (f) => {
    let resume!: () => void;
    const held = new Promise<void>((resolve) => (resume = resolve)),
      fallback = vi.fn(async () => {
        await held;
      });
    f.deps.worker.fallbackBaseModels = fallback;
    const prepare = f.worker.prepare.getMockImplementation()!;
    f.worker.prepare.mockImplementation(async (w) => ({
      ...(await prepare(w)),
      ready: false,
      preparation: {
        phase: 'failed',
        bytes_done: 0,
        bytes_total: 100,
        files: [
          {
            path: 'base.safetensors',
            name: 'Base model',
            ready: false,
            bytes_done: 0,
            bytes_total: 100,
            error: 'Download failed',
            optional: false,
          },
        ],
      },
    }));
    await f.ready();
    const id = f.pool.all()[0]!.id;
    expect(f.pool.snapshot().workers[0]!.actions).toContain('local_fallback');
    try {
      await f.pool.action(id, 'local_fallback');
      await eventually(() => fallback.mock.calls.length === 1);
      expect(f.pool.get(id)!.current_activity).toContain('this PC');
      await f.pool.action(id, 'quit');
      await eventually(() => f.pool.get(id)!.state === 'released');
      resume();
      await f.pool.tick();
      await eventually(() => f.pool.get(id)!.current_activity === undefined);
      expect(f.pool.get(id)!.state).toBe('released');
    } finally {
      resume();
    }
  }));
it('polls worker progress between provider checks and preserves the verification timestamp', () =>
  fixture(async (f) => {
    const worker = (await f.ready())[0]!;
    const verified = f.pool.get(worker.id)!.last_verified_at;
    f.providers.vast.find.mockClear();
    f.worker.prepare.mockClear();
    for (let i = 0; i < 7; i++) {
      f.advance(2000);
      await f.pool.tick();
    }
    expect(f.providers.vast.find).not.toHaveBeenCalled();
    expect(f.worker.prepare).toHaveBeenCalledTimes(7);
    expect(f.pool.get(worker.id)!.last_verified_at).toBe(verified);
    f.advance(2000);
    await f.pool.tick();
    expect(f.providers.vast.find).toHaveBeenCalledOnce();
  }));
it('backs off provider rate limits without blocking health checks or Quit now', () =>
  fixture(async (f) => {
    const worker = (await f.ready())[0]!;
    f.advance(15_000);
    f.providers.vast.find.mockRejectedValueOnce(poolError('rate_limited', 'Slow down', true));
    await f.pool.tick();
    expect(f.pool.get(worker.id)!.issue?.code).toBe('rate_limited');
    f.providers.vast.find.mockClear();
    f.worker.prepare.mockClear();
    f.advance(20_000);
    await f.pool.tick();
    expect(f.providers.vast.find).not.toHaveBeenCalled();
    expect(f.worker.prepare).toHaveBeenCalledOnce();
    await f.pool.action(worker.id, 'quit');
    await eventually(() => f.pool.get(worker.id)!.state === 'released');
    expect(f.providers.vast.destroy).toHaveBeenCalledOnce();
    expect(f.providers.vast.find).toHaveBeenCalledTimes(2);
  }));
it('waits for a fresh endpoint after a rate-limited initial verification and recovers without another purchase', () =>
  fixture(async (f) => {
    f.providers.vast.find.mockRejectedValueOnce(poolError('rate_limited', 'Slow down', true));
    const worker = (await f.ready())[0]!;
    expect(f.pool.get(worker.id)!.state).toBe('needs_attention');
    expect(f.worker.prepare).not.toHaveBeenCalled();
    f.advance(20_000);
    await f.pool.tick();
    expect(f.providers.vast.find).toHaveBeenCalledOnce();
    expect(f.worker.prepare).not.toHaveBeenCalled();
    f.advance(40_000);
    await f.pool.tick();
    expect(f.providers.vast.find).toHaveBeenCalledTimes(2);
    expect(f.providers.vast.create).toHaveBeenCalledOnce();
    expect(f.pool.get(worker.id)!.state).toBe('ready');
    expect(f.pool.get(worker.id)!.issue).toBeUndefined();
  }));
it('reads early rentals with provider nulls and skips a damaged one without stopping the pool', () =>
  fixture(async (f) => {
    // Synthetic shapes from the first pool writer (18458c5): Vast nulls copied into the offer.
    const old = rentalRecord({ id: 'early', state: 'released' });
    const offer = { ...old.offer, cpu_cores: null, power_watts: null };
    const early = { ...old, offer, resource: { id: '1', status: 'x', image: null } };
    const save = f.db.prepare('INSERT INTO pool_workers(id,snapshot_json) VALUES (?,?)');
    save.run('early', JSON.stringify(early));
    save.run('damaged', JSON.stringify({ id: 'damaged', state: 'unknown' }));
    save.run('broken', '{broken');
    f.db.prepare('INSERT INTO worker_startup_logs VALUES (?,?)').run('early', '{damaged');
    await f.pool.tick();
    expect(f.pool.all().map((w) => w.id)).toEqual(['early']);
    expect(f.pool.snapshot().workers.map((w) => w.state)).toEqual(['released']);
    expect(() => f.pool.get('damaged')).toThrow('This saved worker record is damaged.');
    expect(() => f.pool.get('broken')).toThrow('This saved worker record is damaged.');
    expect(f.pool.startupLogs.read('early')?.sealed_reason).toBe('not_captured');
  }));
