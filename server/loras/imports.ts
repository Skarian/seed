import { SeedError } from '../../shared/client-failure.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Type, type Static, type TSchema } from 'typebox';
import {
  isRecord,
  matches,
  parseJson,
  readList,
  writeJson,
  type StudioPaths,
} from '../core/storage.js';
import { credential } from '../core/credential-store.js';
import { Loras, civitaiHost, loraGroupId, sourceReady } from './loras.js';
import {
  LoraEditRequest,
  LoraImportActivity,
  LoraImportRequest,
  type LoraRoute,
  type LoraFamily,
  type LoraGuidance,
  type LoraPreview,
  type LoraSource,
} from '../../shared/contracts/loras.js';
import { familyRoutes } from '../../shared/loras.js';
import { optional } from '../../shared/contracts/common.js';

const ImportJob = Type.Object({
  ...LoraImportActivity.properties,
  group_id: Type.String(),
  mode: Type.Enum(['sfw', 'nsfw']),
  version_id: optional.number,
  source_url: optional.string,
});
type ImportJob = Static<typeof ImportJob>;
/**
 * The fields Seed reads from Civitai's model and model-version responses. Only ids are
 * required: an odd version or file is skipped or listed as unsupported, never the reply.
 */
const loose = Type.Optional(Type.Unknown());
const CivitaiFile = Type.Object({
  id: Type.Number(),
  name: loose,
  sizeKB: loose,
  downloadUrl: loose,
  hashes: loose,
});
type CivitaiFile = Static<typeof CivitaiFile>;
/** A version as `/models/:id` lists it, which leaves out its modelId and model. */
const ListedVersion = Type.Object({
  id: Type.Number(),
  name: loose,
  baseModel: loose,
  trainedWords: loose,
  files: loose,
});
type ListedVersion = Static<typeof ListedVersion>;
const TriggerWord = Type.String();
const modelFields = { name: loose, type: loose };
const CivitaiVersion = Type.Object({
  ...ListedVersion.properties,
  modelId: Type.Number(),
  model: Type.Object(modelFields),
});
type CivitaiVersion = Static<typeof CivitaiVersion>;
const CivitaiModel = Type.Object({ ...modelFields, id: Type.Number(), modelVersions: loose });
/** The entries of `items` that match `schema`; anything else is left out. */
const entries = <T extends TSchema>(schema: T, items: unknown) =>
  Array.isArray(items) ? items.filter((item): item is Static<T> => matches(schema, item)) : [];
/** A file's size in bytes, read as the old code did; 0 when Civitai sends no number. */
const fileBytes = (file: CivitaiFile) => {
  const kib = Number(file.sizeKB);
  return Number.isFinite(kib) ? Math.round(kib * 1024) : 0;
};
const fileHash = (file: CivitaiFile) =>
  isRecord(file.hashes) && typeof file.hashes.SHA256 === 'string' ? file.hashes.SHA256 : '';
const validId = (v: unknown) => Number.isSafeInteger(Number(v)) && Number(v) > 0;
const familyOf = (base: string): LoraFamily | null =>
  /h3[ _-]?image/i.test(base)
    ? 'h3image'
    : /krea[ -]?2/i.test(base)
      ? 'krea2'
      : /minimax.*h3|\bh3\b/i.test(base)
        ? 'h3'
        : null;
