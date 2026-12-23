import { SeedError } from '../../shared/client-failure.js';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { Loras } from '../loras/loras.js';
import type { LoraSelection } from '../../shared/contracts/generation.js';
import type { CredentialField } from '../../shared/credentials.js';
import type {
  LaunchRequest,
  PoolAction,
  PoolIssue,
  PoolSnapshot,
  PoolWorker,
  WorkerClass,
  WorkerState,
} from '../../shared/contracts/pool.js';
import { type PoolDependencies, type RentalRecord, rental } from '../worker/contracts.js';
import { PoolError } from '../worker/errors.js';
import type { Diagnostics } from '../core/diagnostics.js';
import { StartupLogs } from './startup-logs.js';
import { isRejectedLaunch } from '../../shared/worker-outcome.js';
import type { LocalWorker } from '../local/worker.js';
import { bindExecutor, localExecutor, LocalTransport, type ExecutionWorker } from './executors.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import {
  RentalStore,
  failedBaseModel,
  failedFile,
  fallbackActivity,
  finish,
  frozen,
  live,
  move,
  observeHealth,
  publicWorker,
  stopped,
} from './rentals.js';
import { Launches } from './launches.js';
import { RentalSupervisor } from './supervisor.js';

const credentialProvider = (field: CredentialField) =>
  field === 'vastApiKey' ? 'vast' : field === 'runpodApiKey' ? 'runpod' : null;
/**
 * Actions after which the pool checks its workers at once. Quit releases the worker
 * directly, and the local fallback checks when its transfer ends.
 */
