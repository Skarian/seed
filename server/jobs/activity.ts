import { randomUUID } from 'node:crypto';
import { writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readJson, type StudioPaths } from '../core/storage.js';
import type { Jobs } from './jobs.js';
import type { LoraImports } from '../loras/imports.js';
import type { WorkerPool } from '../pool/pool.js';
import { ClearedActivity } from '../../shared/contracts/jobs.js';
import {
  emptyClearedActivity,
  finishedActivityJob,
  workerActivityRevision,
} from '../../shared/activity.js';

export class Activity {
  private file: string;
  private cleared: ClearedActivity;
  constructor(paths: StudioPaths) {
    this.file = path.join(paths.config, 'activity-cleared.json');
    this.cleared =
      readJson(this.file, 'Cannot read activity-cleared.json.', ClearedActivity) ??
      emptyClearedActivity();
  }
  snapshot() {
    return this.cleared;
  }
  clear(
    mode: 'sfw' | 'nsfw',
    jobs: Pick<Jobs, 'all'>,
    imports: Pick<LoraImports, 'list'>,
    pool: Pick<WorkerPool, 'snapshot'>,
  ) {
    const next: ClearedActivity = {
      jobs: { ...this.cleared.jobs },
      imports: { ...this.cleared.imports },
      workers: { ...this.cleared.workers },
    };
    for (const job of jobs.all())
      if (job.request.mode === mode && finishedActivityJob(job)) next.jobs[job.id] = job.updated_at;
    for (const job of imports.list(mode)) next.imports[job.id] = job.updated_at;
    for (const worker of pool.snapshot().workers)
      if (worker.state === 'released') next.workers[worker.id] = workerActivityRevision(worker);
    // Synchronous commit keeps simultaneous clears from losing one another's entries.
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.file);
    } finally {
      rmSync(temporary, { force: true });
    }
    this.cleared = next;
    return next;
  }
}
