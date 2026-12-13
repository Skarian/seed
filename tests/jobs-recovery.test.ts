import { it, expect } from 'vitest';
import { WorkerHttpError } from '../server/worker/transfer.js';
import { addLora, eventually, fixture, gate, hold, type JobsFixture } from './jobs-fixture.js';
async function unknownSubmission(f: JobsFixture, request: unknown = f.request) {
  if (!f.pool.all().length) await f.ready();
  f.worker.submit.mockRejectedValueOnce(
    new DOMException('Synthetic response timeout', 'TimeoutError'),
  );
  const created = await f.one('unknown-recovery-fixture', request);
  await f.jobs.reconcile();
  const job = f.jobs.get(created!.id)!;
  expect(job).toMatchObject({ state: 'needs_attention', submission_pending: true });
  expect(f.receipts.has(job.id)).toBe(false);
  expect(f.worker.submit).toHaveBeenCalledTimes(1);
  return {
    job,
    worker: f.pool.get(job.worker!.id!)!,
    body: structuredClone(f.worker.submit.mock.calls[0]![1]),
  };
}

it.each(['image', 'video'] as const)(
  'retries the original %s envelope and seed on the same worker only after a fresh read-only probe',
  (role) =>
    fixture(async (f) => {
      await f.ready(role);
      const { job, worker, body } = await unknownSubmission(
          f,
          role === 'image' ? f.request : f.video,
        ),
        prepareCalls = f.worker.prepare.mock.calls.length;
      // Nonterminal acceptance avoids fabricating a video output with the image fixture.
      f.worker.submit.mockImplementation((record, replayed) => {
        f.receipts.set(String(replayed.prompt_id), {
          submission: {
            job_id: job.id,
            engine_session_id: record.session_id,
            workspace_id: 'workspace-' + record.id,
          },
        });
        return Promise.resolve();
      });
      const pending = f.jobs.recover(job.id);
      expect(pending.recovery).toMatchObject({ pending: true, worker_id: worker.id });
      expect(f.jobs.isInFlight(job.id)).toBe(true);
      await f.jobs.reconcile();
      expect(f.worker.probe).toHaveBeenCalled();
      expect(f.worker.prepare).toHaveBeenCalledTimes(prepareCalls);
      expect(f.worker.submit).toHaveBeenCalledTimes(2);
      expect(f.worker.submit.mock.calls[1]![0].id).toBe(worker.id);
      expect(f.worker.submit.mock.calls[1]![1]).toEqual(body);
      expect(body).toMatchObject({ prompt_id: job.id, route: role === 'image' ? 'image' : 'fl' });
      expect(body).not.toHaveProperty('video_profile');
      expect(f.jobs.get(job.id)).toMatchObject({
        state: 'running',
        seed: '42',
        submission_pending: false,
      });
      expect(f.jobs.all()).toHaveLength(1);
      expect(f.attempts(job.id)).toBe(1);
      expect(f.providers.vast.create).toHaveBeenCalledTimes(1);
    }),
);

it('recovers a newly visible receipt without submitting the request again', () =>
  fixture(async (f) => {
    const accepted = f.worker.submit.getMockImplementation()!,
      { job, worker, body } = await unknownSubmission(f);
    await accepted(worker, body);
    f.jobs.recover(job.id);
    await f.jobs.reconcile();
    expect(f.jobs.get(job.id)).toMatchObject({
      state: 'completed',
      worker: { acknowledged: true },
    });
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
    expect(f.worker.download).toHaveBeenCalledTimes(1);
    expect(f.pool.get(worker.id)!.current_job_id).toBeUndefined();
  }));

it('coalesces duplicate recovery clicks with background reconciliation while the probe is pending', () =>
  fixture(async (f) => {
    const { job } = await unknownSubmission(f),
      held = hold(f.worker.probe);
    try {
      expect(f.jobs.recover(job.id).recovery?.pending).toBe(true);
      expect(f.jobs.recover(job.id).recovery?.pending).toBe(true);
      await f.jobs.reconcile(true);
      await eventually(() => f.worker.probe.mock.calls.length === 1);
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
      held.release();
      await f.jobs.reconcile();
      expect(f.worker.probe).toHaveBeenCalledTimes(1);
      expect(f.worker.submit).toHaveBeenCalledTimes(2);
      expect(f.jobs.get(job.id)!.state).toBe('completed');
    } finally {
      held.release();
    }
  }));