const checkedAfter: PoolAction[] = ['finish', 'reconnect', 'retry_preparation', 'omit_loras'];
type JobHooks = {
  pending: (w: RentalRecord) => boolean;
  cancel: (id?: string) => void;
  assigned?: (id: string) => { unknown: boolean; recovering: boolean };
};
export class WorkerPool {
  local?: LocalWorker;
  readonly now: () => number;
  readonly startupLogs: StartupLogs;
  readonly dependencies: PoolDependencies;
  readonly diagnostics?: Diagnostics;
  private timer?: ReturnType<typeof setInterval>;
  private db: Database.Database;
  private store: RentalStore;
  private supervisor: RentalSupervisor;
  private launches: Launches;
  private pendingJobs: JobHooks['pending'] = () => false;
  private cancelJobs: JobHooks['cancel'] = () => {};
  private assignedJob: NonNullable<JobHooks['assigned']> = () => ({
    unknown: false,
    recovering: false,
  });
  constructor(
    db: Database.Database,
    loras: Loras,
    dependencies: PoolDependencies,
    diagnostics?: Diagnostics,
  ) {
    this.db = db;
    this.dependencies = dependencies;
    this.diagnostics = diagnostics;
    this.now = dependencies.now ?? Date.now;
    this.startupLogs = new StartupLogs(db, diagnostics, this.now);
    this.store = new RentalStore(db, this.startupLogs, diagnostics);
    this.launches = new Launches(db, loras, dependencies, this.now, diagnostics);
    this.supervisor = new RentalSupervisor(
      this.store,
      dependencies,
      this.now,
      (w) => this.pendingJobs(w),
      diagnostics,
    );
  }
  async localAction(action: 'enable' | 'disable' | 'pause' | 'cancel' | 'recover' | 'unload') {
    const local = this.local;
    if (!local) throw new SeedError('Local workers are unavailable.');
    if (action === 'enable' || action === 'disable') await local.enable(action === 'enable');
    else if (action === 'cancel') await local.cancelNow((id) => this.cancelJobs(id));
    else await local[action]();
    return this.snapshot();
  }
  executor(id: string): ExecutionWorker | null {
    const local = this.local?.get();
    return local?.id === id ? local : this.get(id);
  }
  assignedExecutor(job: string): ExecutionWorker | null {
    const local = this.local?.get();
    return local?.current_job_id === job ? local : this.assigned(job);
  }
  executionDriver(worker: ExecutionWorker) {
    if (localExecutor(worker)) {
      if (!this.local) throw new SeedError('Local worker is unavailable.');
      return bindExecutor(new LocalTransport(this.local.runtime), worker);
    }
    return bindExecutor(this.dependencies.worker, worker);
  }
  claimExecutor(
    job: string,
    request: GenerationRequest,
    loras: LoraSelection[],
    created_at: string,
  ): ExecutionWorker | null {
    const role = request.workflow.endsWith('video') ? 'video' : 'image';
    const rented =
      request.target !== 'local' && this.claim(job, role, loras, created_at, request.workflow);
    if (rented) return rented;
    return request.target === 'cloud' ? null : (this.local?.claim(job, request) ?? null);
  }
  bindJobs(hooks: JobHooks) {
    this.pendingJobs = hooks.pending;
    this.cancelJobs = hooks.cancel;
    if (hooks.assigned) this.assignedJob = hooks.assigned;
  }
  private date() {
    return new Date(this.now()).toISOString();
  }
  all() {
    return this.store.all();
  }
  get(id: string) {
    return this.store.get(id);
  }
  snapshot(): PoolSnapshot {
    const rentals = this.all(),
      fallback = Boolean(this.dependencies.worker.fallbackBaseModels),
      now = this.date(),
      workers = rentals.map((w) =>
        publicWorker(
          w,
          now,
          w.current_job_id ? this.assignedJob(w.current_job_id) : null,
          fallback,
        ),
      ),
      active = workers.filter((w) => w.state !== 'released'),
      count = (match: (w: PoolWorker) => boolean) => active.filter(match).length,
      inState = (...states: WorkerState[]) => count((w) => states.includes(w.state));
    return {
      server_time: now,
      ...(this.local ? { local: this.local.get() } : {}),
      workers,
      summary: {
        active: active.length,
        ready: inState('ready'),
        busy: inState('generating', 'saving', 'finishing'),
        preparing: inState('starting', 'preparing', 'reconnecting'),
        needs_attention: inState('needs_attention'),
        hourly: rentals.reduce((n, w) => n + (w.create_sent && !stopped(w) ? w.hourly : 0), 0),
        estimated_spend: active.reduce((n, w) => n + w.estimated_spend, 0),
        image: count((w) => w.worker_class === 'image'),
        video: count((w) => w.worker_class === 'video'),
      },
    };
  }
  offers(role: WorkerClass) {
    return this.launches.offers(role);
  }
  async launch(input: LaunchRequest, key: string) {
    if (await this.launches.launch(input, key, (w) => this.store.save(w))) void this.tick();
    return this.snapshot();
  }
  start() {
    this.local?.start();
    this.timer = setInterval(() => void this.tick(), 2000);
    void this.tick();
  }
  async close(options: { skipLocal?: boolean } = {}) {
    // Stop ticks first: none may start while This PC shuts down.
    this.supervisor.stop();
    this.startupLogs.close();
    clearInterval(this.timer);
    if (!options.skipLocal)
      try {
        await this.local?.close();
      } catch {
        this.diagnostics?.event({
          category: 'worker',
          operation: 'local.close_pending',
          data: { message: 'Local shutdown remains unconfirmed.' },
        });
      }
    await this.supervisor.close();
  }
  tick() {
    return this.supervisor.tick();
  }
  async action(id: string, action: PoolAction, paths?: string[]) {
    const w = this.store.require(id);
    if (action === 'dismiss_launch_failure') this.dismiss(w);
    else if (stopped(w)) return this.snapshot();
    else {
      this.diagnostics?.action(id, action);
      this.startupLogs.action(id, action);
      if (action === 'finish') this.store.update(id, (current) => finish(current, this.date()));
      else if (action === 'quit') this.quit(id);
      else if (action === 'reconnect') await this.reconnect(w);
      else if (action === 'local_fallback') this.fallback(w);
      else await this.prepareAgain(w, action, paths);
      if (checkedAfter.includes(action)) void this.tick();
    }
    return this.snapshot();
  }
  private dismiss(w: RentalRecord) {
    if (!isRejectedLaunch(w) || w.resource)
      throw new SeedError('Only a confirmed rejected launch can be dismissed.');
    if (w.launch_failure_dismissed_at) return;
    this.store.update(w.id, (current) => {
      current.launch_failure_dismissed_at = this.date();
    });
    this.diagnostics?.action(w.id, 'dismiss_launch_failure');
  }
  private quit(id: string) {
    this.store.update(id, (current) => {
      current.quit_mode = 'now';
      move(current, 'releasing');
    });
    this.cancelJobs(id);
    this.supervisor.releaseNow(id);
  }
  private async reconnect(w: RentalRecord) {
    await this.dependencies.worker.reconnect(w);
    this.store.update(w.id, (current) => {
      current.issue = undefined;
      move(current, 'reconnecting');
    });
  }
  /** Relays the failed base models through this PC, then lets the worker continue. */
  private fallback(w: RentalRecord) {
    const driver = this.dependencies.worker,
      id = w.id;
    if (!driver.fallbackBaseModels || frozen(w) || w.current_job_id || !failedBaseModel(w))
      throw new SeedError(
        'Local fallback is available only for failed base models before a worker becomes ready.',
      );
    void this.supervisor
      .exclusive(id, async () => {
        this.store.update(id, (current) => {
          move(current, 'preparing');
          current.current_activity = fallbackActivity;
          current.issue = undefined;
        });
        let issue: PoolIssue | undefined;
        try {
          await driver.fallbackBaseModels?.(this.store.require(id));
        } catch (error) {
          this.diagnostics?.error('worker.local_fallback', error, rental(w));
          issue =
            error instanceof PoolError
              ? error.issue
              : {
                  code: 'preparation_failed',
                  message:
                    'The base model transfer failed. Retry preparation or the local fallback after checking your connection and storage.',
                  retryable: true,
                };
        }
        this.store.update(id, (current) => {
          delete current.current_activity;
          if (!live(current)) return;
          move(current, issue ? 'needs_attention' : 'preparing');
          if (issue) current.issue = issue;
        });
      })
      .finally(() => void this.tick());
  }
  /** Retries preparation, or omits the chosen failed optional adapters. */
  private async prepareAgain(w: RentalRecord, action: PoolAction, paths?: string[]) {
    if (frozen(w) || w.current_job_id)
      throw new SeedError(
        'Adapter preparation is frozen after the worker becomes ready. Start a new worker for new LoRAs.',
      );
    const omittable = (p: string) =>
      w.preparation?.files.some((f) => f.path === p && f.optional && failedFile(f));
    if (action === 'omit_loras' && (!paths?.length || !paths.every(omittable)))
      throw new SeedError('Choose failed optional LoRAs to omit.');
    await this.supervisor.exclusive(w.id, async () => {
      const health = await this.dependencies.worker.prepare(
        w,
        action === 'retry_preparation' ? { retry: true } : { omit: paths },
      );
      this.store.update(w.id, (current) => {
        if (!live(current)) return;
        observeHealth(current, health);
        move(current, 'preparing');
        current.issue = undefined;
      });
    });
  }
  async actionAll(action: 'finish' | 'quit') {
    const workers = this.all().filter((w) => !stopped(w)),
      cutoff = this.date();
    if (action === 'finish') {
      this.db.transaction(() => {
        for (const w of workers) this.store.update(w.id, (current) => finish(current, cutoff));
      })();
      void this.tick();
    } else {
      this.cancelJobs();
      for (const w of workers) await this.action(w.id, action);
    }
    return this.snapshot();
  }
  compatible(w: RentalRecord, role: WorkerClass, loras: LoraSelection[], created_at: string) {
    return (
      w.worker_class === role &&
      w.ready &&
      ['ready', 'finishing', 'generating', 'saving'].includes(w.state) &&
      w.quit_mode !== 'now' &&
      (!w.finish_before || created_at <= w.finish_before) &&
      loras.every((l) => w.installed_loras.some((i) => i.id === l.id && i.revision === l.revision))
    );
  }
  claim(
    job: string,
    role: WorkerClass,
    loras: LoraSelection[],
    created_at: string,
    workflow?: string,
  ) {
    return this.db.transaction(() => {
      const w = this.all().find(
        (candidate) =>
          !candidate.current_job_id &&
          this.compatible(candidate, role, loras, created_at) &&
          (workflow !== 'image-to-image' || candidate.workflows?.includes(workflow)),
      );
      if (!w) return null;
      const id = randomUUID(),
        attempt = { id, job_id: job, worker_id: w.id, created_at: this.date() };
      this.db
        .prepare('INSERT INTO job_attempts VALUES (?,?,?,?,?)')
        .run(id, job, w.id, 'active', JSON.stringify(attempt));
      w.current_job_id = job;
      move(w, 'generating');
      this.store.save(w);
      return w;
    })();
  }
  assigned(job: string) {
    return this.all().find((w) => w.current_job_id === job) ?? null;
  }
  saving(job: string) {
    if (this.local?.get()?.current_job_id === job) return this.local.saving(job);
    const w = this.assigned(job);
    if (w && !stopped(w)) this.store.update(w.id, (current) => move(current, 'saving'));
  }
  complete(job: string) {
    if (this.local?.get()?.current_job_id === job) return this.local.complete(job);
    const w = this.assigned(job);
    if (!w) return;
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE job_attempts SET state='finished' WHERE job_id=? AND state='active'")
        .run(job);
      this.store.update(w.id, (current) => {
        delete current.current_job_id;
        if (live(current))
          move(
            current,
            current.quit_mode === 'finish' ? 'finishing' : current.ready ? 'ready' : 'reconnecting',
          );
      });
    })();
  }
  /** Changes a provider key only when the replacement still owns every active rental. */
  async withCredentialChange(field: CredentialField, next: string | null, commit: () => void) {
    const provider = credentialProvider(field);
    if (!provider) return commit();
    // Freeze new purchases before yielding. Existing create calls finish using
    // the current key, then the replacement must still own every rental.
    await this.supervisor.changingCredentials(provider, async () => {
      const workers = this.all().filter((w) => w.provider === provider && !stopped(w));
      if (workers.length) {
        if (!next)
          throw new SeedError('Quit all workers from this provider before removing its key.');
        const driver = this.dependencies.providers[provider];
        if (!driver.validateCredential)
          throw new SeedError(
            'This provider cannot verify replacement keys while workers are active. Quit those workers first.',
          );
        await driver.validateCredential(next, workers);
      }
      commit();
      this.startupLogs.credentialsChanged();
    });
  }
}
