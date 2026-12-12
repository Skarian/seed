import React, { useCallback, useRef, useState } from 'react';
import * as Primitive from '@radix-ui/react-dialog';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobState, jobStateLabels } from '../shared/jobs.js';
import { useQuery } from '@tanstack/react-query';
import { readJob } from './api.js';
import { remembered, useChats } from './chat-api.js';
import { branchJobs } from './jobs.js';
import { workflowNames } from './format.js';
import { navigate, useRoute } from './router.js';
import { Stage, useSwipe } from './media-stage.js';
import { Menu, type MenuEntry } from './overlays.js';
import { useAsset } from './library-api.js';
import { content } from './media-files.js';
import { DeleteAsset, AssetCollections } from './collections.js';
import { useHistoryEntry, useFavoriteAction } from './organize.js';
import { useMode, useStore } from './store.js';
import { Button, useMediaQuery, CloseIcon, icons } from './ui.js';
import {
  Arrows,
  Filmstrip,
  Heading,
  FramePicker,
  ViewerDetails,
  Tool,
  step,
  Download,
  useArrowKeys,
  type PreviewMedia,
  type PreviewNav,
} from './viewer.js';

type PreviewProps = {
  /** The dialog's accessible name, such as "Saved image". */
  label?: string;
  assetId?: string;
  /** Leave it out while the file loads; `error` then says why it did not. */
  media?: PreviewMedia;
  error?: string;
  nav?: PreviewNav;
  onClose: () => void;
  onDelete?: () => void;
  /** Editors for an input, such as its role and range. */
  controls?: React.ReactNode;
  localNote?: React.ReactNode;
  badge?: string;
  job?: JobRecord;
  chatName?: string;
};
type Panels = {
  url?: string;
  note?: boolean;
  picking?: boolean;
  organizing?: boolean;
  deleting?: boolean;
  zoomed?: boolean;
};

