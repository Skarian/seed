import { SeedError } from '../../shared/client-failure.js';
import type { LoraSelection } from '../../shared/contracts/generation.js';
import {
  Lora,
  type LoraEntry,
  type LoraGroup,
  type LoraGuidance,
  type LoraSource,
  type LoraRoute,
} from '../../shared/contracts/loras.js';
import { Type } from 'typebox';
import { existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { loraWorker, routeFamily, type LoraSourceManifest } from '../../shared/loras.js';
import { readList, writeJson, type StudioPaths } from '../core/storage.js';

/** A saved catalog entry; entries written before compatibility tracking count as untested. */
const StoredLora = Type.Object({
  ...Lora.properties,
  compatibility: Type.Optional(Lora.properties.compatibility),
});

/** An HTTPS URL on a Civitai host, without a login or port. */
export const civitaiHost = (url: URL, hosts = ['civitai.com']) =>
  url.protocol === 'https:' &&
  hosts.includes(url.hostname) &&
  !url.username &&
  !url.password &&
  !url.port;
export function sourceReady(source: LoraSource | undefined): source is LoraSource {
  if (
    !source ||
    source.provider !== 'civitai' ||
    ![source.model_id, source.version_id, source.file_id].every(
      (id) => Number.isSafeInteger(id) && id > 0,
    ) ||
    !Number.isSafeInteger(source.size_bytes) ||
    source.size_bytes <= 0 ||
    source.size_bytes > 8 * 1024 ** 3 ||
    !/^[a-f0-9]{64}$/.test(source.sha256)
  )
    return false;
  try {
    const url = new URL(source.url);
    return (
      civitaiHost(url) &&
      url.pathname === `/api/download/models/${source.version_id}` &&
      [...url.searchParams.keys()].every((key) => ['type', 'format', 'size', 'fp'].includes(key))
    );
  } catch {
    return false;
  }
}

export function loraGroupId(
  entry: Pick<Lora, 'id' | 'route' | 'source_url' | 'availability' | 'group_id'>,
) {
  if (entry.group_id || !entry.source_url) return entry.group_id || entry.id;
  const family = routeFamily[entry.route];
  const key = `${entry.source_url}|${family}|${entry.availability ?? 'all'}`;
  return 'lora-' + createHash('sha256').update(key).digest('hex').slice(0, 24);
}
/** A current, enabled catalog entry. */
const active = (entry: Lora) => !entry.staged && !entry.archived && entry.enabled !== false;
type GroupDetails = LoraGuidance & {
  availability: 'all' | 'spicy';
  enabled: boolean;
  version?: string;
  source_url?: string;
};
export class Loras {
  private file: string;

  constructor(paths: StudioPaths) {
    this.file = path.join(paths.config, 'loras.json');
  }
  private read() {
    return readList(this.file, 'Cannot read loras.json.', StoredLora);
  }
  all(): Lora[] {
    return this.read().items.map((entry) => ({
      ...entry,
      compatibility: entry.compatibility ?? 'untested',
    }));
  }
  private save(entries: Lora[]) {
    writeJson(this.file, [...entries, ...this.read().unreadable]);
  }
  list(mode?: 'sfw' | 'nsfw'): LoraEntry[] {
    return this.all()
      .filter((entry) => active(entry) && (mode !== 'sfw' || entry.availability !== 'spicy'))
      .map((entry) => ({
        ...entry,
        group_id: loraGroupId(entry),
        source_status: sourceReady(entry.source) ? ('ready' as const) : ('needs_source' as const),
        enabled: entry.enabled !== false,
        availability: entry.availability ?? 'all',
        min_scale: 0,
        max_scale: 4,
        default_scale: entry.default_scale ?? 1,
      }));
  }
  revision() {
    return existsSync(this.file) ? statSync(this.file).mtimeMs : 0;
  }
  deleteGroup(groupId: string) {
    const entries = this.all();
    const remaining = entries.filter((entry) => loraGroupId(entry) !== groupId);
    // Remove every mapping, including superseded ones. Jobs and existing workers
    // keep their own pinned snapshots; never delete their files or import history.
    if (remaining.length !== entries.length) this.save(remaining);
  }
  groups(mode: 'sfw' | 'nsfw'): LoraGroup[] {
    const grouped = new Map<string, Lora[]>();
    for (const entry of this.all()) {
      if (entry.staged || entry.archived || (mode === 'sfw' && entry.availability === 'spicy'))
        continue;
      const id = loraGroupId(entry);
      grouped.set(id, [...(grouped.get(id) ?? []), entry]);
    }
    return [...grouped].flatMap(([id, entries]) => {
      const [first] = entries;
      if (!first) return [];
      return {
        id,
        name: first.name,
        version: first.version,
        description: first.description ?? '',
        family: routeFamily[first.route],
        availability: first.availability ?? 'all',
        enabled: entries.some((e) => e.enabled !== false),
        default_scale: first.default_scale ?? 1,
        trigger_words: first.trigger_words ?? [],
        source_url: first.source_url,
        files: entries.map((e) => ({
          id: e.id,
          name: e.filename ?? 'Imported adapter',
          revision: e.revision,
          route: e.route,
          compatibility: e.compatibility,
          source_status: sourceReady(e.source) ? 'ready' : 'needs_source',
        })),
      };
    });
  }
  manifestSources(role: 'image' | 'video'): LoraSourceManifest[] {
    return this.all()
      .filter((entry) => active(entry) && loraWorker(entry.route) === role)
      .flatMap((entry) => {
        const source = entry.source;
        if (!sourceReady(source)) return [];
        // The worker protocol pins one exact file, not Civitai's default file for
        // a version. A saved catalog URL may omit selectors or name another file.
        const url = `https://civitai.com/api/download/models/${source.version_id}?fileId=${source.file_id}`;
        return {
          id: entry.id,
          name: entry.name,
          revision: entry.revision,
          route: entry.route,
          path: `loras/seed-${source.sha256}.safetensors`,
          url,
          sha256: source.sha256,
          size_bytes: source.size_bytes,
          source: { ...source },
        };
      });
  }
  applySources(
    groupId: string,
    files: Array<{ name: string; route: LoraRoute; source: LoraSource }>,
    details: GroupDetails,
  ) {
    if (
      !files.length ||
      new Set(files.map((f) => f.route)).size !== files.length ||
      files.some((f) => !sourceReady(f.source))
    )
      throw new SeedError('Choose pinned adapter sources and map one file per workflow.');
    const selected = files.map((file) => ({
      ...details,
      group_id: groupId,
      id: `${file.route}-${file.source.sha256.slice(0, 16)}-${groupId}`,
      filename: file.name,
      route: file.route,
      revision: file.source.sha256,
      compatibility: 'untested' as const,
      source: { ...file.source },
      staged: false,
      archived: false,
    }));
    const entries = this.all();
    for (const entry of selected) {
      const previous = entries.find((e) => e.id === entry.id);
      if (previous)
        Object.assign(entry, {
          ...previous,
          ...entry,
          compatibility: previous.compatibility,
        });
    }
    this.replaceGroup(entries, groupId, selected);
  }
  remapGroup(
    groupId: string,
    files: Array<{ id: string; route: LoraRoute }>,
    details: GroupDetails,
  ) {
    const entries = this.all(),
      selected = files.map((file) => {
        const old = entries.find(
          (e) => e.id === file.id && loraGroupId(e) === groupId && !e.archived && !e.staged,
        );
        if (!old) throw new SeedError('A selected file is not part of this LoRA.');
        return {
          ...old,
          ...details,
          route: file.route,
          id:
            file.route === old.route
              ? old.id
              : `${file.route}-${old.revision.slice(0, 16)}-${groupId}`,
          staged: false,
          archived: false,
          ...(file.route === old.route
            ? {}
            : { compatibility: 'untested' as const, verification: undefined }),
        };
      });
    this.replaceGroup(entries, groupId, selected);
  }
  /** Saves `selected` as the group's current files and archives its other files. */
  private replaceGroup(entries: Lora[], groupId: string, selected: Lora[]) {
    this.save([
      ...entries
        .filter((e) => !selected.some((s) => s.id === e.id))
        .map((e) => (loraGroupId(e) === groupId ? { ...e, archived: true, enabled: false } : e)),
      ...selected,
    ]);
  }
  setAvailability(id: string, availability: LoraEntry['availability']) {
    const entries = this.all();
    if (!entries.some((entry) => entry.id === id)) throw new SeedError('LoRA not found.');
    this.save(entries.map((entry) => (entry.id === id ? { ...entry, availability } : entry)));
  }
  markVerified(selected: LoraSelection[], request_id: string, endpoint: string) {
    if (!selected.length) return;
    this.save(
      this.all().map((entry) =>
        selected.some((s) => s.id === entry.id && s.revision === entry.revision)
          ? {
              ...entry,
              compatibility: 'verified',
              verification: { request_id, endpoint, at: new Date().toISOString() },
            }
          : entry,
      ),
    );
  }
  resolve(selected: LoraSelection[] = [], route: Lora['route'], mode: 'sfw' | 'nsfw' = 'sfw') {
    if (selected.length > 3 || new Set(selected.map((e) => e.id)).size !== selected.length)
      throw new SeedError('Select at most three distinct LoRAs.');
    return selected.map((selection) => {
      const entry = this.all().find(
        (e) => e.id === selection.id && e.revision === selection.revision,
      );
      if (!entry || entry.enabled === false || entry.route !== route)
        throw new SeedError(
          'LoRA version or model variant does not match this request, or the adapter is disabled.',
        );
      if (mode === 'sfw' && entry.availability === 'spicy')
        throw new SeedError('This LoRA is unavailable for this request.');
      if (!Number.isFinite(selection.scale) || selection.scale < 0 || selection.scale > 4)
        throw new SeedError('LoRA strength must be between 0 and 4.');
      return { ...entry, scale: selection.scale };
    });
  }
}
