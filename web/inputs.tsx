import { SeedError } from '../shared/client-failure.js';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Mode } from '../shared/contracts/common.js';
import type { InputReference } from '../shared/contracts/generation.js';
import { MAX_EDIT_IMAGES } from '../shared/workflows.js';
import { displayLabels, promptBindings, remapReferences } from '../shared/reference-labels.js';
import { api, errorText } from './api.js';
import type { AssetNote } from '../shared/contracts/library.js';
import { MediaThumb, content, inputThumbnail, inspect, upload } from './media-files.js';
import { useMode } from './store.js';
import { cx, icons } from './ui.js';

// Reference and attachment inputs for Generate and Chat: reading, limits, uploads, labels,
// and their thumbnails. The panel and dialogs that show them are in input-panel.tsx and
// input-dialogs.tsx.

type Kind = InputReference['kind'];
export type InputWorkflow = 'image-to-image' | 'reference-to-video';
export type InputItem = {
  id: string;
  name: string;
  kind: Kind;
  type: string;
  /** A blob URL for a local file, or the saved file's content. */
  url: string;
  file?: File;
  asset_id?: string;
  /** A note for a file not uploaded yet; saved once it is. */
  note?: string;
  width?: number;
  height?: number;
  duration?: number;
  start: number;
  end: number;
  role: InputReference['role'];
  framing?: 'fit' | 'fill';
  include_audio?: boolean;
  /** queued → uploading → ready, or failed. Library picks start ready. */
  upload: 'queued' | 'uploading' | 'ready' | 'failed';
  progress?: number;
  error?: string;
};
/** A local file, or a saved file from the Library. */
export type InputSource = File | { id: string; name: string };

function limitReason(list: InputItem[], item: InputItem, editing: boolean) {
  if (editing && (item.kind !== 'image' || list.length >= MAX_EDIT_IMAGES))
    return `Choose a source image and up to ${MAX_EDIT_IMAGES - 1} reference images.`;
  if (
    !editing &&
    (list.length >= 12 ||
      list.filter((entry) => entry.kind === item.kind).length >= (item.kind === 'image' ? 9 : 3))
  )
    return 'Reference video supports up to 9 images, 3 videos and 3 audio files, with 12 references combined.';
  if (item.duration !== undefined && item.duration < 2)
    return 'Choose a video or audio source at least 2 seconds long.';
  return '';
}

/** Problems that block a request, listed under the inputs. */
function inputIssues(items: InputItem[]) {
  const issues: string[] = [];
  const seconds = (list: InputItem[]) => list.reduce((sum, item) => sum + item.end - item.start, 0);
  for (const item of items)
    if (
      item.kind !== 'image' &&
      (item.start < 0 ||
        item.end > (item.duration ?? 0) ||
        item.end - item.start < 2 ||
        item.end - item.start > 15)
    )
      issues.push(
        `Input ${items.indexOf(item) + 1}: choose a 2–15 second range within the source.`,
      );
  for (const kind of ['video', 'audio'] as const)
    if (seconds(items.filter((item) => item.kind === kind)) > 15)
      issues.push(`Choose at most 15 seconds of ${kind} across the selected clips.`);
  for (const role of ['first_frame', 'last_frame'])
    if (items.filter((item) => item.role === role).length > 1)
      issues.push(`Choose only one ${role.replace('_', ' ')} image.`);
  const sound = items.filter((item) => item.kind === 'video' && item.include_audio);
  if (seconds([...items.filter((item) => item.kind === 'audio'), ...sound]) > 15)
    issues.push('Choose at most 15 seconds of audio including video soundtracks.');
  if (
    items.length + sound.length > 12 ||
    items.filter((item) => item.kind === 'audio').length + sound.length > 3
  )
    issues.push('Choose at most 12 files and 3 audio clips, including video soundtracks.');
  for (const item of items)
    if (item.upload === 'failed')
      issues.push(item.error ?? `Input ${items.indexOf(item) + 1}: the upload failed.`);
  return issues;
}

