import { SeedError } from '../../shared/client-failure.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import sharp from 'sharp';
import { Type } from 'typebox';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { ffmpegPath as ffmpeg } from '../core/runtime.js';
import {
  requestMentionPattern,
  type ChatCard,
  type ChatMessage,
} from '../../shared/contracts/chat.js';
import { assetIds, latest, type ChatStore, type StoredChat } from './store.js';
import { requestOutputs, settingsOnlyMessage } from './context.js';
import type { ToolAsset } from './tool-inputs.js';
const exec = promisify(execFile);
const maxImages = 12;
type Asset = { id: string; kind: string; relative_path: string; metadata?: { duration?: number } };
type VisualRange = { start_seconds: number; duration_seconds: number; input_id?: string };
type Evidence = {
  asset_id: string;
  input_id?: string;
  timestamp_seconds?: number;
  type: 'image' | 'sampled_video_frame';
};
type UnavailableInput = {
  asset_id: string;
  input_id?: string;
  reason: 'visual_budget' | 'invalid_range' | 'unreadable';
};
type Sample = { asset: Asset; file: string; input_id?: string; times?: number[]; failed?: boolean };
type Unavailable = (
  sample: Pick<Sample, 'asset' | 'input_id'>,
  reason: UnavailableInput['reason'],
) => void;
/** Whether a clip is a finite, positive range that ends within its known source duration. */
const clipFits = (start: number, duration: number, source?: number) =>
  Number.isFinite(start) &&
  Number.isFinite(duration) &&
  start >= 0 &&
  duration > 0 &&
  (source === undefined || start + duration <= source + 0.001);
function samplesOf(
  data: string,
  assets: Asset[],
  ranges: Map<string, VisualRange | VisualRange[]>,
  unavailable: Unavailable,
) {
  const samples: Sample[] = [];
  for (const asset of assets) {
    if (!['image', 'video'].includes(asset.kind)) continue;
    const file = path.resolve(data, asset.relative_path);
    if (!file.startsWith(path.resolve(data) + path.sep)) unavailable({ asset }, 'unreadable');
    else if (asset.kind === 'image') samples.push({ asset, file });
    else {
      // A new source has no chosen clip yet: sample across its full known duration.
      // These remain sparse frames, not evidence that the whole video was watched.
      const clips: VisualRange[] = [
        ranges.get(asset.id) ?? {
          start_seconds: 0,
          duration_seconds: asset.metadata?.duration ?? 3,
        },
      ].flat();
      const seen = new Set<string>();
      for (const { start_seconds: start, duration_seconds: duration, input_id } of clips) {
        const key = JSON.stringify([input_id, start, duration]);
        if (seen.has(key)) continue;
        seen.add(key);
        if (!clipFits(start, duration, asset.metadata?.duration))
          unavailable({ asset, input_id }, 'invalid_range');
        else
          samples.push({
            asset,
            file,
            input_id,
            times: [start, start + duration / 2, start + Math.max(0, duration - 0.15)],
          });
      }
    }
  }
  return samples;
}
async function frame(file: string, time?: number) {
  if (time === undefined)
    return sharp(file)
      .rotate()
      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
  if (!ffmpeg) throw new SeedError('Video sampling unavailable');
  const { stdout } = await exec(
    ffmpeg,
    [
      ...`-hide_banner -loglevel error -nostdin -ss ${time} -i`.split(' '),
      file,
      ...'-frames:v 1 -vf scale=768:768:force_original_aspect_ratio=decrease'.split(' '),
      ...'-f image2pipe -vcodec mjpeg pipe:1'.split(' '),
    ],
    { encoding: 'buffer', maxBuffer: 3 * 1024 * 1024, timeout: 20000, windowsHide: true },
  );
  if (!stdout.length) throw new SeedError('No frame');
  return stdout;
}

