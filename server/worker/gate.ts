import type { classify } from './transport.js';
import type { Attempt } from '../core/db.js';
import type Database from 'better-sqlite3';
type Health = {
  since: number | null;
  due: number | null;
  failures: number;
  starts: number;
  restart_session: string | null;
};
/** The scheduler and the health timer share this deadline and in-flight fence. */
export class WorkerGate {
  private busy = new Set<string>();
  private db: Database.Database;
  readonly now: () => number;
  constructor(db: Database.Database, now: () => number) {
    this.db = db;
    this.now = now;
  }
  status(id: string) {
    return this.db
      .prepare<[string], Health>('SELECT * FROM worker_health WHERE worker_id=?')
      .get(id);
  }
  down(id: string) {
    return (this.status(id)?.starts ?? 0) >= 3;
  }
  healthy(id: string) {
    const h = this.status(id);
    if (h && (h.since !== null || h.restart_session || h.starts)) return false;
    return !this.db.prepare('SELECT 1 FROM job_attempts WHERE worker_id=? AND cleanup!=0').get(id);
  }
  available(id: string) {
    return !this.busy.has(id) && (this.status(id)?.due ?? 0) <= this.now() && !this.down(id);
  }
  async run<T>(id: string, fn: () => Promise<T>) {
    if (!this.available(id)) return undefined;
    this.busy.add(id);
    try {
      return await fn();
    } finally {
      this.busy.delete(id);
    }
  }
  expired(id: string, since = this.status(id)?.since) {
    return since != null && this.now() - since >= 600000;
  }
  loss(a: Attempt) {
    const local = a.worker_id.startsWith('local-');
    const saving = a.state === 'saving';
    if (saving && (local || a.reason === 'storage')) return null;
    if (this.down(a.worker_id)) return 'worker_down';
    const since = this.status(a.worker_id)?.since;
    if (since != null) return this.expired(a.worker_id, since) ? 'worker_unreachable' : null;
    if (!this.expired(a.worker_id, a.failure_since)) return null;
    if (a.reason === 'worker_unreachable') return a.reason;
    if (saving) return 'save_timeout';
    if (local && a.state === 'running') return 'seed_stopped';
    return a.reason;
  }
  retry(a: Attempt, reason: string, outcome: ReturnType<typeof classify> = 'unavailable') {
    const offline = outcome === 'offline';
    const storage = outcome === 'storage';
    const since = storage && a.state === 'saving' ? null : (a.failure_since ?? this.now());
    this.db
      .prepare(
        'UPDATE job_attempts SET reason=?,failure_since=?,failures=failures+1,retry_at=? WHERE id=? AND ended_at IS NULL',
      )
      .run(
        offline ? 'worker_unreachable' : storage ? 'storage' : reason,
        since,
        this.retryAt(a.failures),
        a.id,
      );
    if (!storage) this.defer(a.worker_id, offline);
  }
  retryAt(failures: number) {
    return this.now() + Math.min(300000, 5000 * 2 ** failures);
  }
  defer(id: string, offline: boolean) {
    const h = this.status(id),
      failures = h?.failures ?? 0;
    this.db
      .prepare(
        `INSERT INTO worker_health(worker_id,since,due,failures) VALUES(?,?,?,?)
 ON CONFLICT(worker_id) DO UPDATE SET since=excluded.since,due=excluded.due,failures=excluded.failures`,
      )
      .run(id, h?.since ?? (offline ? this.now() : null), this.retryAt(failures), failures + 1);
  }
  startFailed(id: string, broken = false) {
    this.defer(id, false);
    this.db
      .prepare(
        'UPDATE worker_health SET starts=CASE WHEN ? THEN 3 ELSE starts+1 END WHERE worker_id=?',
      )
      .run(Number(broken), id);
  }
  restart(id: string, session: string) {
    this.db
      .prepare(
        'INSERT INTO worker_health(worker_id,restart_session) VALUES(?,?) ON CONFLICT(worker_id) DO UPDATE SET restart_session=excluded.restart_session',
      )
      .run(id, session);
  }
  online(id: string, session?: string, a?: Attempt) {
    if (a?.failures)
      this.db
        .prepare(
          'UPDATE job_attempts SET reason=NULL,failure_since=NULL,failures=0,retry_at=NULL WHERE id=? AND ended_at IS NULL',
        )
        .run(a.id);
    this.db
      .prepare(
        'DELETE FROM worker_health WHERE worker_id=? AND (restart_session IS NULL OR restart_session!=?)',
      )
      .run(id, session ?? null);
  }
}
