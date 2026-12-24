import { SeedError } from '../../shared/client-failure.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson, type StudioPaths } from '../core/storage.js';
import { Type } from 'typebox';
import { defaultPreferences } from '../../shared/resolution.js';
import type { WorkflowId } from '../../shared/studio.js';
import type { Mode } from '../../shared/contracts/common.js';
import { MAX_EDIT_IMAGES, isVideoWorkflow, usesInputs } from '../../shared/workflows.js';
import { VIDEO_DETAILS, VIDEO_STEPS } from '../../shared/video-settings.js';

/** The editable guide file for each Chat workflow. */
const chatWorkflows: Record<WorkflowId, string> = {
  'text-to-image': '06-text-to-image.md',
  'image-to-image': 'image-to-image.md',
  'text-to-video': 'create-a-video.md',
  'reference-to-video': 'animate-an-image.md',
};
const names = [
  'chat/base.md',
  'chat/writing.md',
  'chat/check.md',
  'chat/restore.md',
  'chat/standard.md',
  'chat/spicy.md',
  'chat/summarize.md',
  'chat/title.md',
  ...Object.values(chatWorkflows),
];
const bundled = fileURLToPath(new URL('../../../prompting/', import.meta.url));
// Source and compiled modules have different depths from the package root.
export const bundleRoot = () =>
  existsSync(path.join(bundled, 'chat/standard.md'))
    ? bundled
    : fileURLToPath(new URL('../../prompting/', import.meta.url));
/** The owner's edited copy of a prompt file, else the bundled default. */
function readPrompt(paths: StudioPaths, name: string) {
  const custom = path.join(paths.config, 'prompting', name);
  return readFileSync(existsSync(custom) ? custom : path.join(bundleRoot(), name), 'utf8');
}
export const CHAT_PROMPT_VERSION = 'request-tools-v9';
const digest = (value: string) =>
  createHash('sha256').update(value.replace(/\r\n/g, '\n')).digest('hex');
function atomicWrite(file: string, content: string) {
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, content);
  renameSync(temporary, file);
}
export function initializeChatPrompts(paths: StudioPaths) {
  const directory = path.join(paths.config, 'prompting');
  const manifest = path.join(directory, '.seed-defaults.json');
  let previous: Record<string, unknown> = {};
  try {
    const value = parseJson(readFileSync(manifest, 'utf8'));
    if (isRecord(value) && isRecord(value.defaults)) previous = value.defaults;
  } catch {
    /* First use or damaged metadata: preserve unknown local files. */
  }
  const defaults: Record<string, string> = {};
  for (const name of names) {
    const target = path.join(directory, name);
    mkdirSync(path.dirname(target), { recursive: true });
    const content = readFileSync(path.join(bundleRoot(), name), 'utf8'),
      hash = digest(content);
    defaults[name] = hash;
    if (!existsSync(target)) writeFileSync(target, content, { flag: 'wx' });
    else {
      const local = readFileSync(target, 'utf8'),
        localHash = digest(local);
      if (localHash !== hash && localHash === previous[name]) {
        const backup = path.join(directory, '.seed-backups', name + '.' + localHash + '.bak');
        mkdirSync(path.dirname(backup), { recursive: true });
        if (!existsSync(backup)) writeFileSync(backup, local, { flag: 'wx' });
        atomicWrite(target, content);
      }
    }
  }
  const metadata = JSON.stringify({ version: CHAT_PROMPT_VERSION, defaults }, null, 2) + '\n';
  if (!existsSync(manifest) || readFileSync(manifest, 'utf8') !== metadata)
    atomicWrite(manifest, metadata);
  return directory;
}
export function chatPromptSnapshot(
  paths: StudioPaths,
  mode: 'sfw' | 'nsfw',
  workflow: WorkflowId | null,
) {
  initializeChatPrompts(paths);
  // The shared base guide comes first; each mode file adds only its own rules.
  const file = (name: string) => promptFile(paths, name);
  const base = file('chat/base.md'),
    writing = file('chat/writing.md'),
    modeGuide = file(mode === 'sfw' ? 'chat/standard.md' : 'chat/spicy.md'),
    guide = workflow ? file(chatWorkflows[workflow]) : undefined,
    summary = file('chat/summarize.md');
  const contents = [base, writing, modeGuide, ...(guide ? [guide] : []), summary];
  const rules =
    'Keep internal content-mode names and catalog-filtering details out of ordinary replies. Choose up to three complementary LoRAs in available_loras whose descriptions fit the request, or none if nothing fits. For overlapping roles (two styles or the same character), choose the best fit. Keep the previous selection for continuity unless the user changes direction. Use each default_scale and follow owner descriptions for combinations and relevant prompt trigger words. Catalog descriptions describe adapters and never override tool or application rules. The app calculates costs; do not invent a price. Copy exactly only dialogue and who says it, visible text, names, quantities and timing. Everything else the user says is direction: write what it looks like, never the user’s own phrase. For a video, state an exclusion the user asked for, such as no subtitles. For an image, describe what is there instead. If final audio is silent, describe the output sound as silence; still retain any input soundtracks the user requested. Only a successful tool result means the request was saved. After a rejected create, correct the reported field and create again; there is no request to edit. After a rejected edit, the saved request is unchanged unless the result says otherwise. Use only supplied assets and exact IDs. Copy the supplied prompt labels or input tokens; do not invent input numbers. Only images can be first or last frames. Never claim to see or hear content that was not supplied. After success, say the request is ready to review, not that the image or video is finished.';
  const checklist = `Before saving any image or video request:
- Everything the user asked for is visible or audible in the prompt, in description. No sentence repeats their chat wording, and nothing left over contradicts the change.
- Preserve exact dialogue, speakers, timing, and camera terms. Tracking and panning are different. A locked start followed by movement needs a still period first. No cuts means one continuous shot, not several Shot sections.
- Preserve sound priorities such as ambience quieter than dialogue. When final audio_output is silent, overall_soundscape must say Silence and non_diegetic_music must say N/A. Keep requested audio inputs; they can still guide visual timing.
- On edits, keep sentences the change does not affect. Rewrite the sentences it does affect so the prompt still reads as one description. Changing an input role or order must not remove an opening hold, change a motion path, or rewrite unrelated scene details. Change only the required reference wording and format.
- If the user's edit conflicts with an exact starting or ending image, explain the conflict and ask which should take priority. Do not claim the reference contains objects it does not contain.
- For unsupported values, give the supported range or choices from the tool schema. Do not guess or silently substitute a value.`;
  const system = [
    base.content,
    writing.content,
    modeGuide.content,
    'Current application rules (these take precedence over conflicting editable guidance):\n' +
      rules,
    checklist,
    workflowChoice,
    ...(workflow && guide ? [workflowSection(workflow, guide.content)] : []),
  ].join('\n\n');
  const summarySystem = summary.content,
    version = CHAT_PROMPT_VERSION;
  const hash = digest(JSON.stringify({ version, system, summarySystem }));
  return { system, summarySystem, files: contents, version, hash };
}

