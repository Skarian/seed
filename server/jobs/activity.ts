import { Mode } from '../../shared/contracts/common.js';
import path from 'node:path';
import { readJson, writeJson, type StudioPaths } from '../core/storage.js';
import type { Jobs } from './jobs.js';
import type { LoraImports } from '../loras/imports.js';
import { ClearedActivity } from '../../shared/contracts/jobs.js';
import {
  emptyClearedActivity,
  type ActivityWorker,
  finishedActivityJob,
  workerActivityRevision,
} from '../../shared/activity.js';

export class Activity {
  private cleared = new Map<Mode, ClearedActivity>();
  private paths: StudioPaths;
  constructor(paths: StudioPaths, jobs: Pick<Jobs, 'all'>, imports: Pick<LoraImports, 'list'>) {
    this.paths = paths;
    for (const mode of Mode.enum)
      this.cleared.set(
        mode,
        readJson(this.file(mode), 'Cannot read cleared activity.', ClearedActivity) ??
          emptyClearedActivity(),
      );
    // The original file can contain clear markers for work from any mode.
    const legacy = this.snapshot();
    for (const job of jobs.all(Object.keys(legacy.jobs)))
      if (job.request.mode !== 'sfw') delete legacy.jobs[job.id];
    const own = new Set(imports.list('sfw').map((job) => job.id));
    for (const id of Object.keys(legacy.imports)) if (!own.has(id)) delete legacy.imports[id];
  }
  private file(mode: Mode) {
    return path.join(
      this.paths.config,
      mode === 'sfw' ? 'activity-cleared.json' : 'activity-cleared.' + mode + '.json',
    );
  }
  snapshot(mode: Mode = 'sfw') {
    return this.cleared.get(mode) ?? emptyClearedActivity();
  }
  clear(
    mode: 'sfw' | 'nsfw',
    jobs: Pick<Jobs, 'all'>,
    imports: Pick<LoraImports, 'list'>,
    pool: { snapshot(): { workers: ActivityWorker[] } },
  ) {
    const next = structuredClone(this.snapshot(mode));
    for (const job of jobs.all())
      if (job.request.mode === mode && finishedActivityJob(job)) next.jobs[job.id] = job.updated_at;
    for (const job of imports.list(mode)) next.imports[job.id] = job.updated_at;
    for (const worker of pool.snapshot().workers)
      if (worker.state === 'released') next.workers[worker.id] = workerActivityRevision(worker);
    // Synchronous commit keeps simultaneous clears from losing one another's entries.
    writeJson(this.file(mode), next);
    this.cleared.set(mode, next);
    return next;
  }
}
