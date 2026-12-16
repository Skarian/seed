import { MAX_EDIT_IMAGES } from '../shared/workflows.js';
import { LoadMore } from './library-selection.js';
import React, { useEffect, useRef, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { LibraryAsset } from '../shared/contracts/library.js';
import { errorText } from './api.js';
import { Filters } from './collections.js';
import { Thumb, type InputItem, type Inputs } from './inputs.js';
import { LibraryGrid, Tile } from './library-grid.js';
import { noteQuery, useLibrary, useSaveNote, type LibraryFilter } from './library-api.js';
import { Dialog } from './overlays.js';
import { MediaPreview } from './preview.js';
import { useMode } from './store.js';
import { Button, Checkbox, Field, Loading, Notice, Select, TextArea, TextInput } from './ui.js';

// The dialogs around inputs: previewing and editing one, describing new ones, choosing from the Library.

export { InputErrors, Thumb } from './inputs.js';

const roles = {
  editing: { source: 'Source image', reference: 'Reference' },
  video: { reference: 'Reference', first_frame: 'First frame', last_frame: 'Last frame' },
};
const isRole = (value: string): value is InputItem['role'] =>
  ['source', 'reference', 'first_frame', 'last_frame'].includes(value);
/** Order, role, clip range, soundtrack and framing for one input, shown beside its preview.
 *  The order sets the input labels; when editing, the source image stays first. */
function InputControls({ item, inputs }: { item: InputItem; inputs: Inputs }) {
  const set = (patch: Partial<InputItem>) => inputs.update(item.id, patch);
  const { items, editing } = inputs;
  const index = items.indexOf(item);
  const fixed = editing && (item.role === 'source' || items[index - 1]?.role === 'source');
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
      {items.length > 1 && (
        <div role="group" aria-label={`Order of ${item.name}`} className="flex gap-2">
          <Button size="sm" disabled={!index || fixed} onClick={() => inputs.move(item.id, -1)}>
            Move earlier
          </Button>
          <Button
            size="sm"
            disabled={index === items.length - 1 || (editing && item.role === 'source')}
            onClick={() => inputs.move(item.id, 1)}
          >
            Move later
          </Button>
        </div>
      )}
      {item.kind === 'image' && (
        <Field label="Use as">
          <Select
            aria-label={`Role for ${item.name}`}
            value={item.role}
            onChange={(event) => isRole(event.target.value) && set({ role: event.target.value })}
          >
            {Object.entries(roles[editing ? 'editing' : 'video']).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {!editing && item.kind === 'image' && item.role !== 'reference' && (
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

const frames: Partial<Record<InputItem['role'], string>> = {
  first_frame: 'First frame',
  last_frame: 'Last frame',
};
/** Previews inputs one at a time, with their editors, note and Delete file. */
export function InputPreview(props: { inputs: Inputs; id: string; onClose: () => void }) {
  const { inputs, onClose } = props;
  const [selected, setSelected] = useState(props.id);
  const index = Math.max(
    0,
    inputs.items.findIndex((item) => item.id === selected),
  );
  const item = inputs.items[index];
  if (!item) return null;
  const { name, url, kind, width, height, duration } = item;
  return (
    <MediaPreview
      label="Input preview"
      badge={inputs.labels.get(item.id)?.slice(1, -1) ?? frames[item.role]}
      media={{
        id: item.asset_id,
        file: item.file,
        name,
        url,
        kind,
        width,
        height,
        duration,
        mime_type: item.type,
      }}
      localNote={
        !item.asset_id && (
          <Field label="Note">
            <TextArea
              aria-label="Asset note"
              value={item.note ?? ''}
              maxLength={4000}
              onChange={(e) => inputs.update(item.id, { note: e.target.value })}
            />
          </Field>
        )
      }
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
function NotesDialog({ inputs }: { inputs: Inputs }) {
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
          await save.mutateAsync({
            id: item.asset_id,
            note,
            revision: before.revision,
          });
      }
      inputs.dismissNotes();
    } catch (failure) {
      setError(errorText(failure, 'Could not save notes.'));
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
        <Notice tone="danger" className="mt-3">
          {error}
        </Notice>
      )}
      {preview && (
        <InputPreview inputs={inputs} id={preview} onClose={() => setPreview(undefined)} />
      )}
    </Dialog>
  );
}

/** Choose Library files as inputs. Tiles are disabled once a limit is reached. */
function GalleryPicker(props: {
  images: boolean;
  /** Kinds and asset ids already added. */
  existing: Array<{ kind: LibraryAsset['kind']; asset_id?: string }>;
  onClose: () => void;
  onSelect: (assets: LibraryAsset[]) => Promise<void>;
}) {
  const { images, existing, onClose } = props;
  const mode = useMode();
  const [opened] = useState(mode);
  const [filter, setFilter] = useState<LibraryFilter>({
    kind: images ? 'image' : 'all',
    favorites: false,
    collection: '',
  });
  const query = useLibrary(filter);
  const [selected, setSelected] = useState<LibraryAsset[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (mode !== opened) onClose();
  }, [mode, opened, onClose]);
  const max = images ? MAX_EDIT_IMAGES : 12;
  const chosen = [...existing, ...selected];
  const full = (asset: LibraryAsset) =>
    existing.some((item) => item.asset_id === asset.id) ||
    chosen.length >= max ||
    chosen.filter((item) => item.kind === asset.kind).length >=
      (images ? MAX_EDIT_IMAGES : asset.kind === 'image' ? 9 : 3);
  const select = () => {
    setSaving(true);
    setError('');
    props.onSelect(selected).catch((failure: unknown) => {
      setError(errorText(failure, 'Could not add these files.'));
      setSaving(false);
    });
  };
  return (
    <Dialog
      title="Choose from gallery"
      size="lg"
      description={`${selected.length} selected${existing.length ? ` · ${existing.length} already added` : ''}, up to ${max}. ${images ? `One source image and up to ${MAX_EDIT_IMAGES - 1} optional reference images.` : 'Up to 9 images, 3 videos and 3 audio files; 12 combined, including video soundtracks.'}`}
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
        <Notice tone="danger" className="mb-3">
          {error}
        </Notice>
      )}
      {query.isError && !query.isFetchNextPageError && (
        <Notice tone="danger" onRetry={() => void query.refetch()}>
          Could not load the gallery.
        </Notice>
      )}
      {!query.data ? (
        !query.isError && <Loading className="py-10">Loading gallery…</Loading>
      ) : !query.data.length ? (
        <p className="py-10 text-center text-muted">No matching files in the gallery.</p>
      ) : (
        <LibraryGrid items={query.data} compact>
          {(asset) => {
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
          }}
        </LibraryGrid>
      )}
      <LoadMore query={query} disabled={saving} />
    </Dialog>
  );
}

/** The file chooser, Library picker, preview and notes dialogs around a set of inputs. Chat
 *  closes the picker before adding; Generate keeps it open to show progress and errors. */
export function useInputDialogs(
  inputs: Inputs,
  options: { label: string; accept: string; images: boolean; closeFirst?: boolean },
) {
  const picker = useRef<HTMLInputElement>(null);
  const [gallery, setGallery] = useState(false);
  const [preview, setPreview] = useState<string>();
  const dialogs = (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label={options.label}
        accept={options.accept}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          void inputs.add(files);
        }}
      />
      {gallery && (
        <GalleryPicker
          images={options.images}
          existing={inputs.items}
          onClose={() => setGallery(false)}
          onSelect={async (assets) => {
            if (options.closeFirst) setGallery(false);
            await inputs.add(assets);
            setGallery(false);
          }}
        />
      )}
      {preview && (
        <InputPreview inputs={inputs} id={preview} onClose={() => setPreview(undefined)} />
      )}
      {inputs.notes.length > 0 && <NotesDialog inputs={inputs} />}
    </>
  );
  return {
    browse: () => picker.current?.click(),
    openGallery: () => setGallery(true),
    preview: setPreview,
    previewing: !!preview,
    dialogs,
  };
}
