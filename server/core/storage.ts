import envPaths from 'env-paths';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Static, TSchema } from 'typebox';
import { Value } from 'typebox/value';

export type StudioPaths = { [kind in 'data' | 'config' | 'cache' | 'log' | 'temp']: string };

export function resolvePaths(developmentRoot?: string): StudioPaths {
  const system = envPaths('Seed', { suffix: '' });
  if (!developmentRoot) return system;
  // `profile:NAME` selects a named profile beside the system one; anything else is a folder.
  const profile = developmentRoot.startsWith('profile:') ? developmentRoot.slice(8) : undefined;
  if (profile !== undefined && !/^[a-z0-9-]{1,40}$/.test(profile))
    throw Error('Use a simple profile name.');
  const at = (kind: keyof StudioPaths) =>
    profile === undefined
      ? path.join(path.resolve(developmentRoot), kind)
      : path.join(system[kind], 'profiles', profile);
  return {
    data: at('data'),
    config: at('config'),
    cache: at('cache'),
    log: at('log'),
    temp: at('temp'),
  };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** `JSON.parse` for text this application wrote; the caller narrows the result. */
export const parseJson = (text: string): unknown => JSON.parse(text);
/** The `code` of a Node system error, such as `ENOENT`. */
export const errorCode = (error: unknown) =>
  isRecord(error) && typeof error.code === 'string' ? error.code : undefined;

/**
 * Parses a JSON file, or undefined when it does not exist. Any other failure, or a
 * value that does not match `schema`, throws `message`.
 */
export function readJson(file: string, message: string): unknown;
export function readJson<T extends TSchema>(
  file: string,
  message: string,
  schema: T,
): Static<T> | undefined;
export function readJson(file: string, message: string, schema?: TSchema): unknown {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw Error(message, { cause: error });
  }
  if (schema && !Value.Check(schema, value)) throw Error(message);
  return value;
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
