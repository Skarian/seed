import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { isRecord, parseJson, readJson, writeJson, type StudioPaths } from '../core/storage.js';
import { credential } from '../core/credential-store.js';
import { Loras, civitaiHost, loraGroupId, sourceReady } from './loras.js';
import {
  LoraImportActivity,
  type LoraFamily,
  type LoraGuidance,
  type LoraPreview,
  type LoraSource,
} from '../../shared/contracts/loras.js';
import { familyRoutes } from '../../shared/loras.js';

const ImportJob = Type.Object({
  ...LoraImportActivity.properties,
  group_id: Type.String(),
  mode: Type.Enum(['sfw', 'nsfw']),
  version_id: Type.Optional(Type.Number()),
  source_url: Type.Optional(Type.String()),
});
type ImportJob = Static<typeof ImportJob>;
/** The fields Seed reads from Civitai's model and model-version responses. */
const loose = Type.Optional(Type.Unknown());
const CivitaiFile = Type.Object({
  id: Type.Number(),
  name: loose,
  sizeKB: Type.Number(),
  downloadUrl: Type.String(),
  hashes: Type.Optional(Type.Object({ SHA256: loose })),
});
type CivitaiFile = Static<typeof CivitaiFile>;
const versionFields = {
  id: Type.Number(),
  modelId: Type.Number(),
  name: loose,
  baseModel: loose,
  trainedWords: Type.Optional(Type.Array(Type.Unknown())),
  files: Type.Optional(Type.Array(CivitaiFile)),
};
const modelFields = { name: loose, type: loose };
const CivitaiVersion = Type.Object({ ...versionFields, model: Type.Object(modelFields) });
type CivitaiVersion = Static<typeof CivitaiVersion>;
const CivitaiModel = Type.Object({
  ...modelFields,
  id: Type.Number(),
  modelVersions: Type.Optional(Type.Array(Type.Object(versionFields))),
});
type CivitaiModel = Static<typeof CivitaiModel>;
const validId = (v: unknown) => Number.isSafeInteger(Number(v)) && Number(v) > 0;
const familyOf = (base: string): LoraFamily | null =>
  /krea[ -]?2/i.test(base) ? 'krea2' : /minimax.*h3|\bh3\b/i.test(base) ? 'h3' : null;
export function civitaiLocation(raw: unknown) {
  if (typeof raw !== 'string') throw Error('Paste a Civitai model or model-version URL.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error('Paste a Civitai model URL.');
  }
  if (!civitaiHost(url, ['civitai.com', 'www.civitai.com']))
    throw Error('Use an HTTPS Civitai model URL.');
  const model = url.pathname.match(/^\/models\/(\d+)(?:\/.*)?$/),
    version = url.pathname.match(/^\/api\/(?:v1\/model-versions|download\/models)\/(\d+)\/?$/);
  const versionId = url.searchParams.get('modelVersionId') ?? version?.[1];
  if ((versionId && !validId(versionId)) || (!model && !version))
    throw Error('Choose a Civitai model or model-version page.');
  return {
    modelId: model ? Number(model[1]) : undefined,
    versionId: versionId ? Number(versionId) : undefined,
  };
}
function guidance(input: Record<string, unknown>): LoraGuidance {
  if (
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 150 ||
    typeof input.description !== 'string' ||
    input.description.length > 4000 ||
    typeof input.default_scale !== 'number' ||
    !Number.isFinite(input.default_scale) ||
    input.default_scale < 0 ||
    input.default_scale > 4 ||
    !Array.isArray(input.trigger_words) ||
    input.trigger_words.length > 30 ||
    !input.trigger_words.every((s) => typeof s === 'string' && s.length <= 200)
  )
    throw Error('Check the LoRA name, description, trigger words, and strength.');
  return {
    name: input.name.trim(),
    description: input.description,
    default_scale: input.default_scale,
    trigger_words: input.trigger_words.filter((s) => typeof s === 'string'),
  };
}
/** One `{ route, <file> }` mapping per workflow of `family`; `file` reads each mapping's file. */
function mappings<T>(
  input: unknown,
  family: LoraFamily,
  file: (mapping: Record<string, unknown>) => T | undefined,
) {
  const routes = familyRoutes(family),
    parsed = (Array.isArray(input) ? input : []).flatMap((f) => {
      const route = isRecord(f) ? routes.find((r) => r === f.route) : undefined,
        value = isRecord(f) ? file(f) : undefined;
      return route && value !== undefined ? [{ route, file: value }] : [];
    });
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > routes.length ||
    parsed.length !== input.length ||
    new Set(parsed.map((f) => f.route)).size !== input.length
  )
    throw Error('Map one file to each workflow you want to use.');
  return parsed;
}
function pinnedSource(version: CivitaiVersion, file: CivitaiFile): LoraSource {
  let url: URL;
  try {
    url = new URL(file.downloadUrl);
  } catch {
    throw Error('Civitai returned an invalid adapter source.');
  }
  // Persist only stable selectors, never signed links or embedded credentials.
  if (!civitaiHost(url) || url.pathname !== `/api/download/models/${version.id}`)
    throw Error('Civitai returned an unsupported adapter source.');
  for (const key of url.searchParams.keys())
    if (!['type', 'format', 'size', 'fp'].includes(key)) url.searchParams.delete(key);
  const sha256 = file.hashes?.SHA256;
  const source: LoraSource = {
    provider: 'civitai',
    model_id: version.modelId,
    version_id: version.id,
    file_id: file.id,
    url: url.toString(),
    sha256: typeof sha256 === 'string' ? sha256.toLowerCase() : '',
    size_bytes: Math.round(file.sizeKB * 1024),
  };
  if (!sourceReady(source))
    throw Error('Choose a supported adapter file with a checksum and size under 8 GiB.');
  return source;
}

