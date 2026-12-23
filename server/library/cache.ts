import { SeedError } from '../../shared/client-failure.js';
import type { FastifyInstance } from 'fastify';
import { realpath, unlink } from 'node:fs/promises';
import type { LibraryJobs } from './routes.js';
import type { Previews } from './previews.js';

import { assetFile } from './media.js';
import { setImmediate } from 'node:timers/promises';
import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { JobRecord } from '../../shared/contracts/jobs.js';
import { errorCode, type StudioPaths } from '../core/storage.js';

type Paths = Pick<StudioPaths, 'data' | 'cache'>;
export type CachedJob = JobRecord & {
  prepared?: { asset_id: string; file: string; audio_file?: string }[];
};
export type CacheJobs = { all(): CachedJob[]; isInFlight(id: string): boolean };
type Area = 'prepared' | 'previews';
export type CacheCleanupFailure = { area: Area; code: string };
const terminal = new Set(['completed', 'failed', 'cancelled']);
const prepared = /^([a-f0-9]{64}(?:-audio)?\.(?:png|mp4|wav))(?:\.(?:[a-f0-9-]{36}\.)?tmp)?$/;
const thumbnail = /^([\w-]+)-(?:384|1280)\.webp(?:\.part)?$/;
/** The prepared file a cache entry belongs to, or the asset a preview shows. */
const owner = (pattern: RegExp, name: string) => pattern.exec(name)?.[1];