export function civitaiLocation(raw: unknown) {
  if (typeof raw !== 'string') throw new SeedError('Paste a Civitai model or model-version URL.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SeedError('Paste a Civitai model URL.');
  }
  if (!civitaiHost(url, ['civitai.com', 'www.civitai.com']))
    throw new SeedError('Use an HTTPS Civitai model URL.');
  const model = url.pathname.match(/^\/models\/(\d+)(?:\/.*)?$/),
    version = url.pathname.match(/^\/api\/(?:v1\/model-versions|download\/models)\/(\d+)\/?$/);
  const versionId = url.searchParams.get('modelVersionId') ?? version?.[1];
  if ((versionId && !validId(versionId)) || (!model && !version))
    throw new SeedError('Choose a Civitai model or model-version page.');
  return {
    modelId: model ? Number(model[1]) : undefined,
    versionId: versionId ? Number(versionId) : undefined,
  };
}
/** The part of a request body `schema` describes, or an error with `message`. */
function check<T extends TSchema>(schema: T, body: unknown, message: string): Static<T> {
  if (!matches(schema, body)) throw new SeedError(message);
  return body;
}
const GuidanceInput = Type.Object({
  name: Type.String({ maxLength: 150, pattern: String.raw`\S` }),
  description: Type.String({ maxLength: 4000 }),
  default_scale: Type.Number({ minimum: 0, maximum: 4 }),
  trigger_words: Type.Array(Type.String({ maxLength: 200 }), { maxItems: 30 }),
});
function guidance(body: unknown): LoraGuidance {
  const { name, description, default_scale, trigger_words } = check(
    GuidanceInput,
    body,
    'Check the LoRA name, description, trigger words, and strength.',
  );
  return { name: name.trim(), description, default_scale, trigger_words };
}
const ImportVersion = Type.Pick(LoraImportRequest, ['mode', 'version_id']);
const ImportFiles = Type.Pick(LoraImportRequest, ['files']);
const EditFiles = Type.Pick(LoraEditRequest, ['files']);
const unmapped = 'Map one file to each workflow you want to use.';
/** The mappings when they give one file to each of some workflows of `family`. */
function mappings<F extends { route: LoraRoute }>(files: F[], family: LoraFamily) {
  const routes = familyRoutes(family);
  if (
    !files.length ||
    files.some((f) => !routes.includes(f.route)) ||
    new Set(files.map((f) => f.route)).size !== files.length
  )
    throw new SeedError(unmapped);
  return files;
}
function pinnedSource(version: CivitaiVersion, file: CivitaiFile): LoraSource {
  let url: URL;
  try {
    url = new URL(typeof file.downloadUrl === 'string' ? file.downloadUrl : '');
  } catch {
    throw new SeedError('Civitai returned an invalid adapter source.');
  }
  // Persist only stable selectors, never signed links or embedded credentials.
  if (!civitaiHost(url) || url.pathname !== `/api/download/models/${version.id}`)
    throw new SeedError('Civitai returned an unsupported adapter source.');
  // Copy the keys first: deleting while iterating the live list skips the next key.
  for (const key of Array.from(url.searchParams.keys()))
    if (!['type', 'format', 'size', 'fp'].includes(key)) url.searchParams.delete(key);
  const source: LoraSource = {
    provider: 'civitai',
    model_id: version.modelId,
    version_id: version.id,
    file_id: file.id,
    url: url.toString(),
    sha256: fileHash(file).toLowerCase(),
    size_bytes: fileBytes(file),
  };
  if (!sourceReady(source))
    throw new SeedError('Choose a supported adapter file with a checksum and size under 8 GiB.');
  return source;
}

