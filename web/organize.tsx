import React, { useEffect, useRef, useState } from 'react';
import {
  useNote,
  useOrganizing,
  usePendingFavorite,
  useSaveNote,
  useSetFavorite,
} from './library-api.js';
import { Button, Field, Notice, TextArea, cx, toast } from './ui.js';

// A saved file's star and note, the app's media marks, and history entries for overlays.

const glyph = (paths: React.ReactNode, fill = 'none') => (
  <svg
    viewBox="0 0 20 20"
    className="size-[18px] shrink-0"
    fill={fill}
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {paths}
  </svg>
);
const star = 'm10 2.8 2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L2.8 8.1l5-.7z';
export const marks = {
  star: glyph(<path d={star} />),
  starred: glyph(<path d={star} />, 'currentColor'),
  collect: glyph(
    <path d="M2.5 5.5v-1a1 1 0 0 1 1-1h4l1.5 2h7.5a1 1 0 0 1 1 1V15a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1zM10 8.5v5m-2.5-2.5h5" />,
  ),
  trash: glyph(
    <path d="M3.5 5.5h13m-9-2h5m-7 2 .7 10.5a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10.5M8.5 8.5v5.5m3-5.5v5.5" />,
  ),
  info: glyph(<path d="M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15ZM10 9v5m0-7.5v.01" />),
  note: glyph(
    <path d="m12.5 4 3.5 3.5M3.5 16.5l1-4L13.8 3.2a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2L7.5 15.5z" />,
  ),
  download: glyph(<path d="M10 3v10m-4-4 4 4 4-4M3.5 14.5v2h13v-2" />),
  previous: glyph(<path d="m12.5 4.5-5.5 5.5 5.5 5.5" />),
  next: glyph(<path d="m7.5 4.5 5.5 5.5-5.5 5.5" />),
  play: glyph(<path d="M6.5 4.5v11l9-5.5z" />, 'currentColor'),
  audio: glyph(
    <path d="M7.5 15V4.5l9-2V13M7.5 15a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm9-2a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z" />,
  ),
};

const historyKey = 'seedMediaPreviews';
const stack = (): string[] => {
  const state: unknown = history.state;
  const value = state && typeof state === 'object' && historyKey in state ? state[historyKey] : [];
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
};
let entries = 0;
/** One history entry per open overlay, so Back closes the topmost one and stays on the page.
 *  Returns the close function: it steps back, then runs `after` once the entry is gone. */
export function useHistoryEntry(onClose: () => void) {
  const callback = useRef(onClose);
  useEffect(() => {
    callback.current = onClose;
  });
  const [id] = useState(() => `${Date.now()}-${++entries}`);
  const entry = useRef({ registered: false, mounted: false });
  const after = useRef<() => void>(undefined);
  useEffect(() => {
    const current = entry.current;
    current.mounted = true;
    if (!current.registered) {
      const state: unknown = history.state;
      history.pushState(
        {
          ...(state && typeof state === 'object' ? state : {}),
          [historyKey]: [...stack(), id],
        },
        '',
      );
      current.registered = true;
    }
    const pop = () => {
      if (stack().includes(id)) return;
      current.registered = false;
      // Taken first: `after` may navigate, which dispatches popstate again.
      const then = after.current;
      after.current = undefined;
      callback.current();
      then?.();
    };
    addEventListener('popstate', pop);
    return () => {
      current.mounted = false;
      removeEventListener('popstate', pop);
      // StrictMode re-runs the effect at once; only a real unmount takes the entry back.
      queueMicrotask(() => {
        if (!current.mounted && stack().at(-1) === id) history.back();
      });
    };
  }, [id]);
  return (then?: () => void) => {
    if (stack().at(-1) === id) {
      after.current = then;
      history.back();
    } else {
      callback.current();
      then?.();
    }
  };
}

/** The star. `saved` is the last read value; a pending change shows at once everywhere. */
/** `name` goes into the accessible name where many stars share a page. */
export function FavoriteButton(props: {
  id: string;
  saved?: boolean;
  className: string;
  name?: string;
}) {
  const pending = usePendingFavorite(props.id);
  const favorite = pending ?? props.saved;
  const set = useSetFavorite(props.id);
  const busy = useOrganizing(props.id);
  const label = favorite ? 'Remove from favorites' : 'Add to favorites';
  const named =
    props.name &&
    (favorite ? `Remove ${props.name} from favorites` : `Add ${props.name} to favorites`);
  return (
    <button
      type="button"
      aria-label={named || label}
      title={label}
      aria-pressed={!!favorite}
      disabled={busy || favorite === undefined}
      className={cx(props.className, favorite && 'text-[#e9b949]!')}
      onClick={() => set.mutate(!favorite, { onError: (error) => void toast.error(error.message) })}
    >
      {favorite ? marks.starred : marks.star}
    </button>
  );
}

/** The note Seed reads when this file is used as an input. Saves against its revision. */
export function AssetNote({ id, onSaved }: { id: string; onSaved: () => void }) {
  const note = useNote(id);
  const save = useSaveNote();
  const [draft, setDraft] = useState<string>();
  const value = draft ?? note.data?.note ?? '';
  const ready = !!note.data && !save.isPending;
  return (
    <form
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!note.data) return;
        save.mutate(
          { id, note: value, revision: note.data.revision },
          {
            onSuccess: () => {
              setDraft(undefined);
              onSaved();
            },
          },
        );
      }}
    >
      <Field label="Note" hint="Seed reads this when the file is used as an input.">
        <TextArea
          aria-label="Asset note"
          rows={5}
          maxLength={4000}
          value={value}
          disabled={!ready}
          placeholder="Optional description for prompting"
          onChange={(event) => setDraft(event.target.value)}
        />
      </Field>
      <Button type="submit" variant="primary" disabled={!ready} className="justify-self-start">
        {save.isPending ? 'Saving…' : 'Save note'}
      </Button>
      {(save.error ?? note.error) && (
        <Notice tone="danger">{(save.error ?? note.error)?.message}</Notice>
      )}
    </form>
  );
}