function invalidEntry() {
  return Object.assign(
    new SeedError('A cached file has an unsafe location. Close apps using it and retry.'),
    { code: 'UNSAFE_CACHE_PATH' },
  );
}
function directory(paths: Paths, area: Area) {
  return area === 'prepared'
    ? path.join(paths.data, 'media', 'prepared')
    : path.join(paths.cache, 'previews');
}
function entries(paths: Paths, area: Area): string[] {
  const folder = directory(paths, area);
  try {
    const info = lstatSync(folder),
      root = realpathSync(area === 'prepared' ? paths.data : paths.cache) + path.sep;
    if (!info.isDirectory() || info.isSymbolicLink() || !realpathSync(folder).startsWith(root))
      throw invalidEntry();
    return readdirSync(folder);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}
function remove(paths: Paths, area: Area, name: string) {
  const folder = directory(paths, area),
    file = path.join(folder, name);
  try {
    const info = lstatSync(file);
    if (
      path.basename(name) !== name ||
      !info.isFile() ||
      info.isSymbolicLink() ||
      !realpathSync(file).startsWith(realpathSync(folder) + path.sep)
    )
      throw invalidEntry();
    unlinkSync(file);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}
function nameOf(paths: Paths, file: string | undefined) {
  if (!file) return null;
  const relative = path.relative(directory(paths, 'prepared'), path.resolve(file));
  return path.basename(relative) === relative && prepared.test(relative) ? relative : null;
}
function names(paths: Paths, ref: NonNullable<CachedJob['prepared']>[number]) {
  return [nameOf(paths, ref.file), nameOf(paths, ref.audio_file)].filter(
    (name): name is string => name !== null,
  );
}
const liveAssets = (db: Database.Database) =>
  new Set(
    db
      .prepare<[], { id: string }>('SELECT id FROM assets')
      .all()
      .map((row) => row.id),
  );
function retained(
  paths: Paths,
  jobs: CacheJobs,
  records: CachedJob[],
  live: Set<string>,
  excluding: Set<string>,
) {
  const keep = new Set<string>();
  for (const job of records) {
    const active = !terminal.has(job.state) || jobs.isInFlight(job.id);
    for (const ref of job.prepared ?? [])
      if (active || (live.has(ref.asset_id) && !excluding.has(ref.asset_id)))
        for (const name of names(paths, ref)) keep.add(name);
  }
  return keep;
}

export function busyAssets(jobs: CacheJobs, records: CachedJob[]) {
  const busy = new Set<string>();
  for (const job of records)
    if (!terminal.has(job.state) || jobs.isInFlight(job.id))
      for (const ref of [...(job.request?.references ?? []), ...(job.prepared ?? [])])
        busy.add(ref.asset_id);
  return busy;
}

/** Caller holds jobs.serialize and fences target previews. Cache failures precede original deletion. */
export function removeAssetCaches(
  db: Database.Database,
  paths: Paths,
  jobs: CacheJobs,
  assetIds: string[],
) {
  const targets = new Set(assetIds),
    records = jobs.all();
  const busy = busyAssets(jobs, records);
  if (assetIds.some((id) => busy.has(id)))
    throw new SeedError('A job still needs this file. Wait for it to finish.');
  const keep = retained(paths, jobs, records, liveAssets(db), targets),
    candidates = new Set(
      records
        .flatMap((job) => job.prepared ?? [])
        .filter((ref) => targets.has(ref.asset_id))
        .flatMap((ref) => names(paths, ref))
        .filter((name) => !keep.has(name)),
    );
  try {
    for (const name of entries(paths, 'prepared'))
      if (candidates.has(owner(prepared, name) ?? '')) remove(paths, 'prepared', name);
    for (const name of entries(paths, 'previews'))
      if (targets.has(owner(thumbnail, name) ?? '')) remove(paths, 'previews', name);
  } catch (error) {
    throw Object.assign(
      new SeedError('Could not remove a cached copy. Close apps using it and retry deletion.'),
      { code: errorCode(error) ?? 'CACHE_DELETE_FAILED' },
    );
  }
}

/** Disposable files only; invoke inside jobs.serialize, after deletion or before serving requests. */
export async function sweepMediaCaches(
  db: Database.Database,
  paths: Paths,
  jobs: CacheJobs,
  onFailure: (failure: CacheCleanupFailure) => void,
) {
  const live = liveAssets(db),
    keep = retained(paths, jobs, jobs.all(), live, new Set());
  const result = { removed: 0, failed: 0 };
  const failed = (area: Area, error: unknown) => {
    result.failed++;
    onFailure({ area, code: errorCode(error) ?? 'CACHE_DELETE_FAILED' });
  };
  for (const area of ['prepared', 'previews'] as const) {
    let files: string[];
    try {
      files = entries(paths, area);
    } catch (error) {
      failed(area, error);
      continue;
    }
    for (const name of files) {
      const asset = owner(thumbnail, name);
      const orphan =
        area === 'prepared'
          ? prepared.test(name) && !keep.has(name)
          : asset !== undefined && !live.has(asset);
      if (!orphan) continue;
      try {
        if (!remove(paths, area, name)) continue;
        result.removed++;
        if (result.removed % 32 === 0) await setImmediate();
      } catch (error) {
        failed(area, error);
      }
    }
  }
  return result;
}

export function bulkDeletion(
  app: FastifyInstance,
  db: Database.Database,
  paths: Paths,
  jobs: LibraryJobs,
  previews: Previews,
  sweepCaches: () => Promise<unknown>,
  cleanupFailed: (code: string) => void,
) {
  // Queue originals in the same commit as the Library changes. Interrupted or locked
  // files remain queued for the next startup. Original paths are unique per asset.
  db.exec('CREATE TABLE IF NOT EXISTS pending_unlinks(relative_path TEXT PRIMARY KEY)');
  const batch = db.prepare<[number], { rowid: number; relative_path: string }>(
    'SELECT rowid,relative_path FROM pending_unlinks p WHERE rowid>? AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.relative_path=p.relative_path) ORDER BY rowid LIMIT 32',
  );
  const done = db.prepare('DELETE FROM pending_unlinks WHERE rowid=?');
  const root = realpathSync.native(paths.data) + path.sep;
  let closing = false,
    cleanup = Promise.resolve();
  const schedule = () => {
    cleanup = cleanup
      .then(async () => {
        let cursor = 0;
        for (;;) {
          if (closing) break;
          const rows = batch.all(cursor);
          if (!rows.length) break;
          const removed = await Promise.all(
            rows.map(async (row) => {
              try {
                const file = assetFile(paths.data, row.relative_path);
                if (!file || !(await realpath(file)).startsWith(root)) {
                  cleanupFailed('UNSAFE_PATH');
                  return undefined;
                }
                await unlink(file);
              } catch (error) {
                if (errorCode(error) !== 'ENOENT') {
                  cleanupFailed(errorCode(error) ?? 'DELETE_FAILED');
                  return undefined;
                }
              }
              return row.rowid;
            }),
          );
          db.transaction(() => {
            for (const id of removed) if (id !== undefined) done.run(id);
          })();
          cursor = rows.at(-1)?.rowid ?? cursor;
        }
      })
      .catch(() => cleanupFailed('CLEANUP_FAILED'));
  };
  app.addHook('onReady', (ready) => {
    schedule();
    ready();
  });
  app.addHook('preClose', async () => {
    closing = true;
    await cleanup;
  });
  return (rows: { id: string; relative_path: string }[]) =>
    jobs.serialize(() => {
      const records = jobs.all(),
        busy = busyAssets(jobs, records);
      for (const job of records)
        if (job.state !== 'completed') for (const id of job.outputs) busy.add(id);
      const inUse: string[] = [],
        failed: string[] = [],
        deleted = new Set<string>();
      const queue = db.prepare('INSERT INTO pending_unlinks VALUES (?)');
      const removeRow = db.prepare('DELETE FROM assets WHERE id=? AND relative_path=?');
      const current = db
        .prepare<[string], string>('SELECT relative_path FROM assets WHERE id=?')
        .pluck();
      const note = db.prepare('DELETE FROM asset_notes WHERE id=?');
      db.transaction(() => {
        for (const { id, relative_path } of rows) {
          if (
            busy.has(id) ||
            !assetFile(paths.data, relative_path) ||
            !removeRow.run(id, relative_path).changes
          ) {
            const file = current.get(id);
            if (file === undefined) continue;
            if (file === relative_path && busy.has(id)) inUse.push(id);
            else failed.push(id);
            continue;
          }
          queue.run(relative_path);
          note.run(id);
          deleted.add(id);
        }
        for (const job of records) {
          const gone = job.outputs.filter((id) => deleted.has(id));
          if (!gone.length) continue;
          job.deleted_outputs = [...(job.deleted_outputs ?? []), ...gone];
          job.outputs = job.outputs.filter((id) => !deleted.has(id));
          jobs.save(job);
        }
      })();
      if (deleted.size) {
        // Let the response out before draining previews and sweeping shared caches.
        void jobs
          .serialize(async () => {
            await setImmediate();
            await previews.withDeletion([...deleted], () => {
              schedule();
              return sweepCaches();
            });
          })
          .catch(() => cleanupFailed('CACHE_DELETE_FAILED'));
      }
      return { count: deleted.size, inUse, failed };
    });
}
