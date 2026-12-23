import type { JobRecord } from './contracts/jobs.js';
export const jobStateLabels: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};
export const jobActive = (j: Pick<JobRecord, 'state'>) =>
  j.state === 'queued' || j.state === 'running';
export const jobFailed = (j: Pick<JobRecord, 'state'>) => j.state === 'failed';

const causes: Record<string, string> = {
  out_of_memory: 'The GPU ran out of memory.',
  seed_stopped: 'Seed stopped before generation finished.',
  engine_stopped: 'The engine stopped before generation finished.',
  engine_unavailable: 'Seed couldn’t reach the engine.',
  submit_failed: 'Seed couldn’t send the request to the GPU.',
  receipt_failed: 'Seed couldn’t confirm the result.',
  probe_failed: 'Seed couldn’t check the progress.',
  upload_failed: 'Seed couldn’t upload the inputs.',
  storage: 'There wasn’t enough disk space.',
  output_missing: 'Seed couldn’t find the output.',
  output_invalid: 'Seed couldn’t verify the output.',
  save_timeout: 'Saving the output took too long.',
};
export function jobReason(
  job: Pick<JobRecord, 'state' | 'waiting_reason' | 'failure' | 'retries_left'>,
) {
  if (jobActive(job)) return job.waiting_reason;
  if (!jobFailed(job)) return undefined;
  const { code = '', message = '' } = job.failure ?? {};
  const exhausted = job.retries_left === 0;
  let cause = Object.hasOwn(causes, code)
    ? causes[code]
    : 'Generation failed before the output was ready.';
  if (code === 'engine_crashed')
    cause = exhausted ? 'The engine kept crashing.' : 'The engine crashed.';
  if (code === 'rejected')
    cause = /adapter|lora/i.test(message)
      ? 'A selected LoRA was unavailable.'
      : 'The GPU couldn’t use these settings.';
  return exhausted ? 'Stopped after 4 tries. ' + cause : cause;
}
export function groupJobs(jobs: JobRecord[]) {
  const groups = new Map<string, JobRecord[]>();
  for (const job of jobs) {
    const key = job.submission_id || job.id;
    groups.set(key, [...(groups.get(key) ?? []), job]);
  }
  return [...groups.values()].map((g) => g.sort((a, b) => a.submission_index - b.submission_index));
}

export function outputRatio(job: JobRecord) {
  if (job.output_dimensions) return job.output_dimensions.width / job.output_dimensions.height;
  const aspect = job.request.output.aspect;
  if (aspect !== 'source') {
    const [width, height] = aspect.split(':');
    return Number(width) / Number(height);
  }
  const source = job.request.references?.find((ref) => ref.role === 'source');
  const { width, height } =
    job.input_snapshot?.find((input) => input.id === source?.asset_id)?.metadata ?? {};
  return typeof width === 'number' &&
    typeof height === 'number' &&
    width > 0 &&
    height > 0 &&
    Number.isFinite(width / height)
    ? width / height
    : 1;
}
