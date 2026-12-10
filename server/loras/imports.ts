import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJson, writeJson, type StudioPaths } from '../core/storage.js';
import { credential } from '../core/credential-store.js';
import { Loras, civitaiHost, loraGroupId, sourceReady } from './loras.js';
import type {
  LoraFamily,
  LoraRoute,
  LoraGuidance,
  LoraPreview,
  LoraImportActivity,
  LoraSource,
  LoraImportRequest,
  LoraEditRequest,
} from '../../shared/contracts/loras.js';
import { familyRoutes } from '../../shared/loras.js';

type ImportJob = LoraImportActivity & {
  group_id: string;
  mode: 'sfw' | 'nsfw';
  version_id?: number;
  source_url?: string;
};
/** The fields Seed reads from Civitai's model and model-version responses. */
type CivitaiFile = {
  id: number;
  name: unknown;
  sizeKB: number;
  downloadUrl: string;
  hashes?: { SHA256?: unknown };
};
type CivitaiVersion = {
  id: number;
  modelId: number;
  name: unknown;
  baseModel: unknown;
  model: CivitaiModel;
  trainedWords?: unknown[];
  files?: CivitaiFile[];
};
type CivitaiModel = { id: number; name: unknown; type: unknown; modelVersions?: CivitaiVersion[] };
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
function guidance(input: Partial<LoraGuidance>): LoraGuidance {
  if (
    typeof input?.name !== 'string' ||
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
    input.trigger_words.some((s: unknown) => typeof s !== 'string' || s.length > 200)
  )
    throw Error('Check the LoRA name, description, trigger words, and strength.');
  return {
    name: input.name.trim(),
    description: input.description,
    default_scale: input.default_scale,
    trigger_words: input.trigger_words,
  };
}
function mappings<F extends { route: LoraRoute }>(
  input: F[] | undefined,
  family: LoraFamily,
): asserts input is F[] {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > familyRoutes(family).length ||
    input.some((f) => !f || !familyRoutes(family).includes(f.route)) ||
    new Set(input.map((f) => f.route)).size !== input.length
  )
    throw Error('Map one file to each workflow you want to use.');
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
  for (const key of [...url.searchParams.keys()])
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
    const saved = readJson(this.file, 'Cannot read LoRA import history.') ?? [];
    if (!Array.isArray(saved)) throw Error('Cannot read LoRA import history.');
    this.jobs = saved;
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
  async close() {
    this.abort.abort();
  }
  private async metadata<T>(route: string): Promise<T> {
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
    try {
      const value: T = JSON.parse(text);
      return value;
    } catch {
      throw Error('Civitai returned invalid metadata. Try again.');
    }
  }
  async inspect(url: string): Promise<LoraPreview> {
    const location = civitaiLocation(url);
    if (location.versionId) {
      const v = await this.metadata<CivitaiVersion>('model-versions/' + location.versionId);
      if (v.id !== location.versionId || (location.modelId && v.modelId !== location.modelId))
        throw Error('The version does not belong to this model.');
      return this.preview(v.model, v.modelId, [v]);
    }
    const model = await this.metadata<CivitaiModel>('models/' + location.modelId);
    if (model.id !== location.modelId) throw Error('Civitai returned a different model.');
    return this.preview(model, model.id, model.modelVersions ?? []);
  }
  private preview(model: CivitaiModel, modelId: number, versions: CivitaiVersion[]): LoraPreview {
    if (!['lora', 'locon'].includes(String(model?.type).toLowerCase()))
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
    return this.list(job.mode).find((j) => j.id === job.id)!;
  }
  async add(body: unknown) {
    const input: Partial<LoraImportRequest> = body ?? {}; // Each field is checked below.
    const details = guidance(input);
    if (!validId(input.version_id) || (input.mode !== 'sfw' && input.mode !== 'nsfw'))
      throw Error('Choose a model version.');
    const version = await this.metadata<CivitaiVersion>('model-versions/' + input.version_id);
    if (version.id !== Number(input.version_id))
      throw Error('Civitai returned a different model version.');
    const preview = this.preview(version.model, version.modelId, [version]).versions[0]!;
    if (!preview.family)
      throw Error('This model is not supported. Choose a Krea 2 or MiniMax H3 LoRA.');
    mappings(input.files, preview.family);
    const files = input.files.map((mapping: { file_id: number; route: LoraRoute }) => {
      const file = version.files?.find(
        (f) => f.id === mapping.file_id && /\.safetensors$/i.test(String(f.name)),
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
    const group_id = loraGroupId({ id: '', route: files[0]!.route, source_url, availability });
    const existing = this.loras.groups(input.mode).find((g) => g.id === group_id),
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
      mode: input.mode,
      name: details.name,
      version_id: version.id,
      version: preview.name,
      source_url,
      state: 'ready',
      created_at: now,
      updated_at: now,
      files: files.map((file: { name: string; route: LoraRoute; source: LoraSource }) => ({
        name: file.name,
        route: file.route,
        state: 'ready',
        bytes: 0,
        total: file.source.size_bytes,
      })),
    });
  }
  edit(groupId: string, body: unknown) {
    const input: Partial<LoraEditRequest> = body ?? {}; // Each field is checked below.
    const details = guidance(input),
      group = this.loras.groups('nsfw').find((g) => g.id === groupId);
    if (!group) throw Error('This LoRA is no longer available.');
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean')
      throw Error('Choose whether this LoRA is enabled.');
    mappings(input.files, group.family);
    for (const file of input.files)
      if (!group.files.some((source) => source.id === file.id))
        throw Error('A selected file is not part of this LoRA.');
    this.loras.remapGroup(groupId, input.files, {
      ...details,
      availability: group.availability,
      enabled: input.enabled ?? group.enabled,
      version: group.version,
      source_url: group.source_url,
    });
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
      files: input.files.map((file: { id: string; route: LoraRoute }) => ({
        name: group.files.find((f) => f.id === file.id)!.name,
        route: file.route,
        state: 'ready',
        bytes: 0,
        total: 0,
      })),
    });
  }
}