it.each(['cancel', 'quit'] as const)(
  'does not replay when %s is accepted during a pending recovery probe',
  (action) =>
    fixture(async (f) => {
      const { job, worker } = await unknownSubmission(f),
        held = hold(f.worker.probe);
      try {
        f.jobs.recover(job.id);
        await eventually(() => f.worker.probe.mock.calls.length === 1);
        if (action === 'cancel') f.jobs.stopJobs([job.id]);
        else await f.pool.action(worker.id, 'quit');
        held.release();
        await f.jobs.reconcile();
        expect(f.worker.submit).toHaveBeenCalledTimes(1);
        expect(f.jobs.get(job.id)!.state).toBe(
          action === 'cancel' ? 'cancel_requested' : 'cancelled',
        );
        expect(f.jobs.publicJob(f.jobs.get(job.id)!).recovery?.action).toBeUndefined();
      } finally {
        held.release();
      }
    }),
);

it.each(['cancel', 'quit'] as const)(
  'fences the actual recovery POST when %s arrives during transport preflight',
  (action) =>
    fixture(async (f) => {
      const { job, worker } = await unknownSubmission(f),
        held = gate();
      let admitted = false;
      f.worker.submit.mockImplementation(async (_record, _body, options) => {
        await held.promise;
        options?.beforePost?.();
        admitted = true;
      });
      try {
        f.jobs.recover(job.id);
        await eventually(() => f.worker.submit.mock.calls.length === 2);
        if (action === 'cancel') f.jobs.stopJobs([job.id]);
        else await f.pool.action(worker.id, 'quit');
        held.release();
        await f.jobs.reconcile();
        expect(admitted).toBe(false);
        expect(f.jobs.get(job.id)!.state).toBe(
          action === 'cancel' ? 'cancel_requested' : 'cancelled',
        );
        expect(f.receipts.has(job.id)).toBe(false);
        expect(f.jobs.publicJob(f.jobs.get(job.id)!).recovery?.action).toBeUndefined();
      } finally {
        held.release();
      }
    }),
);

it.each(['unreachable', 'busy', 'preparing', 'no session'] as const)(
  'keeps an unknown request reserved when a fresh probe is %s',
  (outcome) =>
    fixture(async (f) => {
      const { job, worker } = await unknownSubmission(f),
        probe = await f.worker.probe.getMockImplementation()!(worker);
      if (outcome === 'unreachable')
        f.worker.probe.mockRejectedValue(
          new DOMException('Synthetic probe timeout', 'TimeoutError'),
        );
      else
        f.worker.probe.mockResolvedValue({
          ...probe,
          ...(outcome === 'busy'
            ? { state: 'busy' as const, active_job_id: 'another-synthetic-job' }
            : outcome === 'preparing'
              ? { state: 'preparing' as const }
              : { session_id: null }),
        });
      f.jobs.recover(job.id);
      await f.jobs.reconcile();
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
      expect(f.jobs.get(job.id)!.state).toBe('needs_attention');
      expect(f.pool.get(worker.id)!.current_job_id).toBe(job.id);
      expect(f.jobs.isInFlight(job.id)).toBe(false);
    }),
);

it.each(['recovery', 'reconciliation'] as const)(
  'does not mistake an old engine acceptance for running work during %s',
  (entry) =>
    fixture(async (f) => {
      const { job, worker } = await unknownSubmission(f),
        probe = await f.worker.probe.getMockImplementation()!(worker);
      f.receipts.set(job.id, {
        submission: {
          job_id: job.id,
          engine_session_id: worker.session_id,
          workspace_id: probe.workspace_id,
        },
      });
      f.worker.probe.mockResolvedValue({ ...probe, session_id: 'restarted-engine' });
      if (entry === 'recovery') f.jobs.recover(job.id);
      await f.jobs.reconcile();
      await f.jobs.reconcile();
      expect(f.jobs.publicJob(f.jobs.get(job.id)!)).toMatchObject({
        state: 'needs_attention',
        worker: { interruption: 'engine_interrupted' },
        recovery: { pending: false, reason: 'engine_interrupted' },
      });
      expect(f.jobs.publicJob(f.jobs.get(job.id)!).recovery?.action).toBeUndefined();
      // The graph is kept for recovery but never sent to the browser.
      expect(f.jobs.get(job.id)!.worker?.graph).toBeDefined();
      expect(f.jobs.publicJob(f.jobs.get(job.id)!).worker).not.toHaveProperty('graph');
      expect(() => f.jobs.recover(job.id)).toThrow('cannot be retried safely');
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
      expect(f.pool.get(worker.id)!.current_job_id).toBe(job.id);
    }),
);

