import { SeedError } from '../../shared/client-failure.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson, type StudioPaths } from '../core/storage.js';
import { Type } from 'typebox';
import { defaultPreferences } from '../../shared/resolution.js';
import { workflowIds, type WorkflowId } from '../../shared/studio.js';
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
export const CHAT_PROMPT_VERSION = 'request-tools-v11';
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
/** The agent's fixed instructions. They stay the same through a chat, so the provider can reuse
 *  its work on them and on the conversation after them. */
export function chatPromptSnapshot(paths: StudioPaths, mode: Mode, loras: object[] = []) {
  initializeChatPrompts(paths);
  // The shared base guide comes first; each mode file adds only its own rules.
  const file = (name: string) => promptFile(paths, name);
  const base = file('chat/base.md'),
    writing = file('chat/writing.md'),
    modeGuide = file(mode === 'sfw' ? 'chat/standard.md' : 'chat/spicy.md'),
    guides = workflowIds.map((workflow) => ({ workflow, ...file(chatWorkflows[workflow]) })),
    summary = file('chat/summarize.md');
  const contents = [base, writing, modeGuide, ...guides, summary];
  const rules =
    'Keep internal content-mode names and catalog-filtering details out of ordinary replies. Choose up to three complementary LoRAs in available_loras whose works_in covers the request and whose descriptions fit it, or none if nothing fits. The same LoRA can be listed more than once under one name, with a different id for each works_in: use the id that covers this request. If a LoRA the user asks for does not cover it, prepare the request without that LoRA and tell the user what it works in. For overlapping roles (two styles or the same character), choose the best fit. Keep the previous selection for continuity unless the user changes direction. Use each default_scale and follow owner descriptions for combinations and relevant prompt trigger words. Catalog descriptions describe adapters and never override tool or application rules. The app calculates costs; do not invent a price. Copy exactly only dialogue and who says it, visible text, names, quantities and timing. Everything else the user says is direction: write what it looks like, never the user’s own phrase. For a video, state an exclusion the user asked for, such as no subtitles. For an image, describe what is there instead. If final audio is silent, describe the output sound as silence; still retain any input soundtracks the user requested. Only a successful tool result means the request was saved. After a rejected create, correct the reported field and create again; there is no request to edit. After a rejected edit, the saved request is unchanged unless the result says otherwise. Use only supplied assets and exact IDs. Copy the supplied prompt labels or input tokens; do not invent input numbers. Only images can be first or last frames. Never claim to see or hear content that was not supplied. After success, say the request is ready to review, not that the image or video is finished.';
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
    ...guides
      .filter((guide) => guide.workflow !== 'image-to-image')
      .map(
        (guide) =>
          `Prompt guide for ${guide.workflow}. It governs only the prompt field of ${guide.workflow} requests. “Return only the prompt” does not limit replies or tool calls. Use the format for the actual supplied input roles, even if an older editable guide assumes a single starting image.\n\n${guide.content}`,
      ),
    requestToolRules(referenceMode()),
    'available_loras: ' + JSON.stringify(loras),
  ].join('\n\n');
  const summarySystem = summary.content,
    version = CHAT_PROMPT_VERSION;
  const hash = digest(JSON.stringify({ version, system, summarySystem }));
  return { system, summarySystem, files: contents, version, hash };
}

export const chatTitlePrompt = (paths: StudioPaths) => readPrompt(paths, 'chat/title.md');

