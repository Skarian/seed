import { startupStage, startupWarning } from './provider-api.js';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { StartupLogSnapshot } from '../../shared/contracts/pool.js';
import { type ProviderDriver, type RentalRecord, rental } from '../worker/contracts.js';
import { readRental } from './rentals.js';
import { Diagnostics, sanitize } from '../core/diagnostics.js';
import { matches } from '../core/storage.js';
import { LogCollectionError, plainText } from './provider-logs.js';

const StartupRecord = Type.Object({
  ...StartupLogSnapshot.properties,
  provider_closed: Type.Optional(Type.Boolean()),
  resource_id: Type.Optional(Type.String()),
  cursor: Type.Optional(Type.String()),
  progress_key: Type.Optional(Type.String()),
  progress_at: Type.Optional(Type.Number()),
});
type StartupRecord = Static<typeof StartupRecord>;
type Preparation = NonNullable<RentalRecord['preparation']>;
const executed = (w: RentalRecord) =>
  !!(
    w.ready_at ||
    w.adapters_frozen ||
    w.ready ||
    w.current_job_id ||
    w.issue?.code === 'worker_busy' ||
    ['ready', 'generating', 'saving'].includes(w.state)
  );
const stopped = (w: RentalRecord) =>
  !!(w.quit_mode || w.released_at || ['released', 'releasing'].includes(w.state));
const bytes = (value: number) =>
  value >= 1024 ** 3
    ? `${(value / 1024 ** 3).toFixed(1)} GB`
    : value >= 1024 ** 2
      ? `${(value / 1024 ** 2).toFixed(1)} MB`
      : `${Math.max(0, value)} bytes`;
const sealed = {
  rejected: 'The provider rejected this launch. No rental was created.',
  ready: 'Startup complete. The generation engine is available.',
  released: 'Worker released before startup completed.',
  quit: 'Startup capture stopped. Worker shutdown requested.',
};
const labels: { [action: string]: string | undefined } = {
  reconnect: 'Reconnecting to the worker.',
  retry_preparation: 'Retrying model preparation.',
  omit_loras: 'Skipping selected failed adapters.',
  local_fallback: 'Retrying model download through this PC.',
};
/** One line per acquisition file that newly failed, was skipped or was verified. */
function fileChanges(w: RentalRecord, prep: Preparation, previous: RentalRecord | null) {
  const lines = [];
  for (const file of prep.files) {
    const old = previous?.preparation?.files.find((f) => f.path === file.path);
    // Only files from the acquisition manifest, never job input files.
    const known =
      w.manifest.some((m) => m.path === file.path) ||
      w.requested_loras.some((l) => file.path.endsWith('/' + l.filename));
    if (!known) continue;
    if (file.error && file.error !== old?.error) lines.push(`${file.name}: ${file.error}`);
    else if (file.omitted && !old?.omitted) lines.push(`${file.name}: skipped.`);
    else if (file.ready && !old?.ready) lines.push(`${file.name}: verified.`);
  }
  return lines;
}

