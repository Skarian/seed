// Turns a Library file into the exact input a generation graph loads.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { Type, type Static } from 'typebox';
import { InputReference } from '../../shared/contracts/generation.js';
import type { ResolutionSize } from '../../shared/contracts/generation.js';
import {
  editAuxiliarySize,
  editDimensions,
  isResolutionSize,
  resolveDimensions,
} from '../../shared/resolution.js';
import { fileDigest } from '../core/runtime.js';
import { orientedSize, transcode, type Media } from './media.js';

const text = Type.Optional(Type.String()),
  number = Type.Optional(Type.Number());
/** A reference prepared for one job: the file to upload and the size it was prepared at. */
export const PreparedReference = Type.Object({
  ...InputReference.properties,
  file: Type.String(),
  filename: Type.String(),
  sha256: Type.String(),
  width: number,
  height: number,
  audio_file: text,
  audio_filename: text,
  effective_frames: number,
});
export type PreparedReference = Static<typeof PreparedReference>;
/** A ready Library file: its path, content hash and probed media facts. */
type Source = { file: string; sha256?: string; duration?: number; has_audio?: boolean };

const key = (recipe: object) => createHash('sha256').update(JSON.stringify(recipe)).digest('hex');
/** Writes `file` once, through a temporary file. */
async function produce(
  file: string,
  write: (temporary: string) => Promise<unknown>,
  temporary = file + '.tmp',
) {
  if (existsSync(file)) return;
  await write(temporary);
  renameSync(temporary, file);
}

/**
 * Prepares `ref` for a job. `aspect` is `source` for image editing, or the video's
 * orientation; `seconds` is the video length and `size` the output resolution.
 */
export async function prepareReference(
  media: Media,
  ref: InputReference,
  aspect: string,
  seconds: number | undefined,
  size: ResolutionSize | typeof editAuxiliarySize = aspect === 'source'
    ? editAuxiliarySize
    : '768p',
): Promise<PreparedReference> {
  const qualify = process.env.SEED_QUALIFY_RESOLUTIONS === '1';
  if (
    size !== editAuxiliarySize &&
    !isResolutionSize(aspect === 'source' ? 'image' : 'video', size, qualify)
  )
    throw Error('Choose a supported resolution.');
  const item = await media.describe(ref.asset_id);
  if (!item || (item.metadata.state ?? 'ready') !== 'ready' || item.kind !== ref.kind)
    throw new Error('Wait for references to finish uploading.');
  const source = { ...item.metadata, file: media.original(item.relative_path) },
    folder = path.join(media.paths.data, 'media/prepared');
  mkdirSync(folder, { recursive: true });
  if (aspect === 'source') return prepareEditImage(ref, source, folder, size);
  if (size === editAuxiliarySize) throw Error('Choose a supported resolution.');
  if (seconds === undefined) throw Error('Choose a video length.');
  return prepareVideoInput(ref, source, folder, { aspect, seconds, size });
}

/** A Qwen edit input: the source at the chosen size, references at the auxiliary size. */
async function prepareEditImage(
  ref: InputReference,
  source: Source,
  folder: string,
  size: ResolutionSize | typeof editAuxiliarySize,
): Promise<PreparedReference> {
  if (ref.kind !== 'image') throw Error('Image editing accepts images only.');
  const { width, height } = editDimensions(
    ...(await orientedSize(source.file)),
    ref.role === 'source' ? size : editAuxiliarySize,
  );
  const filename = key({ source: source.sha256, width, height, recipe: 'qwen-edit-1' }) + '.png',
    file = path.join(folder, filename);
  await produce(
    file,
    (temporary) =>
      sharp(source.file, { limitInputPixels: 100_000_000 })
        .rotate()
        .resize(width, height, { fit: 'fill' })
        .png()
        .toFile(temporary),
    file + '.' + randomUUID() + '.tmp',
  );
  return { ...ref, file, filename, sha256: await fileDigest(file), width, height };
}

/** A MiniMax H3 input: a framed or reference image, or a 24 fps clip and its sound. */
async function prepareVideoInput(
  ref: InputReference,
  source: Source,
  folder: string,
  { aspect, seconds, size }: { aspect: string; seconds: number; size: ResolutionSize },
): Promise<PreparedReference> {
  const { width, height } = resolveDimensions('video', size, aspect);
  const name = key({
    ref,
    aspect,
    seconds,
    source: source.sha256,
    ...(ref.kind !== 'audio' ? { width, height } : {}),
    recipe: 5,
  });
  const extension = { image: '.png', video: '.mp4', audio: '.wav' }[ref.kind],
    filename = name + extension,
    file = path.join(folder, filename);
  const prepared = { ...ref, file, filename };
  if (ref.kind === 'image') {
    await produce(file, (temporary) => frameImage(ref, source, temporary, width, height));
    return { ...prepared, sha256: await fileDigest(file) };
  }
  const range = ref.range;
  if (
    !range ||
    range.start_seconds < 0 ||
    range.duration_seconds < 2 ||
    range.duration_seconds > 15 ||
    range.start_seconds + range.duration_seconds > Number(source.duration) + 0.01
  )
    throw new Error('Choose a valid 2–15 second reference range.');
  const input = ['-ss', String(range.start_seconds), '-i', source.file];
  const wav = (duration: number) => (temporary: string) =>
    transcode([
      ...input,
      '-t',
      String(duration),
      ...'-vn -ar 32000 -ac 2 -f wav'.split(' '),
      temporary,
    ]);
  if (ref.kind === 'audio') {
    await produce(file, wav(range.duration_seconds));
    return { ...prepared, sha256: await fileDigest(file) };
  }
  const frames = 17 * Math.floor((Math.min(range.duration_seconds, seconds) * 24 - 5) / 17) + 5;
  await produce(file, (temporary) =>
    transcode([
      ...input,
      '-vf',
      `fps=24,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
      '-frames:v',
      String(frames),
      ...'-an -c:v libx264 -crf 18 -pix_fmt yuv420p -f mp4'.split(' '),
      temporary,
    ]),
  );
  const sound = { audio_filename: name + '-audio.wav' };
  if (ref.include_audio) {
    if (!source.has_audio) throw new Error('This video has no audio track.');
    await produce(path.join(folder, sound.audio_filename), wav(frames / 24));
  }
  return {
    ...prepared,
    sha256: await fileDigest(file),
    ...(ref.include_audio ? { ...sound, audio_file: path.join(folder, sound.audio_filename) } : {}),
    effective_frames: frames,
  };
}

/** First and last frames fill or fit the output; reference images keep their own shape. */
async function frameImage(
  ref: InputReference,
  source: Source,
  temporary: string,
  width: number,
  height: number,
) {
  const base = sharp(source.file, { limitInputPixels: false }).rotate();
  if (ref.role !== 'reference')
    return base
      .resize(width, height, {
        fit: ref.framing === 'fill' ? 'cover' : 'contain',
        background: '#000000',
      })
      .png()
      .toFile(temporary);
  const [w, h] = await orientedSize(source.file);
  const scale = Math.min(1, Math.sqrt((width * height) / (w * h))),
    snap = (side: number) => Math.max(32, Math.round((side * scale) / 32) * 32);
  return base
    .resize({ width: snap(w), height: snap(h), fit: 'fill' })
    .png()
    .toFile(temporary);
}
