import { Previews } from './previews.js';
import { metadataSql } from '../core/db.js';
import { optional, type IdParams } from '../../shared/contracts/common.js';
import { StoredMetadata } from '../../shared/contracts/library.js';
import { assetOrganization } from './organization.js';

import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Server } from '@tus/server';
import { FileStore } from '@tus/file-store';
import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, statSync, statfsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import sharp from 'sharp';
import { Type, type Static } from 'typebox';
import { ffmpegPath as ffmpeg, ffprobePath, fileDigest } from '../core/runtime.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { SeedError } from '../../shared/client-failure.js';
import { conflict, errorMessage } from '../core/http.js';
import { parseJson, type StudioPaths } from '../core/storage.js';
const exec = promisify(execFile);
/** Metadata stored in `assets.metadata_json`; verification and probing add fields. */
export type AssetMetadata = Static<typeof StoredMetadata>;
/** Only Seed writes asset metadata, so metadata that does not match is damaged. */
const parseMetadata = (json: string) =>
  parseJson(json, StoredMetadata, 'The details of this saved file are damaged.');
type AssetRow = {
  id: string;
  kind: 'image' | 'video' | 'audio';
  name: string;
  relative_path: string;
  metadata_json: string;
  created_at: string;
};
/** A Library file with its parsed metadata, or null when there is none with this id. */
export function readAsset(db: Database.Database, id: string) {
  const row = db.prepare<[string], AssetRow>('SELECT * FROM assets WHERE id=?').get(id);
  return row ? { ...row, metadata: parseMetadata(row.metadata_json) } : null;
}
export async function verifyMediaTools(encoder = ffmpeg, inspector = ffprobePath) {
  if (!encoder || !existsSync(encoder) || !existsSync(inspector))
    throw new SeedError(
      'FFmpeg or FFprobe is missing. Reinstall Seed with npm install scripts enabled.',
    );
  try {
    for (const file of [encoder, inspector])
      await exec(file, ['-version'], { windowsHide: true, timeout: 10000, maxBuffer: 65536 });
  } catch {
    throw new SeedError(
      'Seed media tools could not run. Repair the FFmpeg/FFprobe installation before starting.',
    );
  }
}
/** The parts of `ffprobe -show_streams -show_format -of json` that Seed reads. */
const ProbeOutput = Type.Object({
  streams: Type.Array(
    Type.Object({
      codec_type: optional.string,
      avg_frame_rate: optional.string,
      width: optional.number,
      height: optional.number,
    }),
  ),
  format: Type.Object({ duration: optional.string, format_name: optional.string }),
});
export async function probe(file: string, localOnly = false) {
  const { stdout } = await exec(
    ffprobePath,
    [
      '-v',
      'error',
      ...(localOnly
        ? [
            '-protocol_whitelist',
            'file',
            '-format_whitelist',
            'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,wav,mp3,flac,ogg,aac',
          ]
        : []),
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      file,
    ],
    { maxBuffer: 2 * 1024 * 1024, timeout: 60000, windowsHide: true },
  );
  const data = parseJson(stdout, ProbeOutput, 'FFprobe returned an unexpected result.');
  const video = data.streams.find((s) => s.codec_type === 'video'),
    audio = data.streams.find((s) => s.codec_type === 'audio');
  const [numerator = 0, denominator = 0] = (video?.avg_frame_rate ?? '0/1').split('/').map(Number),
    fps = denominator ? numerator / denominator : 0;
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
/** Display width and height of an image file, after EXIF rotation. */
export async function orientedSize(file: string): Promise<[number, number]> {
  const m = await sharp(file, { limitInputPixels: false }).metadata();
  return (m.orientation ?? 0) >= 5 ? [m.height ?? 0, m.width ?? 0] : [m.width ?? 0, m.height ?? 0];
}
export async function transcode(args: string[]) {
  if (!ffmpeg) throw new SeedError('FFmpeg is unavailable.');
  await exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
    maxBuffer: 2 * 1024 * 1024,
    timeout: 300000,
    windowsHide: true,
  });
}
/** tus answers a thrown error with its `status_code` and `body`. */
const uploadError = (status_code: number, body: string) =>
  Object.assign(new SeedError(body), { status_code, body });