it('keeps a recorded acceptance unknown while its current engine identity is unavailable', () =>
  fixture(async (f) => {
    const { job, worker } = await unknownSubmission(f),
      probe = await f.worker.probe.getMockImplementation()!(worker);
    f.receipts.set(job.id, {
      submission: {
        job_id: job.id,
        engine_session_id: worker.session_id,
        workspace_id: probe.workspace_id,
      },
    });
    f.worker.probe.mockResolvedValue({ ...probe, session_id: null });
    f.jobs.recover(job.id);
    await f.jobs.reconcile();
    await f.jobs.reconcile();
    expect(f.jobs.get(job.id)).toMatchObject({ state: 'needs_attention' });
    expect(f.jobs.get(job.id)!.worker!.interruption).toBeUndefined();
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
    expect(f.pool.get(worker.id)!.current_job_id).toBe(job.id);
  }));

async function loraSubmission(f: JobsFixture) {
  const lora = addLora(f, 'all');
  await f.ready();
  const submitted = await unknownSubmission(f, {
    ...f.request,
    loras: [{ id: lora.id, revision: lora.revision, scale: 0.75 }],
  });
  expect(submitted.body.loras).toEqual([
    expect.objectContaining({ strength_model: 0.75, sha256: 'a'.repeat(64) }),
  ]);
  return submitted;
}
it('preserves the exact selected LoRA and original graph for a saved envelope', () =>
  fixture(async (f) => {
    const { job, body } = await loraSubmission(f);
    f.jobs.recover(job.id);
    await f.jobs.reconcile();
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
    expect(f.worker.submit.mock.calls[1]![1]).toEqual(body);
    expect(f.jobs.get(job.id)!.state).toBe('completed');
  }));
it('preserves the exact selected LoRA and original graph for a missing envelope', () =>
  fixture(async (f) => {
    const { job } = await loraSubmission(f);
    delete job.worker!.submission;
    f.jobs.save(job);
    expect(f.jobs.publicJob(f.jobs.get(job.id)!).recovery).toMatchObject({
      reason: 'submission_unavailable',
    });
    expect(() => f.jobs.recover(job.id)).toThrow('cannot be retried safely');
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
  }));

it('does not start recovery for a released request', () =>
  fixture(async (f) => {
    const { job, worker } = await unknownSubmission(f);
    await f.pool.action(worker.id, 'quit');
    await f.pool.tick();
    expect(f.jobs.recover(job.id).recovery?.action).toBeUndefined();
    expect(f.worker.probe).not.toHaveBeenCalled();
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
  }));
it.each(['cancelled', 'unassigned', 'missing graph', 'closed app'] as const)(
  'does not start recovery for a %s request',
  (condition) =>
    fixture(async (f) => {
      const { job } = await unknownSubmission(f);
      if (condition === 'cancelled') f.jobs.stopJobs([job.id]);
      else if (condition === 'unassigned') f.pool.complete(job.id);
      else if (condition === 'missing graph') {
        delete job.worker!.graph;
        f.jobs.save(job);
      } else await f.jobs.close();
      expect(() => f.jobs.recover(job.id)).toThrow('cannot be retried safely');
      expect(f.worker.probe).not.toHaveBeenCalled();
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
    }),
);

