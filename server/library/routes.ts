import { metadataSql } from '../core/db.js';
import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { IdParams, Mode, ModeQuery } from '../../shared/contracts/common.js';
import * as api from '../../shared/contracts/library.js';
import { conflict, errorMessage, fail } from '../core/http.js';
import { errorCode, type StudioPaths } from '../core/storage.js';
import { bulkDeletion, removeAssetCaches, type CacheJobs, type CachedJob } from './cache.js';
import { pickFrame } from './frames.js';
import { assetFile, orientedSize, probe, type Media } from './media.js';
import {
  assetOrganization,
  librarySql,
  registerSelections,
  collection,
  collectionName,
  collections,
  OrganizationError,
} from './organization.js';
import type { Previews } from './previews.js';

/** The slice of the job queue the library needs: deletion and frame capture run inside it. */
export type LibraryJobs = CacheJobs & {
  serialize<T>(fn: () => T | Promise<T>): Promise<T>;
  usesAsset(id: string): boolean;
  save(job: CachedJob): void;
};
type Id = { Params: IdParams };
const assetRoute = { config: { resource: 'assets' } } as const;

export function listAssets(
  db: Database.Database,
  cursor = '',
  limit = 50,
  mode?: Mode,
  kind?: string,
  filters: { agents?: boolean; favorites?: boolean; collection_id?: string } = {},
): api.LibraryAsset[] {
  const rows = db
    .prepare<[Record<string, unknown>], Omit<api.LibraryAsset, 'favorite'> & { favorite: number }>(
      librarySql('*', mode, filters.favorites, filters.agents, cursor),
    )
    .all({
      mode: mode ?? null,
      kind: kind ?? null,
      favorites: filters.favorites ? 1 : 0,
      collection: filters.collection_id ?? null,
      ...(cursor ? { cursor } : {}),
      limit,
    });
  return rows.map(
    ({ executor, execution_profile, width, height, duration, dominant_color, ...row }) => ({
      ...row,
      ...(typeof width === 'number' && width > 0 && { width }),
      ...(typeof height === 'number' && height > 0 && { height }),
      ...(typeof dominant_color === 'string' && { dominant_color }),
      ...(typeof duration === 'number' && { duration }),
      favorite: Boolean(row.favorite),
      ...(executor === 'local' || executor === 'cloud' ? { executor } : {}),
      ...(typeof execution_profile === 'string' ? { execution_profile } : {}),
    }),
  );
}

