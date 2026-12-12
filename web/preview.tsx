import React, { useRef, useState } from 'react';
import * as Primitive from '@radix-ui/react-dialog';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobState, jobStateLabels } from '../shared/jobs.js';
import { useQuery } from '@tanstack/react-query';
import { api } from './api.js';
import { remembered, useChats } from './chat-api.js';
import { branchJobs } from './jobs.js';
import { workflowNames } from './format.js';
import { navigate, useRoute } from './router.js';
import { Menu } from './overlays.js';
import { useSetFavorite, useAsset } from './library-api.js';
import { content } from './media-files.js';
import { DeleteAsset, AssetCollections } from './collections.js';
import { ViewerDetails, useViewerHistory } from './organize.js';
import { useMode, useStore } from './store.js';
import { Button, CloseIcon, icons, toast } from './ui.js';
import {
  Arrows,
  Filmstrip,
  Heading,
  FramePicker,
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
  size?: Size;
  job?: JobRecord;
  onDelete?: () => void;
};
function Toolbar({ media, panels, change, size, onDelete }: ToolbarProps) {
  const { id = '' } = media;
  const favorite = useSetFavorite(id);
  const items = [
    ...(id
      ? [
          {
            label: media.favorite ? 'Remove from favorites' : 'Add to favorites',
            onSelect: () =>
              favorite.mutate(!media.favorite, { onError: (e) => toast.error(e.message) }),
            disabled: media.favorite === undefined || favorite.isPending,
          },
          { label: 'Add to collection', onSelect: () => change({ organizing: true }) },
        ]
      : []),
    ...(id && media.kind === 'video'
      ? [
          {
            label: 'Pick frame',
            disabled: !size?.duration,
            onSelect: () => change({ picking: !panels.picking }),
          },
        ]
      : []),
    ...(id || onDelete
      ? [
          {
            label: 'Delete file',
            danger: true,
            onSelect: onDelete ?? (() => change({ deleting: true })),
          },
        ]
      : []),
  ];
  return (
    <div className="flex shrink-0 items-center gap-0.5 sm:gap-2">
      <a
        href={media.url}
        download={media.name}
        aria-label="Download file"
        className={tool + ' max-sm:hidden'}
      >
        {icons.download}
      </a>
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
      <a
        href={media.url}
        download={media.name}
        aria-label="Download file"
        className={tool + ' mr-auto sm:hidden'}
      >
        {icons.download}
      </a>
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

type Parts = {
  media?: PreviewMedia;
  panels: Panels;
  change: (patch: Panels) => void;
  video: HTMLVideoElement | null;
  size?: Size;
};
/** The frame picker and the dialogs opened from the toolbar. */
function Extras({ media, panels, change, video, size, close }: Parts & { close: () => void }) {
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
function useViewer(given: PreviewMedia | undefined, source?: JobRecord, initialDetails = false) {
  const details = useAsset(given?.id).data;
  const media = given && { ...details, ...given, favorite: given.favorite ?? details?.favorite };
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [measured, setMeasured] = useState<Size>();
  const [saved, setPanels] = useState<Panels>({});
  const url = media?.url;
  const panels = { note: initialDetails, ...(saved.url === url ? saved : {}) };
  const change = (patch: Panels) => setPanels({ ...panels, ...patch, url });
  const size = measured?.url === url ? measured : undefined;
  const origin = useQuery({
    queryKey: ['viewer-job', media?.job_id],
    enabled: !!media?.job_id && !source,
    queryFn: () =>
      api<JobRecord>(`/jobs/${encodeURIComponent(media?.job_id ?? '')}`, [
        'request',
        'submission_id',
      ]),
  });
  const job = source ?? origin.data;
  const chats = useChats(useMode());
  const chatName = chats.data?.find((chat) => chat.id === job?.source?.chat_id)?.title;
  return { chatName, job, media, panels, change, video, setVideo, size, setMeasured };
}

/** The full-screen viewer used everywhere. It owns a history entry, so Back closes it. */
export function MediaPreview(props: PreviewProps) {
  const viewer = useViewer(props.media, props.job, !!props.controls);
  const { job, media, panels, change, size } = viewer;
  const { close, dismiss, sheet } = useViewerHistory(props.onClose, panels.note, () =>
    change({ note: false }),
  );
  const dialog = useRef<HTMLDivElement>(null);
  // Opened without a Radix trigger, so focus goes back to the opener by hand.
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const nav = panels.picking || panels.organizing ? undefined : props.nav;
  const noteId = media?.id;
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
          <Primitive.Title className="sr-only">{props.label}</Primitive.Title>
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
              <Toolbar {...{ media, panels, change, close, size, job }} onDelete={props.onDelete} />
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
                onRetry={props.onRetry}
                onZoom={(zoomed) => change({ zoomed })}
                video={viewer.setVideo}
                onPlay={() => change({ picking: false })}
                onSize={viewer.setMeasured}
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
                {...{ media, job, size, noteId }}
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
  const asset = useAsset(id);
  const gone = !id || (asset.error && 'status' in asset.error && asset.error.status === 404);
  return (
    <MediaPreview
      label={asset.data?.kind === 'image' ? 'Saved image' : 'Saved media'}
      media={id && asset.data ? { ...asset.data, id, url: content(id) } : undefined}
      error={
        slot && !id
          ? `Output ${index + 1} · ${slot.status}${slot.percent === undefined ? '' : ' · ' + slot.percent + '%'}`
          : gone
            ? 'This output is no longer available.'
            : asset.error
              ? 'Could not load this output. Please try again.'
              : undefined
      }
      // A deleted output cannot come back, so only a failed read offers Retry.
      onRetry={gone ? undefined : () => void asset.refetch()}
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
