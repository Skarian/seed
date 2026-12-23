import type Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { SeedError, failureClasses } from '../../shared/client-failure.js';
import { isRecord, errorCode, parseJson, type StudioPaths } from './storage.js';
import { credentialFields, storedCredentials } from './credential-store.js';
import { acquisitionReport, isSnapshot, nextSnapshot, parseSnapshot } from './acquisitions.js';
import type { RentalRecord } from '../worker/contracts.js';
import type { Annotation } from '../../shared/contracts/pool.js';
import type {
  AcquisitionFailure,
  DiagnosticEvent,
  DiagnosticsPage,
  WorkerDiagnostics,
} from '../../shared/contracts/admin.js';

type Context = { worker_id?: string; provider?: string; request_id?: string; job_id?: string };
type Event = Context & {
  category: string;
  operation: string;
  level?: 'info' | 'warn' | 'error';
  data?: object;
};
type Fields = Record<string, unknown>;
/** A diagnostics table row: its `data` is stored as sanitized JSON. */
type Stored<T> = Omit<T, 'data'> & { data_json: string };
const secretField =
  /authorization|cookie|password|secret|token|credential|api.?key|private.?key|public.?key|ssh.?key|(?:^|_)env$|environment|prompt|references|^input$|^body$/i;

function sanitizeText(value: string, secrets: string[], depth: number) {
  // Vast's SSH attachment response nests a JSON object inside a string.
  // Apply the same structural redaction to that object before persisting it.
  if (value.trimStart().startsWith('{') || value.trimStart().startsWith('[')) {
    try {
      return JSON.stringify(sanitize(parseJson(value), secrets, depth + 1));
    } catch {
      /* Not JSON after all: redact it as text. */
    }
  }
  let text = value;
  for (const secret of secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length))
    for (const form of new Set([secret, encodeURIComponent(secret)]))
      text = text.split(form).join('[REDACTED]');
  return text
    .replace(
      /-----BEGIN[^\n]*PRIVATE KEY-----[\s\S]*?-----END[^\n]*PRIVATE KEY-----/g,
      '[REDACTED KEY]',
    )
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:hf_|sk-|rpa_)[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/(https?:\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/g, '$1?[REDACTED]')
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*)(?:(["']).*?\2|[^\s,;"']+)/gi,
      (_match, prefix: string, quote = '') => prefix + quote + '[REDACTED]' + quote,
    )
    .slice(0, 8192);
}
function sanitizeFields(value: object, secrets: string[], depth: number): Fields {
  const entries = Object.entries(value);
  const result = Object.fromEntries(
    entries
      .slice(0, 256)
      .map(([k, v]) => [k, secretField.test(k) ? '[REDACTED]' : sanitize(v, secrets, depth + 1)]),
  );
  if (entries.length > 256) result.truncated_fields = entries.length - 256;
  return result;
}
export function errorDetails(error: unknown) {
  const name =
    error instanceof Error
      ? ([
          'WorkerHttpError',
          'TransferIntegrityError',
          'PoolError',
          'SeedError',
          'SqliteError',
        ].find((n) => n === error.constructor.name) ??
        [...failureClasses, 'TimeoutError', 'AbortError'].find((n) => n === error.name) ??
        'Unknown')
      : 'Unknown';
  const raw = errorCode(error);
  const pattern =
    name === 'PoolError' || name === 'WorkerHttpError'
      ? /^[a-z][a-z0-9_]{0,63}$/
      : /^(?:E|SQLITE_)[A-Z0-9_]{1,48}$/;
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
  const root = new URL('../', import.meta.url).href;
  const frames =
    error instanceof Error
      ? error.stack
          ?.slice(error.toString().length)
          .split('\n')
          .flatMap((line) => {
            const file = line.split(root)[1]?.match(/^([\w/-]+\.[jt]s:\d+:\d+)\)?$/)?.[1];
            return file ? ['    at server/' + file] : [];
          })
          .slice(0, 10)
      : undefined;
  return {
    name,
    code: raw && pattern.test(raw) ? raw : undefined,
    status:
      status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
    frames,
  };
}
/** Sanitize before persistence, not just when displaying/exporting. Never retain request headers. */
export function sanitize(value: string, secrets?: string[]): string;
export function sanitize(value: object, secrets?: string[]): Fields;
export function sanitize(value: unknown, secrets?: string[], depth?: number): unknown;
export function sanitize(value: unknown, secrets: string[] = [], depth = 0): unknown {
  if (depth > 8) return '[depth limit]';
  if (value instanceof Error) {
    return errorDetails(value);
  }
  if (typeof value === 'string') return sanitizeText(value, secrets, depth);
  if (Array.isArray(value)) {
    const result = value.slice(0, 50).map((v) => sanitize(v, secrets, depth + 1));
    if (value.length > 50) result.push({ truncated_items: value.length - 50 });
    return result;
  }
  return value && typeof value === 'object' ? sanitizeFields(value, secrets, depth) : value;
}