/** Sample one frame per input before spending the remaining budget on extra frames. */
export async function visualContext(
  data: string,
  assets: Asset[],
  ranges: Map<string, VisualRange | VisualRange[]> = new Map(),
) {
  const images: ImageContent[] = [],
    evidence: Evidence[] = [],
    unavailableInputs: UnavailableInput[] = [];
  // Each input is reported once, with the first reason it became unavailable.
  const unavailable: Unavailable = ({ asset, input_id }, reason) => {
    if (!unavailableInputs.some((v) => v.asset_id === asset.id && v.input_id === input_id))
      unavailableInputs.push({ asset_id: asset.id, ...(input_id ? { input_id } : {}), reason });
  };
  const samples = samplesOf(data, assets, ranges, unavailable);
  for (let pass = 0; pass < 3; pass++)
    for (const sample of samples) {
      if (sample.failed || (!sample.times && pass > 0)) continue;
      if (images.length >= maxImages) {
        if (pass === 0) unavailable(sample, 'visual_budget');
        continue;
      }
      const time = sample.times?.[pass];
      try {
        const bytes = await frame(sample.file, time);
        images.push({ type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64') });
        evidence.push({
          asset_id: sample.asset.id,
          ...(sample.input_id ? { input_id: sample.input_id } : {}),
          ...(time === undefined
            ? { type: 'image' as const }
            : { timestamp_seconds: time, type: 'sampled_video_frame' as const }),
        });
      } catch {
        sample.failed = true;
        unavailable(sample, 'unreadable');
      }
    }
  return {
    images,
    evidence,
    unavailable: [...new Set(unavailableInputs.map((value) => value.asset_id))],
    unavailable_inputs: unavailableInputs,
  };
}

const ReadInput = Type.Object(
  {
    asset: Type.String({
      minLength: 1,
      description:
        'Copy a supplied asset handle or known asset id. Do not use Picture/Video prompt labels.',
    }),
    start_seconds: Type.Optional(
      Type.Number({ minimum: 0, description: 'Video only: source clip start in seconds.' }),
    ),
    duration_seconds: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        description: 'Video only: source clip duration. Omit to inspect the remaining source.',
      }),
    ),
  },
  { additionalProperties: false },
);
function inspectedRange(
  asset: Asset,
  start = 0,
  duration = asset.metadata?.duration === undefined ? undefined : asset.metadata.duration - start,
): VisualRange {
  if (asset.kind === 'image')
    throw new SeedError('Clip times apply only to video. Omit both for an image.');
  if (duration === undefined || !clipFits(start, duration))
    throw new SeedError(
      'Provide a nonnegative numeric start_seconds and positive numeric duration_seconds.',
    );
  if (!clipFits(start, duration, asset.metadata?.duration))
    throw new SeedError(
      `The clip exceeds this source's ${asset.metadata?.duration} second duration. Choose a range within the source.`,
    );
  return { start_seconds: start, duration_seconds: duration };
}
/** Construct once per agent run so the inspection budget cannot reset between calls. */
export function createReadInputTool(options: {
  data: string;
  assets: Array<ToolAsset & { aliases?: string[] }>;
  getAsset: (id: string) => Asset | undefined;
}): AgentTool<typeof ReadInput, object> {
  let inspections = 0,
    returnedFrames = 0;
  const inspected = (handle: string) => {
    const [id, other] = new Set(
      options.assets
        .filter((a) => a.handle === handle || a.asset_id === handle || a.aliases?.includes(handle))
        .map((a) => a.asset_id),
    );
    if (!id || other)
      throw new SeedError('Unknown or ambiguous asset. Copy a supplied asset handle.');
    const asset = options.getAsset(id);
    if (!asset) throw new SeedError('This input is no longer available.');
    if (!['image', 'video'].includes(asset.kind))
      throw new SeedError(
        'This tool can inspect images and video frames only. It cannot listen to audio.',
      );
    return asset;
  };
  return {
    name: 'read_input',
    label: 'Inspect input',
    description:
      'Inspect an attached image or sample a specific video clip when the overview frames are not enough to understand the requested scene or action. Optional; do not call before every request. Returns a few timestamped frames, not continuous video or audio. At most three inspections per turn.',
    parameters: ReadInput,
    execute: async (_call, input) => {
      if (inspections >= 3 || returnedFrames >= 12)
        throw new SeedError(
          'Inspection budget reached. Use the frames already returned; at most three inspections and twelve frames are allowed per turn.',
        );
      inspections++;
      const asset = inspected(input.asset);
      const range =
        input.start_seconds !== undefined || input.duration_seconds !== undefined
          ? inspectedRange(asset, input.start_seconds, input.duration_seconds)
          : undefined;
      // Each inspection returns at most three images. Repeated inspections consume the same budget.
      const visual = await visualContext(
        options.data,
        [asset],
        new Map(range ? [[asset.id, range]] : []),
      );
      const images = visual.images.slice(0, 12 - returnedFrames);
      returnedFrames += images.length;
      const details = {
        ok: images.length > 0,
        asset_id: asset.id,
        kind: asset.kind,
        source_duration_seconds: asset.metadata?.duration,
        ...(range ? { requested_range: range } : {}),
        visual_evidence_in_order: visual.evidence.slice(0, images.length),
        unavailable_inputs: visual.unavailable_inputs,
        evidence_note:
          'These are sampled still frames, not a continuous video. Events between samples may be missing. Audio has not been supplied; do not claim to hear it.',
        remaining_inspections: 3 - inspections,
        remaining_frame_budget: 12 - returnedFrames,
      };
      if (!images.length)
        throw new SeedError(
          JSON.stringify({
            ...details,
            error:
              "No readable visual evidence was returned. Do not infer this input's appearance.",
          }),
        );
      return { content: [{ type: 'text', text: JSON.stringify(details) }, ...images], details };
    },
  };
}

