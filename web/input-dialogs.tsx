import React, { useEffect, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { LibraryAsset } from '../shared/contracts/library.js';
import { Filters } from './collections.js';
import type { InputItem, Inputs } from './inputs.js';
import { LoadMore, Tile, grid } from './library.js';
import { noteQuery, useLibrary, useSaveNote, type LibraryFilter } from './library-api.js';
import { inputThumbnail } from './media-files.js';
import { marks } from './organize.js';
import { Dialog } from './overlays.js';
import { MediaPreview } from './preview.js';
import { useMode } from './store.js';
import { Button, Checkbox, Field, Notice, Select, Spinner, TextArea, TextInput, cx } from './ui.js';

// The dialogs around inputs: previewing and editing one, describing new ones, choosing from the Library.

/** A small square of an input: its media, its upload state and an optional badge. */
export function Thumb({
  item,
  badge,
  className,
}: {
  item: InputItem;
  badge?: string;
  className?: string;
}) {
  return (
    <span
      className={cx(
        'relative grid shrink-0 place-items-center overflow-hidden rounded-md bg-sunken text-subtle',
        className,
      )}
    >
      {item.kind === 'image' ? (
        <img src={inputThumbnail(item)} alt="" loading="lazy" className="size-full object-cover" />
      ) : item.kind === 'video' ? (
        <video
          src={`${item.url}#t=0.1`}
          muted
          playsInline
          preload="metadata"
          className="size-full object-cover"
        />
      ) : (
        marks.audio
      )}
      {item.kind === 'video' && (
        <span className="absolute bottom-1 left-1 grid size-5 place-items-center rounded-full bg-black/55 text-white [&_svg]:size-2.5">
          {marks.play}
        </span>
      )}
      {badge && (
        <span className="absolute left-1 top-1 rounded bg-black/60 px-1 text-[11px] font-medium text-white">
          {badge}
        </span>
      )}
      {item.upload === 'uploading' && (
        <span
          role="status"
          aria-label={`Uploading ${item.name}`}
          className="absolute inset-0 grid place-items-center bg-black/45 text-xs font-medium tabular-nums text-white"
        >
          {Math.round((item.progress ?? 0) * 100)}%
        </span>
      )}
      {item.upload === 'failed' && (
        <span className="absolute inset-0 grid place-items-center bg-danger-fill/70 text-xs font-medium text-white">
          Failed
        </span>
      )}
    </span>
  );
}

const roles = {
  editing: [
    ['source', 'Source image'],
    ['reference', 'Reference'],
  ],
  video: [
    ['reference', 'Reference'],
    ['first_frame', 'First frame'],
    ['last_frame', 'Last frame'],
  ],
} as const;
const isRole = (value: string): value is InputItem['role'] =>
  ['source', 'reference', 'first_frame', 'last_frame'].includes(value);
/** Role, clip range, soundtrack and framing for one input, shown beside its preview. */
function InputControls({ item, inputs }: { item: InputItem; inputs: Inputs }) {
  const set = (patch: Partial<InputItem>) => inputs.update(item.id, patch);
  const seconds = (key: 'start' | 'end', label: string) => (
    <Field label={label}>
      <TextInput
        aria-label={`${label === 'From' ? 'Start' : 'End'} for ${item.name}`}
        type="number"
        min={0}
        max={item.duration}
        step="any"
        value={item[key]}
        onChange={(event) => set({ [key]: Number(event.target.value) })}
      />
    </Field>
  );
  return (
    <div className="grid gap-4">
      {item.kind === 'image' && (
        <Field label="Use as">
          <Select
            aria-label={`Role for ${item.name}`}
            value={item.role}
            onChange={(event) => isRole(event.target.value) && set({ role: event.target.value })}
          >
            {roles[inputs.editing ? 'editing' : 'video'].map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {!inputs.editing && item.kind === 'image' && item.role !== 'reference' && (
        <Field label="Framing">
          <Select
            value={item.framing ?? 'fit'}
            onChange={(event) => set({ framing: event.target.value === 'fill' ? 'fill' : 'fit' })}
          >
            <option value="fit">Fit entire image</option>
            <option value="fill">Fill frame</option>
          </Select>
        </Field>
      )}
      {item.duration !== undefined && (
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-sm font-medium">Range (seconds)</legend>
          <div className="grid grid-cols-2 gap-2">
            {seconds('start', 'From')}
            {seconds('end', 'To')}
          </div>
          <p className="text-sm text-subtle">Preview plays the full source.</p>
        </fieldset>
      )}
      {item.kind === 'video' && (
        <Checkbox
          label="Use video audio as a reference"
          checked={!!item.include_audio}
          onCheckedChange={(include_audio) => set({ include_audio })}
        />
      )}
      {inputs.errors.length > 0 && (
        <Notice tone="danger">
          <ul className="grid gap-1">
            {inputs.errors.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </Notice>
      )}
    </div>
  );
}

/** Previews inputs one at a time, with their editors, note and Delete file. */
export function InputPreview({
  inputs,
  id,
  onClose,
}: {
  inputs: Inputs;
  id: string;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(id);
  const index = Math.max(
    0,
    inputs.items.findIndex((item) => item.id === selected),
  );
  const item = inputs.items[index];
  if (!item) return null;
  return (
    <MediaPreview
      label="Input preview"
      badge={
        inputs.labels.get(item.id)?.slice(1, -1) ??
        (item.role === 'first_frame'
          ? 'First frame'
          : item.role === 'last_frame'
            ? 'Last frame'
            : undefined)
      }
      media={{
        name: item.name,
        url: item.url,
        kind: item.kind,
        mime_type: item.type,
        width: item.width,
        height: item.height,
        duration: item.duration,
      }}
      noteId={item.asset_id}
      nav={{
        noun: 'input',
        index,
        total: inputs.items.length,
        go: (next) => setSelected(inputs.items[next]?.id ?? selected),
      }}
      controls={<InputControls item={item} inputs={inputs} />}
      onDelete={() => {
        inputs.remove(item.id);
        onClose();
      }}
      onClose={onClose}
    />
  );
}

/** "Describe assets": an optional note for each new input. Saves only changed notes; a file not
 *  uploaded yet keeps its note until it is. */
export function NotesDialog({ inputs }: { inputs: Inputs }) {
  const rows = inputs.items.filter((item) => inputs.notes.includes(item.id));
  const saved = useQueries({
    queries: rows.map((item) => ({ ...noteQuery(item.asset_id ?? ''), enabled: !!item.asset_id })),
  });
  const save = useSaveNote();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<string>();
  const ready = rows.every((item, index) => !item.asset_id || saved[index]?.data);
  async function submit() {
    setBusy(true);
    setError('');
    try {
      for (const [index, item] of rows.entries()) {
        const before = saved[index]?.data;
        const note = (drafts[item.id] ?? before?.note ?? item.note ?? '').trim();
        if (!item.asset_id) inputs.update(item.id, { note });
        else if (before && note && note !== before.note)
          await save.mutateAsync({ id: item.asset_id, note, revision: before.revision });
      }
      inputs.dismissNotes();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save notes.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="Describe assets"
      description="Add an optional note to help Seed understand each file."
      onClose={() => !busy && inputs.dismissNotes()}
      footer={
        <Button variant="primary" disabled={busy || !ready} onClick={() => void submit()}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
      }
    >
      <ul className="grid gap-4">
        {rows.map((item, index) => (
          <li key={item.id} className="flex gap-3">
            <button
              type="button"
              aria-label={`Preview ${item.name}`}
              onClick={() => setPreview(item.id)}
            >
              <Thumb item={item} className="size-20" />
            </button>
            <label className="grid flex-1 gap-1.5 text-sm font-medium">
              <span>
                {item.name} <span className="font-normal text-subtle">· note (optional)</span>
              </span>
              <TextArea
                aria-label={`Asset note for ${item.name}`}
                rows={3}
                maxLength={4000}
                placeholder="Describe this file…"
                disabled={busy || (!!item.asset_id && !saved[index]?.data)}
                value={drafts[item.id] ?? saved[index]?.data?.note ?? item.note ?? ''}
                onChange={(event) =>
                  setDrafts((old) => ({ ...old, [item.id]: event.target.value }))
                }
                className="min-h-20 font-normal"
              />
            </label>
          </li>
        ))}
      </ul>
      {error && (
        <div className="mt-3">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      {preview && (
        <InputPreview inputs={inputs} id={preview} onClose={() => setPreview(undefined)} />
      )}
    </Dialog>
  );
}

/** Choose Library files as inputs. Tiles are disabled once a limit is reached. */
export function GalleryPicker(props: {
  images: boolean;
  /** Kinds and asset ids already added. */
  existing: Array<{ kind: LibraryAsset['kind']; asset_id?: string }>;
  onClose: () => void;
  onSelect: (assets: LibraryAsset[]) => Promise<void>;
}) {
  const mode = useMode();
  const [opened] = useState(mode);
  const [filter, setFilter] = useState<LibraryFilter>({
    kind: props.images ? 'image' : 'all',
    favorites: false,
    collection: '',
  });
  const query = useLibrary(filter);
  const [selected, setSelected] = useState<LibraryAsset[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const { onClose } = props;
  useEffect(() => {
    if (mode !== opened) onClose();
  }, [mode, opened, onClose]);
  const max = props.images ? 10 : 12;
  const chosen = [...props.existing, ...selected];
  const full = (asset: LibraryAsset) =>
    props.existing.some((item) => item.asset_id === asset.id) ||
    chosen.length >= max ||
    chosen.filter((item) => item.kind === asset.kind).length >=
      (props.images ? 10 : asset.kind === 'image' ? 9 : 3);
  const select = () => {
    setSaving(true);
    setError('');
    props.onSelect(selected).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : 'Could not add these files.');
      setSaving(false);
    });
  };
  return (
    <Dialog
      title="Choose from gallery"
      size="lg"
      description={`${selected.length} selected${props.existing.length ? ` · ${props.existing.length} already added` : ''}, up to ${max}. ${props.images ? 'One source image and up to 9 optional reference images.' : 'Up to 9 images, 3 videos and 3 audio files; 12 combined, including video soundtracks.'}`}
      onClose={() => !saving && onClose()}
      footer={
        <>
          <Button disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!selected.length || saving} onClick={select}>
            {saving ? 'Adding…' : `Select${selected.length ? ` (${selected.length})` : ''}`}
          </Button>
        </>
      }
    >
      <div className="mb-4">
        <Filters
          favorites={filter.favorites}
          collection={filter.collection}
          disabled={saving}
          onChange={(patch) => setFilter((old) => ({ ...old, ...patch }))}
        />
      </div>
      {error && (
        <div className="mb-3">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      {query.isError && !query.isFetchNextPageError && (
        <Notice
          tone="danger"
          action={
            <Button size="sm" onClick={() => void query.refetch()}>
              Retry
            </Button>
          }
        >
          Could not load the gallery.
        </Notice>
      )}
      {!query.data ? (
        !query.isError && (
          <p role="status" className="flex items-center gap-2 py-10 text-muted">
            <Spinner /> Loading gallery…
          </p>
        )
      ) : !query.data.length ? (
        <p className="py-10 text-center text-muted">No matching files in the gallery.</p>
      ) : (
        <div className={cx(grid, 'sm:grid-cols-[repeat(auto-fill,minmax(140px,1fr))]')}>
          {query.data.map((asset) => {
            const on = selected.some((item) => item.id === asset.id);
            return (
              <Tile
                key={asset.id}
                asset={asset}
                label={`Select ${asset.name}`}
                pressed={on}
                disabled={saving || (!on && full(asset))}
                onClick={() =>
                  setSelected((old) =>
                    on ? old.filter((item) => item.id !== asset.id) : [...old, asset],
                  )
                }
              />
            );
          })}
        </div>
      )}
      <LoadMore query={query} disabled={saving} />
    </Dialog>
  );
}
