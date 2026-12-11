// HTTP contracts: each TypeBox schema is the JSON Schema Fastify validates, and its
// `Static` type of the same name is what server and web use. Request bodies are closed.
import { Type, type Static, type TProperties, type TSchema } from 'typebox';

/** A closed object. Every property is required unless wrapped in `Type.Optional`. */
export const Closed = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
export const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
/** A cursor page: `next_cursor` is the last id of this page when more remain. */
export const Page = <T extends TSchema>(item: T) =>
  Type.Object({ items: Type.Array(item), next_cursor: Nullable(Type.String()) });
export const Items = <T extends TSchema>(item: T) => Type.Object({ items: Type.Array(item) });
export const optional = {
  string: Type.Optional(Type.String()),
  number: Type.Optional(Type.Number()),
  boolean: Type.Optional(Type.Boolean()),
};
/** Optional fields that may also be sent as null. */
export const maybe = {
  of: <T extends TSchema>(schema: T) => Type.Optional(Nullable(schema)),
  string: Type.Optional(Nullable(Type.String())),
  number: Type.Optional(Nullable(Type.Number())),
  boolean: Type.Optional(Nullable(Type.Boolean())),
};

export const Mode = Type.Enum(['sfw', 'nsfw']);
export type Mode = Static<typeof Mode>;
export const IdParams = Type.Object({ id: Type.String() });
export type IdParams = Static<typeof IdParams>;
export const ModeQuery = Closed({ mode: Type.Optional(Mode) });
export type ModeQuery = Static<typeof ModeQuery>;
export const ModeBody = Closed({ mode: Mode });
export type ModeBody = Static<typeof ModeBody>;
export const EmptyBody = Closed({});
export const MediaKind = Type.Enum(['image', 'video', 'audio']);

/** The standard error body. Some routes send only `{ error: { message } }`. */
export type ApiError = {
  error: { code?: string; message: string; retryable?: boolean };
  request_id?: string;
};
/** `{ saved: true }` and `{ deleted: true }` acknowledgements. */
export type Saved = { saved: true };
export type Deleted = { deleted: true };
