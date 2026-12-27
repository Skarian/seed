import { Type, type Static } from 'typebox';
import { Closed, Mode, optional } from './common.js';

export const LoraFamily = Type.Enum(['krea2', 'h3image', 'h3']);
export type LoraFamily = Static<typeof LoraFamily>;
export const LoraRoute = Type.Enum(['image', 'edit', 'fl', 'ref']);
export type LoraRoute = Static<typeof LoraRoute>;
const Availability = Type.Enum(['all', 'spicy']);
const Compatibility = Type.Enum(['untested', 'verified']);
export const LoraSource = Type.Object({
  provider: Type.Literal('civitai'),
  model_id: Type.Number(),
  version_id: Type.Number(),
  file_id: Type.Number(),
  url: Type.String(),
  sha256: Type.String(),
  size_bytes: Type.Number(),
});
export type LoraSource = Static<typeof LoraSource>;
const strings = Type.Array(Type.String());
export const LoraGuidance = Type.Object({
  name: Type.String(),
  description: Type.String(),
  default_scale: Type.Number(),
  trigger_words: strings,
});
export type LoraGuidance = Static<typeof LoraGuidance>;

/** One catalogue file mapping, as stored in `loras.json`. */
export const Lora = Type.Object({
  group_id: optional.string,
  filename: optional.string,
  staged: Type.Optional(Type.Boolean()),
  archived: Type.Optional(Type.Boolean()),
  id: Type.String(),
  name: Type.String(),
  version: optional.string,
  description: optional.string,
  source_url: optional.string,
  availability: Type.Optional(Availability),
  enabled: Type.Optional(Type.Boolean()),
  default_scale: optional.number,
  trigger_words: Type.Optional(strings),
  route: LoraRoute,
  revision: Type.String(),
  source: Type.Optional(LoraSource),
  compatibility: Compatibility,
  verification: Type.Optional(
    Type.Object({ request_id: Type.String(), endpoint: Type.String(), at: Type.String() }),
  ),
});
export type Lora = Static<typeof Lora>;
/** GET `/loras`: the active mappings a request may select. */
export const LoraEntry = Type.Object({
  ...Lora.properties,
  group_id: Type.String(),
  source_status: Type.Enum(['ready', 'needs_source']),
  enabled: Type.Boolean(),
  availability: Availability,
  min_scale: Type.Number(),
  max_scale: Type.Number(),
  default_scale: Type.Number(),
});
export type LoraEntry = Static<typeof LoraEntry>;
export const LoraGroup = Type.Object({
  ...LoraGuidance.properties,
  id: Type.String(),
  version: optional.string,
  family: LoraFamily,
  availability: Availability,
  enabled: Type.Boolean(),
  source_url: optional.string,
  files: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      /** The same for each workflow one file is mapped to. */
      revision: Type.String(),
      route: LoraRoute,
      compatibility: Compatibility,
      source_status: Type.Enum(['ready', 'needs_source']),
    }),
  ),
});
export type LoraGroup = Static<typeof LoraGroup>;
export const AvailabilityBody = Closed({ availability: Availability });
export type AvailabilityBody = Static<typeof AvailabilityBody>;

export const InspectBody = Closed({ url: Type.String({ maxLength: 2048 }) });
export type InspectBody = Static<typeof InspectBody>;
export const LoraVersionPreview = Type.Object({
  id: Type.Number(),
  name: Type.String(),
  base_model: Type.String(),
  family: Type.Union([LoraFamily, Type.Null()]),
  supported: Type.Boolean(),
  trigger_words: strings,
  files: Type.Array(
    Type.Object({
      id: Type.Number(),
      name: Type.String(),
      size_bytes: Type.Number(),
      supported: Type.Boolean(),
    }),
  ),
});
export type LoraVersionPreview = Static<typeof LoraVersionPreview>;
export const LoraPreview = Type.Object({
  name: Type.String(),
  model_id: Type.Number(),
  versions: Type.Array(LoraVersionPreview),
});
export type LoraPreview = Static<typeof LoraPreview>;
/** POST `/admin/loras/import` and PATCH `/admin/loras/:id`; the handler checks each part. */
export const LoraImportRequest = Type.Object({
  ...LoraGuidance.properties,
  mode: Mode,
  version_id: Type.Integer({ minimum: 1 }),
  files: Type.Array(Type.Object({ file_id: Type.Number(), route: LoraRoute })),
});
export type LoraImportRequest = Static<typeof LoraImportRequest>;
export const LoraEditRequest = Type.Object({
  ...LoraGuidance.properties,
  enabled: Type.Optional(Type.Boolean()),
  files: Type.Array(Type.Object({ id: Type.String(), route: LoraRoute })),
});
export type LoraEditRequest = Static<typeof LoraEditRequest>;

export const ImportState = Type.Enum(['ready', 'failed']);
export type ImportState = Static<typeof ImportState>;
export const LoraImportActivity = Type.Object({
  id: Type.String(),
  name: Type.String(),
  version: optional.string,
  state: ImportState,
  created_at: Type.String(),
  updated_at: Type.String(),
  error: optional.string,
  files: Type.Array(
    Type.Object({
      name: Type.String(),
      route: LoraRoute,
      state: ImportState,
      bytes: Type.Number(),
      total: Type.Number(),
      error: optional.string,
    }),
  ),
});
export type LoraImportActivity = Static<typeof LoraImportActivity>;