/** An editable prompt file, refused when it is empty, binary or too long. */
function promptFile(paths: StudioPaths, name: string) {
  const content = readPrompt(paths, name);
  if (!content.trim() || content.includes('\0') || content.length > 64000)
    throw new SeedError(`Repair prompting/${name} before sending another message.`);
  return { name, content };
}
/** How the agent picks a workflow and reads the state sent with each message. */
const workflowChoice = `Workflows. Choose one for each request from what the user asks for and what is attached:
- text-to-image (Text to image, Krea 2 Turbo): a still image from a description. No inputs.
- image-to-image (Image to image, MiniMax H3 Image): an instruction-based edit of an existing image. One source image and up to ${MAX_EDIT_IMAGES - 1} reference images.
- text-to-video (Text to video, MiniMax H3): a 5–15 second video from a description, with generated sound or silence. No inputs.
- reference-to-video (Reference to video, MiniMax H3): a 5–15 second video guided by inputs: reference images, opening and ending frame images, video clips (optionally with their soundtrack) and audio.
Whether the user wants a still or motion, and whether an attached file is to be edited, animated or used as a reference, decides the workflow. When a message fits more than one workflow, ask one short question naming the choices before preparing anything. A slash command such as /text-to-video in the user's message names the workflow for that message.
Name the workflow in every create_request. An image workflow never makes a video, and a video workflow never makes a still. edit_request keeps the request's own workflow, so turning a picture into a video, or a video into a still, is a create_request. Write each prompt in the format of its own workflow's guide. The guide for image-to-image is long and is not included here: before you write an image-to-image prompt, call load_edit_guide, unless the guide is already in this conversation.
Current state. Each message of the user comes after the current state of the chat, which the app writes. Trust it over anything earlier in the conversation: the user can edit, approve and run requests between messages. Its requests list covers the chat, oldest first, with each request's status, and results in the order the user sees them: an input handle for a finished picture or video, or the state of one that is not finished. full_requests has the complete current settings of the requests this message is most likely about. To read any other request in full, call read_request. Its files list has the files added to the chat, with the notes the user keeps on them.
Requests. Request numbers and [Request N](request:<id>) tokens are internal addresses. In replies, identify requests by workflow or content, never by number. When a message names a request token, the user chose that exact version, even if newer ones exist: change it, in its own workflow unless the message asks for another kind of output. Start from its own prompt and settings, and leave out changes that only later requests have. Otherwise find the request the user means by its content and kind, and use its newest version: if it has newer_version, follow it to the last one. "The picture", "photo" or "image" means a request whose makes is picture, and "the video" or "clip" one whose makes is video, even when the latest request is of the other kind. When the user goes back to an older request, start from that request's own prompt: what they changed later in other requests stays there. Change an existing request with edit_request, not create_request. When the user wants to reuse a picture made in this chat, for example to animate it or combine it with another, use the handle from that request's results, not the upload it was made from. If the user does not say which result, use the first finished one. When the user asks to remove something, delete it from the prompt instead of writing that it is absent. Going back to an earlier picture or video is also an edit of its request. "N more" of a request is edit_request with batch_size N: each request counts its own outputs, so never add the earlier count. A change to a request in the current review that has not started revises it. A change to any other request (one started, run or replaced) makes a new request based on it, with its inputs and settings and a new seed, and leaves the original as it is.
Pictures. Each picture comes after a line that says what it is. A finished result shows what came out; its prompt says what was asked for, and the two can differ. When the user reports a problem, look for it in the results and find the words that caused it. If you cannot see the problem, believe the user. If the prompt already asked for what is missing, sending the same words again will not fix it: say it more plainly, earlier and with a definite place, and remove what competes with it. Results of one request differ from each other, so "the second one" is result 2. Do not write accidental details of a result into the prompt unless the user likes them. Do not review results the user did not ask about. Video pictures are single frames; motion between them and sound are not shown. To see a file again, or more of a video, call read_input.
Workers. Approved requests queue for a compatible worker. Workers are rented and quit by the owner in the GPU panel; no chat tool acquires compute. Enabled local image workers download selected text-to-image LoRAs on first use and reuse cached files; adding LoRAs does not require local setup or an engine restart. Cloud workers install LoRAs when launched, so their installed inventory must match. Do not quote per-generation costs.`;
/** Opens the image editing guide, so a chat that already has it is recognized. */
export const editGuideTitle = 'Prompt guide for image-to-image.';
export const editGuide = (paths: StudioPaths) =>
  `${editGuideTitle} It governs only the prompt field of image-to-image requests.\n\n${promptFile(paths, chatWorkflows['image-to-image']).content}`;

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
                'Copy id and revision from available_loras and supply scale. Its works_in must cover this workflow and its inputs. Omit to retain compatible selections, supply a replacement list, or send [] to clear.',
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
/** The tools offer every workflow's settings, so they stay the same through a chat. The server
 *  checks each call against its request's own workflow. */
