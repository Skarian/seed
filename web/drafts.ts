import type {
  GenerationRequest,
  LoraSelection,
  ResolutionSize,
} from '../shared/contracts/generation.js';
import { patchGeneration } from '../shared/generation.js';
import { defaultPreferences } from '../shared/resolution.js';
import type { WorkflowId } from '../shared/studio.js';
import {
  DEFAULT_VIDEO_DETAIL,
  DEFAULT_VIDEO_STEPS,
  isVideoDetail,
  isVideoSteps,
} from '../shared/video-settings.js';
import { isVideoWorkflow } from '../shared/workflows.js';

/** One Generate draft per workflow, shared by both modes. `sourceJob` marks a branch. */
export type GenerationDraft = { request: GenerationRequest; sourceJob?: string };
export type GenerationDrafts = Record<WorkflowId, GenerationDraft>;

export function emptyDraft(workflow: WorkflowId): GenerationDraft {
  const base = { mode: 'sfw' as const, prompt: '', seed: 'random', count: 1 };
  if (workflow === 'image-to-image') {
    const output = { aspect: 'source' as const, size: defaultPreferences.image };
    return { request: { ...base, workflow, references: [], output } };
  }
  const video = isVideoWorkflow(workflow);
  const request: GenerationRequest = {
    ...base,
    workflow,
    loras: [],
    output: { aspect: '16:9', size: video ? defaultPreferences.video : defaultPreferences.image },
  };
  if (video) {
    request.output.duration_seconds = 5;
    Object.assign(request, {
      steps: DEFAULT_VIDEO_STEPS,
      detail: DEFAULT_VIDEO_DETAIL,
      audio: { output: 'generated' },
    });
  }
  return { request };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : {};
const text = (value: unknown, fallback: string) => (typeof value === 'string' ? value : fallback);
/** Unknown saved sizes are kept so the form can flag them rather than silently change them. */
const isSize = (value: unknown): value is ResolutionSize => typeof value === 'string';
const isLora = (value: unknown): value is LoraSelection => {
  const lora = record(value);
  return typeof lora.id === 'string' && typeof lora.revision === 'string';
};
/** A saved draft, normalised without losing the prompt. */
function restoreDraft(workflow: WorkflowId, saved: unknown): GenerationDraft {
  const entry = record(saved);
  const old = record(entry.request);
  const output = record(old.output);
  const fresh = emptyDraft(workflow).request;
  const count = Number(old.count);
  const duration = Number(output.duration_seconds);
  const between = (value: number, min: number, max: number) =>
    Number.isInteger(value) && value >= min && value <= max;
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const seeds = list(old.resolved_seeds).filter((seed) => typeof seed === 'string');
  const patch: Partial<GenerationRequest> = {
    prompt: text(old.prompt, ''),
    note: text(old.note, ''),
    target: old.target === 'local' || old.target === 'cloud' ? old.target : 'auto',
    count: between(count, 1, 16) ? count : 1,
    seed: text(old.seed, 'random'),
    output: {
      ...fresh.output,
      size: isSize(output.size) ? output.size : fresh.output.size,
      aspect: output.aspect === '9:16' ? '9:16' : '16:9',
    },
  };
  if (fresh.loras) patch.loras = list(old.loras).filter(isLora);
  if (isVideoWorkflow(workflow)) {
    if (patch.output) patch.output.duration_seconds = between(duration, 5, 15) ? duration : 5;
    patch.steps = isVideoSteps(old.steps) ? old.steps : DEFAULT_VIDEO_STEPS;
    patch.detail = isVideoDetail(old.detail) ? old.detail : DEFAULT_VIDEO_DETAIL;
    patch.audio = { output: record(old.audio).output === 'silent' ? 'silent' : 'generated' };
  }
  if (seeds.length === patch.count && seeds.length === list(old.resolved_seeds).length)
    patch.resolved_seeds = seeds;
  const sourceJob = typeof entry.sourceJob === 'string' ? entry.sourceJob : undefined;
  return { request: patchGeneration(fresh, patch), sourceJob };
}
/** Every workflow's saved draft, normalised. Anything unreadable starts empty. */
export function restoreDrafts(saved: unknown): GenerationDrafts {
  const entries = record(saved);
  const draft = (id: WorkflowId) => restoreDraft(id, entries[id]);
  return {
    'text-to-image': draft('text-to-image'),
    'image-to-image': draft('image-to-image'),
    'text-to-video': draft('text-to-video'),
    'reference-to-video': draft('reference-to-video'),
  };
}
/** Changing the count or seed drops the seeds a branch carried over. */
export function changeDraft(draft: GenerationDraft, patch: Partial<GenerationRequest>) {
  const request = patchGeneration(draft.request, patch);
  if (patch.seed !== undefined || patch.count !== undefined) delete request.resolved_seeds;
  return { ...draft, request };
}
