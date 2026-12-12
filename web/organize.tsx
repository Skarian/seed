import type { JobRecord } from '../shared/contracts/jobs.js';
import { dimensionLabel } from '../shared/resolution.js';
import { RequestSettings } from './jobs.js';
import { workflowNames } from './format.js';
import { Info, Pill, type PreviewMedia, type Size } from './viewer.js';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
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

const phone = () => matchMedia('(width < 640px)');
const onWidth = (change: () => void) => {
  const query = phone();
  query.addEventListener('change', change);
  return () => query.removeEventListener('change', change);
};
export function useViewerHistory(onClose: () => void, details: boolean, onDismiss: () => void) {
  const narrow = useSyncExternalStore(onWidth, () => phone().matches);
  const sheet = narrow && details;
  const leave = useHistoryEntry(onClose);
  const dismiss = useHistoryEntry(onDismiss, sheet);
  return {
    sheet,
    dismiss,
    close: (after?: () => void) => (sheet ? dismiss(() => leave(after)) : leave(after)),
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
      {favorite ? icons.starred : icons.star}
    </button>
  );
}

/** The note Seed reads when this file is used as an input. Saves against its revision. */
function AssetNote({ id, onSaved }: { id: string; onSaved: () => void }) {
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

/** Input editors and the note, beside the media on wide screens and below it on phones. */
export function ViewerDetails(props: {
  localNote?: React.ReactNode;
  controls?: React.ReactNode;
  noteId?: string;
  media?: PreviewMedia;
  job?: JobRecord;
  size?: Size;
  onDismiss: () => void;
}) {
  const startY = useRef<number>(undefined);
  const [expanded, setExpanded] = useState(false);
  const prompt = props.media?.prompt ?? props.job?.request.prompt;
  const job = props.job;
  return (
    <aside
      aria-label="File details"
      className="grid shrink-0 content-start gap-5 overflow-y-auto border-line bg-surface p-4 text-white max-sm:max-h-[60%] max-sm:border-t max-sm:rounded-t-xl sm:w-[min(360px,40vw)] sm:border-l [&_h3]:mb-2 [&_h3]:text-xs [&_h3]:uppercase [&_h3]:tracking-wide [&_h3]:text-white/60"
    >
      <header
        className="sticky -top-4 z-10 -mx-4 -mt-4 grid touch-none grid-cols-[1fr_auto] items-center bg-surface px-4 pt-2 sm:hidden"
        onPointerDown={(event) => {
          startY.current = event.clientY;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerCancel={() => {
          startY.current = undefined;
        }}
        onPointerUp={(event) => {
          if (startY.current !== undefined && event.clientY - startY.current > 50)
            props.onDismiss();
          startY.current = undefined;
        }}
      >
        <span
          aria-hidden="true"
          className="col-span-full mx-auto h-1 w-10 rounded-full bg-line-strong"
        />
        <h2 className="font-semibold">Details</h2>
        <Button
          onPointerDown={(event) => event.stopPropagation()}
          onClick={props.onDismiss}
          variant="ghost"
        >
          Close details
        </Button>
      </header>
      {prompt && (
        <section>
          <div className="flex items-center justify-between">
            <h3>Prompt</h3>
            <Pill
              onClick={() =>
                void navigator.clipboard
                  .writeText(prompt)
                  .catch(() => toast.error('Could not copy prompt'))
              }
            >
              Copy
            </Pill>
          </div>
          <div className="rounded-lg border border-line bg-sunken px-3 py-2">
            <p className={expanded ? 'whitespace-pre-wrap' : 'line-clamp-10 whitespace-pre-wrap'}>
              {prompt}
            </p>
          </div>
          <button
            type="button"
            className="min-h-11 text-sm font-medium text-accent-ink"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? 'Show less' : `Show all · ${prompt.trim().split(/\s+/).length} words`}
          </button>
        </section>
      )}
      {props.localNote}
      {props.noteId && <AssetNote id={props.noteId} onSaved={props.onDismiss} />}
      {job && (
        <section>
          <h3>Settings</h3>
          <p>{workflowNames[job.request.workflow]}</p>
          <RequestSettings
            request={job.request}
            seed={job.seed}
            size={job.output_dimensions ? dimensionLabel(job.output_dimensions) : 'Not recorded'}
          />
        </section>
      )}
      {props.media && <Info media={props.media} size={props.size} />}
      {props.controls}
    </aside>
  );
}
