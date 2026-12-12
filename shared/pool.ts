import type { WorkerClass, WorkerState } from './contracts/pool.js';

export const preparationFallback =
  'Worker preparation needs attention. Check the file details below and choose a recovery action.';
export const workerStateLabels: Record<WorkerState, string> = {
  starting: 'Starting',
  preparing: 'Preparing',
  ready: 'Ready',
  generating: 'Generating',
  saving: 'Saving',
  reconnecting: 'Reconnecting',
  finishing: 'Finishing',
  releasing: 'Releasing',
  released: 'Released',
  needs_attention: 'Needs attention',
};
export const workerClassLabels: Record<WorkerClass, string> = {
  image: 'Image',
  video: 'Video',
};
export function workerClassFor(workflow: string): WorkerClass {
  return workflow === 'text-to-image' || workflow === 'image-to-image' ? 'image' : 'video';
}
