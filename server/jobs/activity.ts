import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { StudioPaths } from '../core/storage.js';
import type { Jobs } from './jobs.js';
import type { LoraImports } from '../loras/imports.js';
import type { WorkerPool } from '../pool/pool.js';
import type { ClearedActivity } from '../../shared/contracts/jobs.js';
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
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      const strings = (map: unknown) =>
        map &&
        typeof map === 'object' &&
        !Array.isArray(map) &&
        Object.values(map).every((v) => typeof v === 'string');
      if (!saved || !['jobs', 'imports', 'workers'].every((key) => strings(saved[key])))
        throw Error();
      this.cleared = saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw Error('Cannot read activity-cleared.json.');
      this.cleared = emptyClearedActivity();
    }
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
