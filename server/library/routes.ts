import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { LibraryAsset } from '../../shared/studio.js';
import {
  bodySchema,
  conflict,
  errorMessage,
  fail,
  modeSchema,
  object,
  querySchema,
  type IdParams,
  type Mode,
} from '../core/http.js';
import type { StudioPaths } from '../core/storage.js';
import { removeAssetCaches, type CacheJobs, type CachedJob } from './cache.js';
import { pickFrame } from './frames.js';
import { assetFile, type Media } from './media.js';
import {
  assetOrganization,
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
type AssetRow = { relative_path: string; metadata_json: string };
type AssetQuery = {
  cursor?: string;
  kind?: string;
  mode?: Mode;
  favorites?: boolean;
  collection_id?: string;
};

export function listAssets(
  db: Database.Database,
  cursor = '',
  limit = 50,
  mode?: Mode,
  kind?: string,
  filters: { favorites?: boolean; collection_id?: string } = {},
): LibraryAsset[] {
  const rows = db
    .prepare<[Record<string, unknown>], Omit<LibraryAsset, 'favorite'> & { favorite: number }>(
      `WITH items AS (
    SELECT a.id, a.kind, a.name, a.created_at,
      json_extract(a.metadata_json, '$.executor') AS executor,
      json_extract(a.metadata_json, '$.execution_profile') AS execution_profile,
      COALESCE(json_extract(a.metadata_json, '$.mode'), 'sfw') AS mode,
      EXISTS(SELECT 1 FROM asset_favorites WHERE asset_id=a.id) AS favorite
    FROM assets a
    WHERE COALESCE(json_extract(a.metadata_json, '$.state'), 'ready')='ready'
  ) SELECT * FROM items WHERE (@mode IS NULL OR mode=@mode) AND (@kind IS NULL OR kind=@kind)
    AND (@favorites=0 OR favorite=1)
    AND (@collection IS NULL OR EXISTS(SELECT 1 FROM collection_assets ca JOIN collections c ON c.id=ca.collection_id WHERE ca.asset_id=items.id AND c.id=@collection AND c.mode=items.mode))
    AND (@cursor = '' OR (created_at,id) < (SELECT created_at,id FROM items WHERE id=@cursor))
    ORDER BY created_at DESC,id DESC LIMIT @limit`,
    )
    .all({
      mode: mode ?? null,
      kind: kind ?? null,
      favorites: filters.favorites ? 1 : 0,
      collection: filters.collection_id ?? null,
      cursor,
      limit,
    });
  return rows.map(({ executor, execution_profile, ...row }) => ({
    ...row,
    favorite: Boolean(row.favorite),
    ...(executor === 'local' || executor === 'cloud' ? { executor } : {}),
    ...(typeof execution_profile === 'string' ? { execution_profile } : {}),
  }));
}

export async function registerLibrary(
  app: FastifyInstance,
  db: Database.Database,
  paths: StudioPaths,
  media: Media,
  previews: Previews,
  jobs: LibraryJobs,
  sweepCaches: () => void,
) {
  await media.register(app);
  const asset = (id: string) =>
    db
      .prepare<[string], AssetRow>('SELECT relative_path, metadata_json FROM assets WHERE id=?')
      .get(id);
  app.get<{ Querystring: AssetQuery }>(
    '/api/v1/assets',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            cursor: { type: 'string' },
            kind: { enum: ['image', 'video', 'audio'] },
            mode: modeSchema,
            favorites: { type: 'boolean' },
            collection_id: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    (request) => {
      const query = request.query;
      const items = listAssets(db, query.cursor ?? '', 51, query.mode, query.kind, query);
      return { items: items.slice(0, 50), next_cursor: items[50] ? items[49]?.id : null };
    },
  );
  app.get<IdParams & { Querystring: { size?: string } }>(
    '/api/v1/assets/:id/preview',
    async (request, reply) => {
      const id = request.params.id;
      const row = db
        .prepare<[string], Pick<AssetRow, 'relative_path'>>(
          "SELECT relative_path FROM assets WHERE id=? AND kind='image' AND COALESCE(json_extract(metadata_json,'$.state'),'ready')='ready'",
        )
        .get(id);
      if (!row) return fail(reply, 404, 'not_found', 'Image not found.');
      try {
        const size = request.query.size === '1280' ? 1280 : 384;
        const file = await previews.get(id, row.relative_path, size);
        return reply.type('image/webp').send(createReadStream(file));
      } catch {
        return fail(reply, 409, 'preview_failed', 'Could not load preview.');
      }
    },
  );
  app.post<IdParams & { Body: { time_seconds: number } }>(
    '/api/v1/assets/:id/frames',
    bodySchema({ time_seconds: { type: 'number', minimum: 0 } }),
    (request, reply) =>
      jobs.serialize(() =>
        conflict(reply, 'frame_save_failed', () =>
          pickFrame(db, paths, request.params.id, request.body.time_seconds),
        ),
      ),
  );
  app.delete<IdParams>('/api/v1/assets/:id', (request, reply) =>
    jobs.serialize(() => deleteAsset(request.params.id, reply)),
  );
  function deleteAsset(id: string, reply: FastifyReply) {
    const row = asset(id);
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
    return previews.withDeletion([id], () => {
      try {
        removeAssetCaches(db, paths, jobs, [id]);
      } catch {
        return failed('Could not remove a cached copy. Close apps using it and retry deletion.');
      }
      // Keep the record on file errors so deletion can be retried. A missing file is already deleted.
      try {
        unlinkSync(file);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
          return failed('Could not delete the file. Close any apps using it and try again.');
      }
      db.transaction(() => {
        db.prepare('DELETE FROM assets WHERE id=?').run(id);
        for (const job of owners) {
          job.deleted_outputs = [...(job.deleted_outputs ?? []), id];
          job.outputs = job.outputs.filter((output) => output !== id);
          jobs.save(job);
        }
      })();
      sweepCaches();
      return reply.code(204).send();
    });
  }
  app.get<IdParams>('/api/v1/assets/:id/content', (request, reply) => {
    const row = asset(request.params.id);
    if (!row) return fail(reply, 404, 'not_found', 'Image not found.');
    const metadata: unknown = JSON.parse(row.metadata_json);
    const { state, mime_type: mime = 'image/png' }: { state?: string; mime_type?: string } =
      metadata && typeof metadata === 'object' ? metadata : {};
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
    db
      .prepare<[string], { note: string; revision: number }>(
        'SELECT note,revision FROM asset_notes WHERE id=?',
      )
      .get(id);
  const missing = (reply: FastifyReply) =>
    reply.code(404).send({ error: { message: 'Media not found.' } });
  app.get<IdParams>('/api/v1/notes/:id', (request, reply) =>
    assetExists(request.params.id)
      ? (readNote(request.params.id) ?? { note: '', revision: 0 })
      : missing(reply),
  );
  app.put<IdParams & { Body: { note: string; revision: number } }>(
    '/api/v1/notes/:id',
    bodySchema({
      note: { type: 'string', maxLength: 4000 },
      revision: { type: 'integer', minimum: 0 },
    }),
    (request, reply) => {
      const { id } = request.params,
        body = request.body;
      return db.transaction(() => {
        if (!assetExists(id)) return missing(reply);
        if ((readNote(id)?.revision ?? 0) !== body.revision)
          return reply
            .code(409)
            .send({ error: { message: 'This note changed elsewhere. Reopen it before editing.' } });
        const result = { note: body.note.trim(), revision: body.revision + 1 };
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
  const name = { type: 'string', maxLength: 1000 };
  app.get<{ Querystring: { mode?: Mode } }>(
    '/api/v1/collections',
    querySchema({ mode: modeSchema }),
    organized((request) => ({ items: collections(db, request.query.mode ?? 'sfw') })),
  );
  app.post<{ Body: { name: string; mode: Mode } }>(
    '/api/v1/collections',
    bodySchema({ name, mode: modeSchema }),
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
  app.patch<IdParams & { Body: { name: string } }>(
    '/api/v1/collections/:id',
    bodySchema({ name }),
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
  app.delete<IdParams>('/api/v1/collections/:id', (request, reply) => {
    db.prepare('DELETE FROM collections WHERE id=?').run(request.params.id);
    return reply.code(204).send();
  });
  app.get<IdParams>(
    '/api/v1/assets/:id/organization',
    organized((request: FastifyRequest<IdParams>) => assetOrganization(db, request.params.id)),
  );
  app.put<IdParams & { Body: { favorite: boolean } }>(
    '/api/v1/assets/:id/favorite',
    bodySchema({ favorite: { type: 'boolean' } }),
    organized((request) => {
      const { id } = request.params,
        { favorite } = request.body;
      assetOrganization(db, id);
      if (favorite) db.prepare('INSERT OR IGNORE INTO asset_favorites VALUES (?)').run(id);
      else db.prepare('DELETE FROM asset_favorites WHERE asset_id=?').run(id);
      return { id, favorite };
    }),
  );
  app.put<{ Params: { id: string; collectionId: string }; Body: { included: boolean } }>(
    '/api/v1/assets/:id/collections/:collectionId',
    { schema: { body: object({ included: { type: 'boolean' } }) } },
    organized((request) => {
      const { id, collectionId } = request.params,
        item = assetOrganization(db, id),
        target = collection(db, collectionId);
      if (item.mode !== target.mode)
        throw new OrganizationError(
          409,
          'collection_mode_mismatch',
          'This file cannot be added to this collection.',
        );
      db.prepare(
        request.body.included
          ? 'INSERT OR IGNORE INTO collection_assets VALUES (?,?)'
          : 'DELETE FROM collection_assets WHERE collection_id=? AND asset_id=?',
      ).run(collectionId, id);
      return assetOrganization(db, id);
    }),
  );
}