export class LoraImports {
  private file: string;
  private jobs: ImportJob[];
  /** Saved entries in a shape Seed no longer reads; they are kept but not listed. */
  private unreadable: unknown[];
  private abort = new AbortController();
  private paths: StudioPaths;
  private loras: Loras;
  private fetcher: typeof fetch;
  constructor(paths: StudioPaths, loras: Loras, fetcher: typeof fetch = fetch) {
    this.paths = paths;
    this.loras = loras;
    this.fetcher = fetcher;
    this.file = path.join(paths.config, 'lora-imports.json');
    const saved = readList(this.file, 'Cannot read LoRA import history.', ImportJob);
    this.jobs = saved.items;
    this.unreadable = saved.unreadable;
  }
  list(mode: 'sfw' | 'nsfw'): LoraImportActivity[] {
    return this.jobs
      .filter((j) => j.mode === mode)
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
      throw new SeedError('Could not reach Civitai. Check your connection and try again.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SeedError(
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
    if (text.length > 4 * 1024 * 1024) throw new SeedError('Civitai metadata is too large.');
    return parseJson(text, schema, 'Civitai returned invalid metadata. Try again.');
  }
  async inspect(url: string): Promise<LoraPreview> {
    const location = civitaiLocation(url);
    if (location.versionId) {
      const v = await this.metadata('model-versions/' + location.versionId, CivitaiVersion);
      if (v.id !== location.versionId || (location.modelId && v.modelId !== location.modelId))
        throw new SeedError('The version does not belong to this model.');
      return this.preview(v.model, v.modelId, [v]);
    }
    const model = await this.metadata('models/' + location.modelId, CivitaiModel);
    if (model.id !== location.modelId) throw new SeedError('Civitai returned a different model.');
    return this.preview(model, model.id, entries(ListedVersion, model.modelVersions));
  }
  private preview(
    model: CivitaiVersion['model'],
    modelId: number,
    versions: ListedVersion[],
  ): LoraPreview {
    if (!['lora', 'locon'].includes(String(model.type).toLowerCase()))
      throw new SeedError('Choose a LoRA or LoKR adapter, not a base model.');
    return {
      name: String(model.name).slice(0, 150),
      model_id: modelId,
      versions: versions.slice(0, 80).map((v) => ({
        id: v.id,
        name: String(v.name).slice(0, 100),
        base_model: String(v.baseModel),
        family: familyOf(String(v.baseModel)),
        supported: familyOf(String(v.baseModel)) !== null,
        trigger_words: entries(TriggerWord, v.trainedWords).slice(0, 30),
        files: entries(CivitaiFile, v.files).map((f) => ({
          id: f.id,
          name: String(f.name),
          size_bytes: fileBytes(f),
          supported:
            /\.safetensors$/i.test(String(f.name)) &&
            /^[a-f0-9]{64}$/i.test(fileHash(f)) &&
            fileBytes(f) > 0 &&
            fileBytes(f) <= 8 * 1024 ** 3,
        })),
      })),
    };
  }
  private record(job: ImportJob) {
    this.jobs.unshift(job);
    writeJson(this.file, [...this.jobs, ...this.unreadable]);
    const [shown] = this.list(job.mode).filter((j) => j.id === job.id);
    if (!shown) throw new SeedError('The import was not recorded.');
    return shown;
  }
  async add(body: unknown) {
    const details = guidance(body),
      { mode, version_id } = check(ImportVersion, body, 'Choose a model version.');
    const version = await this.metadata('model-versions/' + version_id, CivitaiVersion);
    if (version.id !== version_id)
      throw new SeedError('Civitai returned a different model version.');
    const [preview] = this.preview(version.model, version.modelId, [version]).versions;
    if (!preview?.family)
      throw new SeedError(
        'This model is not supported. Choose a Krea 2, MiniMax H3 Image or MiniMax H3 LoRA.',
      );
    const selected = mappings(check(ImportFiles, body, unmapped).files, preview.family);
    const files = selected.map((mapping) => {
      const file = entries(CivitaiFile, version.files).find(
        (f) => f.id === mapping.file_id && /\.safetensors$/i.test(String(f.name)),
      );
      if (!file) throw new SeedError('Choose a supported adapter file.');
      return {
        name: String(file.name).slice(0, 255),
        route: mapping.route,
        source: pinnedSource(version, file),
      };
    });
    const source_url = `https://civitai.com/models/${version.modelId}?modelVersionId=${version.id}`;
    const availability = mode === 'nsfw' ? 'spicy' : 'all';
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
    const details = guidance(body),
      group = this.loras.groups('nsfw').find((g) => g.id === groupId);
    if (!group) throw new SeedError('This LoRA is no longer available.');
    const { enabled = group.enabled } = isRecord(body) ? body : {};
    if (typeof enabled !== 'boolean') throw new SeedError('Choose whether this LoRA is enabled.');
    const files = mappings(check(EditFiles, body, unmapped).files, group.family).map((f) => {
      const file = group.files.find((source) => source.id === f.id);
      if (!file) throw new SeedError('A selected file is not part of this LoRA.');
      return { route: f.route, file };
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
