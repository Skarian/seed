import type Database from 'better-sqlite3';
import type { AssetCollection, AssetOrganization } from '../../shared/contracts/library.js';

const damaged = '{"state":"damaged"}';
/**
 * `metadata_json` for SQL reads. Text that is not a JSON object reads as state `damaged`,
 * so one damaged asset drops out of Library queries instead of failing them. CASE checks
 * its branches in order, so json_type never sees text that is not JSON.
 */
export const metadataSql = (column = 'metadata_json') =>
  `(CASE WHEN NOT json_valid(${column}) THEN '${damaged}' WHEN json_type(${column})<>'object' THEN '${damaged}' ELSE ${column} END)`;

type Mode = AssetOrganization['mode'];
export class OrganizationError extends Error {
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
