import type {
  InputReference,
  ImageSize,
  ResolutionSize,
} from '../../shared/contracts/generation.js';
export type { InputReference } from '../../shared/contracts/generation.js';
import type { IdParams, Mode } from '../../shared/contracts/common.js';
import type { SavedFrame } from '../../shared/contracts/library.js';
export type PreparedReference = InputReference & {
  file: string;
  filename: string;
  sha256: string;
  width?: number;
  height?: number;
  audio_file?: string;
  audio_filename?: string;
  effective_frames?: number;
};
import {
  editDimensions,
  isResolutionSize,
  resolveDimensions,
  editAuxiliarySize,
} from '../../shared/resolution.js';
import { assetOrganization } from './organization.js';

import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Server } from '@tus/server';
import { FileStore } from '@tus/file-store';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, existsSync, renameSync, statSync, statfsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import sharp, { type Metadata } from 'sharp';
import { ffmpegPath as ffmpeg, ffprobePath, fileDigest } from '../core/runtime.js';
import type { StudioPaths } from '../core/storage.js';
const exec = promisify(execFile);
/** Metadata stored in `assets.metadata_json`; verification and probing add fields. */
export type AssetMetadata = Omit<SavedFrame, 'id' | 'url' | 'time_seconds' | 'mode'> & {
  mode?: Mode;
  [field: string]: unknown;
};
type AssetRecord = {
  id: string;
  kind: 'image' | 'video' | 'audio';
  name: string;
  relative_path: string;
  metadata_json: string;
  created_at: string;
};
export async function verifyMediaTools(encoder = ffmpeg, inspector = ffprobePath) {
  if (!encoder || !existsSync(encoder) || !existsSync(inspector))
    throw new Error(
      'FFmpeg or FFprobe is missing. Reinstall Seed with npm install scripts enabled.',
    );
  try {
    for (const file of [encoder, inspector])
      await exec(file, ['-version'], { windowsHide: true, timeout: 10000, maxBuffer: 65536 });
  } catch {
    throw new Error(
      'Seed media tools could not run. Repair the FFmpeg/FFprobe installation before starting.',
    );
  }
}
export async function probe(file: string) {
  const { stdout } = await exec(
    ffprobePath,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
    { maxBuffer: 2 * 1024 * 1024, timeout: 60000, windowsHide: true },
  );
  type Stream = { codec_type?: string; avg_frame_rate?: string; width?: number; height?: number };
  const data: { streams: Stream[]; format: { duration?: string; format_name?: string } } =
    JSON.parse(stdout);
  const video = data.streams.find((s) => s.codec_type === 'video'),
    audio = data.streams.find((s) => s.codec_type === 'audio');
  const [numerator, denominator] = (video?.avg_frame_rate ?? '0/1').split('/').map(Number),
    fps = denominator ? numerator! / denominator : 0;
  return {
    duration: Number(data.format.duration || 0),
    width: video?.width,
    height: video?.height,
    ...(fps > 0 ? { fps } : {}),
    has_audio: Boolean(audio),
    has_video: Boolean(video),
    format: data.format.format_name || '',
  };
}
/** The resolved path of a stored asset, or null when it points outside the data folder. */
export const assetFile = (data: string, relative: string) => {
  const file = path.resolve(data, relative);
  return file.startsWith(path.resolve(data) + path.sep) ? file : null;
};
/** Display width and height, after EXIF rotation. */
const oriented = (m: Metadata): [number, number] =>
  (m.orientation ?? 0) >= 5 ? [m.height ?? 0, m.width ?? 0] : [m.width ?? 0, m.height ?? 0];
