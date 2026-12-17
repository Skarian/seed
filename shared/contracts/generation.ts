import { Type, type Static } from 'typebox';
import { VIDEO_DETAILS, VIDEO_STEPS } from '../video-settings.js';
import { MediaKind, Mode } from './common.js';

export const ImageSize = Type.Enum(['image-480', 'image-768', '2mp', 'image-1440']);
export type ImageSize = Static<typeof ImageSize>;
export const isImageSize = (value: unknown): value is ImageSize =>
  ImageSize.enum.some((size) => size === value);
export const EditSize = Type.Enum(['edit-4mp', 'edit-9mp', 'edit-16mp']);
export type EditSize = Static<typeof EditSize>;
export const isEditSize = (value: unknown): value is EditSize =>
  EditSize.enum.some((size) => size === value);
export const VideoSize = Type.Enum(['480p', '768p']);
export type VideoSize = Static<typeof VideoSize>;
export const isVideoSize = (value: unknown): value is VideoSize =>
  VideoSize.enum.some((size) => size === value);
/** Sizes earlier releases offered. Saved requests keep them; menus show one only while selected. */
export const LegacyImageSize = Type.Enum(['0.5mp', '1mp']);
const RequestImageSize = Type.Union([ImageSize, LegacyImageSize]);
export const ResolutionSize = Type.Union([RequestImageSize, EditSize, VideoSize]);
export type ResolutionSize = Static<typeof ResolutionSize>;
export const GeneratePreferences = Type.Object({
  image: ImageSize,
  edit: EditSize,
  video: VideoSize,
});
export type GeneratePreferences = Static<typeof GeneratePreferences>;
/** GET and PATCH `/generate-preferences`. The PATCH body is one changed family. */
export type PreferencesResponse = { preferences: GeneratePreferences; candidates: boolean };
export type PreferencesChange = { image: ImageSize } | { edit: EditSize } | { video: VideoSize };

export const ExecutionTarget = Type.Enum(['auto', 'local', 'cloud']);
export type ExecutionTarget = Static<typeof ExecutionTarget>;
export const LoraSelection = Type.Object({
  id: Type.String(),
  revision: Type.String(),
  scale: Type.Number(),
});
export type LoraSelection = Static<typeof LoraSelection>;
export const InputReference = Type.Object({
  id: Type.String(),
  asset_id: Type.String(),
  kind: MediaKind,
  role: Type.Enum(['source', 'reference', 'first_frame', 'last_frame']),
  framing: Type.Optional(Type.Enum(['fit', 'fill'])),
  range: Type.Optional(
    Type.Object({ start_seconds: Type.Number(), duration_seconds: Type.Number() }),
  ),
  include_audio: Type.Optional(Type.Boolean()),
});
export type InputReference = Static<typeof InputReference>;

/** Provider-independent generation requests shared by the UI and coordinator. */
const fields = {
  steps: Type.Optional(Type.Enum(VIDEO_STEPS)),
  detail: Type.Optional(Type.Enum(VIDEO_DETAILS)),
  target: Type.Optional(ExecutionTarget),
  loras: Type.Optional(Type.Array(LoraSelection)),
  note: Type.Optional(Type.String()),
  resolved_seeds: Type.Optional(Type.Array(Type.String())),
  prompt: Type.String(),
  mode: Mode,
  references: Type.Optional(Type.Array(InputReference)),
  audio: Type.Optional(Type.Object({ output: Type.Enum(['generated', 'silent']) })),
  seed: Type.String(),
  count: Type.Number(),
};
const output = {
  duration_seconds: Type.Optional(Type.Number()),
  format: Type.Optional(Type.Literal('video')),
};
/** Generation requests are checked in `server/requests/`, which reports specific errors. */
export const GenerationRequest = Type.Union([
  Type.Object({
    ...fields,
    workflow: Type.Literal('image-to-image'),
    output: Type.Object({ aspect: Type.Literal('source'), size: EditSize, ...output }),
  }),
  Type.Object({
    ...fields,
    workflow: Type.Enum(['text-to-image', 'text-to-video', 'reference-to-video']),
    output: Type.Object({ aspect: Type.Enum(['16:9', '9:16']), size: ResolutionSize, ...output }),
  }),
]);
export type GenerationRequest = Static<typeof GenerationRequest>;