const nextCursor = (rows: { id: number }[]) =>
  rows.length === 500 ? (rows.at(-1)?.id ?? null) : null;

export class Diagnostics {
  private context = new AsyncLocalStorage<Context>();
  private extraSecrets = new Set<string>();
  private nextPrune = 0;
  private failed = false;
  private db: Database.Database;
  private paths: StudioPaths;
  readonly now: () => number;
  constructor(db: Database.Database, paths: StudioPaths, now: () => number = Date.now) {
    this.db = db;
    this.paths = paths;
    this.now = now;
  }
  private stamp() {
    return new Date(this.now()).toISOString();
  }
  registerSecret(value: string) {
    if (value) this.extraSecrets.add(value);
  }
  private writeFailed() {
    if (this.failed) return;
    this.failed = true;
    const message =
      JSON.stringify({
        at: this.stamp(),
        level: 'error',
        operation: 'diagnostics_write_failed',
        message: 'Acquisition diagnostics could not be saved. Check local storage.',
      }) + '\n';
    process.stderr.write(message);
    try {
      appendFileSync(path.join(this.paths.log, 'diagnostics-errors.jsonl'), message, {
        mode: 0o600,
      });
    } catch {
      /* stderr already carries the failure. */
    }
  }
  private write(fn: () => void) {
    // Once the server has stopped there is nowhere to record; that is not a storage failure.
    if (!this.db.open) return;
    try {
      fn();
    } catch {
      this.writeFailed();
    }
  }
  clean(value: string): string;
  clean(value: object): Fields;
  clean(value: unknown): unknown;
  clean(value: unknown) {
    let saved: unknown[] = [];
    try {
      saved = Object.values(storedCredentials(this.paths));
    } catch {
      /* No secrets read: still apply structural/pattern filtering. */
    }
    const secrets = [
      ...saved,
      ...Object.values(credentialFields).map((k) => process.env[k]),
      ...this.extraSecrets,
    ];
    return sanitize(
      value,
      secrets.filter((s): s is string => typeof s === 'string' && !!s),
    );
  }
  within<T>(context: Context, fn: () => T): T {
    return this.context.run({ ...this.context.getStore(), ...context }, fn);
  }
  event(event: Event) {
    const e = { ...this.context.getStore(), ...event },
      at = this.stamp();
    // Diagnostics must never prevent shutdown. Signal failure without leaking the original payload.
    this.write(() => {
      const cleaned = this.clean({ ...e.data, ...(e.job_id ? { job_id: e.job_id } : {}) }),
        serialized = JSON.stringify(cleaned);
      const bounded = (text: string, size: number) =>
        size <= 65536 ? text : JSON.stringify({ truncated: true, preview: text.slice(0, 24000) });
      this.db
        .prepare(
          'INSERT INTO diagnostic_events(at,category,level,worker_id,provider,request_id,operation,data_json) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(
          at,
          e.category,
          e.level ?? 'info',
          e.worker_id ?? null,
          e.provider ?? null,
          e.request_id ?? null,
          e.operation,
          bounded(serialized, Buffer.byteLength(serialized)),
        );
      if (e.category === 'job' && e.operation === 'state_changed' && e.worker_id)
        this.milestone(e.worker_id, 'job.state_changed', cleaned);
      const notFound =
        e.category === 'provider' && e.operation.startsWith('GET ') && cleaned.status === 404;
      if (e.worker_id && (e.level === 'error' || e.level === 'warn') && !notFound) {
        const { status, error, message, failed_files, ready } = cleaned;
        // Timings/request IDs vary on each retry; fingerprint the actual failure instead.
        const failure = JSON.stringify({ status, error, message, failed_files, ready }),
          signature = createHash('sha256')
            .update(e.operation + failure)
            .digest('hex');
        this.db
          .prepare(
            `INSERT INTO acquisition_failures VALUES (?,?,?,?,1,?,?) ON CONFLICT(worker_id,signature)
          DO UPDATE SET last_at=excluded.last_at,occurrences=occurrences+1`,
          )
          .run(e.worker_id, signature, at, at, e.operation, bounded(failure, failure.length));
      }
      if (this.now() >= this.nextPrune) {
        this.nextPrune = this.now() + 3600000;
        this.db
          .prepare(
            'DELETE FROM diagnostic_events WHERE at < ? OR id <= (SELECT COALESCE(MAX(id),0)-10000 FROM diagnostic_events)',
          )
          .run(new Date(this.now() - 90 * 86400000).toISOString());
      }
    });
  }
  error(operation: string, error: unknown, context: Context = {}) {
    this.event({
      ...context,
      category: 'server',
      level: 'error',
      operation,
      data: { error: error instanceof Error ? error : 'Unknown' },
    });
  }
  private snapshot(worker_id: string) {
    const row = this.db
      .prepare<[string], { snapshot_json: string }>(
        'SELECT snapshot_json FROM acquisition_history WHERE worker_id=?',
      )
      .get(worker_id);
    return row && parseSnapshot(row.snapshot_json);
  }
  acquisition(w: RentalRecord, previous?: RentalRecord | null) {
    this.write(() => this.writeAcquisition(w, previous));
  }
  private writeAcquisition(w: RentalRecord, previous?: RentalRecord | null) {
    const issue = w.issue && this.clean(w.issue),
      snapshot = nextSnapshot(w, this.snapshot(w.id), issue, this.stamp());
    this.db
      .prepare(
        'INSERT INTO acquisition_history VALUES (?,?,?,?,?) ON CONFLICT(worker_id) DO UPDATE SET snapshot_json=excluded.snapshot_json',
      )
      .run(w.id, w.created_at, w.provider, w.worker_class, JSON.stringify(snapshot));
    const state = (v: RentalRecord) =>
      JSON.stringify([
        v.state,
        v.preparation?.stage ?? v.preparation?.phase,
        v.issue,
        v.provider_id,
        v.ready_at,
        v.released_at,
      ]);
    if (!previous || state(previous) !== state(w))
      this.milestone(w.id, 'state_changed', {
        state: w.state,
        phase: snapshot.phase,
        issue,
        provider_id: w.provider_id,
        bytes_done: w.preparation?.bytes_done,
        bytes_total: w.preparation?.bytes_total,
        failed_files: w.preparation?.files
          .filter((f) => f.error)
          .map((f) => ({ name: f.name, error: f.error })),
        ready_at: w.ready_at,
        released_at: w.released_at,
      });
  }
  milestone(worker_id: string, operation: string, data: unknown) {
    this.write(() =>
      this.db
        .prepare(
          'INSERT INTO acquisition_events(worker_id,at,operation,data_json) VALUES (?,?,?,?)',
        )
        .run(worker_id, this.stamp(), operation, JSON.stringify(this.clean(data))),
    );
  }
  action(worker_id: string, action: string) {
    this.milestone(worker_id, 'user_action', { action });
    if (['reconnect', 'retry_preparation', 'omit_loras', 'local_fallback'].includes(action))
      this.write(() =>
        this.db
          .prepare(
            "UPDATE acquisition_history SET snapshot_json=json_set(snapshot_json,'$.recovery_actions',COALESCE(json_extract(snapshot_json,'$.recovery_actions'),0)+1) WHERE worker_id=?",
          )
          .run(worker_id),
      );
  }
  annotate(worker_id: string, values: Annotation) {
    const record = this.snapshot(worker_id);
    if (!record) throw new SeedError('Worker history not found.');
    const clean = this.clean(values);
    if (clean.manual_intervention === false && record.manual_intervention === true)
      throw new SeedError('A recorded intervention cannot be erased.');
    this.db
      .prepare('UPDATE acquisition_history SET snapshot_json=? WHERE worker_id=?')
      .run(JSON.stringify({ ...record, ...clean }), worker_id);
    this.milestone(worker_id, 'annotation', clean);
  }
  history(filters: { from?: string; to?: string; provider?: string; worker_class?: string } = {}) {
    const rows = this.db
      .prepare<[Record<string, string | null>], { snapshot_json: string }>(
        `SELECT snapshot_json FROM acquisition_history WHERE (@from IS NULL OR created_at>=@from)
      AND (@to IS NULL OR created_at<@to) AND (@provider IS NULL OR provider=@provider)
      AND (@worker_class IS NULL OR worker_class=@worker_class) ORDER BY created_at DESC`,
      )
      .all(
        Object.fromEntries(
          (['from', 'to', 'provider', 'worker_class'] as const).map((k) => [k, filters[k] ?? null]),
        ),
      );
    const now = this.stamp();
    return {
      generated_at: now,
      filters,
      // A damaged snapshot is left out of the report; opening that worker shows the error.
      ...acquisitionReport(rows.map((row) => parseJson(row.snapshot_json)).filter(isSnapshot), now),
      retention: {
        acquisitions: 'Retained until explicitly removed with application data.',
        details: '90 days, up to 10,000 events; lifecycle milestones retained separately.',
      },
      diagnostics_write_failed: this.failed,
    };
  }
  private rows<R extends { data_json: string }>(sql: string, ...values: unknown[]) {
    return this.db
      .prepare<unknown[], R>(sql)
      .all(...values)
      .map(({ data_json, ...row }) => ({ ...row, data: parseJson(data_json) }));
  }
  details(worker_id: string, after = 0): WorkerDiagnostics {
    const events = this.rows<Stored<DiagnosticEvent>>(
      'SELECT * FROM diagnostic_events WHERE worker_id=? AND id>? ORDER BY id LIMIT 500',
      worker_id,
      after,
    );
    return {
      worker: this.snapshot(worker_id) ?? null,
      milestones: this.rows<Stored<WorkerDiagnostics['milestones'][number]>>(
        'SELECT * FROM acquisition_events WHERE worker_id=? ORDER BY id',
        worker_id,
      ),
      failures: this.rows<Stored<AcquisitionFailure>>(
        'SELECT * FROM acquisition_failures WHERE worker_id=? ORDER BY first_at',
        worker_id,
      ),
      events,
      next_cursor: nextCursor(events),
    };
  }
  events(after = 0, level?: string): DiagnosticsPage {
    const items = this.rows<Stored<DiagnosticEvent>>(
      'SELECT * FROM diagnostic_events WHERE id>? AND (? IS NULL OR level=?) ORDER BY id LIMIT 500',
      after,
      level ?? null,
      level ?? null,
    );
    return { items, next_cursor: nextCursor(items), diagnostics_write_failed: this.failed };
  }
}

/** Bound memory before decoding, including errors and malformed bodies. */
export async function boundedText(
  response: Response,
  limit = 4 * 1024 * 1024,
  tooLarge = 'Provider response exceeds diagnostic/processing limit.',
) {
  if (!response.body) return '';
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.length;
      if (size > limit) throw new SeedError(tooLarge);
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export const diagnosticId = () => randomUUID();
