import { SeedError } from '../../shared/client-failure.js';
import path from 'node:path';
import { isRecord, readJson, writeJson as write, type StudioPaths } from '../core/storage.js';
import { loraGroupId, sourceReady } from '../loras/loras.js';
import type { LoraSource } from '../../shared/contracts/loras.js';

/**
 * One-time rewrite of config files saved by older releases. It runs once per
 * config directory at startup, before any service reads these files. Delete
 * this module once every install has started a release that contains it.
 */
const version = 1;

type Saved = Record<string, unknown>;
const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

const read = (file: string, description: string) =>
  readJson(file, `Cannot read ${description}. Repair ${path.basename(file)} before continuing.`);
const list = (file: string, description: string) => {
  const value = read(file, description);
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new SeedError(`Cannot read ${description}.`);
  return value.filter(isRecord);
};

/** Older catalog entries may lack a source that their import history pinned. */
function recoveredSource(entry: Saved, imports: Saved[]) {
  for (const job of imports) {
    const file = (Array.isArray(job.files) ? job.files.filter(isRecord) : []).find(
      (f) => f.lora_id === entry.id && f.sha256 === entry.revision,
    );
    const source: LoraSource = {
      provider: 'civitai',
      model_id: Number(/\/models\/(\d+)/.exec(text(job.source_url) ?? '')?.[1]),
      version_id: Number(job.version_id),
      file_id: Number(file?.file_id),
      url: text(file?.download_url) ?? '',
      sha256: text(file?.sha256) ?? '',
      size_bytes: Number(file?.total),
    };
    if (sourceReady(source)) return source;
  }
  return undefined;
}

/** Recover pinned sources, then drop fields no code reads. */
function upgradeLoras(entries: Saved[], imports: Saved[]) {
  for (const entry of entries) {
    const source = entry.source ?? recoveredSource(entry, imports);
    if (source) entry.source = source;
    for (const key of ['file', 'upload', 'conversion', 'source_sha256', 'format'])
      delete entry[key];
    // Only a verification on a pool worker counts. Older API endpoints do not.
    const endpoint = isRecord(entry.verification) ? text(entry.verification.endpoint) : undefined;
    if (!endpoint?.startsWith('worker:')) {
      delete entry.verification;
      entry.compatibility = 'untested';
    }
  }
  return entries;
}

/** Give every import record the current shape. Interrupted imports cannot resume. */
function upgradeImports(imports: Saved[], loras: Saved[]) {
  return imports.map(({ input: _input, ...old }) => {
    const entry = loras.find((e) => e.id === old.lora_id);
    const files = Array.isArray(old.files)
      ? old.files.filter(isRecord)
      : [
          {
            name: text(entry?.filename) ?? 'Imported adapter',
            route: old.route,
            state: old.state,
            bytes: old.bytes ?? 0,
            total: old.total ?? 0,
          },
        ];
    const group =
      text(old.group_id) ??
      (entry
        ? loraGroupId({
            id: text(entry.id) ?? '',
            route: entry.route === 'image' ? 'image' : 'fl',
            source_url: text(entry.source_url),
            availability: entry.availability === 'spicy' ? 'spicy' : 'all',
            group_id: text(entry.group_id),
          })
        : 'import-' + text(old.id));
    return {
      ...old,
      group_id: group,
      updated_at: old.updated_at ?? old.created_at,
      ...(old.state === 'ready' || old.state === 'failed'
        ? {}
        : {
            state: 'failed',
            error:
              'This earlier import was interrupted. Add its Civitai version again to prepare it on new workers.',
          }),
      files: files.map((file) => ({ ...file, state: file.state === 'ready' ? 'ready' : 'failed' })),
    };
  });
}

export function upgradeConfig(paths: StudioPaths) {
  const marker = path.join(paths.config, 'config-version.json');
  const current = read(marker, 'the config version');
  if (isRecord(current) && current.version === version) return;
  if (current !== undefined)
    throw new SeedError('This config directory belongs to another Seed version.');

  const lorasFile = path.join(paths.config, 'loras.json'),
    importsFile = path.join(paths.config, 'lora-imports.json'),
    credentialsFile = path.join(paths.config, 'credentials.json');
  const loras = list(lorasFile, 'loras.json'),
    imports = list(importsFile, 'LoRA import history');
  const upgraded = upgradeLoras(loras ?? [], imports ?? []);
  if (loras) write(lorasFile, upgraded);
  if (imports) write(importsFile, upgradeImports(imports, upgraded));

  const credentials = read(credentialsFile, 'Seed credentials');
  if (isRecord(credentials)) {
    // An explicit civitaiKey, including null for removed, wins over the old name.
    if (!Object.hasOwn(credentials, 'civitaiKey') && Object.hasOwn(credentials, 'civitaiApiToken'))
      credentials.civitaiKey = credentials.civitaiApiToken;
    delete credentials.civitaiApiToken;
    delete credentials.falKey;
    write(credentialsFile, credentials);
  }
  write(marker, { version });
}
