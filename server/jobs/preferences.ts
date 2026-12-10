import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { GeneratePreferences } from '../../shared/contracts/generation.js';
import { defaultPreferences, isResolutionSize } from '../../shared/resolution.js';
import { fail } from '../core/http.js';
import type { StudioPaths } from '../core/storage.js';

/** A rejected read or change: status, error code and message. */
type Failure = [number, string, string];
type Result = GeneratePreferences | Failure;
const unreadable = (message: string): Failure => [503, 'generate_preferences_unavailable', message];
const invalid = (message: string): Failure => [400, 'invalid_generate_preferences', message];

function readPreferences(file: string, candidates: boolean): Result {
  let value: unknown = null;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...defaultPreferences };
    if (!(error instanceof SyntaxError))
      return unreadable('Cannot read remembered resolutions. Try again.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return unreadable('Repair generate-preferences.json before remembering another resolution.');
  // A retired or unknown size falls back to the default for that family.
  const pair = value as Record<string, unknown>;
  const pick = (family: 'image' | 'video') =>
    isResolutionSize(family, pair[family], candidates) ? pair[family] : defaultPreferences[family];
  return { image: pick('image'), video: pick('video') } as GeneratePreferences;
}

function savePreferences(file: string, change: unknown, candidates: boolean): Result {
  if (!change || typeof change !== 'object' || Array.isArray(change))
    return invalid('Supply only the image or video selection that changed.');
  const keys = Object.keys(change),
    family = keys[0];
  if (
    keys.length !== 1 ||
    (family !== 'image' && family !== 'video') ||
    !isResolutionSize(family, (change as Record<string, unknown>)[family], candidates)
  )
    return invalid('Supply one supported image or video selection.');
  // Synchronous read/merge/rename cannot interleave in the installation's single
  // server coordinator. Each commit reads the latest pair, including other-family writes.
  const current = readPreferences(file, candidates);
  if (Array.isArray(current)) return current;
  const preferences = { ...current, ...change } as GeneratePreferences,
    temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(preferences, null, 2) + '\n', { flag: 'wx' });
    renameSync(temporary, file);
  } catch {
    return [503, 'generate_preferences_save_failed', 'Selection not remembered. Try again.'];
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* Renamed or unavailable; the saved pair is untouched on failure. */
    }
  }
  return preferences;
}

export function registerGeneratePreferences(app: FastifyInstance, paths: StudioPaths) {
  const file = path.join(paths.config, 'generate-preferences.json');
  const result = (reply: FastifyReply, action: (candidates: boolean) => Result) => {
    const candidates = process.env.SEED_QUALIFY_RESOLUTIONS === '1',
      preferences = action(candidates);
    if (!Array.isArray(preferences)) return { preferences, candidates };
    const [status, code, message] = preferences;
    return fail(reply, status, code, message, status === 503);
  };
  app.get('/api/v1/generate-preferences', async (_request, reply) =>
    result(reply, (candidates) => readPreferences(file, candidates)),
  );
  app.patch('/api/v1/generate-preferences', async (request, reply) =>
    result(reply, (candidates) => savePreferences(file, request.body, candidates)),
  );
}
