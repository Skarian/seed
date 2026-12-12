import React, { useRef, useState } from 'react';
import * as Primitive from '@radix-ui/react-dialog';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { useAsset } from './library-api.js';
import { content } from './media-files.js';
import { AssetCollections } from './collections.js';
import { AssetNote, FavoriteButton, useHistoryEntry } from './organize.js';
import { useStore } from './store.js';
import { CloseIcon, icons } from './ui.js';
import {
  Arrows,
  FramePicker,
  Info,
  Pill,
  Stage,
  Tool,
  step,
  tool,
  useArrowKeys,
  useSwipe,
  type PreviewMedia,
  type PreviewNav,
  type Size,
} from './viewer.js';

export type { PreviewMedia };

type PreviewProps = {
  /** The dialog's accessible name, such as "Saved image". */
  label: string;
  /** Leave it out while the file loads; `error` then says why it did not. */
  media?: PreviewMedia;
  error?: string;
  onRetry?: () => void;
  nav?: PreviewNav;
  onClose: () => void;
  onDelete?: () => void;
  /** Editors for an input, such as its role and range. */
  controls?: React.ReactNode;
  /** The asset whose note can be edited here. Defaults to the saved file. */
  noteId?: string;
  badge?: string;
  /** Edit image here instead of in Generate. */
  onEdit?: (id: string) => void;
};
type Panels = {
  url?: string;
  note?: boolean;
  picking?: boolean;
  organizing?: boolean;
  zoomed?: boolean;
};

type ToolbarProps = {
  media: PreviewMedia;
  panels: Panels;
  change: (patch: Panels) => void;
  close: (then?: () => void) => void;
  size?: Size;
  noteId?: string;
  onEdit: PreviewProps['onEdit'];
  children: React.ReactNode;
};
/** Organize, pick a frame, edit, inspect, annotate and download the file on screen. */
function Toolbar({ media, panels, change, close, size, noteId, onEdit, children }: ToolbarProps) {
  const { id = '' } = media;
  const edit = () =>
    close(() => (onEdit ? onEdit(id) : useStore.getState().editImage({ id, name: media.name })));
  return (
    <div className="col-span-2 row-start-2 flex flex-wrap items-center gap-1 pb-1 sm:col-span-1 sm:row-start-1 sm:pb-0">
      {id && (
        <>
          <FavoriteButton id={id} saved={media.favorite} className={tool} />
          <Tool label="Add to collection" onClick={() => change({ organizing: true })}>
            {icons.collect}
          </Tool>
        </>
      )}
      {id && media.kind === 'video' && (
        <Pill
          aria-pressed={!!panels.picking}
          disabled={!size?.duration}
          onClick={() => change({ picking: !panels.picking })}
        >
          Pick Frame
        </Pill>
      )}
      {id && media.kind === 'image' && <Pill onClick={edit}>Edit image</Pill>}
      <span className="flex-1 sm:hidden" />
      <Info media={media} size={size} />
      {noteId && (
        <Tool
          label="Edit note"
          aria-expanded={!!panels.note}
          onClick={() => change({ note: !panels.note })}
        >
          {icons.note}
        </Tool>
      )}
      <a
        href={media.url}
        download={media.name}
        aria-label="Download file"
        title="Download"
        className={tool}
      >
        {icons.download}
      </a>
      {children}
    </div>
  );
}

/** The file's name and its position in the set. */
function Heading({ name, badge, nav }: { name?: string; badge?: string; nav?: PreviewNav }) {
  const more = nav?.more ? '+' : '';
  return (
    <div className="min-w-0 px-2">
      <p className="flex items-center gap-2 text-sm font-medium">
        {badge && <span className="rounded bg-white/15 px-1.5 text-xs">{badge}</span>}
        <span className="truncate">{name}</span>
      </p>
      {nav && (nav.total > 1 || nav.more) && (
        <p aria-live="polite" className="text-xs tabular-nums text-white/55">
          {nav.loading ? 'Loading more…' : `${nav.index + 1} of ${nav.total}${more}`}
        </p>
      )}
    </div>
  );
}

type Parts = {
  media?: PreviewMedia;
  panels: Panels;
  change: (patch: Panels) => void;
  video: HTMLVideoElement | null;
  size?: Size;
};
/** The frame picker and the dialogs opened from the toolbar. */
function Extras({ media, panels, change, video, size }: Parts) {
  const [frame, setFrame] = useState<PreviewMedia>();
  const id = media?.id;
  return (
    <>
      {panels.picking && video && id && size && (
        <FramePicker
          key={media.url}
          video={video}
          id={id}
          duration={size.duration}
          fps={media.fps ?? 24}
          onView={setFrame}
        />
      )}
      {frame && (
        <MediaPreview label="Picked frame" media={frame} onClose={() => setFrame(undefined)} />
      )}
      {panels.organizing && id && (
        <AssetCollections id={id} onClose={() => change({ organizing: false })} />
      )}
    </>
  );
}

