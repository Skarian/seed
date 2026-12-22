import type { WorkerDriver } from './contracts.js';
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
    return !h || (h.since === null && !h.restart_session && !h.starts && !h.due);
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
  expired(id: string) {
    const since = this.status(id)?.since;
    return since != null && this.now() - since >= 600000;
  }
  defer(id: string, offline: boolean) {
    const h = this.status(id),
      failures = h?.failures ?? 0;
    this.db
      .prepare(
        `INSERT INTO worker_health(worker_id,since,due,failures) VALUES(?,?,?,?)
 ON CONFLICT(worker_id) DO UPDATE SET since=excluded.since,due=excluded.due,failures=excluded.failures`,
      )
      .run(
        id,
        offline ? (h?.since ?? this.now()) : null,
        this.now() + Math.min(300000, 5000 * 2 ** failures),
        failures + 1,
      );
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
  async discard<W extends { id: string }>(
    worker: W,
    driver: Pick<WorkerDriver<W>, 'receipt' | 'cancel' | 'acknowledge'>,
  ) {
    const id = worker.id;
    const row = this.db
      .prepare<[string], { id: string }>(
        'SELECT id FROM job_attempts WHERE worker_id=? AND cleanup=1 LIMIT 1',
      )
      .get(id);
    if (!row) return;
    let receipt = await driver.receipt(worker, row.id);
    if (receipt && !receipt.manifest_digest) {
      const result = await driver.cancel(worker, row.id);
      if (result === 'cancelling') {
        this.defer(id, false);
        return;
      }
      if (result === 'cancelled' || result === 'already_finished')
        receipt = await driver.receipt(worker, row.id);
    }
    if (receipt?.manifest_digest)
      void driver.acknowledge(worker, row.id, receipt.manifest_digest).catch(() => {});
    this.db.prepare('UPDATE job_attempts SET cleanup=0 WHERE id=?').run(row.id);
  }
  online(id: string, session?: string) {
    this.db
      .prepare(
        'DELETE FROM worker_health WHERE worker_id=? AND (restart_session IS NULL OR restart_session!=?)',
      )
      .run(id, session ?? null);
  }
}
