import { SeedError } from '../../shared/client-failure.js';
import envPaths from 'env-paths';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Type, type Static, type TSchema } from 'typebox';
import { Compile, type Validator } from 'typebox/compile';

export type StudioPaths = { [kind in 'data' | 'config' | 'cache' | 'log' | 'temp']: string };

export function resolvePaths(developmentRoot?: string): StudioPaths {
  const system = envPaths('Seed', { suffix: '' });
  if (!developmentRoot) return system;
  // `profile:NAME` selects a named profile beside the system one; anything else is a folder.
  const profile = developmentRoot.startsWith('profile:') ? developmentRoot.slice(8) : undefined;
  if (profile !== undefined && !/^[a-z0-9-]{1,40}$/.test(profile))
    throw new SeedError('Use a simple profile name.');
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
/** The `code` of a Node system error, such as `ENOENT`. */
export const errorCode = (error: unknown) =>
  isRecord(error) && typeof error.code === 'string' ? error.code : undefined;

const validators = new WeakMap<TSchema, Validator>(),
  anything = Type.Unknown(),
  list = Type.Array(anything);
/** Whether `value` matches `schema`. Each schema object is compiled once, so keep schemas at module level. */
export function matches<T extends TSchema>(schema: T, value: unknown): value is Static<T> {
  const validator = validators.get(schema) ?? Compile(schema);
  validators.set(schema, validator);
  return validator.Check(value);
}
/** Parses JSON text. With a schema, text that is not JSON or does not match throws `message`. */
export function parseJson(text: string): unknown;
export function parseJson<T extends TSchema>(text: string, schema: T, message: string): Static<T>;
export function parseJson(text: string, schema: TSchema = anything, message = 'Invalid JSON.') {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new SeedError(message, { cause: error });
  }
  if (!matches(schema, value)) throw new SeedError(message);
  return value;
}

/** Parses a JSON file, or undefined when it does not exist. Any other failure throws `message`. */
export function readJson(file: string, message: string): unknown;
export function readJson<T extends TSchema>(
  file: string,
  message: string,
  schema: T,
): Static<T> | undefined;
export function readJson(file: string, message: string, schema?: TSchema): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw new SeedError(message, { cause: error });
  }
  return parseJson(text, schema ?? anything, message);
}
/**
 * A saved JSON list split into the entries that match `schema` and the unreadable rest, which
 * callers write back unchanged so that one damaged entry never hides or loses the others.
 */
export function readList<T extends TSchema>(file: string, message: string, schema: T) {
  const saved = readJson(file, message, list) ?? [];
  return {
    items: saved.filter((entry) => matches(schema, entry)),
    unreadable: saved.filter((entry) => !matches(schema, entry)),
  };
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
