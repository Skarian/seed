import { offline } from '../worker/transport.js';
import { reservation } from '../core/db.js';
import type { WorkerGate } from '../worker/gate.js';
import { preparationFallback } from '../../shared/pool.js';
import type { Provider, WorkerState } from '../../shared/contracts/pool.js';
import type { Diagnostics } from '../core/diagnostics.js';
import {
  type PoolDependencies,
  type ProviderDriver,
  type RentalRecord,
  type WorkerHealth,
  rental,
} from '../worker/contracts.js';
import { PoolError, poolError, poolIssue, WorkerStarting } from '../worker/errors.js';
import {
  type RentalStore,
  frozen,
  live,
  move,
  observeHealth,
  preparationFailed,
  stopped,
} from './rentals.js';

const busyIssue = {
  code: 'worker_busy',
  message:
    'This worker is executing a request outside its recorded assignment. Reconnect or quit it before using it again.',
  retryable: true,
};
/** Records a health check: adapters, readiness and the state it implies. */
function applyHealth(w: RentalRecord, health: WorkerHealth, now: string) {
  observeHealth(w, health);
  w.workflows = health.workflows;
  w.session_id = health.session_id;
  if (health.ready) {
    const installed = w.requested_loras.filter((l) =>
      health.installed_loras.some(
        (actual) =>
          actual.filename === l.filename &&
          actual.sha256 === l.sha256 &&
          actual.routes.includes(l.route),
      ),
    );
    if (frozen(w) && JSON.stringify(installed) !== JSON.stringify(w.installed_loras))
      throw Error('The worker adapter inventory changed. Reconnect to the original worker.');
    w.installed_loras = installed;
    w.adapters_frozen = true;
  }
  const failed = preparationFailed(health.preparation);
  const foreignBusy =
    Boolean(health.busy) && (!health.active_job_id || health.active_job_id !== w.attempt_id);
  w.ready = health.ready && !failed && !foreignBusy;
  if (w.ready && !w.ready_at) w.ready_at = now;
  const assigned: WorkerState = w.state === 'saving' ? 'saving' : 'generating';
  const idle: WorkerState =
    w.quit_mode === 'finish' ? 'finishing' : w.ready ? 'ready' : 'preparing';
  move(w, foreignBusy || failed ? 'needs_attention' : w.current_job_id ? assigned : idle);
  w.issue = foreignBusy
    ? busyIssue
    : failed
      ? {
          code: 'preparation_failed',
          message: health.preparation.error ?? preparationFallback,
          retryable: true,
        }
      : undefined;
}

