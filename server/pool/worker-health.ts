import path from 'node:path';
import type { Static } from 'typebox';
import type { Capabilities, Preparation, RentalRecord, WorkerHealth } from '../worker/contracts.js';
import type { WorkerStatus } from '../worker/connection.js';
import { enginePhase, workerPhaseLabel } from '../../shared/generation-progress.js';

type Prepared = Static<typeof Preparation>;
type PreparedFile = NonNullable<Prepared['files']>[number];
/** The user-facing failure of a preparation, if it failed. */
function preparationError(prep: Prepared, waiting: boolean, caps?: Static<typeof Capabilities>) {
  const ready = prep.state === 'ready';
  if (ready && prep.error)
    return 'The worker engine failed to start or stopped. Quit this worker and start another using the current release.';
  if (prep.error || prep.state === 'needs_source')
    return 'Model preparation failed. Retry preparation after checking credentials and available worker storage.';
  if (ready && !waiting && caps?.hardware?.ready !== true)
    return "This worker's GPU does not meet the requirements for its role or could not be verified. Quit it and choose a compatible worker.";
  if (ready && caps?.ready === false)
    return 'This worker cannot run the required model and attention kernels. Quit it and check the worker release before starting another.';
  return undefined;
}
/**
 * The most recent reported transfer activity. Worker timestamps describe reported
 * activity, not a promise that network bytes are still moving.
 */
function lastTransfer(files: (PreparedFile | undefined)[]) {
  const updates = files.flatMap((file) => {
    const at = file?.state === 'downloading' ? file.updated_at : undefined;
    return typeof at === 'number' && at > 0 && at <= 8.64e12 ? [at] : [];
  });
  return updates.length ? new Date(Math.max(...updates) * 1000).toISOString() : undefined;
}
const starting = {
  phase: 'Starting generation engine',
  stage: 'starting_engine' as const,
  bytes_per_second: 0,
  eta_seconds: null,
  stalled: false,
};
const progress = (prep: Prepared) => ({
  phase: prep.phase ?? 'Preparing worker',
  stage: prep.stage ?? undefined,
  bytes_per_second: prep.bytes_per_second ?? undefined,
  eta_seconds: prep.eta_seconds,
  stalled: prep.stalled === true,
});
export function workerHealth(
  w: RentalRecord,
  status: WorkerStatus,
  prep: Prepared,
  caps?: Static<typeof Capabilities>,
): WorkerHealth {
  const waiting = prep.state === 'ready' && status.state === 'preparing';
  const files = w.manifest.map((entry) => prep.files?.find((f) => f.path === entry.path));
  const error = preparationError(prep, waiting, caps),
    last = waiting ? undefined : lastTransfer(files),
    phase = enginePhase(status.execution_activity);
  return {
    workflows: caps?.workflows,
    phase,
    activity: workerPhaseLabel(phase),
    busy: status.state === 'busy',
    active_job_id: status.active_prompt_id ?? undefined,
    ready: prep.state === 'ready' && !!caps?.ready && !!caps.hardware?.ready,
    session_id: status.engine_session_id ?? undefined,
    revision: prep.revision,
    installed_loras: status.installed_loras ?? [],
    preparation: {
      ...(error ? { error } : {}),
      ...(waiting ? starting : progress(prep)),
      ...(last ? { last_transfer_update_at: last } : {}),
      bytes_done: prep.bytes_done ?? 0,
      bytes_total: prep.bytes_total ?? 0,
      files: preparedFiles(w, prep, files),
    },
  };
}
/** Each manifest file's preparation, as the worker reported it. */
function preparedFiles(w: RentalRecord, prep: Prepared, files: (PreparedFile | undefined)[]) {
  return w.manifest.map((entry, index) => {
    const file = files[index];
    return {
      path: entry.path,
      name: path.posix.basename(entry.path),
      state: file?.state ?? undefined,
      optional: Boolean(entry.routes),
      ready: Boolean(file?.ready),
      omitted: prep.omitted_paths?.includes(entry.path) ?? false,
      bytes: file?.bytes_done ?? 0,
      total: entry.size,
      ...(file?.error
        ? {
            error:
              [
                'Downloaded adapter is not a supported LoRA/LoKR safetensors file',
                'Direct download or verification failed',
              ].find((reason) => reason === file.error) ?? 'Download failed. Retry preparation.',
          }
        : {}),
    };
  });
}