function registerAssetLists(
  app: FastifyInstance,
  db: Database.Database,
  media: Media,
  data: string,
) {
  const root = realpathSync.native(data) + path.sep;
  app.get<{ Querystring: api.LibraryQuery }>(
    '/api/v1/assets',
    { schema: { querystring: api.LibraryQuery } },
    async (request): Promise<api.LibraryPage> => {
      const query = request.query;
      const limit = query.limit ?? 50;
      const items = listAssets(db, query.cursor ?? '', limit + 1, request.mode, query.kind, query);
      const page = items.slice(0, limit);
      for (const asset of page) {
        if (asset.kind === 'audio' || (asset.width && asset.height)) continue;
        try {
          const item = media.get(asset.id);
          if (!item) continue;
          const file = realpathSync.native(media.original(item.relative_path));
          if (!file.startsWith(root)) continue;
          if (asset.kind === 'image') {
            const [width, height] = await orientedSize(file);
            media.mark(asset.id, { width, height });
            Object.assign(asset, { width, height });
          } else {
            const info = await probe(file);
            media.mark(asset.id, info);
            Object.assign(asset, {
              width: info.width,
              height: info.height,
              duration: info.duration,
            });
          }
        } catch {
          // Keep unavailable originals in the list so they can still be removed.
        }
      }
      return {
        items: page,
        next_cursor: items[limit] ? (items[limit - 1]?.id ?? null) : null,
      };
    },
  );
  app.get<{ Querystring: api.LibraryQuery }>(
    '/api/v1/assets/count',
    { schema: { querystring: api.LibraryQuery } },
    ({ query, mode }) =>
      db.prepare(librarySql('count(*) AS count', mode, query.favorites, query.agents)).get({
        mode,
        kind: query.kind ?? null,
        favorites: Number(!!query.favorites),
        collection: query.collection_id ?? null,
        limit: 1,
      }),
  );
}
function registerPreviews(app: FastifyInstance, db: Database.Database, previews: Previews) {
  app.post<{ Body: api.PreviewBatch }>(
    '/api/v1/assets/previews',
    { schema: { body: api.PreviewBatch } },
    async ({ body, mode }) => {
      const rows = db
        .prepare<[string, string], { id: string; relative_path: string }>(
          `SELECT id,relative_path FROM assets WHERE id IN (SELECT value FROM json_each(?)) AND COALESCE(json_extract(${metadataSql()},'$.mode'),'sfw')=? AND kind IN ('image','video') AND COALESCE(json_extract(${metadataSql()},'$.state'),'ready')='ready'`,
        )
        .all(JSON.stringify(body.ids), mode);
      const images: Record<string, string> = {};
      await Promise.all(
        rows.map(async (row) => {
          try {
            const file = previews.cached(row.id, row.relative_path, 384);
            if (file) images[row.id] = 'data:image/webp;base64,' + (await readFile(file, 'base64'));
          } catch {
            /* Deleted while reading; the individual request handles it. */
          }
        }),
      );
      return { images };
    },
  );
  app.get<Id & { Querystring: api.PreviewQuery }>(
    '/api/v1/assets/:id/preview',
    { ...assetRoute, schema: { params: IdParams, querystring: api.PreviewQuery } },
    async (request, reply) => {
      const id = request.params.id;
      const row = db
        .prepare<[string], { relative_path: string; kind: 'image' | 'video'; sha256: unknown }>(
          `SELECT relative_path,kind, json_extract(${metadataSql()},'$.sha256') AS sha256 FROM assets WHERE id=? AND kind IN ('image','video') AND COALESCE(json_extract(${metadataSql()},'$.state'),'ready')='ready'`,
        )
        .get(id);
      if (!row) return fail(reply, 404, 'not_found', 'Preview not found.');
      // A ready original is never rewritten and ids are never reused, so a preview URL is content-stable.
      const size = row.kind === 'image' && request.query.size === '1280' ? 1280 : 384,
        etag = `"${typeof row.sha256 === 'string' ? row.sha256 : id}-${size}"`;
      reply.header('Cache-Control', 'private, max-age=31536000, immutable').header('ETag', etag);
      if (request.headers['if-none-match'] === etag) return reply.code(304).send();
      try {
        const file = await previews.get(id, row.relative_path, size, row.kind);
        return reply.type('image/webp').send(createReadStream(file));
      } catch {
        reply.header('Cache-Control', 'no-store').removeHeader('ETag');
        return fail(reply, 409, 'preview_failed', 'Could not load preview.');
      }
    },
  );
}
export function registerLibrary(
  app: FastifyInstance,
  db: Database.Database,
  paths: StudioPaths,
  media: Media,
  jobs: LibraryJobs,
  sweepCaches: () => Promise<unknown>,
  cleanupFailed: (code: string) => void,
) {
  const { previews } = media;
  media.register(app);
  registerAssetLists(app, db, media, paths.data);
  registerSelections(
    app,
    db,
    bulkDeletion(app, db, paths, jobs, previews, sweepCaches, cleanupFailed),
  );
  registerPreviews(app, db, previews);
  app.post<Id & { Body: api.FrameBody }>(
    '/api/v1/assets/:id/frames',
    { ...assetRoute, schema: { params: IdParams, body: api.FrameBody } },
    (request, reply) =>
      jobs.serialize(() =>
        conflict(reply, 'frame_save_failed', () =>
          pickFrame(db, media, request.params.id, request.body.time_seconds),
        ),
      ),
  );
  app.delete<Id>('/api/v1/assets/:id', assetRoute, (request, reply) =>
    jobs.serialize(() => deleteAsset(request.params.id, reply)),
  );
  function deleteAsset(id: string, reply: FastifyReply) {
    // Only the path is read, so even a file with damaged details can be deleted.
    const row = db
      .prepare<[string], { relative_path: string }>('SELECT relative_path FROM assets WHERE id=?')
      .get(id);
    if (!row) return reply.code(204).send();
    if (jobs.usesAsset(id))
      return fail(reply, 409, 'asset_busy', 'A job still needs this file. Wait for it to finish.');
    const owners = jobs.all().filter((job) => job.outputs.includes(id));
    if (owners.some((job) => job.state !== 'completed'))
      return fail(reply, 409, 'asset_busy', 'This file is still being saved. Try again shortly.');
    const file = assetFile(paths.data, row.relative_path);
    if (
      !file ||
      (existsSync(file) && !realpathSync(file).startsWith(realpathSync(paths.data) + path.sep))
    )
      return fail(reply, 409, 'invalid_asset', 'Cannot delete this file location.');
    const failed = (message: string) => fail(reply, 409, 'delete_failed', message);
    return previews.withDeletion([id], async () => {
      try {
        removeAssetCaches(db, paths, jobs, [id]);
      } catch {
        return failed('Could not remove a cached copy. Close apps using it and retry deletion.');
      }
      // Keep the record on file errors so deletion can be retried. A missing file is already deleted.
      try {
        unlinkSync(file);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT')
          return failed('Could not delete the file. Close any apps using it and try again.');
      }
      db.transaction(() => {
        db.prepare('DELETE FROM assets WHERE id=?').run(id);
        db.prepare('DELETE FROM asset_notes WHERE id=?').run(id);
        for (const job of owners) {
          job.deleted_outputs = [...(job.deleted_outputs ?? []), id];
          job.outputs = job.outputs.filter((output) => output !== id);
          jobs.save(job);
        }
      })();
      await sweepCaches();
      return reply.code(204).send();
    });
  }
  app.get<Id>('/api/v1/assets/:id/content', assetRoute, (request, reply) => {
    let row;
    try {
      row = media.get(request.params.id);
    } catch (error) {
      return fail(reply, 409, 'asset_damaged', errorMessage(error));
    }
    if (!row) return fail(reply, 404, 'not_found', 'Image not found.');
    const { state, mime_type: mime = 'image/png' } = row.metadata;
    if (state && state !== 'ready')
      return fail(reply, 409, 'asset_not_ready', 'This file has not finished validation.');
    const file = assetFile(paths.data, row.relative_path);
    if (!file || !existsSync(file)) return fail(reply, 404, 'not_found', 'Image not found.');
    const size = statSync(file).size;
    const inline =
      /^(image\/(png|jpeg|webp|gif|avif|heic|tiff)|video\/(mp4|webm)|audio\/(mp4|webm|wav|mpeg|flac|ogg))$/.test(
        mime,
      );
    reply
      .type(inline ? mime : 'application/octet-stream')
      .header('Accept-Ranges', 'bytes')
      .header(
        'Content-Disposition',
        `${inline ? 'inline' : 'attachment'}; filename="${path.basename(file)}"`,
      );
    const range = request.headers.range;
    if (!range) return reply.header('Content-Length', size).send(createReadStream(file));
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = Number(match?.[1]),
      end = match?.[2] ? Number(match[2]) : size - 1;
    if (!match || start > end || end >= size)
      return reply.code(416).header('Content-Range', `bytes */${size}`).send();
    return reply
      .code(206)
      .header('Content-Range', `bytes ${start}-${end}/${size}`)
      .header('Content-Length', end - start + 1)
      .send(createReadStream(file, { start, end }));
  });
  registerNotes(app, db);
}