export async function transcode(args: string[]) {
  if (!ffmpeg) throw new Error('FFmpeg is unavailable.');
  await exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
    maxBuffer: 2 * 1024 * 1024,
    timeout: 300000,
    windowsHide: true,
  });
}
export class Media {
  directory: string;
  private chain: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private activeUploads = new Set<string>();
  private store?: FileStore;
  private db: Database.Database;
  private paths: StudioPaths;
  constructor(db: Database.Database, paths: StudioPaths) {
    this.db = db;
    this.paths = paths;
    this.directory = path.join(paths.data, 'media/originals');
    mkdirSync(this.directory, { recursive: true });
  }
  get(id: string) {
    const row = this.db.prepare<[string], AssetRecord>('SELECT * FROM assets WHERE id=?').get(id);
    if (!row) return null;
    const metadata: AssetMetadata = JSON.parse(row.metadata_json);
    return { ...row, metadata };
  }
  async describe(id: string) {
    const item = this.get(id);
    if (
      item &&
      item.kind !== 'image' &&
      (item.metadata.state ?? 'ready') === 'ready' &&
      (!item.metadata.duration || typeof item.metadata.has_audio !== 'boolean')
    ) {
      const info = await probe(this.original(item.relative_path));
      this.mark(id, info);
      item.metadata = { ...item.metadata, ...info };
    }
    return item;
  }
  private original(relative: string) {
    const file = assetFile(this.paths.data, relative);
    if (!file) throw new Error('Invalid input path');
    return file;
  }
  async register(app: FastifyInstance) {
    this.store = new FileStore({ directory: this.directory });
    const tus = new Server({
      path: '/api/v1/uploads',
      relativeLocation: true,
      datastore: this.store,
      namingFunction: () => randomUUID(),
      disableTerminationForFinishedUploads: true,
      onUploadCreate: async (_req, upload) => {
        const kind = upload.metadata?.kind;
        if (
          !['image', 'video', 'audio'].includes(kind ?? '') ||
          !Number.isSafeInteger(upload.size) ||
          upload.size! < 1
        )
          throw { status_code: 400, body: 'Choose a supported media file.' };
        const disk = statfsSync(this.paths.data);
        const available = Number(disk.bavail) * Number(disk.bsize);
        const reservations = this.db
          .prepare<[], { id: string; metadata_json: string }>(
            "SELECT id,metadata_json FROM assets WHERE json_extract(metadata_json,'$.state')='uploading'",
          )
          .all()
          .reduce((n, row) => {
            const m: AssetMetadata = JSON.parse(row.metadata_json);
            const f = path.join(this.directory, row.id);
            return n + Math.max(0, Number(m.size) - (existsSync(f) ? statSync(f).size : 0));
          }, 0);
        if (upload.size! + reservations > available)
          throw { status_code: 507, body: 'Not enough free disk space for this upload.' };
        this.db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
          upload.id,
          kind,
          String(upload.metadata?.filename ?? 'Upload').slice(0, 255),
          'media/originals/' + upload.id,
          JSON.stringify({
            state: 'uploading',
            size: upload.size,
            mime_type: upload.metadata?.filetype,
            mode: upload.metadata?.mode === 'nsfw' ? 'nsfw' : 'sfw',
          }),
          new Date().toISOString(),
        );
        return {};
      },
      onUploadFinish: async (_req, upload) => {
        this.mark(upload.id, { state: 'verifying' });
        void this.scan();
        return {};
      },
    });
    app.addContentTypeParser('application/offset+octet-stream', (_request, _payload, done) =>
      done(null),
    );
    const handle = async (
      req: FastifyRequest<{ Params: { '*'?: string } }>,
      reply: FastifyReply,
    ) => {
      const id = req.params['*'] ?? '';
      this.activeUploads.add(id);
      try {
        reply.hijack();
        await tus.handle(req.raw, reply.raw);
        if (req.method === 'DELETE' && reply.raw.statusCode === 204)
          this.mark(id, { state: 'error', error: 'Upload cancelled.' });
      } finally {
        this.activeUploads.delete(id);
      }
    };
    app.all('/api/v1/uploads', handle);
    app.all('/api/v1/uploads/*', handle);
    app.get<{ Params: IdParams }>('/api/v1/assets/:id', async (req, reply) => {
      const item = await this.describe(req.params.id);
      return item
        ? {
            kind: item.kind,
            ...item.metadata,
            name: item.name,
            ...assetOrganization(this.db, item.id, false),
          }
        : reply.code(404).send({ error: { message: 'File not found.' } });
    });
    this.timer = setInterval(() => void this.scan(), 2000);
    void this.scan();
  }
  async close() {
    clearInterval(this.timer);
    await this.chain;
  }
  mark(id: string, fields: AssetMetadata) {
    const item = this.get(id);
    if (item)
      this.db
        .prepare('UPDATE assets SET metadata_json=? WHERE id=?')
        .run(JSON.stringify({ ...item.metadata, ...fields }), id);
  }
  scan() {
    const task = this.chain.then(async () => {
      for (const row of this.db
        .prepare(
          "SELECT id FROM assets WHERE json_extract(metadata_json,'$.state') IN ('uploading','verifying')",
        )
        .all() as { id: string }[]) {
        const item = this.get(row.id),
          file = path.join(this.directory, row.id);
        if (!item || this.activeUploads.has(row.id)) continue;
        const touched = existsSync(file) ? statSync(file).mtimeMs : Date.parse(item.created_at);
        if (item.metadata.state === 'uploading' && Date.now() - touched > 24 * 60 * 60 * 1000) {
          await this.store?.remove(row.id).catch(() => {});
          this.mark(row.id, {
            state: 'error',
            error: 'Upload expired after 24 hours without progress. Choose the file again.',
          });
          continue;
        }
        if (!existsSync(file) || statSync(file).size !== item.metadata.size) continue;
        try {
          let metadata: AssetMetadata;
          if (item.kind === 'image') {
            const info = await sharp(file, { limitInputPixels: false }).metadata();
            const format = info.format === 'heif' ? 'heic' : (info.format ?? '');
            const mime = /^(jpeg|png|webp|gif|avif|heic|tiff)$/.test(format)
              ? 'image/' + format
              : undefined;
            if (!info.width || !info.height || !mime) throw Error();
            const [width, height] = oriented(info);
            metadata = { width, height, mime_type: mime };
          } else {
            const probed = await probe(file);
            if (
              !probed.duration ||
              (item.kind === 'video' && !probed.has_video) ||
              (item.kind === 'audio' && !probed.has_audio)
            )
              throw Error();
            const formats = probed.format.split(',');
            const container = ['mov', 'webm', 'wav', 'mp3', 'flac', 'ogg'].find((f) =>
              formats.includes(f),
            );
            metadata = {
              ...probed,
              mime_type: !container
                ? 'application/octet-stream'
                : container === 'mov' || container === 'webm'
                  ? `${item.kind}/${container === 'mov' ? 'mp4' : 'webm'}`
                  : container === 'mp3'
                    ? 'audio/mpeg'
                    : 'audio/' + container,
            };
          }
          this.mark(item.id, { ...metadata, state: 'ready', sha256: await fileDigest(file) });
        } catch {
          this.mark(item.id, {
            state: 'error',
            error: 'This file could not be decoded. Choose another file.',
          });
          await this.store?.remove(item.id).catch(() => {});
        }
      }
    });
    this.chain = task.catch(() => {});
    return task;
  }
  async prepare(
    ref: InputReference,
    aspect: string,
    seconds: number,
    size: ResolutionSize | typeof editAuxiliarySize = aspect === 'source'
      ? editAuxiliarySize
      : '768p',
  ): Promise<PreparedReference> {
    if (
      size !== editAuxiliarySize &&
      !isResolutionSize(
        aspect === 'source' ? 'image' : 'video',
        size,
        process.env.SEED_QUALIFY_RESOLUTIONS === '1',
      )
    )
      throw Error('Choose a supported resolution.');
    const item = await this.describe(ref.asset_id);
    if (!item || (item.metadata.state ?? 'ready') !== 'ready' || item.kind !== ref.kind)
      throw new Error('Wait for references to finish uploading.');
    const original = this.original(item.relative_path),
      folder = path.join(this.paths.data, 'media/prepared');
    mkdirSync(folder, { recursive: true });
    const key = (recipe: object) =>
      createHash('sha256').update(JSON.stringify(recipe)).digest('hex');
    // Each prepared file is written once, through a temporary file.
    const produce = async (
      file: string,
      write: (temporary: string) => Promise<unknown>,
      temporary = file + '.tmp',
    ) => {
      if (existsSync(file)) return;
      await write(temporary);
      renameSync(temporary, file);
    };
    if (aspect === 'source') {
      if (ref.kind !== 'image') throw Error('Image editing accepts images only.');
      const base = sharp(original, { limitInputPixels: 100_000_000 }).rotate();
      const { width, height } = editDimensions(
        ...oriented(await base.metadata()),
        ref.role === 'source' ? (size as ImageSize) : editAuxiliarySize,
      );
      const filename =
          key({ source: item.metadata.sha256, width, height, recipe: 'qwen-edit-1' }) + '.png',
        file = path.join(folder, filename);
      await produce(
        file,
        (temporary) => base.resize(width, height, { fit: 'fill' }).png().toFile(temporary),
        file + '.' + randomUUID() + '.tmp',
      );
      return { ...ref, file, filename, sha256: await fileDigest(file), width, height };
    }
    if (size === editAuxiliarySize) throw Error('Choose a supported resolution.');
    const { width, height } = resolveDimensions('video', size, aspect);
    const name = key({
      ref,
      aspect,
      seconds,
      source: item.metadata.sha256,
      ...(ref.kind !== 'audio' ? { width, height } : {}),
      recipe: 5,
    });
    const filename =
        name + (ref.kind === 'image' ? '.png' : ref.kind === 'video' ? '.mp4' : '.wav'),
      file = path.join(folder, filename);
    let effective_frames: number | undefined,
      audio_file: string | undefined,
      audio_filename: string | undefined;
    if (ref.kind === 'image')
      await produce(file, async (temporary) => {
        const base = sharp(original, { limitInputPixels: false }).rotate();
        if (ref.role !== 'reference')
          return base
            .resize(width, height, {
              fit: ref.framing === 'fill' ? 'cover' : 'contain',
              background: '#000000',
            })
            .png()
            .toFile(temporary);
        const [w, h] = oriented(await base.metadata());
        const scale = Math.min(1, Math.sqrt((width * height) / (w * h))),
          snap = (side: number) => Math.max(32, Math.round((side * scale) / 32) * 32);
        return base
          .resize({ width: snap(w), height: snap(h), fit: 'fill' })
          .png()
          .toFile(temporary);
      });
    else {
      const range = ref.range;
      if (
        !range ||
        range.start_seconds < 0 ||
        range.duration_seconds < 2 ||
        range.duration_seconds > 15 ||
        range.start_seconds + range.duration_seconds > Number(item.metadata.duration) + 0.01
      )
        throw new Error('Choose a valid 2–15 second reference range.');
      const source = ['-ss', String(range.start_seconds), '-i', original];
      const wav = (duration: number) => (temporary: string) =>
        transcode([
          ...source,
          '-t',
          String(duration),
          ...'-vn -ar 32000 -ac 2 -f wav'.split(' '),
          temporary,
        ]);
      if (ref.kind === 'audio') await produce(file, wav(range.duration_seconds));
      else {
        const frames =
          17 * Math.floor((Math.min(range.duration_seconds, seconds) * 24 - 5) / 17) + 5;
        effective_frames = frames;
        await produce(file, (temporary) =>
          transcode([
            ...source,
            '-vf',
            `fps=24,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
            '-frames:v',
            String(frames),
            ...'-an -c:v libx264 -crf 18 -pix_fmt yuv420p -f mp4'.split(' '),
            temporary,
          ]),
        );
        if (ref.include_audio) {
          if (!item.metadata.has_audio) throw new Error('This video has no audio track.');
          audio_filename = name + '-audio.wav';
          audio_file = path.join(folder, audio_filename);
          await produce(audio_file, wav(frames / 24));
        }
      }
    }
    return {
      ...ref,
      file,
      filename,
      sha256: await fileDigest(file),
      audio_file,
      audio_filename,
      effective_frames,
    };
  }
}
