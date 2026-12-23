import { SeedError } from '../../shared/client-failure.js';
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { errorCode, type StudioPaths } from '../core/storage.js';

const Owner = Type.Object({ pid: Type.Integer({ minimum: 1 }) });
/** Fence before opening a database or starting any paid-operation owner. */
export function acquireCoordinator(paths: StudioPaths) {
  const file = path.join(paths.data, 'coordinator.lock'),
    lock = JSON.stringify({ pid: process.pid, token: randomUUID() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, lock, { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          if (readFileSync(file, 'utf8') === lock) unlinkSync(file);
        } catch {
          /* Already released. */
        }
      };
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    let raw: string, owner: unknown;
    try {
      raw = readFileSync(file, 'utf8');
      owner = JSON.parse(raw);
    } catch (cause) {
      throw new SeedError('Another Seed coordinator is starting for this profile.', { cause });
    }
    if (!Value.Check(Owner, owner)) throw new SeedError('Cannot verify the owner of this profile.');
    let alive = true;
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      alive = errorCode(error) !== 'ESRCH';
    }
    if (alive)
      throw new SeedError(
        'Seed is already running for this profile. Open the existing application.',
      );
    if (readFileSync(file, 'utf8') === raw) unlinkSync(file);
  }
  throw new SeedError('Another Seed coordinator owns this profile.');
}
