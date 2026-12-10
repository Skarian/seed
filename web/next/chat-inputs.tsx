import React, { useRef, useState } from 'react';
import type { ChatDetails } from '../../shared/contracts/chat.js';
import { mentionPattern } from './chat-timeline.js';
import type { Choice, Chip } from './composer.js';
import { GalleryPicker, InputPreview, NotesDialog, Thumb } from './input-dialogs.js';
import type { Inputs } from './input-panel.js';
import { content } from './media-files.js';
import { Menu } from './overlays.js';
import { IconButton, Spinner, icons } from './ui.js';

// Files in a chat message: attachments added in the composer, and @ mentions of them or of
// any file already in the chat.

const names = { image: 'Picture', video: 'Video', audio: 'Audio' };
type Kind = keyof typeof names;
type Source = { id: string; name: string; kind: Kind; url: string; local: boolean };
const kinds: Kind[] = ['image', 'video', 'audio'];
const all = () => new RegExp(mentionPattern, 'g');

/** Mention choices with stable labels: a file keeps the label it already has in the text,
 *  and others take the next free number for their kind. */
export function useMentions(
  chat: ChatDetails | undefined,
  inputs: Inputs,
  text: string,
  open: (ids: string[], initial: string) => void,
) {
  const sources: Source[] = [
    ...inputs.items.map((item) => ({
      ...item,
      id: item.asset_id ?? item.id,
      local: !item.asset_id,
    })),
    ...(chat?.asset_manifest ?? []).map((asset) => ({
      ...asset,
      kind: asset.kind ?? 'image',
      url: content(asset.id),
      local: false,
    })),
  ].filter((source, index, list) => list.findIndex((other) => other.id === source.id) === index);
  const used = new Map<string, string>();
  const counts = { image: 0, video: 0, audio: 0 };
  for (const [, label = '', id = ''] of text.matchAll(all())) {
    if (!used.has(id)) used.set(id, label);
    const slot = /^(Picture|Video|Audio) ([0-9]+)$/.exec(label);
    const kind = kinds.find((key) => names[key] === slot?.[1]);
    if (kind) counts[kind] = Math.max(counts[kind], Number(slot?.[2]));
  }
  const choices: Choice[] = sources.map((source) => {
    const label = used.get(source.id) ?? `${names[source.kind]} ${++counts[source.kind]}`;
    return {
      id: source.id,
      token: `[${label}](asset:${source.id})`,
      label,
      detail: source.name,
    };
  });
  const find = (token: string) => {
    const id = mentionPattern.exec(token)?.[2];
    return id === undefined ? undefined : (sources.find((source) => source.id === id) ?? null);
  };
  const gone: Chip = {
    label: 'Missing input',
    missing: true,
    title: 'Remove or replace this missing input',
  };
  return {
    choices,
    missing:
      text.includes('[removed reference]') ||
      [...text.matchAll(all())].some(([token]) => find(token) === null),
    chip: (token: string): Chip | undefined => {
      if (token === '[removed reference]') return gone;
      const source = find(token);
      if (source === undefined) return undefined;
      if (!source) return gone;
      const label = mentionPattern.exec(token)?.[1] ?? source.name;
      const ids = sources.filter((item) => !item.local).map((item) => item.id);
      return {
        label,
        title: `Preview ${source.name}`,
        onOpen: source.local ? undefined : () => open(ids, source.id),
      };
    },
    /** The text with this file's mentions marked as removed. */
    forget: (id: string) =>
      text.replace(all(), (token, _label: string, asset: string) =>
        asset === id ? '[removed reference]' : token,
      ),
  };
}

/** The composer's files: add from this device or the Library, preview, describe or remove. */
export function Attachments(props: {
  inputs: Inputs;
  disabled: boolean;
  onRemove: (id: string) => void;
}) {
  const { inputs } = props;
  const picker = useRef<HTMLInputElement>(null);
  const [gallery, setGallery] = useState(false);
  const [preview, setPreview] = useState<string>();
  const disabled = props.disabled || inputs.busy;
  return (
    <>
      {inputs.items.length > 0 && (
        <ul aria-label="Attachments" className="flex flex-wrap gap-2 px-3 pt-3">
          {inputs.items.map((item) => (
            <li key={item.id} className="relative">
              <button
                type="button"
                aria-label={`Preview ${item.name}`}
                onClick={() => setPreview(item.id)}
              >
                <Thumb item={item} className="size-14" />
              </button>
              <button
                type="button"
                aria-label={`Remove ${item.name}`}
                onClick={() => {
                  props.onRemove(item.asset_id ?? item.id);
                  inputs.remove(item.id);
                }}
                className="absolute -right-1.5 -top-1.5 grid size-5 place-items-center rounded-full bg-fg text-xs text-canvas"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {inputs.errors.length > 0 && (
        <ul role="alert" className="grid gap-1 px-3 pt-2 text-sm text-danger">
          {inputs.errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      )}
      <div className="absolute bottom-2 left-2">
        <Menu
          items={[
            { label: 'Add files', onSelect: () => picker.current?.click() },
            { label: 'Add from Library', onSelect: () => setGallery(true) },
          ]}
          trigger={
            <IconButton label="Add attachments" disabled={disabled}>
              {inputs.busy ? <Spinner /> : icons.plus}
            </IconButton>
          }
        />
      </div>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="Choose files to attach"
        accept="image/*,video/*,audio/*"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          void inputs.add(files);
        }}
      />
      {gallery && (
        <GalleryPicker
          images={false}
          existing={inputs.items}
          onClose={() => setGallery(false)}
          onSelect={async (assets) => {
            setGallery(false);
            await inputs.add(assets);
          }}
        />
      )}
      {preview && (
        <InputPreview inputs={inputs} id={preview} onClose={() => setPreview(undefined)} />
      )}
      {inputs.notes.length > 0 && <NotesDialog inputs={inputs} />}
    </>
  );
}
