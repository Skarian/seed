import { SeedError } from '../../shared/client-failure.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { fileDigest as digest } from '../core/runtime.js';
import { assetFile, type Media, probe, readAsset, transcode } from './media.js';

// Called through the job mutation queue, so deleting the source cannot race extraction.
export async function pickFrame(
  db: Database.Database,
  media: Media,
  sourceId: string,
  seconds: number,
) {
  const { paths, previews } = media;
  const source = readAsset(db, sourceId);
  if (!source || source.kind !== 'video') throw new SeedError('Choose a saved video.');
  const { metadata } = source;
  if (metadata.state && metadata.state !== 'ready')
    throw new SeedError('Wait for the video to finish saving.');
  const original = assetFile(paths.data, source.relative_path);
  if (
    !original ||
    !existsSync(original) ||
    !realpathSync(original).startsWith(realpathSync(paths.data) + path.sep)
  )
    throw new SeedError('The video is no longer available.');
  const info = await probe(original);
  if (!info.has_video || !Number.isFinite(seconds) || seconds < 0 || seconds >= info.duration)
    throw new SeedError('Choose a frame within the video.');
  const time = Number(seconds.toFixed(6));
  const id =
    'frame-' +
    createHash('sha256')
      .update(JSON.stringify([sourceId, metadata.sha256, time]))
      .digest('hex')
      .slice(0, 32);
  const url = '/api/v1/assets/' + id + '/content?mode=' + (metadata.mode ?? 'sfw');
  const existing = readAsset(db, id);
  if (existing) return { id, url, time_seconds: time, ...existing.metadata };
  const file = path.join(paths.data, 'media/outputs', id + '.png'),
    temporary = file + '.tmp';
  try {
    // Accurate decoding from the original keeps its full dimensions and colour conversion.
    const output = '-map 0:v:0 -frames:v 1 -f image2 -c:v png'.split(' ');
    await transcode(['-i', original, '-ss', String(time), ...output, temporary]);
    const image = await sharp(temporary).metadata();
    if (!image.width || !image.height || image.format !== 'png')
      throw new SeedError('Could not read the selected frame.');
    renameSync(temporary, file);
    const saved = {
      state: 'ready' as const,
      mode: metadata.mode ?? 'sfw',
      mime_type: 'image/png',
      width: image.width,
      height: image.height,
      size: statSync(file).size,
      sha256: await digest(file),
      source_asset_id: sourceId,
      source_time_seconds: time,
    };
    const relative = path.relative(paths.data, file).split(path.sep).join('/');
    db.transaction(() => {
      db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
        id,
        'image',
        `${source.name} · ${time.toFixed(2)}s`,
        relative,
        JSON.stringify(saved),
        new Date().toISOString(),
      );
      const note = db
        .prepare<[string], { note: string }>('SELECT note FROM asset_notes WHERE id=?')
        .get(sourceId);
      if (note?.note) db.prepare('INSERT INTO asset_notes VALUES (?,?,0)').run(id, note.note);
    })();
    await previews.warm(id, relative, 'image');
    return { id, url, time_seconds: time, ...saved };
  } catch (error) {
    rmSync(temporary, { force: true });
    if (!db.prepare('SELECT 1 FROM assets WHERE id=?').get(id)) rmSync(file, { force: true });
    throw error;
  }
}