export class LoraImports {
  private file: string;
  private jobs: ImportJob[];
  private abort = new AbortController();
  private paths: StudioPaths;
  private loras: Loras;
  private fetcher: typeof fetch;
  constructor(paths: StudioPaths, loras: Loras, fetcher: typeof fetch = fetch) {
    this.paths = paths;
    this.loras = loras;
    this.fetcher = fetcher;
    this.file = path.join(paths.config, 'lora-imports.json');
    this.jobs =
      readJson(this.file, 'Cannot read LoRA import history.', Type.Array(ImportJob)) ?? [];
  }
  list(mode: 'sfw' | 'nsfw'): LoraImportActivity[] {
    return this.jobs
      .filter((j) => mode === 'nsfw' || j.mode === 'sfw')
      .map((j) => ({
        id: j.id,
        name: j.name,
        version: j.version,
        state: j.state,
        created_at: j.created_at,
        updated_at: j.updated_at,
        ...(j.error ? { error: j.error } : {}),
        files: j.files.map(({ name, route, state, bytes, total, error }) => ({
          name,
          route,
          state,
          bytes,
          total,
          ...(error ? { error } : {}),
        })),
      }));
  }
  /** Stops metadata requests. Shutdown awaits every service's close alike. */
  close() {
    this.abort.abort();
    return Promise.resolve();
  }
  private async metadata<T extends TSchema>(route: string, schema: T): Promise<Static<T>> {
    const key = credential(this.paths, 'civitaiKey');
    let response: Response;
    try {
      response = await this.fetcher('https://civitai.com/api/v1/' + route, {
        headers: key ? { Authorization: 'Bearer ' + key } : {},
        redirect: 'error',
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]),
      });
    } catch {
      throw Error('Could not reach Civitai. Check your connection and try again.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(
        response.status === 401 || response.status === 403
          ? 'Civitai denied access. Check your Civitai key and access to this version.'
          : response.status === 404
            ? 'This Civitai model or version is unavailable.'
            : response.status === 429
              ? 'Civitai is busy. Wait and retry.'
              : 'Could not read Civitai metadata. Try again.',
      );
    }
    const text = await response.text();
    if (text.length > 4 * 1024 * 1024) throw Error('Civitai metadata is too large.');
    let value: unknown;
    try {
      value = parseJson(text);
    } catch {
      /* Reported below with any other unexpected response. */
    }
    if (!Value.Check(schema, value)) throw Error('Civitai returned invalid metadata. Try again.');
    return value;
  }
  async inspect(url: string): Promise<LoraPreview> {
    const location = civitaiLocation(url);
    if (location.versionId) {
      const v = await this.metadata('model-versions/' + location.versionId, CivitaiVersion);
      if (v.id !== location.versionId || (location.modelId && v.modelId !== location.modelId))
        throw Error('The version does not belong to this model.');
      return this.preview(v.model, v.modelId, [v]);
    }
    const model = await this.metadata('models/' + location.modelId, CivitaiModel);
    if (model.id !== location.modelId) throw Error('Civitai returned a different model.');
    return this.preview(model, model.id, model.modelVersions ?? []);
  }
  private preview(
    model: CivitaiVersion['model'],
    modelId: number,
    versions: NonNullable<CivitaiModel['modelVersions']>,
  ): LoraPreview {
    if (!['lora', 'locon'].includes(String(model.type).toLowerCase()))
      throw Error('Choose a LoRA or LoKR adapter, not a base model.');
    return {
      name: String(model.name).slice(0, 150),
      model_id: modelId,
      versions: versions.slice(0, 80).map((v) => ({
        id: v.id,
        name: String(v.name).slice(0, 100),
        base_model: String(v.baseModel),
        family: familyOf(String(v.baseModel)),
        supported: familyOf(String(v.baseModel)) !== null,
        trigger_words: (v.trainedWords ?? [])
          .filter((w): w is string => typeof w === 'string')
          .slice(0, 30),
        files: (v.files ?? []).map((f) => ({
          id: f.id,
          name: String(f.name),
          size_bytes: Math.round(f.sizeKB * 1024),
          supported:
            /\.safetensors$/i.test(String(f.name)) &&
            typeof f.hashes?.SHA256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(f.hashes.SHA256) &&
            Number.isFinite(f.sizeKB) &&
            f.sizeKB > 0 &&
            f.sizeKB * 1024 <= 8 * 1024 ** 3,
        })),
      })),
    };
  }
  private record(job: ImportJob) {
    this.jobs.unshift(job);
    writeJson(this.file, this.jobs);
    const [shown] = this.list(job.mode).filter((j) => j.id === job.id);
    if (!shown) throw Error('The import was not recorded.');
    return shown;
  }
  async add(body: unknown) {
    const input = isRecord(body) ? body : {},
      details = guidance(input),
      { mode } = input;
    if (!validId(input.version_id) || (mode !== 'sfw' && mode !== 'nsfw'))
      throw Error('Choose a model version.');
    const version = await this.metadata(
      'model-versions/' + String(input.version_id),
      CivitaiVersion,
    );
    if (version.id !== Number(input.version_id))
      throw Error('Civitai returned a different model version.');
    const [preview] = this.preview(version.model, version.modelId, [version]).versions;
    if (!preview?.family)
      throw Error('This model is not supported. Choose a Krea 2 or MiniMax H3 LoRA.');
    const selected = mappings(input.files, preview.family, (f) =>
      typeof f.file_id === 'number' ? f.file_id : undefined,
    );
    const files = selected.map((mapping) => {
      const file = version.files?.find(
        (f) => f.id === mapping.file && /\.safetensors$/i.test(String(f.name)),
      );
      if (!file) throw Error('Choose a supported adapter file.');
      return {
        name: String(file.name).slice(0, 255),
        route: mapping.route,
        source: pinnedSource(version, file),
      };
    });
    const source_url = `https://civitai.com/models/${version.modelId}?modelVersionId=${version.id}`;
    const availability = input.mode === 'nsfw' ? 'spicy' : 'all';
    const route = files[0]?.route ?? 'image',
      group_id = loraGroupId({ id: '', route, source_url, availability });
    const existing = this.loras.groups(mode).find((g) => g.id === group_id),
      now = new Date().toISOString();
    this.loras.applySources(group_id, files, {
      ...details,
      version: preview.name,
      source_url,
      availability,
      enabled: existing?.enabled ?? true,
    });
    return this.record({
      id: randomUUID(),
      group_id,
      mode,
      name: details.name,
      version_id: version.id,
      version: preview.name,
      source_url,
      state: 'ready',
      created_at: now,
      updated_at: now,
      files: files.map((file) => ({
        name: file.name,
        route: file.route,
        state: 'ready',
        bytes: 0,
        total: file.source.size_bytes,
      })),
    });
  }
  edit(groupId: string, body: unknown) {
    const input = isRecord(body) ? body : {},
      details = guidance(input),
      group = this.loras.groups('nsfw').find((g) => g.id === groupId);
    if (!group) throw Error('This LoRA is no longer available.');
    const { enabled = group.enabled } = input;
    if (typeof enabled !== 'boolean') throw Error('Choose whether this LoRA is enabled.');
    const files = mappings(input.files, group.family, (f) => {
      const source = group.files.find((file) => file.id === f.id);
      if (typeof f.id === 'string' && !source)
        throw Error('A selected file is not part of this LoRA.');
      return source;
    });
    this.loras.remapGroup(
      groupId,
      files.map(({ route, file }) => ({ id: file.id, route })),
      {
        ...details,
        availability: group.availability,
        enabled,
        version: group.version,
        source_url: group.source_url,
      },
    );
    const now = new Date().toISOString();
    return this.record({
      id: randomUUID(),
      group_id: groupId,
      mode: group.availability === 'all' ? 'sfw' : 'nsfw',
      name: details.name,
      version: group.version,
      state: 'ready',
      created_at: now,
      updated_at: now,
      files: files.map(({ route, file }) => ({
        name: file.name,
        route,
        state: 'ready',
        bytes: 0,
        total: 0,
      })),
    });
  }
}
