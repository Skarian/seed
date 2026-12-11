import { Type, type Static } from 'typebox';
import { assetName, failureClasses, failureRoutes } from '../client-failure.js';
import { Closed, Nullable } from './common.js';
import type { CredentialStatuses } from '../credentials.js';

export const AccessSettings = Type.Object({
  localUrl: Type.String(),
  publicOrigin: Nullable(Type.String()),
});
export type AccessSettings = Static<typeof AccessSettings>;
export const AccessBody = Closed({
  publicOrigin: Nullable(Type.String({ minLength: 1, maxLength: 2048 })),
});
export type AccessBody = Static<typeof AccessBody>;
/** PATCH `/admin/credentials/:field`. An unknown field is refused by the handler. */
export const CredentialParams = Type.Object({ field: Type.String() });
export type CredentialParams = Static<typeof CredentialParams>;
export const CredentialBody = Closed({
  value: Nullable(Type.String({ minLength: 1, maxLength: 4096 })),
});
export type CredentialBody = Static<typeof CredentialBody>;
export type CredentialsResponse = { credentials: CredentialStatuses };
export type CredentialCheck = CredentialsResponse & { valid: true };

const coordinate = Type.Integer({ minimum: 1, maximum: 10_000_000 });
const asset = Type.String({ pattern: assetName.source });
/** A screen failure report. It is closed so that messages and stacks never reach storage. */
export const ClientFailure = Closed({
  kind: Type.Enum(['render', 'async']),
  error_class: Type.Enum(failureClasses),
  route: Type.Enum(failureRoutes),
  build: Type.Optional(asset),
  frame: Type.Optional(Closed({ asset, line: coordinate, column: coordinate })),
});
export type ClientFailure = Static<typeof ClientFailure>;

export const DiagnosticsQuery = Closed({
  after: Type.Optional(Type.Integer({ minimum: 0 })),
  level: Type.Optional(Type.Enum(['info', 'warn', 'error'])),
});
export type DiagnosticsQuery = Static<typeof DiagnosticsQuery>;
/** Diagnostic rows hold metadata only, never prompts or media. */
type Row = { id: number; at: string; operation: string; data: unknown };
type Open = Record<string, unknown>;
type Cursor = { next_cursor: number | null; diagnostics_write_failed?: boolean };
export type DiagnosticEvent = Row & { category: string; level: string } & {
  [key in 'worker_id' | 'provider' | 'request_id']: string | null;
};
export type DiagnosticsPage = Cursor & { items: DiagnosticEvent[] };
/** GET `/pool/workers/:id/history`. */
export type AcquisitionFailure = { occurrences: number; data: unknown } & {
  [key in 'worker_id' | 'signature' | 'first_at' | 'last_at' | 'operation']: string;
};
export type WorkerDiagnostics = Cursor & { worker: Open | null; milestones: Row[] } & {
  failures: AcquisitionFailure[];
  events: DiagnosticEvent[];
};
/** GET `/pool/history`: open rental records with per-provider summaries. */
export type RentalHistory = { [key in 'filters' | 'summary' | 'retention']: Open } & {
  generated_at: string;
  groups: Open[];
  items: Open[];
  diagnostics_write_failed: boolean;
};
export type Health = { application: 'seed'; version: string; instance_id: string };