const containerTypes: Record<string, (kind: string) => string> = {
  mov: (kind) => kind + '/mp4',
  webm: (kind) => kind + '/webm',
  wav: () => 'audio/wav',
  mp3: () => 'audio/mpeg',
  flac: () => 'audio/flac',
  ogg: () => 'audio/ogg',
};
/** Decodes an uploaded file and describes it, or throws when it is not usable media. */
export async function verify(
  kind: string,
  file: string,
  localOnly = false,
): Promise<AssetMetadata> {
  if (kind === 'image') {
    const info = await sharp(file, { limitInputPixels: false }).metadata();
    const format = info.format === 'heif' ? 'heic' : info.format;
    if (!info.width || !info.height || !/^(jpeg|png|webp|gif|avif|heic|tiff)$/.test(format))
      throw new SeedError('Undecodable image.');
    const [width, height] = await orientedSize(file);
    return { width, height, mime_type: 'image/' + format };
  }
  const probed = await probe(file, localOnly);
  if (
    !probed.duration ||
    (kind === 'video' && !probed.has_video) ||
    (kind === 'audio' && !probed.has_audio)
  )
    throw new SeedError('Undecodable media.');
  const formats = probed.format.split(','),
    container = Object.keys(containerTypes).find((f) => formats.includes(f));
  return {
    ...probed,
    mime_type: container ? (containerTypes[container]?.(kind) ?? '') : 'application/octet-stream',
  };
}
export class Media {
  directory: string;
  private chain: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private activeUploads = new Set<string>();
  private reported = new Set<string>();
  private store?: FileStore;
  private db: Database.Database;
  private diagnostics?: Diagnostics;
  readonly previews: Previews;
  readonly paths: StudioPaths;
  constructor(db: Database.Database, paths: StudioPaths, diagnostics?: Diagnostics) {
    this.db = db;
    this.paths = paths;
    this.diagnostics = diagnostics;
    this.directory = path.join(paths.data, 'media/originals');
    mkdirSync(this.directory, { recursive: true });
    this.previews = new Previews(paths.data, paths.cache, (id, color) => {
      db.prepare(
        "UPDATE assets SET metadata_json=json_set(metadata_json,'$.dominant_color',?) WHERE id=?",
      ).run(color, id);
    });
  }
  /** The asset, or null. Damaged details throw, reported once by id because they can quote saved text. */
  get(id: string) {
    try {
      return readAsset(this.db, id);
    } catch (error) {
      if (!this.reported.has(id)) {
        this.reported.add(id);
        const data = { asset_id: id, error: 'The details of a saved file are damaged.' };
        this.diagnostics?.event({
          category: 'library',
          operation: 'asset.damaged',
          level: 'warn',
          data,
        });
      }
      throw error;
    }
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
  /** The path of a stored file. */
  original(relative: string) {
    const file = assetFile(this.paths.data, relative);
    if (!file) throw new SeedError('Invalid input path');
    return file;
  }
  register(app: FastifyInstance) {
    this.store = new FileStore({ directory: this.directory });
    const tus = new Server({
      path: '/api/v1/uploads',
      relativeLocation: true,
      datastore: this.store,
      namingFunction: () => randomUUID(),
      disableTerminationForFinishedUploads: true,
      onResponseError: (_req, error) => ({
        status_code: 'status_code' in error ? error.status_code : 500,
        body: errorMessage(error, 'Upload failed. Check the file and retry.'),
      }),
      onUploadCreate: (req, upload) => {
        if ((req.headers.get('x-seed-mode') ?? 'sfw') !== (upload.metadata?.mode ?? 'sfw'))
          throw uploadError(400, 'Invalid upload mode.');
        const kind = upload.metadata?.kind,
          size = upload.size ?? 0;
        if (
          !['image', 'video', 'audio'].includes(kind ?? '') ||
          !Number.isSafeInteger(size) ||
          size < 1
        )
          throw uploadError(400, 'Choose a supported media file.');
        const disk = statfsSync(this.paths.data);
        const available = disk.bavail * disk.bsize;
        const reservations = this.db
          .prepare<[], { id: string; size: number | null }>(
            `SELECT id,json_extract(${metadataSql()},'$.size') AS size FROM assets WHERE json_extract(${metadataSql()},'$.state')='uploading'`,
          )
          .all()
          .reduce((n, row) => {
            const f = path.join(this.directory, row.id);
            return n + Math.max(0, (row.size ?? 0) - (existsSync(f) ? statSync(f).size : 0));
          }, 0);
        if (size + reservations > available)
          throw uploadError(507, 'Not enough free disk space for this upload.');
        this.db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
          upload.id,
          kind,
          (upload.metadata?.filename ?? 'Upload').slice(0, 255),
          'media/originals/' + upload.id,
          JSON.stringify({
            state: 'uploading',
            size: upload.size,
            mime_type: upload.metadata?.filetype,
            mode: upload.metadata?.mode === 'nsfw' ? 'nsfw' : 'sfw',
          }),
          new Date().toISOString(),
        );
        return Promise.resolve({});
      },
      onUploadFinish: (_req, upload) => {
        this.mark(upload.id, { state: 'verifying' });
        void this.scan();
        return Promise.resolve({});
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
    const assetRoute = { config: { resource: 'assets' } } as const;
    app.all('/api/v1/uploads/*', assetRoute, handle);
    app.get<{ Params: IdParams }>('/api/v1/assets/:id', assetRoute, (req, reply) =>
      conflict(reply, 'asset_damaged', async () => {
        const item = await this.describe(req.params.id);
        return item
          ? {
              kind: item.kind,
              ...item.metadata,
              name: item.name,
              created_at: item.created_at,
              ...assetOrganization(this.db, item.id, false),
            }
          : reply.code(404).send({ error: { message: 'File not found.' } });
      }),
    );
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
        .prepare<[], { id: string }>(
          `SELECT id FROM assets WHERE json_extract(${metadataSql()},'$.state') IN ('uploading','verifying')`,
        )
        .all()) {
        let item;
        try {
          item = readAsset(this.db, row.id);
        } catch {
          this.damagedUpload(row.id);
          continue;
        }
        const file = path.join(this.directory, row.id);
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
          const metadata = await verify(item.kind, file);
          await this.previews.warm(item.id, item.relative_path, item.kind);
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
  /** Ends an upload whose details are damaged. Only its state changes; the details stay for review. */
  private damagedUpload(id: string) {
    // The parse error can quote the saved details, so report only the id.
    const data = { asset_id: id, error: 'The upload details are damaged.' };
    this.diagnostics?.event({
      category: 'library',
      operation: 'upload.damaged',
      level: 'warn',
      data,
    });
    this.db
      .prepare(
        "UPDATE assets SET metadata_json=json_set(metadata_json,'$.state','error','$.error',?) WHERE id=?",
      )
      .run('The details of this upload are damaged. Choose the file again.', id);
  }
}
