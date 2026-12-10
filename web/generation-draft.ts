import { isVideoWorkflow } from '../shared/workflows.js';
import type { GenerationRequest, ResolutionSize } from '../shared/contracts/generation.js';
import { patchGeneration } from '../shared/generation.js';
import { workflowIds, type WorkflowId } from '../shared/studio.js';
import { defaultPreferences } from '../shared/resolution.js';
import {
  DEFAULT_VIDEO_STEPS,
  isVideoSteps,
  isVideoDetail,
  DEFAULT_VIDEO_DETAIL,
} from '../shared/video-settings.js';

export type GenerationDraft = { request: GenerationRequest; sourceJob?: string };
export type GenerationDrafts = Record<WorkflowId, GenerationDraft>;
export type DraftAction =
  | { type: 'change'; workflow: WorkflowId; patch: Partial<GenerationRequest> }
  | { type: 'replace'; workflow: WorkflowId; draft: GenerationDraft }
  | { type: 'reset'; workflow: WorkflowId };

export function emptyGeneration(workflow: WorkflowId): GenerationDraft {
  if (workflow === 'image-to-image')
    return {
      request: {
        workflow,
        mode: 'sfw',
        prompt: '',
        seed: 'random',
        count: 1,
        references: [],
        output: { aspect: 'source', size: defaultPreferences.image },
      },
    };
  const video = isVideoWorkflow(workflow);
  return {
    request: {
      workflow,
      mode: 'sfw',
      prompt: '',
      count: 1,
      seed: 'random',
      loras: [],
      output: {
        aspect: '16:9',
        size: video ? defaultPreferences.video : defaultPreferences.image,
        ...(video ? { duration_seconds: 5 } : {}),
      },
      ...(video
        ? {
            steps: DEFAULT_VIDEO_STEPS,
            detail: DEFAULT_VIDEO_DETAIL,
            audio: { output: 'generated' },
          }
        : {}),
    },
  };
}

export function generationDraftReducer(
  state: GenerationDrafts,
  action: DraftAction,
): GenerationDrafts {
  if (action.type === 'reset')
    return { ...state, [action.workflow]: emptyGeneration(action.workflow) };
  if (action.type === 'replace') return { ...state, [action.workflow]: action.draft };
  const draft = state[action.workflow],
    request = patchGeneration(draft.request, action.patch);
  if (action.patch.seed !== undefined || action.patch.count !== undefined)
    delete request.resolved_seeds;
  return { ...state, [action.workflow]: { ...draft, request } };
}

/** Normalize persisted drafts without losing user prompts. */
export function restoreGenerationDrafts(saved: Record<string, any> = {}): GenerationDrafts {
  return Object.fromEntries(
    workflowIds.map((workflow) => {
      const entry = saved[workflow],
        old = entry?.request ?? {},
        fresh = emptyGeneration(workflow),
        video = isVideoWorkflow(workflow);
      const count =
        Number.isInteger(old.count) && old.count >= 1 && old.count <= 16 ? old.count : 1;
      const duration = Number(old.output?.duration_seconds);
      const request = patchGeneration(fresh.request, {
        ...fresh.request,
        prompt: typeof old.prompt === 'string' ? old.prompt : '',
        note: typeof old.note === 'string' ? old.note : '',
        target: ['auto', 'local', 'cloud'].includes(old.target) ? old.target : 'auto',
        count,
        seed: typeof old.seed === 'string' ? old.seed : 'random',
        loras: Array.isArray(old.loras) ? old.loras : [],
        output: {
          ...fresh.request.output,
          // Preserve unknown saved IDs too: the editor must flag them, not silently downgrade.
          size: (typeof old.output?.size === 'string'
            ? old.output.size
            : fresh.request.output.size) as ResolutionSize,
          aspect: old.output?.aspect === '9:16' ? '9:16' : '16:9',
          ...(video
            ? {
                duration_seconds:
                  Number.isInteger(duration) && duration >= 5 && duration <= 15 ? duration : 5,
              }
            : {}),
        },
        ...(video
          ? {
              steps: isVideoSteps(old.steps) ? old.steps : DEFAULT_VIDEO_STEPS,
              detail: isVideoDetail(old.detail) ? old.detail : DEFAULT_VIDEO_DETAIL,
              audio: {
                output: old.audio?.output === 'silent' ? 'silent' : 'generated',
              },
            }
          : {}),
        ...(old.resolved_seeds?.length === count ? { resolved_seeds: old.resolved_seeds } : {}),
      } as Partial<GenerationRequest>);
      return [
        workflow,
        { request, sourceJob: typeof entry?.sourceJob === 'string' ? entry.sourceJob : undefined },
      ];
    }),
  ) as GenerationDrafts;
}
