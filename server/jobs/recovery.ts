// Recovering a job whose worker stopped answering, without generating it twice.
import { SeedError } from '../../shared/client-failure.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import type { LocalWorkerRecord } from '../local/record.js';
import { TransferIntegrityError, WorkerHttpError } from '../worker/transfer.js';
import type { JobRunner } from './runner.js';
import type { WorkerPool } from '../pool/pool.js';
import { assignment, executionId, holds, terminal, type Job, type JobStore } from './store.js';

type Reason = NonNullable<Job['recovery']>['reason'];
/** Why This PC cannot continue a job, when it reports an issue or an interruption. */
function localReason(worker: LocalWorkerRecord, job: Job): Reason {
  if (worker.issue?.code === 'local_adapter_failed') return 'local_preparation_failed';
  if (worker.issue?.code === 'local_stop_pending') return 'local_stop_pending';
  return worker.interrupted || job.worker?.interruption
    ? 'engine_interrupted'
    : 'worker_unavailable';
}

/** Explains why a job needs attention, and retries it without generating it twice. */
export class JobRecovery {
  private readonly store: JobStore;
  private readonly runner: JobRunner;
  private readonly pool: WorkerPool;
  constructor(store: JobStore, runner: JobRunner) {
    this.store = store;
    this.runner = runner;
    this.pool = store.pool;
  }
  /** The job with its recovery state: why it needs attention and what can be retried. The
   *  worker's graph and receipt stay on the server; they are most of a job's size. */
  publicJob({ agent: _agent, ...job }: Job): Job {
    if (!job.worker) return job;
    const { graph: _graph, receipt: _receipt, ...shown } = job.worker;
    const pending = this.store.task(job.id)?.recovery ?? false;
    if (job.state !== 'needs_attention' && !pending) return { ...job, worker: shown };
    const worker = job.worker.id ? this.pool.executor(job.worker.id) : null;
    const local = worker && localExecutor(worker) && (worker.issue || worker.interrupted);
    const reason = local ? localReason(worker, job) : this.remoteReason(job, worker);
    const action = local
      ? !pending && reason === 'engine_interrupted' && this.localRetryWorker(job.id)
        ? ('retry_local' as const)
        : undefined
      : reason === 'submission_unknown' && !pending
        ? ('retry' as const)
        : undefined;
    return {
      ...job,
      worker: shown,
      recovery: { pending, reason, worker_id: job.worker.id, ...(action ? { action } : {}) },
    };
  }
  private remoteReason(job: Job, worker: ExecutionWorker | null): Reason {
    if (this.store.cancelled(job.id) || job.worker?.quit_now) return 'cancelled';
    if (!holds(worker, job.id) || !this.pool.executionDriver(worker).probe)
      return 'worker_unavailable';
    if (job.worker?.interruption) return 'engine_interrupted';
    if (!job.worker?.graph || !job.worker.submission) return 'submission_unavailable';
    return 'submission_unknown';
  }
  recover(id: string): Job {
    const job = this.store.open(id);
    if (!job) throw new SeedError('Job not found.');
    const previous = this.store.task(id);
    if (previous?.recovery || [...terminal, 'running', 'copying'].includes(job.state))
      return this.publicJob(job);
    const action = this.publicJob(job).recovery?.action;
    if (this.store.stopped || !action)
      throw new SeedError(
        'This request cannot be retried safely. View its worker for recovery options.',
      );
    void this.store.track(
      id,
      async () => {
        await previous?.task;
        try {
          if (action === 'retry_local') await this.retryLocal(id);
          else await this.recoverOriginal(id);
        } catch (error) {
          this.recoveryFailed(id, action, error);
        } finally {
          // A fast check can finish between polls; timestamp also retires client pending state.
          const current = this.store.get(id);
          if (current) this.store.save(current);
        }
      },
      true,
    );
    return this.publicJob(job);
  }
  private recoveryFailed(id: string, action: 'retry' | 'retry_local', error: unknown) {
    this.recoveryEvent(id, 'failed', error);
    const current = action === 'retry_local' ? this.localRetryWorker(id) : this.recoveryWorker(id);
    if (current && this.runner.retained(current.job, error)) this.store.save(current.job);
    else if (current) {
      current.job.error =
        action === 'retry_local'
          ? 'Local retry could not proceed. The prior attempt and any output files are preserved; check the worker before retrying.'
          : 'The worker could not confirm recovery. The original request is still reserved; check its worker before trying again.';
      this.store.settle(current.job, 'needs_attention');
    }
  }
  private localRetryWorker(id: string) {
    const job = this.store.get(id),
      local = this.pool.local,
      worker = local?.get();
    if (this.store.stopped || !job?.worker || job.state !== 'needs_attention' || !local || !worker)
      return null;
    // Only an interrupted, otherwise healthy This PC still holding this attempt can replay it.
    if (worker.current_job_id !== id || worker.attempt_id !== job.worker.execution_id) return null;
    if (!worker.interrupted || worker.issue || worker.paused || !worker.enabled) return null;
    if (!local.runtime.recovering || this.store.cancelled(id) || job.worker.quit_now) return null;
    return { job, worker, local };
  }
  private async retryLocal(id: string) {
    let current = this.localRetryWorker(id);
    if (!current) return;
    const attempt = executionId(current.job);
    const receipt = await this.pool.executionDriver(current.worker).receipt(attempt);
    current = this.localRetryWorker(id);
    if (!current || executionId(current.job) !== attempt) return;
    if (receipt?.manifest && receipt.manifest.state !== 'cancelled')
      return await this.runner.advance(current.job, current.worker, receipt);
    const { job, worker, local } = current;
    local.replay(id, (next) => {
      job.worker = {
        id: worker.id,
        loras: assignment(job).loras,
        executor: 'local',
        profile: worker.profile,
        runtime_revision: worker.runtime_revision,
        execution_id: next,
        local_retry_count: (assignment(job).local_retry_count ?? 0) + 1,
      };
      job.submission_pending = false;
      this.store.settle(job, 'uploading', null);
    });
    this.recoveryEvent(id, 'local_retry_requested');
  }
  private recoveryWorker(id: string) {
    const job = this.store.get(id),
      worker = job?.worker?.id ? this.pool.executor(job.worker.id) : null;
    if (this.store.stopped || !job?.worker || !holds(worker, id) || this.store.cancelled(id))
      return null;
    if (terminal.includes(job.state) || job.worker.quit_now) return null;
    if (localExecutor(worker) && (worker.issue || worker.interrupted)) return null;
    return { job, worker };
  }
  private recoveryEvent(id: string, outcome: string, error?: unknown) {
    const failure =
      error instanceof WorkerHttpError
        ? { failure: 'http', status: error.status }
        : { failure: error instanceof TransferIntegrityError ? 'integrity' : 'transport' };
    this.pool.diagnostics?.event({
      category: 'job',
      operation: 'recovery',
      worker_id: this.store.get(id)?.worker?.id,
      level: error ? 'warn' : 'info',
      data: { job_id: id, outcome, ...(error ? failure : {}) },
    });
  }
  /** Finds the original submission's receipt, or replays it on an idle engine that lacks one. */
  private async recoverOriginal(id: string) {
    let current = this.recoveryWorker(id);
    if (!current || current.job.state !== 'needs_attention') return;
    const driver = this.pool.executionDriver(current.worker);
    if (!driver.probe) throw new SeedError('This worker cannot be checked.');
    this.recoveryEvent(id, 'checking');
    const observed = await driver.probe();
    current = this.recoveryWorker(id);
    if (!current) return;
    const receipt = await driver.receipt(executionId(current.job));
    current = this.recoveryWorker(id);
    if (!current) return;
    if (receipt) {
      this.recoveryEvent(id, 'receipt_found');
      return await this.runner.advance(current.job, current.worker, receipt, observed.session_id);
    }
    if (observed.state !== 'ready' || observed.active_job_id || !observed.session_id) {
      current.job.error =
        'The worker is not idle and ready. The original request is still reserved; view its worker before retrying.';
      this.store.save(current.job);
      return this.recoveryEvent(id, 'worker_not_ready');
    }
    const body = this.runner.submission(current.job);
    current.job.submission_pending = true;
    this.store.save(current.job);
    current = this.recoveryWorker(id);
    if (!current) return;
    this.recoveryEvent(id, 'replaying_original');
    const workerId = current.worker.id;
    await this.pool
      .executionDriver({ ...current.worker, session_id: observed.session_id })
      .submit(body, {
        beforePost: () => {
          if (this.recoveryWorker(id)?.worker.id !== workerId)
            throw new SeedError('Recovery was stopped before submission.');
        },
      });
    current = this.recoveryWorker(id);
    if (!current) return;
    assignment(current.job).submitted = true;
    current.job.submission_pending = false;
    current.job.error = null;
    this.store.save(current.job);
    await this.runner.advance(current.job, current.worker);
  }
}
