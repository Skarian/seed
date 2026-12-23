import { SeedError } from '../../shared/client-failure.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Type } from 'typebox';
import { readJson, writeJson, type StudioPaths } from './storage.js';
import type { CredentialField, CredentialStatuses } from '../../shared/credentials.js';
export const credentialFields = {
  vastApiKey: 'VAST_API_KEY',
  runpodApiKey: 'RUNPOD_API_KEY',
  openrouterApiKey: 'OPENROUTER_API_KEY',
  civitaiKey: 'CIVITAI_API_KEY',
  huggingFaceToken: 'HF_TOKEN',
} as const satisfies Record<CredentialField, string>;
const Credentials = Type.Record(Type.String(), Type.Unknown());
const checks = new Map<string, { fingerprint: string; valid: boolean; at: string }>();
export const isCredentialField = (value: string): value is CredentialField =>
  Object.hasOwn(credentialFields, value);
export function storedCredentials(paths: StudioPaths): Record<string, unknown> {
  const message = 'Cannot read Seed credentials. Repair credentials.json before continuing.';
  const file = path.join(paths.config, 'credentials.json');
  return readJson(file, message, Credentials) ?? {};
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
  const status = (field: CredentialField) => {
    const value = credential(paths, field, env),
      check = checks.get(paths.config + '|' + field);
    const valid = check?.fingerprint === fingerprint(value) ? check.valid : undefined;
    return {
      configured: Boolean(value),
      validation: valid === undefined ? 'unchecked' : valid ? 'valid' : 'invalid',
      ...(valid === undefined ? {} : { checked_at: check?.at }),
    } as const;
  };
  const fields = Object.keys(credentialFields).filter(isCredentialField);
  const statuses: Partial<CredentialStatuses> = {};
  for (const field of fields) statuses[field] = status(field);
  const complete = (s: Partial<CredentialStatuses>): s is CredentialStatuses =>
    fields.every((field) => s[field] !== undefined);
  if (!complete(statuses)) throw new SeedError('Every credential field needs a status.');
  return statuses;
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
    throw new SeedError('Enter a key without whitespace.');
  return typeof value === 'string' ? value.trim() : null;
}
export function saveCredential(paths: StudioPaths, field: CredentialField, value: unknown) {
  if (!isCredentialField(field)) throw new SeedError('Unknown credential.');
  const next = credentialValue(value),
    saved = storedCredentials(paths);
  saved[field] = next;
  writeJson(path.join(paths.config, 'credentials.json'), saved);
  checks.delete(paths.config + '|' + field);
}