type ToolbarProps = {
  media: PreviewMedia;
  panels: Panels;
  change: (patch: Panels) => void;
  close: (then?: () => void) => void;
  video: HTMLVideoElement | null;
  job?: JobRecord;
  onDelete?: () => void;
};
function Toolbar({ media, panels, change, video, onDelete }: ToolbarProps) {
  const { id = '' } = media;
  const favorite = useFavoriteAction(id, media.favorite);
  const items: MenuEntry[] = [];
  if (id)
    items.push(favorite, {
      label: 'Add to collection',
      onSelect: () => change({ organizing: true }),
    });
  if (id && media.kind === 'video')
    items.push({
      label: 'Pick frame',
      disabled: !video?.duration,
      onSelect: () => change({ picking: !panels.picking }),
    });
  if (id || onDelete)
    items.push({
      label: 'Delete file',
      danger: true,
      onSelect: onDelete ?? (() => change({ deleting: true })),
    });
  return (
    <div className="flex shrink-0 items-center gap-0.5 sm:gap-2">
      <Download media={media} className="max-sm:hidden" />
      {!!items.length && (
        <Menu dark align="end" trigger={<Tool label="More actions">&#8943;</Tool>} items={items} />
      )}
      <Tool
        label="Details"
        aria-expanded={!!panels.note}
        onClick={() => change({ note: !panels.note })}
      >
        {icons.info}
      </Tool>
    </div>
  );
}

function FileActions({ media, job, close }: Pick<ToolbarProps, 'media' | 'job' | 'close'>) {
  const { id = '' } = media;
  const route = useRoute();
  const mode = useMode();
  const attach = () =>
    close(() => {
      const chatId =
        route.page === 'chat' ? route.chatId : remembered.get(`selected.${mode}`) || undefined;
      useStore.setState({
        activityOpen: false,
        attachment: { source: !id && media.file ? media.file : { id, name: media.name }, chatId },
      });
      if (route.page !== 'chat')
        navigate(chatId ? `/chat?chat=${encodeURIComponent(chatId)}` : '/chat');
    });
  return (
    <footer
      aria-label="File actions"
      className="col-span-full row-start-5 flex items-center justify-end gap-2 border-t border-line bg-panel px-3 py-2 sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:border-t-0 sm:border-b"
    >
      <Download media={media} className="mr-auto sm:hidden" />
      {(id || media.file) && <Button onClick={attach}>Attach</Button>}
      {job ? (
        <Menu
          dark
          align="end"
          trigger={<Button variant="primary">Edit &#9662;</Button>}
          items={(['chat', 'generate'] as const).flatMap((to) =>
            [false, true].map((fresh) => ({
              label: `Edit in ${to === 'chat' ? 'Chat' : 'Generate'} · ${fresh ? 'new' : 'same'} seed`,
              onSelect: () => close(() => branchJobs([job], fresh, to)),
            })),
          )}
        />
      ) : (
        id &&
        media.kind === 'image' && (
          <Button
            variant="primary"
            onClick={() => close(() => useStore.getState().editImage({ id, name: media.name }))}
          >
            Edit
          </Button>
        )
      )}
    </footer>
  );
}

/** The frame picker and the dialogs opened from the toolbar. */
function Extras({
  media,
  panels,
  change,
  video,
  close,
}: ReturnType<typeof useViewer> & { close: () => void }) {
  const [frame, setFrame] = useState<PreviewMedia>();
  const id = media?.id;
  return (
    <>
      {panels.picking && video && id && (
        <FramePicker
          key={media.url}
          video={video}
          id={id}
          fps={media.fps ?? 24}
          onView={setFrame}
        />
      )}
      {frame && (
        <MediaPreview label="Picked frame" media={frame} onClose={() => setFrame(undefined)} />
      )}
      {panels.deleting && media && id && (
        <DeleteAsset
          onDeleted={close}
          asset={{ id, kind: media.kind }}
          onClose={() => change({ deleting: false })}
        />
      )}
      {panels.organizing && id && (
        <AssetCollections id={id} onClose={() => change({ organizing: false })} />
      )}
    </>
  );
}

/** What the viewer shows for the current file. Panels and zoom belong to one file, so moving
 *  to another closes them. Saved files are completed with their full details. */
function useViewer({ media: given, assetId, job: source, controls }: PreviewProps) {
  const asset = useAsset(assetId ?? given?.id);
  const details = asset.data;
  const media = given
    ? { ...details, ...given, favorite: given.favorite ?? details?.favorite }
    : assetId && details
      ? { ...details, url: content(assetId) }
      : undefined;
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const bindVideo = useCallback((element: HTMLVideoElement | null) => {
    if (!element) return undefined;
    const ready = () => setVideo(element);
    if (element.readyState >= element.HAVE_METADATA) ready();
    element.addEventListener('loadedmetadata', ready);
    return () => {
      element.removeEventListener('loadedmetadata', ready);
      setVideo(null);
    };
  }, []);
  const [saved, setPanels] = useState<Panels>({});
  const url = media?.url;
  const panels = { note: !!controls, ...(saved.url === url ? saved : {}) };
  const change = (patch: Panels) => setPanels({ ...panels, ...patch, url });
  const origin = useQuery({
    queryKey: ['viewer-job', media?.job_id],
    enabled: !!media?.job_id && !source,
    queryFn: ({ signal }) => readJob(media?.job_id ?? '', signal),
  });
  const job = source ?? origin.data;
  const chats = useChats(useMode());
  const chatName = chats.data?.find((chat) => chat.id === job?.source?.chat_id)?.title;
  return { asset, chatName, job, media, panels, change, video, bindVideo };
}

function useViewerHistory(onClose: () => void, details: boolean, onDismiss: () => void) {
  const narrow = useMediaQuery('(width < 640px)');
  const sheet = narrow && details;
  const leave = useHistoryEntry(onClose);
  const dismiss = useHistoryEntry(onDismiss, sheet);
  const close = (after?: () => void) => (sheet ? dismiss(() => leave(after)) : leave(after));
  return { sheet, dismiss, close };
}

/** The full-screen viewer used everywhere. It owns a history entry, so Back closes it. */
export function MediaPreview(props: PreviewProps) {
  const viewer = useViewer(props);
  const { job, media, panels, change, video } = viewer;
  const { close, dismiss, sheet } = useViewerHistory(props.onClose, panels.note, () =>
    change({ note: false }),
  );
  const dialog = useRef<HTMLDivElement>(null);
  // Opened without a Radix trigger, so focus goes back to the opener by hand.
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const nav = panels.picking || panels.organizing ? undefined : props.nav;
  useArrowKeys(dialog, nav);
  const swipe = useSwipe(nav && !panels.zoomed ? (by) => step(nav, by) : undefined);
  return (
    <Primitive.Root open onOpenChange={(open) => !open && close()}>
      <Primitive.Portal>
        <Primitive.Overlay className="fixed inset-0 z-50 animate-fade bg-black" />
        <Primitive.Content
          style={{ colorScheme: 'dark' }}
          ref={dialog}
          aria-describedby={undefined}
          onInteractOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener?.isConnected) opener.focus();
          }}
          className="media-preview fixed inset-0 z-50 grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto_auto_auto] sm:grid-cols-[minmax(0,1fr)_auto] animate-fade bg-canvas text-fg outline-none"
        >
          <Primitive.Title className="sr-only">
            {props.label ?? (media?.kind === 'image' ? 'Saved image' : 'Saved media')}
          </Primitive.Title>
          <header className="flex items-center gap-1 border-b border-line bg-panel px-2 py-2 sm:px-3">
            <Tool label="Close preview" onClick={() => close()}>
              <CloseIcon />
            </Tool>
            <div className="min-w-0 flex-1">
              <Heading
                name={job ? workflowNames[job.request.workflow] : media?.name}
                badge={props.badge}
                nav={props.nav}
                chatName={props.chatName ?? viewer.chatName}
              />
            </div>
            {media && (
              <Toolbar
                {...{ media, panels, change, close, video, job }}
                onDelete={props.onDelete}
              />
            )}
          </header>
          <div className="col-span-full row-start-2 flex min-h-0 max-sm:flex-col">
            <div
              {...swipe}
              onClick={(event) => event.target === event.currentTarget && close()}
              className="relative grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] grid-cols-[minmax(0,1fr)] place-items-center overflow-hidden p-2 sm:px-[72px] sm:py-6"
            >
              <Stage
                media={media}
                error={props.error}
                asset={props.assetId ? viewer.asset : undefined}
                noun={props.nav?.noun}
                onZoom={(zoomed) => change({ zoomed })}
                video={viewer.bindVideo}
                onPlay={() => change({ picking: false })}
              />
              {sheet && (
                <button
                  type="button"
                  className="absolute inset-0"
                  aria-label="Dismiss details and view media"
                  onClick={() => dismiss()}
                />
              )}
              {nav && <Arrows nav={nav} />}
            </div>
            {panels.note && (
              <ViewerDetails
                key={media?.url}
                localNote={props.localNote}
                controls={props.controls}
                {...{ media, job, video }}
                onDismiss={() => dismiss()}
              />
            )}
          </div>
          {nav && <Filmstrip nav={nav} />}
          <div className="col-span-full row-start-4">
            <Extras {...viewer} close={() => close()} />
          </div>
          {media && <FileActions {...{ media, job, close }} />}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

/** The saved outputs of one submission in order, with Previous and Next output. */
export function OutputPreview(props: {
  onClose: () => void;
  jobs: JobRecord[];
  initial?: string;
  chatName?: string;
}) {
  const slots = [...props.jobs]
    .filter((job) => job.outputs.length || job.state !== 'completed')
    .sort((a, b) => a.submission_index - b.submission_index)
    .flatMap((job) =>
      (job.outputs.length ? job.outputs : [undefined]).map((id) => ({
        key: id ?? job.id,
        id,
        job,
        kind: job.request.workflow.endsWith('video') ? 'video' : 'image',
        status: jobStateLabels[jobState(job)],
        percent: id ? undefined : job.progress?.percent,
      })),
    );
  const [selected, setSelected] = useState(() =>
    Math.max(
      0,
      slots.findIndex((slot) => slot.id === props.initial),
    ),
  );
  const index = Math.min(selected, Math.max(0, slots.length - 1));
  const slot = slots[index];
  const id = slot?.id;
  return (
    <MediaPreview
      assetId={id}
      error={
        !slot
          ? 'This output is no longer available.'
          : !id
            ? `Output ${index + 1} · ${slot.status}${slot.percent === undefined ? '' : ' · ' + slot.percent + '%'}`
            : undefined
      }
      nav={{
        noun: 'output',
        index,
        slots,
        total: slots.length,
        go: setSelected,
      }}
      onClose={props.onClose}
      job={slot?.job}
      chatName={props.chatName}
    />
  );
}