/** Input editors and the note, beside the media on wide screens and below it on phones. */
function Side(props: {
  controls?: React.ReactNode;
  noteId?: string;
  note?: boolean;
  onSaved: () => void;
}) {
  const note = props.note && props.noteId;
  if (!note && !props.controls) return null;
  return (
    <aside
      aria-label="File details"
      className="grid max-h-[55%] content-start gap-5 overflow-y-auto bg-surface p-4 text-fg max-sm:rounded-t-lg sm:max-h-none sm:w-80 sm:border-l sm:border-line"
    >
      {props.controls}
      {note && <AssetNote key={note} id={note} onSaved={props.onSaved} />}
    </aside>
  );
}

/** What the viewer shows for the current file. Panels and zoom belong to one file, so moving
 *  to another closes them. Saved files are completed with their full details. */
function useViewer(given: PreviewMedia | undefined) {
  const details = useAsset(given?.id).data;
  const media = given && { ...details, ...given, favorite: given.favorite ?? details?.favorite };
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [measured, setMeasured] = useState<Size>();
  const [saved, setPanels] = useState<Panels>({});
  const url = media?.url;
  const panels = saved.url === url ? saved : {};
  const change = (patch: Panels) => setPanels({ ...panels, ...patch, url });
  const size = measured?.url === url ? measured : undefined;
  return { media, panels, change, video, setVideo, size, setMeasured };
}

/** The full-screen viewer used everywhere. It owns a history entry, so Back closes it. */
export function MediaPreview(props: PreviewProps) {
  const viewer = useViewer(props.media);
  const { media, panels, change, size } = viewer;
  const close = useHistoryEntry(props.onClose);
  const dialog = useRef<HTMLDivElement>(null);
  // Opened without a Radix trigger, so focus goes back to the opener by hand.
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const nav = panels.picking || panels.organizing ? undefined : props.nav;
  const noteId = props.noteId ?? media?.id;
  useArrowKeys(dialog, nav);
  const swipe = useSwipe(nav && !panels.zoomed ? (by) => step(nav, by) : undefined);
  return (
    <Primitive.Root open onOpenChange={(open) => !open && close()}>
      <Primitive.Portal>
        <Primitive.Overlay className="fixed inset-0 z-50 animate-fade bg-[#0e0e0d]" />
        <Primitive.Content
          ref={dialog}
          aria-describedby={undefined}
          onInteractOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener?.isConnected) opener.focus();
          }}
          className="fixed inset-0 z-50 flex animate-fade flex-col text-white outline-none"
        >
          <Primitive.Title className="sr-only">{props.label}</Primitive.Title>
          <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 px-2 pt-2 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:px-3">
            <Heading name={media?.name} badge={props.badge} nav={props.nav} />
            {media && (
              <Toolbar {...{ media, panels, change, close, size, noteId }} onEdit={props.onEdit}>
                {props.onDelete && (
                  <Tool label="Delete file" onClick={props.onDelete}>
                    {icons.trash}
                  </Tool>
                )}
              </Toolbar>
            )}
            <Tool
              label="Close preview"
              onClick={() => close()}
              className="col-start-2 row-start-1 sm:col-start-3"
            >
              <CloseIcon />
            </Tool>
          </header>
          <div className="relative flex min-h-0 flex-1 max-sm:flex-col">
            <div
              {...swipe}
              onClick={(event) => event.target === event.currentTarget && close()}
              className="relative grid min-h-0 min-w-0 flex-1 place-items-center p-2 sm:p-6"
            >
              <Stage
                media={media}
                error={props.error}
                onRetry={props.onRetry}
                onZoom={(zoomed) => change({ zoomed })}
                video={viewer.setVideo}
                onPlay={() => change({ picking: false })}
                onSize={viewer.setMeasured}
              />
              {nav && <Arrows nav={nav} />}
            </div>
            <Side
              controls={props.controls}
              noteId={noteId}
              note={panels.note}
              onSaved={() => change({ note: false })}
            />
          </div>
          <Extras {...viewer} />
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

/** The saved outputs of one submission in order, with Previous and Next output. */
export function OutputPreview(
  props: Pick<PreviewProps, 'onClose' | 'onEdit'> & { jobs: JobRecord[]; initial?: string },
) {
  const ids = [
    ...new Set(
      props.jobs
        .filter((job) => job.state === 'completed')
        .sort((a, b) => a.submission_index - b.submission_index)
        .flatMap((job) => job.outputs),
    ),
  ];
  const [selected, setSelected] = useState(props.initial);
  const id = selected && ids.includes(selected) ? selected : ids[0];
  const asset = useAsset(id);
  const gone = !id || (asset.error && 'status' in asset.error && asset.error.status === 404);
  return (
    <MediaPreview
      label={asset.data?.kind === 'image' ? 'Saved image' : 'Saved media'}
      media={id && asset.data ? { ...asset.data, id, url: content(id) } : undefined}
      error={
        gone
          ? 'This output is no longer available.'
          : asset.error
            ? 'Could not load this output. Please try again.'
            : undefined
      }
      // A deleted output cannot come back, so only a failed read offers Retry.
      onRetry={gone ? undefined : () => void asset.refetch()}
      nav={{
        noun: 'output',
        index: Math.max(0, ids.indexOf(id ?? '')),
        total: ids.length,
        go: (index) => setSelected(ids[index]),
      }}
      onClose={props.onClose}
      onEdit={props.onEdit}
    />
  );
}
