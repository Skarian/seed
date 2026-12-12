import type { JobRecord, JobState } from './contracts/jobs.js';
const shownStates: Partial<Record<JobState, string>> = {
  needs_attention: 'unknown',
  uploading: 'starting',
  submitting: 'starting',
  copying: 'saving',
  cancel_requested: 'cancelling',
};
export function jobState(job: JobRecord) {
  if (job.state === 'completed') return 'completed';
  return job.recovery_blocked ? 'failed' : (shownStates[job.state] ?? job.state);
}
export const jobStateLabels: Record<string, string> = {
  queued: 'Queued',
  starting: 'Starting',
  running: 'Running',
  saving: 'Saving',
  cancelling: 'Cancelling',
  completed: 'Complete',
  failed: 'Failed',
  blocked: 'Needs attention',
  unknown: 'Needs attention',
  cancelled: 'Cancelled',
};
export const jobActive = (j: JobRecord) =>
  !['completed', 'failed', 'cancelled', 'unknown', 'blocked'].includes(jobState(j));
export const jobNeedsAttention = (job: JobRecord) =>
  ['failed', 'blocked', 'unknown'].includes(jobState(job));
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