export function toReference(item: InputItem, asset_id: string): InputReference {
  const { id, kind, role } = item;
  if (kind === 'image') return { id, asset_id, kind, role, framing: item.framing ?? 'fit' };
  const range = { start_seconds: item.start, duration_seconds: item.end - item.start };
  const audio = kind === 'video' ? { include_audio: !!item.include_audio } : {};
  return { id, asset_id, kind, role, range, ...audio };
}

/** The upload of one input: queued → uploading → ready, or failed. */
type UploadEvent =
  | { type: 'progress'; progress: number }
  | { type: 'ready'; asset_id: string }
  | { type: 'failed'; error: string };
const uploadStep = (event: UploadEvent): Partial<InputItem> =>
  event.type === 'progress'
    ? { upload: 'uploading', progress: event.progress }
    : event.type === 'ready'
      ? { upload: 'ready', asset_id: event.asset_id, error: undefined }
      : { upload: 'failed', error: event.error };

/** Left out of the remembered set: they describe this page session only. */
const transient = ['file', 'url', 'upload', 'progress', 'error'];
const storageKey = (workflow: InputWorkflow, mode: Mode) => `seed.inputs.${workflow}.${mode}`;
type Saved = Omit<InputItem, 'url' | 'upload'> & { asset_id: string };
const isSaved = (value: unknown): value is Saved =>
  !!value && typeof value === 'object' && 'asset_id' in value && typeof value.asset_id === 'string';
function restore(workflow: InputWorkflow, mode: Mode): InputItem[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey(workflow, mode)) ?? '[]');
    const list = Array.isArray(saved) ? (saved as unknown[]) : [];
    return list
      .filter(isSaved)
      .map((item) => ({ ...item, url: content(item.asset_id), upload: 'ready' }));
  } catch {
    return [];
  }
}
const message = (error: unknown) =>
  errorText(error, 'Could not process this input. Choose the file again.');
const forget = (item: InputItem) => item.url.startsWith('blob:') && URL.revokeObjectURL(item.url);

/** Messages and note requests belong to the mode they were made in. */
type Scoped = { mode?: Mode; list: string[] };
type State = {
  sets: Partial<Record<Mode, InputItem[]>>;
  busy: boolean;
  errors: Scoped;
  notes: Scoped;
  unsaved: boolean;
};
/** One workflow's inputs per mode, outside React so adds and uploads always see the latest
 *  list. Unless `defer`, files upload as they are added and the set is remembered per mode. */
