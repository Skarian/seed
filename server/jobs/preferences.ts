import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  isEditSize,
  isImageSize,
  isVideoSize,
  type GeneratePreferences,
} from '../../shared/contracts/generation.js';
import { defaultPreferences, isResolutionSize } from '../../shared/resolution.js';
import { fail } from '../core/http.js';
import { errorCode, isRecord, parseJson, writeJson, type StudioPaths } from '../core/storage.js';

/** A rejected read or change: status, error code and message. */
type Failure = [number, string, string];
type Result = GeneratePreferences | Failure;
const unreadable = (message: string): Failure => [503, 'generate_preferences_unavailable', message];
const invalid = (message: string): Failure => [400, 'invalid_generate_preferences', message];

function readPreferences(file: string, candidates: boolean): Result {
  let value: unknown = null;
  try {
    value = parseJson(readFileSync(file, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { ...defaultPreferences };
    if (!(error instanceof SyntaxError))
      return unreadable('Cannot read remembered resolutions. Try again.');
  }
  if (!isRecord(value))
    return unreadable('Repair the saved preferences before remembering another resolution.');
  // A retired or unknown size falls back to the default for that family.
  const { image, edit, video } = value;
  return {
    image:
      isImageSize(image) && isResolutionSize('image', image, candidates)
        ? image
        : defaultPreferences.image,
    edit:
      isEditSize(edit) && isResolutionSize('edit', edit, candidates)
        ? edit
        : defaultPreferences.edit,
    video:
      isVideoSize(video) && isResolutionSize('video', video, candidates)
        ? video
        : defaultPreferences.video,
  };
}

function savePreferences(file: string, change: unknown, candidates: boolean): Result {
  if (!isRecord(change)) return invalid('Supply only the resolution selection that changed.');
  const { image, edit, video } = change,
    next =
      Object.keys(change).length !== 1
        ? undefined
        : isImageSize(image) && isResolutionSize('image', image, candidates)
          ? { image }
          : isEditSize(edit) && isResolutionSize('edit', edit, candidates)
            ? { edit }
            : isVideoSize(video) && isResolutionSize('video', video, candidates)
              ? { video }
              : undefined;
  if (!next) return invalid('Supply one supported resolution selection.');
  // Synchronous read/merge/rename cannot interleave in the installation's single
  // server coordinator. Each commit reads the latest settings, including other-family writes.
  const current = readPreferences(file, candidates);
  if (Array.isArray(current)) return current;
  const preferences = { ...current, ...next };
  try {
    writeJson(file, preferences);
  } catch {
    return [503, 'generate_preferences_save_failed', 'Selection not remembered. Try again.'];
  }
  return preferences;
}

export function registerGeneratePreferences(app: FastifyInstance, paths: StudioPaths) {
  const file = (mode = 'sfw') =>
    path.join(
      paths.config,
      mode === 'sfw' ? 'generate-preferences.json' : 'generate-preferences.' + mode + '.json',
    );
  const result = (reply: FastifyReply, action: (candidates: boolean) => Result) => {
    const candidates = process.env.SEED_QUALIFY_RESOLUTIONS === '1',
      preferences = action(candidates);
    if (Array.isArray(preferences)) {
      const [status, code, message] = preferences;
      void fail(reply, status, code, message, status === 503);
    } else void reply.send({ preferences, candidates });
  };
  app.get('/api/v1/generate-preferences', (request, reply) => {
    result(reply, (candidates) => readPreferences(file(request.mode), candidates));
  });
  app.patch('/api/v1/generate-preferences', (request, reply) => {
    result(reply, (candidates) => savePreferences(file(request.mode), request.body, candidates));
  });
}
