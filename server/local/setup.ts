import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { LocalSetupStatus } from '../../shared/contracts/pool.js';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { StudioPaths } from '../core/storage.js';
import { packageRoot } from '../core/runtime.js';
import { localLease } from '../../scripts/local-lock.mjs';
import { engineSpec, hardwareProfile, hardwareProfiles } from '../core/hardware.js';
import { childEnvironment } from './adapters.js';
import { localRoot } from './runtime.js';

type Model = { path: string; size: number; sha256: string };
const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));
/** Explicit installation only; observing setup never starts a download or GPU. */
export class LocalSetup {
  readonly root: string;
  private child?: ChildProcess;
  private task?: Promise<void>;
  private starting = false;
  private closing = false;
  private progress: Pick<LocalSetupStatus, 'state' | 'phase' | 'error'> = {
    state: 'idle',
    phase: 'Not set up',
  };
  constructor(paths: StudioPaths, root?: string) {
    this.root = localRoot(paths, root);
    try {
      this.progress = JSON.parse(readFileSync(path.join(this.root, 'setup-status.json'), 'utf8'));
    } catch {}
    if (this.progress.state === 'running')
      this.progress = {
        state: 'failed',
        phase: 'Setup interrupted',
        error: 'Resume setup to verify existing files and continue downloads.',
      };
  }
  private async models(): Promise<Model[]> {
    const read = (name: string) => readJson(path.join(packageRoot, 'worker', name));
    // The detected GPU picks the profile once the runtime exists; until then show the first estimate.
    let gpu: string | undefined;
    try {
      gpu = (await readJson(path.join(this.root, 'runtime-ready.json'))).gpu;
    } catch {}
    const profile = gpu === undefined ? hardwareProfiles()[0] : hardwareProfile(gpu);
    const files: Model[] = [
      ...(await read('models-image.json')),
      ...(profile ? await read(profile.manifest) : []),
      ...(await read('qwen-model.json')).files,
    ];
    return [...new Map(files.map((file) => [file.path, file])).values()];
  }
  private async persist() {
    const file = path.join(this.root, 'setup-status.json');
    await fs.writeFile(file + '.tmp', JSON.stringify(this.progress));
    await fs.rename(file + '.tmp', file);
  }
  async status(): Promise<LocalSetupStatus> {
    const models = await this.models();
    let bytes = 0,
      complete = 0;
    for (const model of models) {
      for (const suffix of ['', '.part']) {
        try {
          const { size } = await fs.stat(path.join(this.root, 'models', model.path + suffix));
          bytes += Math.min(size, model.size);
          if (!suffix && size === model.size) complete++;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
    let runtime = false,
      verified = false;
    try {
      const ready = path.join(this.root, 'runtime-ready.json');
      runtime = (await readJson(ready)).revision === engineSpec().revision;
      const saved = await readJson(path.join(this.root, 'models-verified.json'));
      verified = models.every((model) =>
        saved.files?.some(
          (entry: Model) =>
            entry.path === model.path && entry.sha256 === model.sha256 && entry.size === model.size,
        ),
      );
    } catch {}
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
    if (this.closing) throw Error('Seed is closing.');
    if (process.platform !== 'win32') throw Error('Local workers currently require Windows.');
    if (this.task || this.starting) return this.status();
    this.starting = true;
    try {
      const status = await this.status();
      if (this.closing) throw Error('Seed is closing.');
      if (status.disk_free_bytes === undefined)
        throw Error('Cannot determine free disk space for local setup.');
      if (status.disk_free_bytes < status.required_additional_bytes)
        throw Error(
          `Local setup needs ${Math.ceil(status.required_additional_bytes / 1024 ** 3)} GiB more free space. Free disk space and resume setup.`,
        );
      await fs.mkdir(this.root, { recursive: true });
      this.progress = { state: 'running', phase: 'Installing native runtime' };
      await this.persist();
      this.task = (async () => {
        for (const mode of ['runtime', 'models']) {
          if (this.closing) throw Error('Setup interrupted by shutdown.');
          this.progress.phase =
            mode === 'runtime' ? 'Installing native runtime' : 'Downloading and verifying models';
          await this.persist();
          await new Promise<void>((resolve, reject) => {
            const script = path.join(packageRoot, 'scripts/setup-local-worker.mjs'),
              parent = String(process.pid);
            const child = spawn(process.execPath, [script, mode], {
              windowsHide: true,
              stdio: ['pipe', 'pipe', 'pipe'],
              env: { ...childEnvironment(), SEED_LOCAL_ROOT: this.root, SEED_SETUP_PARENT: parent },
            });
            this.child = child;
            let stderr = '';
            child.stdin?.on('error', () => {});
            child.stderr?.on('data', (chunk: Buffer) => {
              stderr = (stderr + chunk.toString()).slice(-4000);
            });
            child.stdout?.on('data', () => {});
            child.on('error', reject);
            const failed = `Local ${mode} setup failed. Retry to resume verified downloads. `;
            child.on('exit', (code) => {
              if (this.child === child) this.child = undefined;
              if (code === 0) resolve();
              else reject(Error(failed + stderr.slice(-500)));
            });
          });
          if (this.closing) throw Error('Setup interrupted by shutdown.');
        }
        this.progress = { state: 'complete', phase: 'Ready to enable' };
      })()
        .catch((error) => {
          this.progress = {
            state: 'failed',
            phase: 'Setup needs attention',
            error: error instanceof Error ? error.message : 'Setup failed.',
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
      throw Error('Wait for setup to stop before removing local files.');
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
        const relative = path.relative(root, target);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
          throw Error('Cleanup target leaves the managed installation.');
        try {
          if (
            (await fs.lstat(target)).isSymbolicLink() ||
            path.resolve(await fs.realpath(target)).toLowerCase() !== target.toLowerCase()
          )
            throw Error('Cleanup refuses a redirected path: ' + name);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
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