/** Small durable startup archive; never reads general worker/job diagnostic history. */
export class StartupLogs {
  private running = new Map<string, AbortController>();
  private next = new Map<string, number>();
  private denied = new Set<string>();
  private closing = false;
  private db: Database.Database;
  private diagnostics?: Diagnostics;
  private now: () => number;
  constructor(db: Database.Database, diagnostics?: Diagnostics, now: () => number = Date.now) {
    this.db = db;
    this.diagnostics = diagnostics;
    this.now = now;
  }
  private date() {
    return new Date(this.now()).toISOString();
  }
  private row(table: 'pool_workers' | 'worker_startup_logs', id: string) {
    const key = table === 'pool_workers' ? 'id' : 'worker_id';
    return this.db
      .prepare<[string], { snapshot_json: string }>(
        `SELECT snapshot_json FROM ${table} WHERE ${key}=?`,
      )
      .get(id)?.snapshot_json;
  }
  private worker(id: string) {
    const json = this.row('pool_workers', id);
    return json ? readRental(json) : null;
  }
  private record(id: string) {
    const json = this.row('worker_startup_logs', id);
    let value: unknown = null;
    try {
      value = JSON.parse(json ?? 'null');
    } catch {
      // A damaged record reads as missing; `read` then reports it as not captured.
    }
    return matches(StartupRecord, value) ? value : null;
  }
  private clean(text: string) {
    const message = { message: text };
    return plainText(this.diagnostics ? this.diagnostics.clean(message) : sanitize(message));
  }
  private write(r: StartupRecord) {
    r.revision++;
    // Provider tails are already small; bound the entire serialized record as well.
    while (Buffer.byteLength(JSON.stringify(r)) > 64000) {
      const section = r.sections.reduce((a, b) => (a.text.length > b.text.length ? a : b));
      section.text = section.text.slice(Math.max(1, Math.floor(section.text.length / 4)));
      r.truncated = true;
    }
    this.db
      .prepare(
        'INSERT INTO worker_startup_logs VALUES (?,?) ON CONFLICT(worker_id) DO UPDATE SET snapshot_json=excluded.snapshot_json',
      )
      .run(r.worker_id, JSON.stringify(r));
  }
  private protect(fn: () => void) {
    try {
      fn();
    } catch {
      // Storage failures must not stop readiness or termination. No original payload.
      this.diagnostics?.event({
        category: 'startup',
        operation: 'startup.storage_unavailable',
        data: { message: 'Startup logs could not be saved. Check local storage.' },
      });
    }
  }
  /** Applies `change` to the saved record, if it still exists. */
  private change(id: string, change: (r: StartupRecord) => void) {
    this.protect(() => {
      const current = this.record(id);
      if (!current) return;
      change(current);
      this.write(current);
    });
  }
  private append(r: StartupRecord, text: string) {
    const at = this.date();
    let section = r.sections.find((s) => s.source === 'Worker setup');
    if (!section) {
      section = { source: 'Worker setup', captured_at: at, text: '' };
      r.sections.push(section);
    }
    const lines = (section.text ? section.text.split('\n') : []).concat(
      `${at} ${this.clean(text).slice(0, 2000)}`,
    );
    if (lines.length > 100) r.truncated = true;
    section.text = lines.slice(-100).join('\n');
    section.captured_at = at;
    r.captured_at = at;
  }
  private opened(worker_id: string) {
    const r: StartupRecord = {
      worker_id,
      revision: 0,
      phase: 'acquire',
      collection: 'collecting',
      availability: 'pending',
      truncated: false,
      sections: [],
    };
    this.append(r, 'Worker requested. Waiting for the provider.');
    return r;
  }
  private seal(r: StartupRecord, w: RentalRecord) {
    r.collection = 'sealed';
    r.provider_closed = true;
    r.sealed_at = this.date();
    const reason = w.create_rejected
      ? 'rejected'
      : executed(w)
        ? 'ready'
        : w.released_at
          ? 'released'
          : 'quit';
    r.sealed_reason = reason;
    r.phase = 'complete';
    this.append(r, sealed[reason]);
    delete r.reason;
  }
  /** Notes preparation progress when it changes, and at least every 30 seconds. */
  private prepared(
    r: StartupRecord,
    w: RentalRecord,
    prep: Preparation,
    previous: RentalRecord | null,
  ) {
    r.provider_closed = true;
    r.phase = prep.stage === 'starting_engine' ? 'engine' : 'models';
    r.availability = 'available';
    delete r.reason;
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          prep.stage,
          prep.phase,
          prep.error,
          prep.stalled,
          prep.files.map((f) => [f.path, f.state, f.ready, f.omitted, f.error]),
        ]),
      )
      .digest('hex');
    const changed = r.progress_key !== key;
    if (!changed && this.now() - (r.progress_at ?? 0) < 30000) return;
    r.checked_at = this.date();
    const title =
      r.phase === 'engine'
        ? 'Starting generation engine.'
        : prep.stage === 'verifying'
          ? 'Verifying model files.'
          : 'Preparing model files.';
    this.append(r, `${title} ${bytes(prep.bytes_done)} of ${bytes(prep.bytes_total)}.`);
    if (changed) {
      if (prep.error) this.append(r, `Setup error: ${prep.error}`);
      if (prep.stalled) this.append(r, 'Waiting for transfer updates.');
      for (const line of fileChanges(w, prep, previous)) this.append(r, line);
    }
    r.progress_key = key;
    r.progress_at = this.now();
  }
  observe(w: RentalRecord, previous: RentalRecord | null) {
    // Always abort first, even if storage is unavailable.
    if (w.preparation || executed(w) || stopped(w)) this.running.get(w.id)?.abort();
    this.protect(() => {
      // A worker already past launch does not gain a raw capture window.
      const r = this.record(w.id) ?? (previous ? null : this.opened(w.id));
      if (!r) return;
      if (r.collection === 'sealed') {
        if (!w.released_at || r.sealed_reason !== 'quit') return;
        r.sealed_reason = 'released';
        this.append(r, 'Worker released.');
        return this.write(r);
      }
      const before = JSON.stringify(r),
        resource = w.resource?.id;
      r.resource_id ??= resource;
      if (resource && r.resource_id !== resource) {
        r.provider_closed = true;
        r.reason = 'The provider resource changed. No further provider logs will be collected.';
      }
      if (executed(w) || stopped(w)) this.seal(r, w);
      else if (w.preparation) this.prepared(r, w, w.preparation, previous);
      else if (w.issue && w.issue.code !== previous?.issue?.code)
        // Pool errors are controlled status messages, not raw job errors/stack traces.
        this.append(r, `Startup needs attention (${w.issue.code}). ${w.issue.message}`);
      if (JSON.stringify(r) !== before || !previous) this.write(r);
    });
  }
  action(id: string, action: string) {
    const label = labels[action];
    if (!label) return;
    this.protect(() => {
      const r = this.record(id);
      if (r?.collection !== 'collecting') return;
      this.append(r, label);
      this.write(r);
    });
  }
  private eligible(w: RentalRecord | null, r: StartupRecord | null): r is StartupRecord {
    return Boolean(
      !this.closing &&
      w &&
      r &&
      r.collection === 'collecting' &&
      !r.provider_closed &&
      !w.preparation &&
      !executed(w) &&
      !stopped(w) &&
      w.resource &&
      (!r.resource_id || r.resource_id === w.resource.id),
    );
  }
  credentialsChanged() {
    for (const controller of this.running.values()) controller.abort();
    this.denied.clear();
    this.next.clear();
  }
  async collect(w: RentalRecord, driver: ProviderDriver) {
    if (
      !driver.collectStartupLogs ||
      this.running.has(w.id) ||
      this.denied.has(w.id) ||
      this.now() < (this.next.get(w.id) ?? 0)
    )
      return;
    const r = this.record(w.id);
    if (!this.eligible(this.worker(w.id), r)) return;
    const controller = new AbortController();
    this.running.set(w.id, controller);
    this.next.set(
      w.id,
      this.now() + (w.provider === 'runpod' ? 10000 : 15000) + Math.random() * 1000,
    );
    this.protect(() => {
      r.attempted_at = this.date();
      this.write(r);
    });
    const valid = () =>
      !controller.signal.aborted && this.eligible(this.worker(w.id), this.record(w.id));
    try {
      const result = await driver.collectStartupLogs(w, controller.signal, r.cursor);
      if (!valid()) return;
      this.change(w.id, (current) => {
        current.checked_at = this.date();
        current.availability = 'available';
        delete current.reason;
        current.cursor = result.cursor;
        current.truncated ||= result.truncated;
        let section = current.sections.find((s) => s.source === result.source);
        const stage = startupStage(result.text);
        const incoming =
          result.text &&
          (startupWarning(result.text) ??
            (stage === 'downloading_container'
              ? 'Downloading container image.'
              : stage === 'verifying_container'
                ? 'Verifying container layers.'
                : 'The provider reported container startup activity.'));
        if (!incoming || section?.text === incoming) return;
        if (!section) {
          section = { source: result.source, text: '', captured_at: this.date() };
          current.sections.unshift(section);
        }
        section.text = incoming;
        section.captured_at = this.date();
        current.captured_at = this.date();
      });
    } catch (error) {
      if (!valid()) return;
      const known =
        error instanceof LogCollectionError
          ? error
          : new LogCollectionError(
              'Startup log updates are delayed. They will retry automatically.',
            );
      this.next.set(w.id, this.now() + known.retryAfterMs);
      if (known.auth) this.denied.add(w.id);
      this.change(w.id, (current) => {
        current.availability = 'unavailable';
        current.reason = known.message;
        this.diagnostics?.event({
          category: 'startup',
          operation: 'startup.collection_unavailable',
          ...rental(w),
          data: { message: known.message },
        });
      });
    } finally {
      if (this.running.get(w.id) === controller) this.running.delete(w.id);
    }
  }
  read(id: string): StartupLogSnapshot | null {
    const r = this.record(id);
    if (r) {
      const snapshot = Value.Clean(StartupLogSnapshot, r);
      if (matches(StartupLogSnapshot, snapshot)) return snapshot;
    }
    return this.row('pool_workers', id)
      ? {
          worker_id: id,
          revision: 0,
          phase: 'complete',
          collection: 'sealed',
          availability: 'unavailable',
          sealed_reason: 'not_captured',
          reason: 'Startup logs were not captured for this worker.',
          truncated: false,
          sections: [],
        }
      : null;
  }
  close() {
    this.closing = true;
    for (const controller of this.running.values()) controller.abort();
  }
}
