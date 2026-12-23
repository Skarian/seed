import { SeedError } from '../../shared/client-failure.js';
import type { InputReference } from '../../shared/contracts/generation.js';
import type { Jobs } from './jobs.js';
import { VideoRequestError } from '../requests/video.js';
import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdir, lstat, realpath, open, link, unlink, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type Database from 'better-sqlite3';
import { resolvePaths, type StudioPaths } from '../core/storage.js';
import { fileDigest } from '../core/runtime.js';
import { verify, type Media } from '../library/media.js';

/** Refuse redirects before following them, including Windows junctions, device paths and streams. */
async function localPath(paths: StudioPaths, value: string, create = false): Promise<string> {
  const windows = process.platform === 'win32';
  if (
    !path.isAbsolute(value) ||
    /^[\\/]{2}/.test(value) ||
    (windows &&
      (!/^[a-z]:[\\/]/i.test(value) ||
        value.slice(2).includes(':') ||
        value.split(/[\\/]/).some((s) => /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))))
  )
    throw new SeedError('Use an absolute local path.');
  const normalized = path.resolve(value);
  const root = path.parse(normalized).root;
  let current = root;
  for (const part of normalized.slice(root.length).split(path.sep)) {
    const next = path.join(current, part);
    const entry = await lstat(next).catch((error: unknown) => {
      if (create && error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return null;
      throw error;
    });
    if (!entry) break;
    if (entry.isSymbolicLink()) throw new SeedError('Use a path without links.');
    current = next;
  }
  const file = path.resolve(await realpath(current), path.relative(current, normalized));
  for (const dir of [...Object.values(paths), ...Object.values(resolvePaths())]) {
    const relative = path.relative(await realpath(dir).catch(() => dir), file);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
      throw new SeedError('Choose a location outside Seed storage.');
  }
  if (current !== normalized) {
    await mkdir(file, { recursive: true });
    return localPath(paths, file);
  }
  return file;
}

async function importInput(db: Database.Database, media: Media, value: string) {
  const id = randomUUID(),
    file = path.join(media.directory, id);
  const source = await localPath(media.paths, value);
  const info = await lstat(source);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 512 * 1024 * 1024)
    throw new SeedError('Choose a regular media file up to 512 MiB.');
  const kind = /\.(mp4|mov|webm|mkv|m4v)$/i.test(source)
    ? 'video'
    : /\.(wav|mp3|flac|ogg|m4a|aac)$/i.test(source)
      ? 'audio'
      : 'image';
  const handle = await open(source, 'r');
  try {
    const actual = await handle.stat();
    if (
      actual.size !== info.size ||
      actual.dev !== info.dev ||
      actual.ino !== info.ino ||
      actual.nlink !== 1
    )
      throw new SeedError('Input changed.');
    await pipeline(
      handle.createReadStream({ end: info.size - 1 }),
      createWriteStream(file, { flags: 'wx' }),
    );
    const metadata = {
      ...(await verify(kind, file, true)),
      mode: 'sfw',
      agent: 'input',
      size: info.size,
      sha256: await fileDigest(file),
    };
    db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
      id,
      kind,
      path.basename(source),
      path.relative(media.paths.data, file),
      JSON.stringify(metadata),
      new Date().toISOString(),
    );
    return { id, kind, file } as const;
  } catch (error) {
    await unlink(file).catch(() => {});
    throw error;
  } finally {
    await handle.close();
  }
}

/** Link a complete, private copy into place. link never replaces an existing directory entry. */
export async function saveAgentFile(
  paths: StudioPaths,
  directory: string,
  output?: { file: string; id: string },
) {
  const dir = await localPath(paths, directory, true);
  const temp = path.join(dir, '.seed-' + randomUUID());
  if (output) await copyFile(output.file, temp, constants.COPYFILE_EXCL);
  else await (await open(temp, 'wx')).close();
  try {
    if (!output) {
      await link(temp, temp + '.link');
      await unlink(temp + '.link');
      return dir;
    }
    for (let i = 0; ; i++) {
      const dest = path.join(dir, output.id + (i ? '-' + i : '') + path.extname(output.file));
      try {
        await link(temp, dest);
        return dest;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      }
    }
  } finally {
    await unlink(temp);
  }
}
export async function agentReference(
  db: Database.Database,
  jobs: Jobs,
  imports: { id: string; file: string }[],
  item: Pick<InputReference, 'role' | 'range' | 'include_audio'> &
    ({ job: string } | { path: string }),
  id: string,
): Promise<InputReference> {
  try {
    let asset;
    if ('job' in item) {
      const [job] = jobs.agentJobs([item.job]);
      const outputId = job?.agent && job.state === 'completed' && job.outputs[0];
      asset = outputId && jobs.media.get(outputId);
    } else {
      asset = await importInput(db, jobs.media, item.path);
      imports.push(asset);
    }
    if (!asset) throw new SeedError('Unavailable input.');
    return {
      id,
      asset_id: asset.id,
      kind: asset.kind,
      role: item.role,
      ...(item.range && { range: item.range }),
      ...(item.include_audio !== undefined && { include_audio: item.include_audio }),
    };
  } catch {
    throw new VideoRequestError([
      {
        field: id,
        message: 'Unavailable input.',
        fix: 'Use a completed agent job or a regular local media file outside Seed storage up to 512 MiB.',
      },
    ]);
  }
}
