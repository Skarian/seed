import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJson, writeJson, type StudioPaths } from './storage.js';
import type { CredentialField, CredentialStatuses } from '../../shared/credentials.js';
export type { CredentialField } from '../../shared/credentials.js';
export const credentialFields = {
  vastApiKey: 'VAST_API_KEY',
  runpodApiKey: 'RUNPOD_API_KEY',
  openrouterApiKey: 'OPENROUTER_API_KEY',
  civitaiKey: 'CIVITAI_API_KEY',
  huggingFaceToken: 'HF_TOKEN',
} as const;
const checks = new Map<string, { fingerprint: string; valid: boolean; at: string }>();
export function storedCredentials(paths: StudioPaths): Record<string, unknown> {
  const message = 'Cannot read Seed credentials. Repair credentials.json before continuing.';
  const value = readJson(path.join(paths.config, 'credentials.json'), message) ?? {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(message);
  return value as Record<string, unknown>;
}
export function credential(
  paths: StudioPaths,
  field: CredentialField,
  env: NodeJS.ProcessEnv = process.env,
) {
  const saved = storedCredentials(paths);
  const value = Object.hasOwn(saved, field) ? saved[field] : env[credentialFields[field]];
  return typeof value === 'string' ? value.trim() : '';
}
const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex');
export function credentialStatus(
  paths: StudioPaths,
  env: NodeJS.ProcessEnv = process.env,
): CredentialStatuses {
  return Object.fromEntries(
    Object.keys(credentialFields).map((raw) => {
      const field = raw as CredentialField,
        value = credential(paths, field, env),
        check = checks.get(paths.config + '|' + field);
      const valid = check?.fingerprint === fingerprint(value) ? check.valid : undefined;
      return [
        field,
        {
          configured: Boolean(value),
          validation: valid === undefined ? 'unchecked' : valid ? 'valid' : 'invalid',
          ...(valid === undefined ? {} : { checked_at: check?.at }),
        },
      ];
    }),
  ) as CredentialStatuses;
}
export function recordCredentialCheck(
  paths: StudioPaths,
  field: CredentialField,
  value: string,
  valid: boolean,
) {
  checks.set(paths.config + '|' + field, {
    fingerprint: fingerprint(value),
    valid,
    at: new Date().toISOString(),
  });
}
export function credentialValue(value: unknown): string | null {
  if (
    value !== null &&
    (typeof value !== 'string' || !value.trim() || value.length > 4096 || /\s/.test(value.trim()))
  )
    throw Error('Enter a key without whitespace.');
  return typeof value === 'string' ? value.trim() : null;
}
export function saveCredential(paths: StudioPaths, field: CredentialField, value: unknown) {
  if (!Object.hasOwn(credentialFields, field)) throw Error('Unknown credential.');
  const next = credentialValue(value),
    saved = storedCredentials(paths);
  saved[field] = next;
  writeJson(path.join(paths.config, 'credentials.json'), saved);
  checks.delete(paths.config + '|' + field);
}