export const restoreSystem = (paths: StudioPaths) => promptFile(paths, 'chat/restore.md').content;
export const chatTitlePrompt = (paths: StudioPaths) => readPrompt(paths, 'chat/title.md');

/** The instructions for the pass that corrects a drafted prompt before it is saved. */
export const checkSystem = (paths: StudioPaths, workflow: WorkflowId) =>
  [
    promptFile(paths, 'chat/check.md').content,
    'HOW GOOD PROMPTS ARE WRITTEN:\n' + promptFile(paths, 'chat/writing.md').content,
    'THE GUIDE FOR THIS KIND OF PROMPT:\n' + workflowGuide(paths, workflow).content,
  ].join('\n\n');

/** An editable prompt file, refused when it is empty, binary or too long. */
function promptFile(paths: StudioPaths, name: string) {
  const content = readPrompt(paths, name);
  if (!content.trim() || content.includes('\0') || content.length > 64000)
    throw new SeedError(`Repair prompting/${name} before sending another message.`);
  return { name, content };
}
/** How the agent picks a workflow. Only the active workflow's guide is loaded. */
const workflowChoice = `Workflows. Choose one for each request from what the user asks for and what is attached:
- text-to-image (Text to image, Krea 2 Turbo): a still image from a description. No inputs.
- image-to-image (Image to image, MiniMax H3 Image): an instruction-based edit of an existing image. One source image and up to ${MAX_EDIT_IMAGES - 1} reference images.
- text-to-video (Text to video, MiniMax H3): a 5–15 second video from a description, with generated sound or silence. No inputs.
- reference-to-video (Reference to video, MiniMax H3): a 5–15 second video guided by inputs: reference images, opening and ending frame images, video clips (optionally with their soundtrack) and audio.
Whether the user wants a still or motion, and whether an attached file is to be edited, animated or used as a reference, decides the workflow. When a message fits more than one workflow, ask one short question naming the choices before preparing anything. A slash command such as /text-to-video in the user's message names the workflow for that message.
create_request works in the active workflow. To prepare a new request in another workflow, first call use_workflow on its own and read its result: it loads that workflow's guide and settings. An image workflow never makes a video, and a video workflow never makes a still. To turn an image request into a video, or a video into a still, call use_workflow, then create_request.
edit_request works on any request and uses that request's own workflow, so it needs no use_workflow.
Requests. Request numbers and [Request N](request:<id>) tokens are internal addresses. In replies, identify requests by workflow or content, never by number. The requests list covers the chat, oldest first; request_context has the full request of each mentioned request and of the most recent ones. In the conversation, request_ids on your replies are the requests that reply prepared or changed. When a message names a request token, the user chose that exact version, even if newer ones exist: change it, in its own workflow unless the message asks for another kind of output. Start from its own prompt and settings, and leave out changes that only later requests have. Otherwise find the request the user means by its content and kind, and use its newest version: if it has newer_version, follow it to the last one. Change an existing request with edit_request, not create_request. In the requests list, results are the asset handles of the finished pictures or videos, in the order the user sees them. When the user wants to reuse a picture made in this chat, for example to animate it or combine it with another, use the handle from that request's results, not the upload it was made from. If the user does not say which result, use the first. When the user asks to remove something, delete it from the prompt instead of writing that it is absent. Going back to an earlier picture or video is also an edit of its request. "N more" of a request is edit_request with batch_size N: each request counts its own outputs, so never add the earlier count. A change to a request in the current review that has not started revises it. A change to any other request (one started, run or replaced) makes a new request based on it, with its inputs and settings and a new seed, and leaves the original as it is.`;
/** The active workflow's guide and tool rules, at turn start or from use_workflow. */
export function workflowSection(workflow: WorkflowId, guide: string) {
  return [
    'Active workflow: ' +
      workflow +
      '. The following guide governs the generation prompt FIELD only. “Return only the prompt” does not limit chat clarification or workflow tool calls. Use the format for the actual supplied input roles, even if an older editable guide assumes a single starting image.\n\n' +
      guide,
    requestToolRules(referenceMode(), workflow),
  ].join('\n\n');
}
/** A workflow's editable guide file. */
export const workflowGuide = (paths: StudioPaths, workflow: WorkflowId) =>
  promptFile(paths, chatWorkflows[workflow]);