it('keeps unknown work available for explicit recovery across restart without automatic replay', () =>
  fixture(async (f) => {
    const { job, worker } = await unknownSubmission(f);
    await f.restart(async (restarted) => {
      for (let i = 0; i < 3; i++) await restarted.reconcile();
      expect(restarted.publicJob(restarted.get(job.id)!)).toMatchObject({
        state: 'needs_attention',
        recovery: { pending: false, action: 'retry' },
      });
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
      expect(f.worker.probe).not.toHaveBeenCalled();
      expect(f.pool.get(worker.id)!.current_job_id).toBe(job.id);
    });
  }));

it('preserves durable cancellation when a pending recovery probe fails afterward', () =>
  fixture(async (f) => {
    const { job } = await unknownSubmission(f),
      held = gate();
    f.worker.probe.mockImplementation(async () => {
      await held.promise;
      throw new DOMException('Synthetic late timeout', 'TimeoutError');
    });
    try {
      f.jobs.recover(job.id);
      await eventually(() => f.worker.probe.mock.calls.length === 1);
      f.jobs.stopJobs([job.id]);
      held.release();
      await f.jobs.reconcile();
      expect(f.jobs.get(job.id)!.state).toBe('cancel_requested');
      expect(f.db.prepare('SELECT id FROM job_cancel_intents WHERE id=?').get(job.id)).toEqual({
        id: job.id,
      });
      expect(f.jobs.publicJob(f.jobs.get(job.id)!).recovery?.action).toBeUndefined();
      expect(f.worker.submit).toHaveBeenCalledTimes(1);
    } finally {
      held.release();
    }
  }));

it('keeps a recovery POST conflict unknown and reserved rather than treating it as initial rejection', () =>
  fixture(async (f) => {
    const { job, worker } = await unknownSubmission(f);
    f.worker.submit.mockRejectedValueOnce(new WorkerHttpError(409));
    f.jobs.recover(job.id);
    await f.jobs.reconcile();
    expect(f.jobs.get(job.id)!.state).toBe('needs_attention');
    expect(f.pool.get(worker.id)!.current_job_id).toBe(job.id);
    expect(f.worker.submit).toHaveBeenCalledTimes(2);
  }));

it('offers Retry saving after recovering a completed receipt with a local write failure', () =>
  fixture(async (f) => {
    const accepted = f.worker.submit.getMockImplementation()!,
      { job, worker, body } = await unknownSubmission(f);
    await accepted(worker, body);
    f.worker.download.mockRejectedValueOnce(
      Object.assign(Error('Synthetic disk full'), { code: 'ENOSPC' }),
    );
    f.jobs.recover(job.id);
    await f.jobs.reconcile();
    expect(f.jobs.get(job.id)).toMatchObject({
      recovery_blocked: true,
      worker: { receipt: { manifest: { state: 'completed' } } },
    });
    expect(f.worker.acknowledge).not.toHaveBeenCalled();
    f.jobs.retrySave(job.id);
    await f.jobs.reconcile();
    expect(f.jobs.get(job.id)!.state).toBe('completed');
    expect(f.worker.submit).toHaveBeenCalledTimes(1);
    expect(f.worker.acknowledge).toHaveBeenCalledTimes(1);
  }));
it('keeps a completed receipt that lacks its digest, so its output can be saved again', () =>
  fixture(async (f) => {
    await f.ready();
    const submit = f.worker.submit.getMockImplementation()!;
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit(...args);
      for (const receipt of f.receipts.values()) delete receipt.manifest_digest;
    });
    const job = await f.one('missing-digest-fixture');
    await f.settle();
    expect(f.jobs.get(job!.id)).toMatchObject({
      recovery_blocked: true,
      worker: { receipt: { manifest: { state: 'completed' } } },
    });
    expect(f.worker.download).not.toHaveBeenCalled();
  }));
it('checks each output of a receipt before downloading it', () =>
  fixture(async (f) => {
    await f.ready();
    const submit = f.worker.submit.getMockImplementation()!;
    f.worker.submit.mockImplementationOnce(async (...args) => {
      await submit(...args);
      for (const { manifest } of f.receipts.values())
        if (manifest?.outputs[0]) manifest.outputs[0].size = 0;
    });
    const job = await f.one('empty-output-fixture');
    await f.settle();
    expect(f.jobs.get(job!.id)).toMatchObject({ recovery_blocked: true, outputs: [] });
    expect(f.worker.download).not.toHaveBeenCalled();
  }));
