import React, { useRef, useState } from 'react';
import * as Primitive from '@radix-ui/react-dialog';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { useQuery } from '@tanstack/react-query';
import { api } from './api.js';
import { remembered, useChats } from './chat-api.js';
import { branchJobs } from './jobs.js';
import { workflowNames } from './format.js';
import { navigate, useRoute } from './router.js';
import { Menu } from './overlays.js';
import { useSetFavorite, useAsset } from './library-api.js';
import { content, MediaThumb, thumbnail } from './media-files.js';
import { DeleteAsset, AssetCollections } from './collections.js';
import { AssetNote, useHistoryEntry } from './organize.js';
import { useMode, useStore } from './store.js';
import { CloseIcon, icons, toast } from './ui.js';
import {
  Arrows,
  Heading,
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
function Toolbar({ media, panels, change, close, size, job, onDelete }: ToolbarProps) {
  const { id = '' } = media;
  const route = useRoute();
  const favorite = useSetFavorite(id);
  const attach = () =>
    close(() => {
      const mode = useStore.getState().alternate ? 'nsfw' : 'sfw';
      const chatId =
        route.page === 'chat' ? route.chatId : remembered.get(`selected.${mode}`) || undefined;
      useStore.setState({
        activityOpen: false,
        attachment: { source: !id && media.file ? media.file : { id, name: media.name }, chatId },
      });
      if (route.page !== 'chat')
        navigate(chatId ? `/chat?chat=${encodeURIComponent(chatId)}` : '/chat');
    });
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
    <div className="viewer-actions flex shrink-0 items-center gap-0.5 sm:gap-2">
      <a href={media.url} download={media.name} aria-label="Download file" className={tool}>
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
      {(id || media.file) && (
        <Pill className="viewer-attach" onClick={attach}>
          Attach
        </Pill>
      )}
      {job ? (
        <Menu
          dark
          align="end"
          trigger={<Pill className="viewer-edit bg-[#3f8a5c]!">Edit &#9662;</Pill>}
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
          <Pill
            className="viewer-edit bg-[#3f8a5c]!"
            onClick={() => close(() => useStore.getState().editImage({ id, name: media.name }))}
          >
            Edit
          </Pill>
        )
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

/** Input editors and the note, beside the media on wide screens and below it on phones. */
function Side(props: {
  localNote?: React.ReactNode;
  controls?: React.ReactNode;
  noteId?: string;
  media?: PreviewMedia;
  job?: JobRecord;
  size?: Size;
  onSaved: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const prompt = props.media?.prompt ?? props.job?.request.prompt;
  const job = props.job;
  return (
    <aside
      aria-label="File details"
      className="grid shrink-0 content-start gap-5 overflow-y-auto border-white/10 bg-[#171917] p-4 text-white max-sm:absolute max-sm:inset-x-0 max-sm:bottom-0 max-sm:max-h-[72%] max-sm:rounded-t-xl sm:w-[min(360px,40vw)] sm:border-l [&_h3]:mb-2 [&_h3]:text-xs [&_h3]:uppercase [&_h3]:tracking-wide [&_h3]:text-white/60"
    >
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
          <p
            className={`rounded-lg border border-white/10 bg-[#111311] px-3 py-2 whitespace-pre-wrap ${expanded ? '' : 'line-clamp-10'}`}
          >
            {prompt}
          </p>
          <button
            type="button"
            className="min-h-11 text-sm font-medium text-[#8fd0a6]"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? 'Show less' : `Show all · ${prompt.trim().split(/\s+/).length} words`}
          </button>
        </section>
      )}
      {props.localNote}
      {props.noteId && <AssetNote id={props.noteId} onSaved={props.onSaved} />}
      {job && (
        <section>
          <h3>Settings</h3>
          <p>{workflowNames[job.request.workflow]}</p>
          <p>Seed {job.seed}</p>
          <p>
            Size {job.request.output.size} · {job.request.output.aspect}
          </p>
          {job.request.steps && <p>Steps {job.request.steps}</p>}
          {job.request.loras?.map((lora) => (
            <p key={lora.id}>
              LoRA {lora.id} · {lora.scale}
            </p>
          ))}
        </section>
      )}
      {props.media && <Info media={props.media} size={props.size} />}
      {props.controls}
    </aside>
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
  const close = useHistoryEntry(props.onClose);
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
        <Primitive.Overlay className="fixed inset-0 z-50 animate-fade bg-[#0e0e0d]" />
        <Primitive.Content
          style={{ colorScheme: 'dark' }}
          ref={dialog}
          aria-describedby={undefined}
          onInteractOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener?.isConnected) opener.focus();
          }}
          className="media-preview fixed inset-0 z-50 flex animate-fade flex-col bg-[#0d0e0d] text-white has-[.viewer-actions]:max-sm:pb-16 outline-none"
        >
          <Primitive.Title className="sr-only">{props.label}</Primitive.Title>
          <header className="flex items-center gap-1 border-b border-white/10 bg-[#121412] px-2 py-2 sm:px-3">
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
          <div className="relative flex min-h-0 flex-1 max-sm:flex-col">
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
              {nav && <Arrows nav={nav} />}
            </div>
            {panels.note && (
              <Side
                key={media?.url}
                localNote={props.localNote}
                controls={props.controls}
                {...{ media, job, size, noteId }}
                onSaved={() => change({ note: false })}
              />
            )}
          </div>
          {nav?.slots && nav.slots.length > 1 && (
            <nav
              aria-label="Batch outputs"
              className="flex justify-center-safe gap-2 overflow-x-auto border-t border-white/10 bg-[#121412] p-3"
            >
              {nav.slots.map((slot, i) => (
                <button
                  type="button"
                  key={slot.key}
                  aria-label={`View output ${i + 1}`}
                  aria-current={i === nav.index}
                  className="grid h-11 w-[72px] sm:h-[52px] sm:w-[90px] shrink-0 place-items-center overflow-hidden rounded-lg border-2 border-transparent bg-white/5 text-xs aria-current:border-[#8fd0a6]"
                  onClick={() => nav.go(i)}
                >
                  {slot.id ? (
                    <MediaThumb
                      kind={slot.kind ?? 'image'}
                      image={thumbnail(slot.id)}
                      video={slot.kind === 'video' ? content(slot.id) : undefined}
                    />
                  ) : slot.percent === undefined ? (
                    slot.status
                  ) : (
                    `${slot.percent}%`
                  )}
                </button>
              ))}
            </nav>
          )}
          <Extras {...viewer} close={() => close()} />
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
