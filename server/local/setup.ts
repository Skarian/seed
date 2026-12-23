import { SeedError } from '../../shared/client-failure.js';
import { errorMessage } from '../core/http.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { LocalSetupStatus } from '../../shared/contracts/pool.js';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { errorCode, type StudioPaths } from '../core/storage.js';
import { LocalInstallation, localLease, modelFiles, setupScript } from './installation.js';
import { engineSpec } from '../../shared/hardware.js';
import { childEnvironment } from './adapters.js';
import { localRoot } from './runtime.js';

const Progress = Type.Pick(LocalSetupStatus, ['state', 'phase', 'error']);
const Model = Type.Object({ path: Type.String(), size: Type.Number(), sha256: Type.String() });
const Verified = Type.Object({ files: Type.Array(Model) });
/** Status needs only the probed GPU and engine revision of a runtime, even a partial one. */
const Runtime = Type.Partial(Type.Pick(LocalInstallation, ['revision', 'gpu']));
/** A small JSON file of `schema`, or undefined when it is missing or unreadable. */
function readValid<T extends TSchema>(file: string, schema: T) {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Value.Check(schema, value) ? value : undefined;
  } catch {
    return undefined;
  }
}
const absent = { throwIfNoEntry: false };
/** What the routes use of local setup; journey tests pass a fake instead of the installer. */
export type LocalSetupService = Pick<LocalSetup, 'status' | 'start' | 'cleanup' | 'close'>;
/** Explicit installation only; observing setup never starts a download or GPU. */
export class LocalSetup {
  readonly root: string;
  private child?: ChildProcess;
  private task?: Promise<void>;
  private starting = false;
  private closing = false;
  private progress: Static<typeof Progress>;
  constructor(paths: StudioPaths, root?: string) {
    this.root = localRoot(paths, root);
    const saved = readValid(path.join(this.root, 'setup-status.json'), Progress);
    this.progress = saved ?? { state: 'idle', phase: 'Not set up' };
    if (this.progress.state === 'running')
      this.progress = {
        state: 'failed',
        phase: 'Setup interrupted',
        error: 'Resume setup to verify existing files and continue downloads.',
      };
  }
  private async persist() {
    const file = path.join(this.root, 'setup-status.json');
    await fs.writeFile(file + '.tmp', JSON.stringify(this.progress));
    await fs.rename(file + '.tmp', file);
  }
  async status(): Promise<LocalSetupStatus> {
    const ready = readValid(path.join(this.root, 'runtime-ready.json'), Runtime);
    // The detected GPU picks the profile once the runtime exists; until then show the first estimate.
    const gpu = ready?.gpu;
    const models = modelFiles(gpu);
    let bytes = 0,
      complete = 0;
    for (const model of models) {
      const file = path.join(this.root, 'models', model.path);
      const size = statSync(file, absent)?.size;
      if (size === model.size) complete++;
      bytes += Math.min(size ?? statSync(file + '.part', absent)?.size ?? 0, model.size);
    }
    const runtime = ready?.revision === engineSpec().revision;
    const saved = readValid(path.join(this.root, 'models-verified.json'), Verified);
    const verified = models.every(({ path: modelPath, size, sha256 }) =>
      saved?.files.some((f) => f.path === modelPath && f.size === size && f.sha256 === sha256),
    );
    let disk: number | undefined;
    // The nearest existing ancestor holds the free space a new installation would use.
    for (let candidate = this.root; disk === undefined; candidate = path.dirname(candidate)) {
      try {
        const space = await fs.statfs(candidate);
        disk = space.bavail * space.bsize;
      } catch {
        if (path.dirname(candidate) === candidate) break;
      }
    }
    const total = models.reduce((sum, file) => sum + file.size, 0);
    return {
      supported: process.platform === 'win32',
      gpu,
      installed: runtime && verified && complete === models.length,
      ...this.progress,
      disk_free_bytes: disk,
      required_additional_bytes: Math.max(0, total - bytes) + (runtime ? 2 : 36) * 1024 ** 3,
      bytes_done: bytes,
      bytes_total: total,
      files_done: complete,
      files_total: models.length,
    };
  }
  async start() {
    if (this.closing) throw new SeedError('Seed is closing.');
    if (process.platform !== 'win32')
      throw new SeedError('Local workers currently require Windows.');
    if (this.task || this.starting) return this.status();
    this.starting = true;
    try {
      const status = await this.status();
      if (this.closing) throw new SeedError('Seed is closing.');
      if (status.disk_free_bytes === undefined)
        throw new SeedError('Cannot determine free disk space for local setup.');
      if (status.disk_free_bytes < status.required_additional_bytes)
        throw new SeedError(
          `Local setup needs ${Math.ceil(status.required_additional_bytes / 1024 ** 3)} GiB more free space. Free disk space and resume setup.`,
        );
      await fs.mkdir(this.root, { recursive: true });
      this.progress = { state: 'running', phase: 'Installing native runtime' };
      await this.persist();
      this.task = (async () => {
        for (const mode of ['runtime', 'models']) {
          if (this.closing) throw new SeedError('Setup interrupted by shutdown.');
          this.progress.phase =
            mode === 'runtime' ? 'Installing native runtime' : 'Downloading and verifying models';
          await this.persist();
          await new Promise<void>((resolve, reject) => {
            const parent = String(process.pid);
            const child = spawn(process.execPath, [setupScript, mode], {
              windowsHide: true,
              env: { ...childEnvironment(), SEED_LOCAL_ROOT: this.root, SEED_SETUP_PARENT: parent },
            });
            this.child = child;

            child.stdin.on('error', () => {});
            child.stderr.resume();
            child.stdout.resume();
            child.on('error', reject);
            const failed = `Local ${mode} setup failed. Retry to resume verified downloads.`;
            child.on('exit', (code, signal) => {
              if (this.child === child) this.child = undefined;
              if (code === 0) resolve();
              else
                reject(
                  new SeedError(
                    failed + (signal ? ' Signal ' + signal : ' Exit code ' + code) + '.',
                  ),
                );
            });
          });
          if (this.closing) throw new SeedError('Setup interrupted by shutdown.');
        }
        this.progress = { state: 'complete', phase: 'Ready to enable' };
      })()
        .catch((error) => {
          this.progress = {
            state: 'failed',
            phase: 'Setup needs attention',
            error: errorMessage(error, 'Local setup failed. Check disk space and retry.'),
          };
        })
        // The catch above settles the chain, so this always runs once setup ends.
        .then(async () => {
          try {
            await this.persist();
          } catch {
            this.progress.error =
              'Could not save setup status. Check the local installation directory.';
          } finally {
            this.task = undefined;
          }
        });
      return this.status();
    } finally {
      this.starting = false;
    }
  }
  async cleanup(kind: 'models' | 'runtime' | 'all') {
    if (this.task || this.starting || this.closing)
      throw new SeedError('Wait for setup to stop before removing local files.');
    await fs.mkdir(this.root, { recursive: true });
    const release = await localLease(this.root);
    try {
      const root = await fs.realpath(this.root);
      const names = [
        ...(kind !== 'runtime' ? ['models', 'models-verified.json'] : []),
        ...(kind !== 'models'
          ? 'engine image video python tools cache downloads runtime-ready.json'.split(' ')
          : []),
      ];
      // A fixed allowlist excludes the durable workspace, Library, receipts and
      // diagnostic logs. Refuse redirected targets.
      for (const name of names) {
        const target = path.resolve(root, name);
        try {
          if (
            (await fs.lstat(target)).isSymbolicLink() ||
            path.resolve(await fs.realpath(target)).toLowerCase() !== target.toLowerCase()
          )
            throw new SeedError('Cleanup refuses a redirected path: ' + name);
        } catch (error) {
          if (errorCode(error) === 'ENOENT') continue;
          throw error;
        }
      }
      for (const name of names)
        await fs.rm(path.join(root, name), { recursive: true, force: true });
      this.progress = { state: 'idle', phase: 'Local files removed' };
      await fs.writeFile(path.join(root, 'setup-status.json'), JSON.stringify(this.progress));
      return this.status();
    } finally {
      await release();
    }
  }
  async close() {
    this.closing = true;
    if (this.child?.pid && this.child.exitCode === null) {
      const tree = ['/PID', String(this.child.pid), '/T', '/F'];
      await promisify(execFile)('taskkill', tree, { windowsHide: true }).catch(() => {});
    }
    await this.task;
  }
}