function registerNotes(app: FastifyInstance, db: Database.Database) {
  const assetExists = (id: string) =>
    Boolean(db.prepare('SELECT id FROM assets WHERE id=?').get(id));
  const readNote = (id: string) =>
    db.prepare<[string], api.AssetNote>('SELECT note,revision FROM asset_notes WHERE id=?').get(id);
  const missing = (reply: FastifyReply) =>
    reply.code(404).send({ error: { message: 'Media not found.' } });
  app.get<Id>('/api/v1/notes/:id', assetRoute, (request, reply) =>
    assetExists(request.params.id)
      ? (readNote(request.params.id) ?? { note: '', revision: 0 })
      : missing(reply),
  );
  app.put<Id & { Body: api.NoteBody }>(
    '/api/v1/notes/:id',
    { ...assetRoute, schema: { params: IdParams, body: api.NoteBody } },
    (request, reply) => {
      const { id } = request.params,
        body = request.body;
      return db.transaction(() => {
        if (!assetExists(id)) return missing(reply);
        if ((readNote(id)?.revision ?? 0) !== body.revision)
          return reply
            .code(409)
            .send({ error: { message: 'This note changed elsewhere. Reopen it before editing.' } });
        const result: api.AssetNote = { note: body.note.trim(), revision: body.revision + 1 };
        db.prepare(
          'INSERT INTO asset_notes VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET note=excluded.note,revision=excluded.revision',
        ).run(id, result.note, result.revision);
        return result;
      })();
    },
  );

  const organized =
    <R>(action: (request: R, reply: FastifyReply) => unknown) =>
    (request: R, reply: FastifyReply) => {
      try {
        return action(request, reply);
      } catch (error) {
        if (!(error instanceof OrganizationError)) throw error;
        return fail(reply, error.status, error.code, errorMessage(error));
      }
    };
  app.get<{ Querystring: ModeQuery }>(
    '/api/v1/collections',
    { schema: { querystring: ModeQuery } },
    organized((request) => ({ items: collections(db, request.mode) })),
  );
  app.post<{ Body: api.NewCollection }>(
    '/api/v1/collections',
    { schema: { body: api.NewCollection } },
    organized((request, reply) => {
      const { mode } = request.body,
        id = randomUUID();
      db.prepare('INSERT INTO collections VALUES (?,?,?,?)').run(
        id,
        collectionName(db, request.body.name, mode),
        mode,
        new Date().toISOString(),
      );
      return reply.code(201).send(collection(db, id));
    }),
  );
  app.patch<Id & { Body: api.CollectionRename }>(
    '/api/v1/collections/:id',
    {
      config: { resource: 'collections' },
      schema: { params: IdParams, body: api.CollectionRename },
    },
    organized((request) => {
      const id = request.params.id,
        current = collection(db, id);
      db.prepare('UPDATE collections SET name=? WHERE id=?').run(
        collectionName(db, request.body.name, current.mode, id),
        id,
      );
      return collection(db, id);
    }),
  );
  app.delete<Id>(
    '/api/v1/collections/:id',
    { config: { resource: 'collections' } },
    (request, reply) => {
      db.prepare('DELETE FROM collections WHERE id=?').run(request.params.id);
      return reply.code(204).send();
    },
  );
  app.get<Id>(
    '/api/v1/assets/:id/organization',
    assetRoute,
    organized((request) => assetOrganization(db, request.params.id)),
  );
  app.put<Id & { Body: api.FavoriteBody }>(
    '/api/v1/assets/:id/favorite',
    { ...assetRoute, schema: { params: IdParams, body: api.FavoriteBody } },
    organized((request) => {
      const { id } = request.params,
        { favorite } = request.body;
      assetOrganization(db, id);
      if (favorite) db.prepare('INSERT OR IGNORE INTO asset_favorites VALUES (?)').run(id);
      else db.prepare('DELETE FROM asset_favorites WHERE asset_id=?').run(id);
      return { id, favorite };
    }),
  );
  app.put<{ Params: api.MembershipParams; Body: api.MembershipBody }>(
    '/api/v1/assets/:id/collections/:collectionId',
    { ...assetRoute, schema: { params: api.MembershipParams, body: api.MembershipBody } },
    organized((request) => {
      const { id, collectionId } = request.params;
      assetOrganization(db, id);
      db.prepare(
        request.body.included
          ? 'INSERT OR IGNORE INTO collection_assets VALUES (?,?)'
          : 'DELETE FROM collection_assets WHERE collection_id=? AND asset_id=?',
      ).run(collectionId, id);
      return assetOrganization(db, id);
    }),
  );
}