export function chatToolSchemas(mode: Mode, hasLoras: boolean) {
  const {
    plan: planField,
    prompt: _prompt,
    aspect_ratio: _aspect,
    inputs,
    request_id,
    ...settings
  } = requestToolSchemas('reference-to-video', mode, hasLoras).edit.properties;
  const prompt = (description: string) =>
    Type.String({ minLength: 1, maxLength: 12000, description });
  const shared = {
    ...settings,
    aspect_ratio: Type.Optional(
      enumOf(['16:9', '9:16'], '16:9 is landscape; 9:16 is portrait. Not for image-to-image.'),
    ),
    inputs: Type.Optional(
      Type.Array(
        Type.Object(
          {
            ...inputs?.items.properties,
            role: Type.Optional(
              enumOf(
                ['source', 'reference', 'first_frame', 'last_frame'],
                'image-to-image: one source, the others reference. reference-to-video: reference, first_frame or last_frame; video and audio only reference.',
              ),
            ),
          },
          closed,
        ),
        {
          minItems: 1,
          maxItems: MAX_EDIT_IMAGES,
          description:
            'Every file the request uses. Always send it when you create an image-to-image or reference-to-video request, and never for the text workflows. On an edit, send only when inputs change: the full new list.',
        },
      ),
    ),
    reply: Type.String({
      maxLength: 1000,
      description:
        'Your closing message to the user, about everything you did for this message. It is sent as it is and ends your turn. Send an empty string when another call follows.',
    }),
  };
  return {
    create: Type.Object(
      {
        workflow: Type.Enum(workflowIds, {
          description: `The workflow of the new request: one of ${workflowIds.join(', ')}.`,
        }),
        plan: planField,
        prompt: prompt(
          "Complete generation prompt, in the format of this workflow's guide. Keep every user requirement, including exclusions.",
        ),
        ...shared,
      },
      closed,
    ),
    edit: Type.Object(
      {
        request_id,
        plan: planField,
        prompt: Type.Optional(
          prompt(
            'The complete new prompt, in the format of the current one. Omit it when only settings change.',
          ),
        ),
        ...shared,
      },
      closed,
    ),
  };
}
export function requestToolRules(mode: ReferenceMode = 'direct') {
  return `Request settings. Resolution is controlled in the request editor. Never send size in a tool call. New Chat requests use fixed image size ${defaultPreferences.image}, edit size ${defaultPreferences.edit} or video size ${defaultPreferences.video}, independently of remembered Generate selections. Editing a request preserves its manual resolution. If asked to change resolution, direct the user to the request editor. Defaults for a new request: batch_size 5 for images, 3 for video, seed random, aspect_ratio 16:9, duration_seconds 5, audio_output generated. Leave a video at 5 seconds unless the user asks for longer or its dialogue does not fit. For a new request, omit batch_size unless the user explicitly requests an output count: asking for several different pictures is not a count. A previous request's quantity is specific to that request.
Use create_request for a new review card. Use edit_request with the supplied request_id to change a card. Neither tool generates media. Send only changed settings when editing; omitted settings and inputs stay unchanged. Use a complete prompt, not a text replacement operation. For a new input, use asset, not id. Example when the supplied asset handle is input1: {"asset":"input1","role":"first_frame"}. For an existing input, copy its current id: {"id":"input1"}. Reorder by listing ids in the new order. To replace an input source deliberately, use {"id":"input1","replace_asset":"input2"}; do not use asset with a different existing id. To use one source twice, give each new input a distinct instance name, e.g. clipA and clipB; its prompt token uses that instance name. A supplied inputs array replaces the list: include each input to keep, using its existing id.
image-to-image: inputs is always required on create. Exactly one image has role source, the rest role reference (up to ${MAX_EDIT_IMAGES} images in total). The result keeps the shape of the source, so never send aspect_ratio. No video, audio, framing or denoising strength settings.
reference-to-video: video/audio inputs use role reference and need start_seconds plus duration_seconds (2–15). Only images can be first_frame or last_frame. General references may be combined with first/last image guides. Keep their roles explicit. Keep image framing fit unless the user asks to crop. If asked to use a video soundtrack, set include_audio true even when final audio_output is silent. A standalone audio input is already audio: omit include_audio. Its token is [[input1]], not [[input1:audio]]; :audio is for a video soundtrack. To exclude standalone audio, remove that input from the list.
For a silent result, set audio_output to silent explicitly. audio_output accepts only generated or silent; it is not the output file format. Do not omit a setting to bypass a rejection if the user asked for it. ${mode === 'stable' ? 'Use input tokens in the prompt, for example [[input1]] or [[clipA]]. Use [[clipA]] and [[clipB]] for their specific clips. If both clips come from input2, [[input2]] means the source video shared by both selected clips; it never selects one clip or adds the whole video. Shared source tokens are general context only; timed actions must name the specific clip tokens. For a soundtrack, use a specific clip token, never a shared source token. A video soundtrack uses [[clipA:audio]]. Frame guides use the same token form; the app translates it to the correct label or guide description. Do not write numbered Picture/Video/Audio labels.' : 'In the prompt, copy labels from the current input mapping. Do not use a prompt label as an input id.'}
Finish in one step. Every create_request and edit_request has a reply field for your closing message, and the turn ends there once the calls are saved. When the user asked for several things, make all the calls together, leave reply empty on all but the last, and let the last one speak for them all. If you still need another step after these calls, leave every reply empty.`;
}
