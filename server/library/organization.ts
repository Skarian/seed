import { SeedError } from '../../shared/client-failure.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  SelectionRequest,
  type SelectionResult,
  type DeletionResult,
} from '../../shared/contracts/library.js';
import type Database from 'better-sqlite3';
import type { AssetCollection, AssetOrganization } from '../../shared/contracts/library.js';

import { metadataSql } from '../core/db.js';
type Mode = AssetOrganization['mode'];
export class OrganizationError extends SeedError {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const problem = (status: number, code: string, message: string) =>
  new OrganizationError(status, code, message);

export function assetOrganization(
  db: Database.Database,
  id: string,
  requireReady = true,
): AssetOrganization {
  const asset = db
    .prepare<[string], { mode: unknown; state: unknown }>(
      `SELECT COALESCE(json_extract(${metadataSql()},'$.mode'),'sfw') AS mode,
    COALESCE(json_extract(${metadataSql()},'$.state'),'ready') AS state FROM assets WHERE id=?`,
    )
    .get(id);
  if (!asset) throw problem(404, 'asset_not_found', 'This file is no longer available.');
  if (requireReady && asset.state !== 'ready')
    throw problem(409, 'asset_not_ready', 'Wait for this file to finish saving or being removed.');
  const mode = asset.mode === 'nsfw' ? 'nsfw' : 'sfw';
  return {
    id,
    mode,
    favorite: Boolean(db.prepare('SELECT 1 FROM asset_favorites WHERE asset_id=?').get(id)),
    collection_ids: db
      .prepare<[string, Mode], { id: string }>(
        'SELECT c.id FROM collections c JOIN collection_assets ca ON ca.collection_id=c.id WHERE ca.asset_id=? AND c.mode=? ORDER BY c.id',
      )
      .all(id, mode)
      .map((row) => row.id),
  };
}

/** Collection columns are typed by the schema: `mode` is checked to be sfw or nsfw. */
export function collections(db: Database.Database, mode: Mode) {
  return db
    .prepare<[Mode], AssetCollection>(
      `SELECT c.id,c.name,c.mode,(SELECT COUNT(*) FROM collection_assets ca JOIN assets a ON a.id=ca.asset_id
    WHERE ca.collection_id=c.id AND COALESCE(json_extract(${metadataSql('a.metadata_json')},'$.state'),'ready')='ready'
    AND COALESCE(json_extract(${metadataSql('a.metadata_json')},'$.mode'),'sfw')=c.mode) AS count
    FROM collections c WHERE c.mode=? ORDER BY c.name COLLATE NOCASE,c.id`,
    )
    .all(mode);
}

export function collection(db: Database.Database, id: string): AssetCollection {
  const row = db
      .prepare<[string], { mode: Mode }>('SELECT mode FROM collections WHERE id=?')
      .get(id),
    found = row && collections(db, row.mode).find((item) => item.id === id);
  if (!found) throw problem(404, 'collection_not_found', 'This collection is no longer available.');
  return found;
}

export function collectionName(db: Database.Database, value: string, mode: Mode, id?: string) {
  const name = value.trim().normalize('NFC');
  if (!name || name.length > 80)
    throw problem(
      400,
      'invalid_collection_name',
      'Use a collection name between 1 and 80 characters.',
    );
  if (
    collections(db, mode).some(
      (item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase(),
    )
  )
    throw problem(409, 'collection_name_exists', 'A collection with this name already exists.');
  return name;
}

export function librarySql(
  projection: string,
  mode: Mode | undefined,
  favorites: boolean | undefined,
  agents = false,
  cursor = '',
) {
  return `WITH items AS NOT MATERIALIZED (
    SELECT a.id, a.kind, a.name, a.created_at,
      COALESCE(json_extract(${metadataSql('a.metadata_json')}, '$.width'), json_extract(${metadataSql('a.metadata_json')}, '$.resolved_width')) AS width,
      COALESCE(json_extract(${metadataSql('a.metadata_json')}, '$.height'), json_extract(${metadataSql('a.metadata_json')}, '$.resolved_height')) AS height,
      json_extract(${metadataSql('a.metadata_json')}, '$.dominant_color') AS dominant_color,
      json_extract(${metadataSql('a.metadata_json')}, '$.duration') AS duration,
      json_extract(${metadataSql('a.metadata_json')}, '$.executor') AS executor,
      json_extract(${metadataSql('a.metadata_json')}, '$.execution_profile') AS execution_profile,
      COALESCE(json_extract(${metadataSql('a.metadata_json')}, '$.mode'), 'sfw') AS mode,
      EXISTS(SELECT 1 FROM asset_favorites WHERE asset_id=a.id) AS favorite
    FROM assets a
    WHERE json_extract(${metadataSql('a.metadata_json')}, '$.agent') ${agents ? "= 'output'" : 'IS NULL'}
    AND COALESCE(json_extract(${metadataSql('a.metadata_json')}, '$.state'), 'ready')='ready'
  ) SELECT ${projection} FROM items WHERE ${mode ? 'mode=@mode' : '@mode IS NULL'} AND (@kind IS NULL OR kind=@kind)
    AND ${favorites ? 'items.id IN (SELECT asset_id FROM asset_favorites) AND @favorites=1' : '@favorites=0'}
    AND (@collection IS NULL OR EXISTS(SELECT 1 FROM collection_assets ca JOIN collections c ON c.id=ca.collection_id WHERE ca.asset_id=items.id AND c.id=@collection AND c.mode=items.mode))
    ${cursor ? 'AND (created_at,id) < (SELECT created_at,id FROM items WHERE id=@cursor AND mode=@mode)' : ''}
    ORDER BY created_at DESC,id DESC LIMIT @limit`;
}

const members = 'SELECT asset_id FROM library_selected WHERE token=@token';
function selectionScope(q: SelectionRequest, token: string) {
  const args = {
    mode: q.mode,
    kind: q.kind ?? null,
    favorites: Number(!!q.favorites),
    collection: q.collection_id ?? null,
    limit: -1,
    token,
  };
  const projection = librarySql('id,created_at', q.mode, q.favorites, q.agents);
  return { args, projection };
}
function editSelection(db: Database.Database, q: SelectionRequest, token: string) {
  const { args, projection } = selectionScope(q, token);
  const scope = `SELECT id FROM (${projection})`;
  if (q.action === 'toggle') {
    if (!q.id) return;
    const removed = db
      .prepare('DELETE FROM library_selected WHERE token=? AND asset_id=?')
      .run(token, q.id);
    if (!removed.changes)
      db.prepare(
        `INSERT INTO library_selected SELECT @token,id FROM (${projection}) WHERE id=@id`,
      ).run({ ...args, id: q.id });
  } else if (q.action === 'range') {
    const key = (id: string) =>
      db
        .prepare<typeof args & { id: string }, { created_at: string }>(
          `SELECT created_at FROM (${projection}) WHERE id=@id`,
        )
        .get({ ...args, id })?.created_at;
    const from = key(q.anchor ?? ''),
      to = key(q.id ?? '');
    if (!from || !to) return;
    const endpoints = [
      { date: from, id: q.anchor },
      { date: to, id: q.id },
    ].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id ?? '') < (b.id ?? '') ? -1 : 1,
    );
    db.prepare(
      `INSERT OR IGNORE INTO library_selected SELECT @token,id FROM (${projection}) WHERE (created_at,id) BETWEEN (@a,@first) AND (@b,@last)`,
    ).run({
      ...args,
      a: endpoints[0]?.date,
      first: endpoints[0]?.id,
      b: endpoints[1]?.date,
      last: endpoints[1]?.id,
    });
  } else if (q.action === 'all') {
    db.prepare(`INSERT OR IGNORE INTO library_selected SELECT @token,id FROM (${projection})`).run(
      args,
    );
  } else if (q.action === 'day') {
    const day = scope + ' WHERE created_at>=@start AND created_at<@end',
      params = { ...args, start: q.start ?? '', end: q.end ?? '' };
    const missing = db.prepare(`SELECT 1 FROM (${day} EXCEPT ${members}) LIMIT 1`).get(params);
    db.prepare(
      missing
        ? `INSERT OR IGNORE INTO library_selected SELECT @token,id FROM (${day})`
        : `DELETE FROM library_selected WHERE token=@token AND asset_id IN (${day})`,
    ).run(params);
  }
}
export function registerSelections(
  app: FastifyInstance,
  db: Database.Database,
  remove: (rows: { id: string; relative_path: string }[]) => Promise<DeletionResult>,
) {
  db.exec(
    'CREATE TEMP TABLE library_selections(token TEXT PRIMARY KEY,mode TEXT,used INTEGER,restore INTEGER); CREATE TEMP TABLE library_selected(token TEXT,asset_id TEXT,PRIMARY KEY(token,asset_id)) WITHOUT ROWID;',
  );
  const expired = db
    .prepare<[], string>('SELECT token FROM library_selections WHERE used<unixepoch()*1000-3600000')
    .pluck();
  const drop = (token: string) => {
    db.prepare('DELETE FROM library_selected WHERE token=?').run(token);
    db.prepare('DELETE FROM library_selections WHERE token=?').run(token);
  };
  const create = (mode: Mode, restore = false) => {
    const token = randomUUID();
    const insert = db.prepare('INSERT INTO library_selections VALUES (?,?,?,?)');
    insert.run(token, mode, Date.now(), Number(restore));
    return token;
  };
  const membership = db.transaction((q: SelectionRequest, token: string, target: string) => {
    const undoing = q.action === 'undo';
    const add = undoing
      ? !!db.prepare('SELECT 1 FROM library_selections WHERE token=? AND restore=1').get(token)
      : q.action === 'add';
    const change = undoing ? token : create(q.mode, !add);
    if (!undoing)
      db.prepare(
        `INSERT INTO library_selected SELECT @change,id FROM assets WHERE id IN (${members}) AND id ${add ? 'NOT IN' : 'IN'} (SELECT asset_id FROM collection_assets WHERE collection_id=@target)`,
      ).run({ change, token, target });
    db.prepare(
      add
        ? `INSERT OR IGNORE INTO collection_assets SELECT @target,id FROM assets WHERE id IN (${members})`
        : `DELETE FROM collection_assets WHERE collection_id=@target AND asset_id IN (${members})`,
    ).run({ target, token: change });
    if (undoing) drop(token);
    return undoing ? undefined : change;
  });
  const favorites = (q: SelectionRequest, token: string) => {
    if (q.days || q.action === 'inspect' || q.action === 'preview') return undefined;
    const allFavorite = !db
      .prepare(
        `SELECT 1 FROM library_selected s WHERE token=@token AND NOT EXISTS (SELECT 1 FROM asset_favorites f WHERE f.asset_id=s.asset_id) LIMIT 1`,
      )
      .get({ token });
    if (q.action === 'favorite')
      db.prepare(
        allFavorite
          ? `DELETE FROM asset_favorites WHERE asset_id IN (${members})`
          : `INSERT OR IGNORE INTO asset_favorites SELECT id FROM assets WHERE id IN (${members})`,
      ).run({ token });
    return allFavorite;
  };
  const edit = db.transaction((q: SelectionRequest, token: string) => {
    if (q.action === 'read' && q.days?.length) {
      const { args, projection } = selectionScope(q, token);
      const statement = db.prepare<Record<string, unknown>, { total: number; selected: number }>(
        `SELECT count(*) total,count(s.asset_id) selected FROM (${projection}) a LEFT JOIN library_selected s ON s.token=@token AND s.asset_id=a.id WHERE a.created_at>=@start AND a.created_at<@end`,
      );
      const days: NonNullable<SelectionResult['days']> = {};
      for (const { date, start, end } of q.days) {
        const counts = statement.get({ ...args, start, end });
        days[date] = counts?.selected ? counts.total === counts.selected || 'mixed' : false;
      }
      return days;
    }
    editSelection(db, q, token);
    return undefined;
  });
  app.post<{ Body: SelectionRequest }>(
    '/api/v1/assets/selection',
    { schema: { body: SelectionRequest } },
    ({ body: q }, reply) => {
      for (const token of expired.all()) drop(token);
      const token = q.token ?? (q.action === 'delete' ? '' : create(q.mode));
      if (
        !db
          .prepare('UPDATE library_selections SET used=? WHERE token=? AND mode=?')
          .run(Date.now(), token, q.mode).changes
      )
        return reply
          .code(404)
          .send({ error: { message: 'Selection expired. Select the items again.' } });
      const result: SelectionResult = { token, count: 0, selected: [], ids: [], collections: [] };
      if (q.action === 'clear') {
        drop(token);
        return result;
      }
      if (q.action === 'delete') {
        const rows = db
          .prepare<[string], { id: string; relative_path: string }>(
            'SELECT a.id,a.relative_path FROM library_selected s JOIN assets a ON a.id=s.asset_id WHERE s.token=?',
          )
          .all(token);
        drop(token);
        return remove(rows);
      }
      result.days = edit(q, token);
      if (q.action === 'page') {
        result.ids = db
          .prepare<[string, string], string>(
            'SELECT asset_id FROM library_selected WHERE token=? AND asset_id>? ORDER BY asset_id LIMIT 128',
          )
          .pluck()
          .all(token, q.after ?? '');
        return result;
      }
      const target = q.collection;
      result.allFavorite = favorites(q, token);
      if (q.action === 'add' || q.action === 'remove' || q.action === 'undo') {
        if (
          !target ||
          !db.prepare('SELECT id FROM collections WHERE id=? AND mode=?').get(target, q.mode)
        )
          return reply.code(409).send({ error: { message: 'Collection is no longer available.' } });
        result.undo = membership(q, token, target);
      }
      result.count =
        db
          .prepare<[string], number>('SELECT count(*) FROM library_selected WHERE token=?')
          .pluck()
          .get(token) ?? 0;
      result.selected = db
        .prepare<[string, string], string>(
          'SELECT asset_id FROM library_selected WHERE token=? AND asset_id IN (SELECT value FROM json_each(?))',
        )
        .pluck()
        .all(token, JSON.stringify(q.visible));
      if (q.action === 'preview') {
        result.ids = db.prepare<{ token: string }, string>(members).pluck().all({ token });
        result.sample = db
          .prepare<{ token: string }, NonNullable<SelectionResult['sample']>[number]>(
            `SELECT a.id,a.kind FROM library_selected s JOIN assets a ON a.id=s.asset_id WHERE s.token=@token ORDER BY s.asset_id LIMIT 7`,
          )
          .all({ token });
      }
      if (result.count && q.action === 'inspect')
        result.collections = db
          .prepare<[string, Mode, number], { collection_id: string }>(
            `SELECT ca.collection_id FROM library_selected s JOIN collection_assets ca ON ca.asset_id=s.asset_id JOIN collections c ON c.id=ca.collection_id WHERE s.token=? AND c.mode=? GROUP BY ca.collection_id HAVING count(*)=?`,
          )
          .all(token, q.mode, result.count)
          .map((i) => i.collection_id);
      return result;
    },
  );
}
