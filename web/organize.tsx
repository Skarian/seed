import React, { useEffect, useRef, useState } from 'react';
import {
  useNote,
  useOrganizing,
  usePendingFavorite,
  useSaveNote,
  useSetFavorite,
} from './library-api.js';
import { Button, Field, Notice, TextArea, cx, icons, toast } from './ui.js';

// A saved file's star and note, and history entries for overlays.

const historyKey = 'seedMediaPreviews';
const stack = (): string[] => {
  const state: unknown = history.state;
  const value = state && typeof state === 'object' && historyKey in state ? state[historyKey] : [];
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
};
let entries = 0;
/** One history entry per open overlay, so Back closes the topmost one and stays on the page.
 *  Returns the close function: it steps back, then runs `after` once the entry is gone. */
export function useHistoryEntry(onClose: () => void, enabled = true) {
  const callback = useRef(onClose);
  useEffect(() => {
    callback.current = onClose;
  });
  const [id] = useState(() => `${Date.now()}-${++entries}`);
  const entry = useRef({ registered: false, mounted: false });
  const after = useRef<() => void>(undefined);
  useEffect(() => {
    if (!enabled) return undefined;
    const current = entry.current;
    current.mounted = true;
    if (!current.registered) {
      const state: unknown = history.state;
      const kept = state && typeof state === 'object' ? state : {};
      history.pushState({ ...kept, [historyKey]: [...stack(), id] }, '');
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
        if (current.mounted) return;
        current.registered = false;
        if (stack().at(-1) === id) history.back();
      });
    };
  }, [id, enabled]);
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

export function useFavoriteAction(id: string, saved?: boolean) {
  const favorite = usePendingFavorite(id) ?? saved;
  const set = useSetFavorite(id);
  return {
    favorite,
    label: favorite ? 'Remove from favorites' : 'Add to favorites',
    disabled: useOrganizing(id) || favorite === undefined,
    onSelect: () => set.mutate(!favorite, { onError: (error) => toast.error(error.message) }),
  };
}

/** The star. `saved` is the last read value; a pending change shows at once everywhere.
 *  `name` goes into the accessible name where many stars share a page. */
export function FavoriteButton(props: {
  id: string;
  saved?: boolean;
  className: string;
  name?: string;
}) {
  const { favorite, label, disabled, onSelect } = useFavoriteAction(props.id, props.saved);
  const named =
    props.name &&
    (favorite ? `Remove ${props.name} from favorites` : `Add ${props.name} to favorites`);
  return (
    <button
      type="button"
      aria-label={named || label}
      title={label}
      aria-pressed={!!favorite}
      disabled={disabled}
      className={cx(props.className, favorite && 'text-[#e9b949]!')}
      onClick={onSelect}
    >
      {favorite ? icons.starred : icons.star}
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