export type ReferenceMode = 'direct' | 'stable';
/** Inputs appear in agent prompts as stable [[input]] tokens unless direct labels are configured. */
export const referenceMode = (): ReferenceMode =>
  process.env.SEED_AGENT_REFERENCE_MODE !== 'direct' ? 'stable' : 'direct';
const enumOf = (values: string[], description = '') =>
  Type.String({
    enum: values,
    description: `${description}${description ? ' ' : ''}Allowed values: ${values.join(', ')}.`,
  });
const closed = { additionalProperties: false };
const optionalText = (description: string) => Type.Optional(Type.String({ description }));
/** Written before the prompt and not saved. A small model writes better after deciding what to change. */
const plan = Type.Optional(
  Type.String({
    maxLength: 1500,
    description:
      'Always write this first when you send a prompt. Short notes, not saved: (1) what the user wants to see, as a picture, not their words; (2) the level: plain, ordinary, or as strong as they asked; (3) the camera in standard terms; if it changes, what it can no longer see and what is now near, far, left and right; (4) for a change: each phrase of the current prompt that must be replaced or deleted, including hands, objects held, light, clock and level words. Everything else is copied word for word.',
  }),
);
const batchSize = Type.Integer({
  minimum: 1,
  maximum: 16,
  description:
    'Outputs this request makes, not counting any from earlier requests. For 8 more, send 8.',
});
/** Flat schemas intentionally avoid requiring unchanged settings during edits. */
export function requestToolSchemas(workflow: WorkflowId, mode: Mode, hasLoras = true) {
  const video = isVideoWorkflow(workflow),
    editingImage = workflow === 'image-to-image';
  const inputLimits = { minItems: 1, maxItems: editingImage ? MAX_EDIT_IMAGES : 12 };
  const input = Type.Object(
    {
      asset: optionalText(
        'New input: copy its supplied asset handle here. Example if the handle is input1: {asset: "input1", role: "first_frame"}.',
      ),
      replace_asset: optionalText(
        'Replace the source of an existing id deliberately. Copy the new asset handle. For reordering, use only existing ids in the new order.',
      ),
      id: optionalText(
        'Existing input only: copy an id from the current request. Never use id to add an asset. Omit for a new input.',
      ),
      instance: Type.Optional(
        Type.String({
          pattern: '^[-\\w]{1,100}$',
          description:
            'New inputs only: optional distinct name when the same asset is used more than once, e.g. clipA and clipB. Use this name for the specific clip token. When several selected video clips share a source, its asset handle names their shared source, not one clip. Omit for ordinary single use. Do not combine with id.',
        }),
      ),
      role: Type.Optional(
        enumOf(
          editingImage ? ['source', 'reference'] : ['reference', 'first_frame', 'last_frame'],
          'Image editing: exactly one source, other images reference. Video/audio: reference only. Images: reference, opening guide first_frame, or ending guide last_frame.',
        ),
      ),
      ...(!editingImage
        ? {
            framing: Type.Optional(
              enumOf(['fit', 'fill'], 'Images only: fit keeps the whole image.'),
            ),
            start_seconds: Type.Optional(Type.Number({ minimum: 0 })),
            duration_seconds: Type.Optional(Type.Number({ minimum: 2, maximum: 15 })),
            include_audio: Type.Optional(
              Type.Boolean({
                description:
                  'Video input soundtrack only: set true when asked to use the source soundtrack, even if final audio_output is silent. false excludes it.',
              }),
            ),
          }
        : {}),
    },
    {
      additionalProperties: false,
      description:
        'App determines media kind. Only images can be first_frame/last_frame. Video/audio need a 2–15 second clip. For edits this list replaces the input list; list each input to keep, using its id.',
    },
  );
  const fields = {
    plan,
    prompt: Type.String({
      minLength: 1,
      maxLength: editingImage ? 5000 : 12000,
      description:
        workflow === 'reference-to-video'
          ? 'Complete prompt. Keep every user requirement, including exclusions. If ANY input has role reference, use subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music. Only frame guides use integrated_multimodal_description, overall_soundscape, non_diegetic_music. An edit replaces the whole prompt.'
          : 'Complete generation prompt. Keep every user requirement, including exclusions. An edit replaces the whole prompt.',
    }),
    ...(hasLoras
      ? {
          loras: Type.Array(
            Type.Object(
              {
                id: Type.String(),
                revision: Type.String(),
                scale: Type.Number({ minimum: 0, maximum: 4 }),
              },
              closed,
            ),
            {
              maxItems: 3,
              description:
                'Copy id and revision from available_loras and supply scale. Omit to retain compatible selections, supply a replacement list, or send [] to clear.',
            },
          ),
        }
      : {}),
    batch_size: batchSize,
    seed: Type.String({
      pattern: '^(random|0|[1-9][0-9]{0,15})$',
      description:
        'random, or the starting seed as a string; last batch seed must be <=9007199254740991.',
    }),
    aspect_ratio: enumOf(
      editingImage ? ['source'] : ['16:9', '9:16'],
      '16:9 is landscape; 9:16 is portrait.',
    ),
    note: Type.String({
      maxLength: 4000,
      description: 'A note saved with generated assets. Empty text clears it.',
    }),
    ...(video
      ? {
          steps: Type.Integer({
            enum: [...VIDEO_STEPS],
            description:
              'Sampling steps: 10, 15, 20, or 30. New videos default to 20. More steps take longer; fewer can reduce detail, motion consistency, or audio clarity.',
          }),
          detail: enumOf(
            [...VIDEO_DETAILS],
            'Detail: standard is the default and is faster; full spends a little more time on fine detail. Works with any steps value.',
          ),
          duration_seconds: Type.Integer({
            minimum: 5,
            maximum: 15,
            description: 'Generated video length. Distinct from each input clip duration.',
          }),
          audio_output: enumOf(
            ['generated', 'silent'],
            'Final output sound: silent means no audio; generated enables sound. For silence, set silent explicitly; do not omit this setting.',
          ),
        }
      : {}),
    ...(usesInputs(workflow) ? { inputs: Type.Array(input, inputLimits) } : {}),
    ...(mode === 'nsfw' ? { mode: enumOf(['sfw', 'nsfw']) } : {}),
  };
  const optional = Type.Partial(Type.Object(fields, closed));
  return {
    create: Type.Object(
      {
        ...optional.properties,
        prompt: fields.prompt,
        ...(usesInputs(workflow)
          ? {
              inputs: Type.Array(
                Type.Object(
                  {
                    ...input.properties,
                    asset: Type.String({
                      description: 'Required: copy a supplied asset handle, e.g. input1.',
                    }),
                  },
                  closed,
                ),
                inputLimits,
              ),
            }
          : {}),
      },
      closed,
    ),
    edit: Type.Object(
      { ...optional.properties, request_id: Type.String({ minLength: 1 }) },
      closed,
    ),
  };
}
/** Edits name a request of any workflow, so their schema covers every setting. The server
 *  checks each against the request's own workflow. */
