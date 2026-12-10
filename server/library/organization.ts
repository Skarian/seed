import type Database from 'better-sqlite3';
import type { AssetCollection, AssetOrganization } from '../../shared/contracts/library.js';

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
    .prepare(
      `SELECT COALESCE(json_extract(metadata_json,'$.mode'),'sfw') AS mode,
    COALESCE(json_extract(metadata_json,'$.state'),'ready') AS state FROM assets WHERE id=?`,
    )
    .get(id) as { mode: Mode; state: string } | undefined;
  if (!asset) throw problem(404, 'asset_not_found', 'This file is no longer available.');
  if (requireReady && asset.state !== 'ready')
    throw problem(409, 'asset_not_ready', 'Wait for this file to finish saving or being removed.');
  return {
    id,
    mode: asset.mode,
    favorite: Boolean(db.prepare('SELECT 1 FROM asset_favorites WHERE asset_id=?').get(id)),
    collection_ids: (
      db
        .prepare(
          'SELECT c.id FROM collections c JOIN collection_assets ca ON ca.collection_id=c.id WHERE ca.asset_id=? AND c.mode=? ORDER BY c.id',
        )
        .all(id, asset.mode) as { id: string }[]
    ).map((row) => row.id),
  };
}

export function collections(db: Database.Database, mode: Mode): AssetCollection[] {
  return db
    .prepare(
      `SELECT c.id,c.name,c.mode,(SELECT COUNT(*) FROM collection_assets ca JOIN assets a ON a.id=ca.asset_id
    WHERE ca.collection_id=c.id AND COALESCE(json_extract(a.metadata_json,'$.state'),'ready')='ready'
    AND COALESCE(json_extract(a.metadata_json,'$.mode'),'sfw')=c.mode) AS count
    FROM collections c WHERE c.mode=? ORDER BY c.name COLLATE NOCASE,c.id`,
    )
    .all(mode) as AssetCollection[];
}

export function collection(db: Database.Database, id: string): AssetCollection {
  const row = db.prepare('SELECT mode FROM collections WHERE id=?').get(id) as
    { mode: Mode } | undefined;
  if (!row) throw problem(404, 'collection_not_found', 'This collection is no longer available.');
  return collections(db, row.mode).find((item) => item.id === id)!;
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
