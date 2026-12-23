import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { executionProfile, H3_EDIT_PROFILE, H3_EDIT_SETTINGS } from '../../shared/workflows.js';
import { probe as probeMedia } from '../library/media.js';
import { isRecord } from '../core/storage.js';
import { TransferIntegrityError } from '../worker/transfer.js';
import type { WorkerOutput } from '../worker/contracts.js';
import { localExecutor, type ExecutionWorker } from '../pool/executors.js';
import type { Job } from './store.js';
export async function verifyImage(file: string) {
  const bytes = await readFile(file);
  try {
    const input = sharp(bytes);
    const m = await input.metadata();
    if (!m.width || !m.height || m.format !== 'png')
      throw new TransferIntegrityError('Invalid image output.');
    const {
      dominant: { r, g, b },
    } = await input.stats();
    return { width: m.width, height: m.height, dominant_color: `rgb(${r},${g},${b})` };
  } catch (cause) {
    throw new TransferIntegrityError('Invalid image output.', { cause });
  }
}
export async function verifyVideo(file: string) {
  const m = await probeMedia(file).catch((cause: unknown) => {
    if (
      isRecord(cause) &&
      typeof cause.code === 'number' &&
      cause.code > 0 &&
      !cause.killed &&
      !cause.signal
    )
      throw new TransferIntegrityError('Invalid video output.', { cause });
    throw cause;
  });
  if (!m.has_video || !m.duration) throw new TransferIntegrityError('Invalid video output.');
  return m;
}
/** How an output was made, saved with it in the Library. */
export function outputMetadata(
  job: Job,
  w: ExecutionWorker,
  output: WorkerOutput,
  attempt: string,
) {
  const edit =
    job.request.workflow === 'image-to-image'
      ? {
          runtime_profile: H3_EDIT_PROFILE,
          runtime_settings: H3_EDIT_SETTINGS,
          source_asset_id: job.request.references?.find((r) => r.role === 'source')?.asset_id,
          input_asset_ids: job.request.references?.map((r) => r.asset_id),
          resolved_width: job.prepared?.[0]?.width,
          resolved_height: job.prepared?.[0]?.height,
        }
      : {};
  return {
    ...edit,
    agent: job.agent ? 'output' : undefined,
    prompt: job.request.prompt,
    job_id: job.id,
    mode: job.request.mode,
    mime_type: output.mime_type,
    size: output.size,
    sha256: output.sha256,
    worker_id: w.id,
    executor: localExecutor(w) ? 'local' : 'cloud',
    execution_profile: executionProfile(job.request),
    runtime_revision: localExecutor(w) ? w.runtime_revision : undefined,
    execution_id: attempt,
  };
}