function inputStore(workflow: InputWorkflow, defer: boolean) {
  const editing = workflow === 'image-to-image';
  let state: State = {
    sets: {},
    busy: false,
    errors: { list: [] },
    notes: { list: [] },
    unsaved: false,
  };
  let epoch = 0;
  const first: State['sets'] = {};
  const listeners = new Set<() => void>();
  const set = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  const items = (mode: Mode) =>
    state.sets[mode] ?? (first[mode] ??= defer ? [] : restore(workflow, mode));
  /** When editing an image, the Source always comes first, and there always is one. */
  const write = (mode: Mode, list: InputItem[]) => {
    let next = list;
    if (editing && next.length && !next.some((item) => item.role === 'source'))
      next = next.map((item, index) => ({ ...item, role: index ? 'reference' : 'source' }));
    if (editing)
      next = [
        ...next.filter((item) => item.role === 'source'),
        ...next.filter((item) => item.role !== 'source'),
      ];
    set({ sets: { ...state.sets, [mode]: next } });
    if (defer) return;
    try {
      const saved = next.filter((item) => item.asset_id);
      const local = (key: string, value: unknown) => (transient.includes(key) ? undefined : value);
      localStorage.setItem(storageKey(workflow, mode), JSON.stringify(saved, local));
      if (state.unsaved) set({ unsaved: false });
    } catch {
      set({ unsaved: true });
    }
  };
  const change = (mode: Mode, id: string, patch: Partial<InputItem>) =>
    write(
      mode,
      items(mode).map((item) =>
        item.id === id
          ? { ...item, ...patch }
          : editing && patch.role === 'source'
            ? { ...item, role: 'reference' as const }
            : item,
      ),
    );
  async function send(mode: Mode, item: InputItem) {
    const step = (event: UploadEvent) => change(mode, item.id, uploadStep(event));
    try {
      const asset_id = await upload(item, mode, (progress) => step({ type: 'progress', progress }));
      step({ type: 'ready', asset_id });
      return asset_id;
    } catch (error) {
      const text =
        'Input ' + (items(mode).findIndex((i) => i.id === item.id) + 1) + ': ' + message(error);
      step({ type: 'failed', error: text });
      throw new SeedError(text);
    }
  }
  /** Adds files one at a time within the limits, and asks for notes on files without one. */
  async function add(mode: Mode, sources: InputSource[], ask: boolean) {
    if (state.busy) return;
    set({ busy: true });
    const started = ++epoch;
    const errors: string[] = [];
    const notes: string[] = [];

    for (const [index, source] of sources.entries()) {
      const item = await inspect(source).catch((error: unknown) => {
        errors.push('Selected file ' + (index + 1) + ': ' + message(error));
      });
      if (!item) continue;
      const reason = epoch === started ? limitReason(items(mode), item, editing) : 'stale';
      if (reason) forget(item);
      if (reason === 'stale') break;
      if (reason) errors.push(`Selected file ${index + 1}: ${reason}`);
      if (reason) continue;
      write(mode, [...items(mode), item]);
      if (defer && item.file) notes.push(item.id);
      if (defer && item.file) continue;
      const asset =
        item.asset_id ??
        (await send(mode, item).catch((error: unknown) => void errors.push(message(error))));
      const note =
        asset &&
        (await api<AssetNote>(`/notes/${encodeURIComponent(asset)}`, ['note']).catch(
          () => undefined,
        ));
      if (note && !note.note) notes.push(item.id);
    }
    const current =
      epoch === started
        ? { errors: { mode, list: errors }, notes: { mode, list: ask ? notes : [] } }
        : {};
    set({ busy: false, ...current });
  }
  /** Uploads what is still local and saves its notes, then returns the request's inputs. */
  async function commit(mode: Mode) {
    const references: InputReference[] = [];
    for (const item of items(mode)) {
      const asset = item.asset_id ?? (await send(mode, item));
      if (!item.asset_id && item.note)
        await api<AssetNote>(`/notes/${encodeURIComponent(asset)}`, ['note'], {
          method: 'PUT',
          body: { note: item.note, revision: 0 },
        });
      references.push(toReference(item, asset));
    }
    return references;
  }
  return {
    editing,
    items,
    add,
    commit,
    change,
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    remove: (mode: Mode, id: string) => {
      items(mode)
        .filter((item) => item.id === id)
        .forEach(forget);
      write(
        mode,
        items(mode).filter((item) => item.id !== id),
      );
    },
    /** Moves an input one place, which renumbers the labels. */
    move: (mode: Mode, id: string, by: -1 | 1) => {
      const list = items(mode);
      const from = list.findIndex((item) => item.id === id);
      const rest = list.filter((item) => item.id !== id);
      const item = list[from];
      const to = from + by;
      if (item && to >= 0 && to <= rest.length)
        write(mode, [...rest.slice(0, to), item, ...rest.slice(to)]);
    },
    /** Replaces the inputs (clears them by default) and drops an add still reading files. */
    replace: (mode: Mode, list: InputItem[] = []) => {
      epoch++;
      items(mode).forEach(forget);
      write(mode, list);
      set({ errors: { list: [] }, notes: { list: [] } });
    },
    dismissNotes: () => set({ notes: { list: [] } }),
  };
}

/** A workflow's inputs in the current mode. `defer` keeps local files until `commit`, as Chat
 *  does; otherwise they upload as soon as they are added. */
