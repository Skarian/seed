import envPaths from 'env-paths';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface StudioPaths {
  data: string;
  config: string;
  cache: string;
  log: string;
  temp: string;
}

export function resolvePaths(developmentRoot?: string): StudioPaths {
  const system = envPaths('Seed', { suffix: '' });
  if (!developmentRoot) return system;
  // `profile:NAME` selects a named profile beside the system one; anything else is a folder.
  const profile = developmentRoot.startsWith('profile:') ? developmentRoot.slice(8) : undefined;
  if (profile !== undefined && !/^[a-z0-9-]{1,40}$/.test(profile))
    throw Error('Use a simple profile name.');
  return Object.fromEntries(
    (['data', 'config', 'cache', 'log', 'temp'] as const).map((kind) => [
      kind,
      profile === undefined
        ? path.join(path.resolve(developmentRoot), kind)
        : path.join(system[kind], 'profiles', profile),
    ]),
  ) as unknown as StudioPaths;
}

/** Parses a JSON file, or undefined when it does not exist. Any other failure throws `message`. */
export function readJson(file: string, message: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw Error(message, { cause: error });
  }
}

/** Replaces a JSON file atomically, readable only by its owner. */
export function writeJson(file: string, value: unknown) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function prepareStorage(paths: StudioPaths): void {
  for (const directory of Object.values(paths)) mkdirSync(directory, { recursive: true });
  for (const directory of ['media/originals', 'media/prepared', 'media/outputs']) {
    mkdirSync(path.join(paths.data, directory), { recursive: true });
  }
}