/** The attachments a turn shows the agent: new, mentioned and request inputs, or else the
 * latest attachments, unless the message only changes settings. */
export function selectedAssets(
  store: ChatStore,
  chat: StoredChat,
  batch: ChatMessage[],
  requests: ChatCard[],
  recent?: ChatCard[],
) {
  const assets = [...new Set(batch.flatMap((m) => m.assets))];
  const mentioned = batch.flatMap((m) => m.mention_bindings?.map((b) => b.asset_id) ?? []);
  const text = batch.map((m) => m.text).join('\n');
  const settingsOnly = settingsOnlyMessage(
    text.replace(new RegExp(requestMentionPattern, 'g'), ''),
  );
  const cards = requests.length ? requests : (recent ?? []);
  const inherited = settingsOnly ? [] : cards.flatMap((c) => assetIds(latest(c).request));
  const priorInputs =
    recent && !requests.length && !assets.length && !inherited.length && !settingsOnly
      ? (chat.messages.filter((m) => m.role === 'user' && m.assets.length).at(-1)?.assets ?? [])
      : [];
  const referenced = [...assets, ...mentioned];
  if (requests.length) referenced.push(...inherited);
  const selected = [...new Set([...assets, ...mentioned, ...inherited, ...priorInputs])];
  store.assertAssets(chat, selected);
  if (selected.filter((asset) => store.jobs.media.get(asset)?.kind === 'image').length > 9)
    throw new SeedError('Choose at most nine images for this message.');
  const jobs = settingsOnly || !cards.length ? [] : store.chatJobs(chat);
  const results = cards.flatMap((card) =>
    requestOutputs(card, jobs).map((asset, index, outputs) => ({
      asset,
      request: card.id,
      number: index + 1,
      total: outputs.length,
    })),
  );
  return {
    selected: [...new Set([...selected, ...results.map((r) => r.asset)])],
    referenced,
    assets,
    text,
    results,
  };
}

export function sampleInputs(store: ChatStore, selected: string[], contextCards: ChatCard[]) {
  // Sample the clips the context requests chose from each video.
  const ranges = new Map<string, VisualRange[]>();
  for (const ref of contextCards.flatMap((c) => latest(c).request.references ?? []))
    if (ref.range)
      ranges.set(ref.asset_id, [
        ...(ranges.get(ref.asset_id) ?? []),
        { ...ref.range, input_id: ref.id },
      ]);
  return visualContext(
    store.paths.data,
    selected.map((assetId) => store.jobs.media.get(assetId)).filter((asset) => asset !== null),
    ranges,
  );
}
/** Each picture after a line that says what it is. */
export function labelled(
  visual: Awaited<ReturnType<typeof sampleInputs>>,
  results: ReturnType<typeof selectedAssets>['results'],
  assets: ToolAsset[],
) {
  return visual.images.flatMap((image, i) => {
    const seen = visual.evidence[i];
    const handle = assets.find((a) => a.asset_id === seen?.asset_id)?.handle ?? '';
    const result = results.find((r) => r.asset === seen?.asset_id);
    const what = result
      ? `Finished result ${result.number} of ${result.total} of request ${result.request} (${handle})`
      : `Input ${handle}`;
    const time = seen?.timestamp_seconds;
    return [
      {
        type: 'text' as const,
        text: `${what}${time === undefined ? '' : `, frame at ${time.toFixed(1)}s`}:`,
      },
      image,
    ];
  });
}
