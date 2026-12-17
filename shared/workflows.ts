import { videoProfile, type VideoDetail } from './video-settings.js';
import { workflowIds } from './studio.js';
import { workerClassFor } from './pool.js';
export const isVideoWorkflow = (workflow: string) =>
  workflow === 'text-to-video' || workflow === 'reference-to-video';
export const usesInputs = (workflow: string) =>
  workflow === 'image-to-image' || workflow === 'reference-to-video';
export const H3_EDIT_PROFILE = 'h3-image-edit-int8-v1';
export const H3_EDIT_SETTINGS = {
  model: 'MiniMax-H3-Image',
  dit_precision: 'INT8 ConvRot',
  encoder_precision: 'NVFP4 AWQ',
  vae_precision: 'FP16',
  sampler: 'euler',
  scheduler: 'simple',
  steps: 6,
  cfg: 1,
  denoise: 1,
  model_revision: 'bacff39403ac8e4a4cb6e34d5a130455b3da3bf2',
  comfy_revision: '45eb6e6f954a532760b2226873a8c1a131043abd',
} as const;
export const MAX_EDIT_IMAGES = 16;
export const executionProfile = (request: {
  workflow: string;
  steps?: number;
  detail?: VideoDetail;
}) =>
  request.workflow === 'image-to-image'
    ? H3_EDIT_PROFILE
    : isVideoWorkflow(request.workflow)
      ? videoProfile(request)
      : 'krea-turbo-int8-v1';
export function supportsWorkflow(
  worker: { worker_class: string; workflows?: string[] },
  workflow: string,
) {
  return (
    workflowIds.some((item) => item === workflow) &&
    worker.worker_class === workerClassFor(workflow) &&
    (worker.workflows ? worker.workflows.includes(workflow) : workflow !== 'image-to-image')
  );
}
export function executionRoute(request: {
  workflow: string;
  references?: Array<{ role: string }>;
}) {
  return request.workflow === 'image-to-image' ? 'image-edit' : loraRoute(request);
}
export function loraRoute(request: {
  workflow: string;
  references?: Array<{ role: string }>;
}): 'image' | 'fl' | 'ref' {
  if (request.workflow === 'image-to-image') throw Error('Image editing does not support LoRAs.');
  return request.workflow === 'text-to-image'
    ? 'image'
    : (request.workflow === 'reference-to-video' && !request.references?.length) ||
        request.references?.some((ref) => ref.role === 'reference')
      ? 'ref'
      : 'fl';
}