/** Drives each rental through creation, preparation and release on the pool's tick. */
export class RentalSupervisor {
  private closing = false;
  private inFlight = new Map<string, Promise<void>>();
  private quitting = new Map<string, Promise<void>>();
  private releaseChecks = new Map<string, number>();
  private credentialChanges = new Set<Provider>();
  private providerChecks = new Map<string, number>();
  private providerBackoff = new Map<Provider, number>();
  private accessChecks = new Map<string, number>();
  private store: RentalStore;
  private dependencies: PoolDependencies;
  private gate: WorkerGate;
  private now: () => number;
  /** Whether a queued job still waits for this rental, which delays Finish. */
  private pending: (w: RentalRecord) => boolean;
  private diagnostics?: Diagnostics;
  constructor(
    store: RentalStore,
    dependencies: PoolDependencies,
    now: () => number,
    pending: (w: RentalRecord) => boolean,
    gate: WorkerGate,
    diagnostics?: Diagnostics,
  ) {
    this.store = store;
    this.dependencies = dependencies;
    this.now = now;
    this.pending = pending;
    this.gate = gate;
    this.diagnostics = diagnostics;
  }
  private date() {
    return new Date(this.now()).toISOString();
  }
  /** Starts no further ticks. */
  stop() {
    this.closing = true;
  }
  async close() {
    this.stop();
    try {
      await this.dependencies.worker.close();
    } finally {
      await Promise.allSettled([...this.inFlight.values(), ...this.quitting.values()]);
    }
  }
  async tick() {
    if (this.closing) return;
    for (const w of this.store.all().filter((candidate) => !stopped(candidate))) {
      void this.store.startupLogs.collect(w, this.dependencies.providers[w.provider]).catch(() =>
        this.diagnostics?.event({
          category: 'startup',
          operation: 'startup.collection_unavailable',
          worker_id: w.id,
          data: { message: 'Startup logs are temporarily unavailable.' },
        }),
      );
      if (
        w.quit_mode === 'now' ||
        (w.quit_mode === 'finish' &&
          (this.gate.down(w.id) || this.gate.expired(w.id)) &&
          reservation(this.store.db, w.id)?.state !== 'saving')
      ) {
        this.releaseNow(w.id);
        continue;
      }
      if (this.inFlight.has(w.id) || this.quitting.has(w.id)) continue;
      const task = this.advance(w.id)
        .catch((error: unknown) => this.failed(w, error))
        .finally(() => this.inFlight.delete(w.id));
      this.inFlight.set(w.id, task);
    }
    await Promise.allSettled(this.inFlight.values());
  }
  private failed(w: RentalRecord, error: unknown) {
    if (error instanceof WorkerStarting) {
      this.diagnostics?.event({
        category: 'worker',
        operation: 'transport.starting',
        ...rental(w),
        data: { error },
      });
      return;
    }
    if (error instanceof PoolError && error.issue.code === 'incompatible_worker')
      this.gate.startFailed(w.id, true);

    this.diagnostics?.error('worker.advance', error, rental(w));
    this.store.update(w.id, (current) => {
      if (!live(current)) return;
      move(current, 'needs_attention');
      current.issue = poolIssue(error, current.id);
    });
  }
  /** Runs one operation on a worker at a time, alongside the tick's checks. */
  exclusive(id: string, run: () => Promise<void>) {
    if (this.inFlight.has(id)) throw Error('Wait for the current worker check to finish.');
    const task = run().finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, task);
    return task;
  }
  /** Freezes new purchases from `provider` while `change` runs. */
  async changingCredentials(provider: Provider, change: () => Promise<void>) {
    if (this.credentialChanges.has(provider))
      throw Error('Wait for the current provider credential update to finish.');
    this.credentialChanges.add(provider);
    try {
      await Promise.allSettled(
        [...this.inFlight.entries()]
          .filter(([id]) => this.store.get(id)?.provider === provider)
          .map(([, task]) => task),
      );
      await change();
    } finally {
      this.credentialChanges.delete(provider);
      void this.tick();
    }
  }
  private async advance(id: string) {
    let w = this.store.require(id);
    if (stopped(w)) return;
    const provider = this.dependencies.providers[w.provider];
    if (!w.create_sent) {
      if (!(await this.create(w, provider))) return;
      w = this.store.require(id);
      if (w.quit_mode === 'now') return this.releaseNow(id);
    }
    const resource = await this.verify(w, provider);
    if (resource === null) return;
    w = this.store.require(id);
    if (!resource) {
      if (w.resource)
        return this.markReleased(id, 'The provider reports that this rental no longer exists.');
      throw poolError(
        'launch_uncertain',
        'The provider has not confirmed this launch. Seed will keep checking without creating another rental. You can still choose Quit now.',
        true,
      );
    }
    if (
      w.quit_mode === 'now' ||
      (w.quit_mode === 'finish' && !w.current_job_id && !this.pending(w))
    )
      return this.releaseNow(id);
    if (!resource.ssh) {
      this.store.update(id, (current) =>
        move(current, current.quit_mode === 'finish' ? 'finishing' : 'starting'),
      );
      return;
    }
    if (!(await this.access(w, provider))) return;

    const health = await this.gate.run(id, async () => {
      const driver = this.dependencies.worker;
      const current = this.store.require(id);
      const row = this.store.db
        .prepare<
          [string],
          { id: string; cleanup: number; ended_at: string; engine_session_id: string | null }
        >(
          'SELECT id,cleanup,ended_at,engine_session_id FROM job_attempts WHERE worker_id=? AND cleanup!=0 LIMIT 1',
        )
        .get(id);
      if (row) {
        // Once cancellation is confirmed in progress, a lost reply cannot free the worker.
        const cancelling = row.cleanup === 2;
        try {
          let receipt = await driver.receipt(current, row.id).catch(() => undefined);
          if ((cancelling || receipt !== null) && !receipt?.manifest_digest) {
            const session = cancelling ? (await driver.probe(current)).session_id : null;
            const changed = session && row.engine_session_id && session !== row.engine_session_id;
            const result = changed ? null : await driver.cancel(current, row.id);
            if (result === 'cancelling') {
              this.store.db
                .prepare('UPDATE job_attempts SET cleanup=2 WHERE id=? AND cleanup=1')
                .run(row.id);
              return undefined;
            }
            if (result === 'cancelled' || result === 'already_finished')
              receipt = await driver.receipt(current, row.id).catch(() => null);
          }
          if (receipt?.manifest_digest)
            void driver.acknowledge(current, row.id, receipt.manifest_digest).catch(() => {});
        } catch (error) {
          if (cancelling || !this.gate.expired(id, Date.parse(row.ended_at))) {
            this.gate.defer(id, true);
            throw error;
          }
          this.diagnostics?.error('worker.cleanup', error, rental(current));
        }
        this.store.db.prepare('UPDATE job_attempts SET cleanup=0 WHERE id=?').run(row.id);
      }
      return driver.prepare(current).catch((error: unknown) => {
        if (current.ready_at && (!(error instanceof WorkerStarting) || offline(error)))
          this.gate.defer(id, true);
        throw error;
      });
    });
    if (!health) return;
    if (health.ready) this.gate.online(id, health.session_id);
    else if (!this.store.require(id).current_job_id && health.preparation.error)
      this.gate.startFailed(id);

    if (live(this.store.require(id)))
      this.store.update(id, (current) => applyHealth(current, health, this.date()));
  }
  /** Sends the create call once. Returns false when the launch must wait. */
  private async create(w: RentalRecord, provider: ProviderDriver) {
    if (this.credentialChanges.has(w.provider)) return false;
    const auth = await this.dependencies.worker.auth(w);
    const current = this.store.require(w.id);
    if (current.quit_mode === 'now' || this.credentialChanges.has(w.provider)) return false;
    current.create_sent = true;
    current.allocated_at = this.date();
    this.store.save(current);
    try {
      const resource = await provider.create(current, auth);
      this.store.update(w.id, (saved) => {
        saved.resource = resource;
        saved.provider_id = resource.id;
        saved.allocated_at = resource.created_at ?? saved.allocated_at;
      });
    } catch (error) {
      if (error instanceof PoolError && error.definitive)
        this.store.update(w.id, (saved) => {
          saved.create_rejected = true;
          saved.create_sent = false;
          move(saved, 'released');
          saved.released_at = this.date();
          saved.issue = poolIssue(error, w.id);
        });
      throw error;
    }
    return true;
  }
  /**
   * The provider's view of the rental, read at most every 15 seconds and less often
   * while rate limited. Undefined means it is gone; null means nothing is known yet.
   * Quit and release deliberately bypass this cache and backoff.
   */
  private async verify(w: RentalRecord, provider: ProviderDriver) {
    const cached = w.last_verified_at ? w.resource : undefined;
    const due = Math.max(
      this.providerChecks.get(w.id) ?? 0,
      this.providerBackoff.get(w.provider) ?? 0,
    );
    if (this.now() < due) return cached ?? null;
    this.providerChecks.set(w.id, this.now() + 15_000);
    let found;
    try {
      found = (await provider.find(w)) ?? undefined;
    } catch (error) {
      if (error instanceof PoolError && error.issue.code === 'rate_limited')
        this.providerBackoff.set(w.provider, this.now() + 60_000);
      throw error;
    }
    if (found)
      this.store.update(w.id, (current) => {
        current.resource = found;
        current.provider_id = found.id;
        current.last_verified_at = this.date();
        if (current.issue?.code === 'rate_limited') current.issue = undefined;
      });
    return found;
  }
  /**
   * Registers instance access once the provider has started the container.
   * Registering while it pulls an image can be overwritten at startup.
   */
  private async access(w: RentalRecord, provider: ProviderDriver) {
    if (!provider.prepareAccess || w.access_prepared) return true;
    if (this.now() < (this.accessChecks.get(w.id) ?? 0)) return false;
    this.accessChecks.set(w.id, this.now() + 60_000);
    const auth = await this.dependencies.worker.auth(w);
    if (this.store.get(w.id)?.quit_mode === 'now') return false;
    await provider.prepareAccess(w, auth.public_key);
    const updated = this.store.update(w.id, (current) => {
      current.access_prepared = true;
    });
    return Boolean(updated && live(updated));
  }
  releaseNow(id: string) {
    if (this.quitting.has(id) || this.now() < (this.releaseChecks.get(id) ?? 0)) return;
    const task = this.release(id)
      .catch((error: unknown) => this.unconfirmed(id, error))
      .finally(() => this.quitting.delete(id));
    this.quitting.set(id, task);
  }
  private async release(id: string) {
    const w = this.store.require(id);
    if (stopped(w)) return;
    this.store.update(id, (current) => move(current, 'releasing'));
    // Stop local transfers immediately; provider termination does not depend
    // on SSH health, a model download, or an output-save operation finishing.
    this.disconnect(w);
    if (!w.create_sent && !w.resource) return this.markReleased(id);
    const driver = this.dependencies.providers[w.provider];
    const found = await driver.find(w);
    if (!found) {
      if (this.store.require(id).resource) return this.markReleased(id);
      throw poolError(
        'launch_uncertain',
        'Waiting for the provider to resolve this launch. Any rental that appears will be terminated automatically.',
        true,
      );
    }
    const updated = this.store.update(id, (current) => {
      current.resource = found;
      current.provider_id = found.id;
      current.delete_sent = true;
    });
    if (!updated) return;
    await driver.destroy(updated);
    if (await driver.find(updated))
      throw poolError(
        'release_pending',
        'The provider is still terminating this rental. Charges remain estimated until termination is confirmed.',
        true,
      );
    this.markReleased(id);
  }
  private unconfirmed(id: string, error: unknown) {
    if (error instanceof PoolError && error.issue.code === 'rate_limited')
      this.releaseChecks.set(id, this.now() + (error.retryAfterMs ?? 5000));
    this.diagnostics?.error('worker.release', error, { worker_id: id });
    this.store.update(id, (w) => {
      if (stopped(w)) return;
      move(w, 'releasing');
      const issue = poolIssue(error, id);
      w.issue = {
        ...issue,
        code: 'termination_unconfirmed',
        message: `Termination is not confirmed. ${error instanceof PoolError ? issue.message + ' ' : ''}This rental may still be billed; Seed will keep checking.`,
        action: 'Open provider console',
      };
    });
  }
  private markReleased(id: string, message?: string) {
    const worker = this.store.update(id, (w) => {
      move(w, 'released');
      w.released_at = this.date();
      w.ready = false;
      delete w.current_activity;
      delete w.current_phase;
      w.issue = message ? { code: 'rental_gone', message, retryable: false } : undefined;
    });
    if (worker) this.disconnect(worker);
  }
  private disconnect(w: RentalRecord) {
    void this.dependencies.worker
      .disconnect(w)
      .catch((error: unknown) => this.diagnostics?.error('worker.disconnect', error, rental(w)));
  }
}
