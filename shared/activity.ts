import type { ClearedActivity, JobRecord } from './contracts/jobs.js';
import type { LoraImportActivity } from './contracts/loras.js';
import type { PoolWorker } from './contracts/pool.js';

export const emptyClearedActivity = (): ClearedActivity => ({ jobs: {}, imports: {}, workers: {} });
export const finishedActivityJob = (job: JobRecord) =>
  ['completed', 'failed', 'cancelled'].includes(job.state) &&
  !job.recovery_blocked &&
  !job.recovery?.pending;
export const workerActivityRevision = (worker: PoolWorker) =>
  worker.released_at ?? worker.created_at;
export const visibleActivityJob = (job: JobRecord, cleared: ClearedActivity) =>
  !finishedActivityJob(job) || cleared.jobs[job.id] !== job.updated_at;
export const visibleActivityImport = (job: LoraImportActivity, cleared: ClearedActivity) =>
  cleared.imports[job.id] !== job.updated_at;
export const visibleActivityWorker = (worker: PoolWorker, cleared: ClearedActivity) =>
  worker.state !== 'released' || cleared.workers[worker.id] !== workerActivityRevision(worker);