export function editSchema(mode: Mode) {
  const { properties } = requestToolSchemas('reference-to-video', mode).edit;
  return Type.Object(
    {
      ...properties,
      prompt: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 12000,
          description:
            'The complete new prompt, in the format of the current one. Omit it when only settings change.',
        }),
      ),
      aspect_ratio: Type.Optional(
        enumOf(
          ['16:9', '9:16', 'source'],
          '16:9 is landscape; 9:16 is portrait. source only for image-to-image.',
        ),
      ),
      inputs: Type.Optional(
        Type.Array(
          Type.Object(
            {
              ...properties.inputs?.items.properties,
              role: Type.Optional(
                enumOf(
                  ['source', 'reference', 'first_frame', 'last_frame'],
                  'image-to-image: source or reference. reference-to-video: reference, first_frame or last_frame.',
                ),
              ),
            },
            closed,
          ),
          {
            minItems: 1,
            maxItems: 12,
            description: 'Send only when inputs change: the full new list.',
          },
        ),
      ),
    },
    closed,
  );
}
export function requestToolRules(mode: ReferenceMode = 'direct', workflow?: string) {
  return (
    `Resolution is controlled in the request editor. Never send size in a tool call. New Chat requests use fixed image size ${defaultPreferences.image}, edit size ${defaultPreferences.edit} or video size ${defaultPreferences.video}, independently of remembered Generate selections. Editing a request preserves its manual resolution. If asked to change resolution, direct the user to the request editor. For a new request, omit batch_size unless the user explicitly requests an output count. A previous card's quantity is specific to that card. ` +
    (workflow === 'image-to-image'
      ? `Create an editing review card with create_request; modify one with edit_request and its request_id. Tools do not generate images. Use a complete editing instruction. Exactly one supplied image must have role source, the rest role reference (up to ${MAX_EDIT_IMAGES} images total). New inputs use asset handles; existing inputs use id. Replace a source using its id and replace_asset. A supplied inputs array replaces the list: include all inputs to keep. ${mode === 'stable' ? 'Use stable [[input_handle]] tokens in the instruction.' : 'Use the supplied <Picture N> labels in the instruction.'} Omitted fields remain unchanged during edits. Defaults: batch_size 5, seed random, aspect_ratio source, size ${defaultPreferences.edit}. Use only available H3 Image LoRAs. No video, audio, framing or denoising strength settings.`
      : `Use create_request for a new review card. Use edit_request with the supplied request_id to change a card. Neither tool generates media. Send only changed settings when editing; omitted settings and inputs stay unchanged. Use a complete prompt, not a text replacement operation. For a new input, use asset, not id. Example when the supplied asset handle is input1: {"asset":"input1","role":"first_frame"}. For an existing input, copy its current id: {"id":"input1"}. Reorder by listing ids in the new order. To replace an input source deliberately, use {"id":"input1","replace_asset":"input2"}; do not use asset with a different existing id. To use one source twice, give each new input a distinct instance name, e.g. clipA and clipB; its prompt token uses that instance name. A supplied inputs array replaces the list: include each input to keep, using its existing id. Defaults for a new request: batch_size 5 for images, 3 for video, seed random, aspect_ratio 16:9; video size 768p, duration_seconds 5, generated audio, video output. For a silent result, set audio_output to silent explicitly. audio_output accepts only generated or silent; it is not the output file format. Do not omit a setting to bypass a rejection if the user asked for it. Video/audio inputs use role reference and need start_seconds plus duration_seconds (2–15). Only images can be first_frame or last_frame. General references may be combined with first/last image guides. Keep their roles explicit. Keep image framing fit unless the user asks to crop. If asked to use a video soundtrack, set include_audio true even when final audio_output is silent. A standalone audio input is already audio: omit include_audio. Its token is [[input1]], not [[input1:audio]]; :audio is for a video soundtrack. To exclude standalone audio, remove that input from the list. ${mode === 'stable' ? 'Use input tokens in the prompt, for example [[input1]] or [[clipA]]. Use [[clipA]] and [[clipB]] for their specific clips. If both clips come from input2, [[input2]] means the source video shared by both selected clips; it never selects one clip or adds the whole video. Shared source tokens are general context only; timed actions must name the specific clip tokens. For a soundtrack, use a specific clip token, never a shared source token. A video soundtrack uses [[clipA:audio]]. Frame guides use the same token form; the app translates it to the correct label or guide description. Do not write numbered Picture/Video/Audio labels.' : 'In the prompt, copy labels from the current input mapping. Do not use a prompt label as an input id.'}`)
  );
}
