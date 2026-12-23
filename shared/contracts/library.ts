import { Type, type Static } from 'typebox';
import { Closed, IdParams, Items, MediaKind, Mode, Page, optional } from './common.js';

const Executor = Type.Enum(['local', 'cloud']);
export const LibraryAsset = Type.Object({
  id: Type.String(),
  kind: MediaKind,
  name: Type.String(),
  created_at: Type.String(),
  width: optional.number,
  height: optional.number,
  duration: optional.number,
  dominant_color: optional.string,
  mode: Type.Optional(Mode),
  favorite: optional.boolean,
  executor: Type.Optional(Executor),
  execution_profile: optional.string,
});
export type LibraryAsset = Static<typeof LibraryAsset>;
export const LibraryQuery = Type.Object({
  cursor: optional.string,
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  kind: Type.Optional(MediaKind),
  mode: Type.Optional(Mode),
  favorites: optional.boolean,
  agents: optional.boolean,
  collection_id: Type.Optional(Type.String({ minLength: 1 })),
});
export type LibraryQuery = Static<typeof LibraryQuery>;
export const LibraryPage = Page(LibraryAsset);
export type LibraryPage = Static<typeof LibraryPage>;
export const SelectionRequest = Closed({
  mode: Mode,
  kind: Type.Optional(MediaKind),
  favorites: optional.boolean,
  agents: optional.boolean,
  collection_id: optional.string,
  token: optional.string,
  action: Type.Enum([
    'read',
    'inspect',
    'preview',
    'delete',
    'toggle',
    'range',
    'day',
    'all',
    'favorite',
    'add',
    'remove',
    'undo',
    'page',
    'clear',
  ]),
  id: optional.string,
  days: Type.Optional(
    Type.Array(Type.Object({ date: Type.String(), start: Type.String(), end: Type.String() }), {
      maxItems: 64,
    }),
  ),
  anchor: optional.string,
  start: optional.string,
  end: optional.string,
  collection: optional.string,
  visible: Type.Array(Type.String(), { maxItems: 512 }),
  after: optional.string,
});
export type SelectionRequest = Static<typeof SelectionRequest>;
export const SelectionResult = Type.Object({
  allFavorite: Type.Optional(Type.Boolean()),
  days: Type.Optional(
    Type.Record(Type.String(), Type.Union([Type.Boolean(), Type.Literal('mixed')])),
  ),
  sample: Type.Optional(Type.Array(Type.Object({ id: Type.String(), kind: MediaKind }))),
  token: Type.String(),
  count: Type.Integer(),
  selected: Type.Array(Type.String()),
  collections: Type.Array(Type.String()),
  ids: Type.Array(Type.String()),
  undo: optional.string,
});
export type SelectionResult = Static<typeof SelectionResult>;
export const DeletionResult = Type.Object({
  count: Type.Integer(),
  inUse: Type.Array(Type.String()),
  failed: Type.Array(Type.String()),
});
export type DeletionResult = Static<typeof DeletionResult>;
export const PreviewBatch = Closed({
  ids: Type.Array(Type.String(), { minItems: 1, maxItems: 96 }),
});
export type PreviewBatch = Static<typeof PreviewBatch>;
export const PreviewQuery = Type.Object({ size: optional.string });
export type PreviewQuery = Static<typeof PreviewQuery>;

export const AssetOrganization = Type.Object({
  id: Type.String(),
  mode: Mode,
  favorite: Type.Boolean(),
  collection_ids: Type.Array(Type.String()),
});
export type AssetOrganization = Static<typeof AssetOrganization>;
export const AssetCollection = Type.Object({
  id: Type.String(),
  name: Type.String(),
  mode: Mode,
  count: Type.Number(),
});
export type AssetCollection = Static<typeof AssetCollection>;
export const CollectionList = Items(AssetCollection);
export type CollectionList = Static<typeof CollectionList>;
const name = Type.String({ maxLength: 1000 });
export const NewCollection = Closed({ name, mode: Mode });
export type NewCollection = Static<typeof NewCollection>;
export const CollectionRename = Closed({ name });
export type CollectionRename = Static<typeof CollectionRename>;
export const FavoriteBody = Closed({ favorite: Type.Boolean() });
export type FavoriteBody = Static<typeof FavoriteBody>;
export const Favorite = Type.Object({ id: Type.String(), favorite: Type.Boolean() });
export type Favorite = Static<typeof Favorite>;
export const MembershipParams = Type.Object({
  ...IdParams.properties,
  collectionId: Type.String(),
});
export type MembershipParams = Static<typeof MembershipParams>;
export const MembershipBody = Closed({ included: Type.Boolean() });
export type MembershipBody = Static<typeof MembershipBody>;

export const AssetNote = Type.Object({ note: Type.String(), revision: Type.Integer() });
export type AssetNote = Static<typeof AssetNote>;
export const NoteBody = Closed({
  note: Type.String({ maxLength: 4000 }),
  revision: Type.Integer({ minimum: 0 }),
});
export type NoteBody = Static<typeof NoteBody>;

/** What Seed records about a file. Uploads, outputs and frames each fill a subset. */
const AssetMetadata = {
  prompt: optional.string,
  state: Type.Optional(Type.Enum(['uploading', 'verifying', 'ready', 'error'])),
  error: optional.string,
  mime_type: optional.string,
  size: optional.number,
  sha256: optional.string,
  width: optional.number,
  height: optional.number,
  duration: optional.number,
  fps: optional.number,
  has_audio: optional.boolean,
  has_video: optional.boolean,
  format: optional.string,
  source_asset_id: optional.string,
  source_time_seconds: optional.number,
  input_asset_ids: Type.Optional(Type.Array(Type.String())),
  job_id: optional.string,
  worker_id: optional.string,
  executor: Type.Optional(Executor),
  execution_profile: optional.string,
  execution_id: optional.string,
  runtime_revision: optional.string,
  runtime_profile: optional.string,
  runtime_settings: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  resolved_width: optional.number,
  resolved_height: optional.number,
};
/** `assets.metadata_json`. Older uploads may lack `mode`; they belong to Standard. */
export const StoredMetadata = Type.Object({
  ...AssetMetadata,
  agent: Type.Optional(Type.Enum(['input', 'output'])),
  mode: Type.Optional(Mode),
});
/** GET `/assets/:id`: the file's metadata, name and organization. */
export const AssetDetails = Type.Object({
  created_at: optional.string,
  ...AssetMetadata,
  kind: MediaKind,
  name: Type.String(),
  ...AssetOrganization.properties,
});
export type AssetDetails = Static<typeof AssetDetails>;
export const FrameBody = Closed({ time_seconds: Type.Number({ minimum: 0 }) });
export type FrameBody = Static<typeof FrameBody>;
/** POST `/assets/:id/frames`: the saved still, ready in the Library. */
export const SavedFrame = Type.Object({
  ...AssetMetadata,
  id: Type.String(),
  url: Type.String(),
  time_seconds: Type.Number(),
  mode: Mode,
});
export type SavedFrame = Static<typeof SavedFrame>;