export function useInputs(workflow: InputWorkflow, options: { defer?: boolean } = {}) {
  const mode = useMode();
  const [store] = useState(() => inputStore(workflow, !!options.defer));
  const state = useSyncExternalStore(store.subscribe, store.get);
  const items = state.sets[mode] ?? store.items(mode);
  const scoped = (value: Scoped) => (value.mode === mode ? value.list : []);
  const labelInputs = items.map((item) => ({ ...item, asset_id: item.id }));
  const issues = inputIssues(items);
  const unsaved = state.unsaved ? ['Input selections could not be saved for next time.'] : [];
  return {
    workflow,
    editing: store.editing,
    items,
    busy: state.busy,
    uploading: items.some((item) => item.upload === 'uploading'),
    errors: [...unsaved, ...scoped(state.errors), ...issues],
    /** False while an input is invalid or failed to upload. */
    valid: !issues.length,
    labels: displayLabels(labelInputs),
    bindings: promptBindings(labelInputs),
    /** Input ids waiting for a note; NotesDialog asks for them. */
    notes: scoped(state.notes),
    dismissNotes: store.dismissNotes,
    add: (sources: InputSource[], ask = true) => store.add(mode, sources, ask),
    commit: () => store.commit(mode),
    update: (id: string, patch: Partial<InputItem>) => store.change(mode, id, patch),
    remove: (id: string) => store.remove(mode, id),
    move: (id: string, by: -1 | 1) => store.move(mode, id, by),
    reset: (list?: InputItem[]) => store.replace(mode, list),
  };
}
export type Inputs = ReturnType<typeof useInputs>;

/** Keeps the prompt's input labels in step with the inputs: renumbers them when inputs are
 *  added, removed or reordered, and turns a removed one into "[removed reference]".
 *  Returns the message that blocks a request while the prompt names a missing input. */
export function usePromptLabels(
  inputs: Inputs,
  prompt: string,
  onChange: (prompt: string) => void,
) {
  const prior = useRef<{ bindings: Map<string, string>; prompt: string }>(undefined);
  const { bindings } = inputs;
  useEffect(() => {
    const before = prior.current;
    const same = before?.prompt === prompt;
    const next = before && same ? remapReferences(prompt, before.bindings, bindings) : prompt;
    prior.current = { bindings, prompt: next };
    if (next !== prompt) onChange(next);
  }, [bindings, prompt, onChange]);
  const labels = new Set(bindings.values());
  const named = prompt.matchAll(/<(?:Picture|Video|Audio) [1-9][0-9]*>|<image[1-9][0-9]*>/g);
  const dangling = [...named].some((match) => !labels.has(match[0]));
  return prompt.includes('[removed reference]') || dangling
    ? 'Edit the prompt to replace or remove its missing reference.'
    : '';
}

/** A small square of an input: its media and upload state. */
export function Thumb(props: { item: InputItem; className?: string }) {
  const { item } = props;
  const overlay = 'absolute inset-0 grid place-items-center text-xs font-medium text-white';
  return (
    <span
      className={cx(
        'relative grid shrink-0 place-items-center overflow-hidden rounded-md bg-sunken text-subtle',
        props.className,
      )}
    >
      <MediaThumb kind={item.kind} image={inputThumbnail(item)} video={item.url} />
      {item.kind === 'video' && (
        <span className="absolute bottom-1 left-1 grid size-5 place-items-center rounded-full bg-black/55 text-white [&_svg]:size-2.5">
          {icons.play}
        </span>
      )}
      {item.upload === 'uploading' && (
        <span
          role="status"
          aria-label={`Uploading ${item.name}`}
          className={cx(overlay, 'bg-black/45 tabular-nums')}
        >
          {Math.round((item.progress ?? 0) * 100)}%
        </span>
      )}
      {item.upload === 'failed' && <span className={cx(overlay, 'bg-danger-fill/70')}>Failed</span>}
    </span>
  );
}

/** Problems with the inputs, listed under them. */
export function InputErrors({ inputs, className }: { inputs: Inputs; className?: string }) {
  if (!inputs.errors.length) return null;
  return (
    <ul role="alert" className={cx('grid gap-1 text-sm text-danger', className)}>
      {inputs.errors.map((text) => (
        <li key={text}>{text}</li>
      ))}
    </ul>
  );
}
