import { MediaThumb, thumbnail, content } from './media-files.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AssetDetails } from '../shared/contracts/library.js';
import { useSaveFrame } from './library-api.js';
import { bytes, workflowNames } from './format.js';

import { toast, cx, icons } from './ui.js';
import { AssetNote } from './organize.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { dimensionLabel } from '../shared/resolution.js';
import { RequestSettings } from './jobs.js';

// The parts of the media viewer: its buttons, gestures, zoom, file information and frame picker.

export type PreviewMedia = Partial<Omit<AssetDetails, 'kind' | 'name'>> & {
  /** A saved file: favorites, collections, Edit image and Pick Frame need it. */
  id?: string;
  name: string;
  url: string;
  file?: File;
  kind: AssetDetails['kind'];
};
/** Position in a set of files. `more`: stepping past the end loads another page. */
export type PreviewNav = {
  index: number;
  total: number;
  noun: 'file' | 'output' | 'input';
  go: (index: number) => void;
  slots?: {
    key: string;
    ratio?: number;
    id?: string;
    kind?: string;
    status?: string;
    percent?: number;
  }[];
  more?: boolean;
  loading?: boolean;
};
export const step = (nav: PreviewNav, by: -1 | 1) => {
  const next = nav.index + by;
  if (next >= 0 && (next < nav.total || (next === nav.total && nav.more && !nav.loading)))
    nav.go(next);
};
const last = (nav: PreviewNav) => nav.index >= nav.total - 1 && (!nav.more || !!nav.loading);

const tool =
  'grid size-9 shrink-0 place-items-center rounded-md pointer-coarse:size-11 text-white/75 transition-colors hover:bg-white/10 hover:text-white disabled:pointer-events-none disabled:opacity-40 aria-expanded:bg-white/15 aria-expanded:text-white';
type ToolProps = React.ComponentProps<'button'> & { label: string };
export const Tool = ({ label, className, ...props }: ToolProps) => (
  <button
    type="button"
    aria-label={label}
    title={label}
    {...props}
    className={cx(tool, className)}
  />
);
export const Pill = (props: React.ComponentProps<'button'>) => (
  <button
    type="button"
    {...props}
    className="h-9 shrink-0 rounded-md bg-white/10 px-3 text-sm font-medium text-white transition-colors hover:bg-white/15 disabled:opacity-40 pointer-coarse:min-h-11"
  />
);

function Info({ media, video }: { media: PreviewMedia; video: HTMLVideoElement | null }) {
  const width = media.width ?? video?.videoWidth;
  const height = media.height ?? video?.videoHeight;
  const duration = media.duration ?? video?.duration;
  const rows = [
    media.mime_type ?? media.kind,
    width && height && `${width} × ${height}`,
    duration && `${duration.toFixed(1)} seconds`,
    media.size && bytes(media.size),
    media.executor && `Generated on ${media.executor === 'local' ? 'This PC' : 'Cloud'}`,
    media.execution_profile,
    media.created_at && new Date(media.created_at).toLocaleString(),
    media.has_audio === undefined ? '' : media.has_audio ? 'Includes audio' : 'No audio track',
  ];
  return (
    <section>
      <h3>File</h3>
      <ul className="mt-1.5 grid gap-0.5 text-muted">
        {rows
          .filter((row) => !!row)
          .map((row) => (
            <li key={row}>{row}</li>
          ))}
      </ul>
    </section>
  );
}

const moveTo = (video: HTMLVideoElement, seconds: number) => {
  video.currentTime = seconds;
};
/** Step frame by frame through the paused video and save the frame on screen as an image. */
export function FramePicker(props: {
  video: HTMLVideoElement;
  id: string;
  fps: number;
  onView: (frame: PreviewMedia) => void;
}) {
  const { video, fps } = props;
  const [time, setTime] = useState(video.currentTime);
  const [seeking, setSeeking] = useState(false);
  const save = useSaveFrame(props.id);
  const shown = useRef(video.currentTime);
  const end = Math.max(0, video.duration - 1 / fps);
  useEffect(() => {
    let frame = 0;
    const track = (_: number, metadata: VideoFrameCallbackMetadata) => {
      shown.current = metadata.mediaTime;
      frame = video.requestVideoFrameCallback(track);
    };
    if ('requestVideoFrameCallback' in video) frame = video.requestVideoFrameCallback(track);
    const busy = (event: Event) => setSeeking(event.type === 'seeking');
    video.addEventListener('seeking', busy);
    video.addEventListener('seeked', busy);
    return () => {
      if (frame) video.cancelVideoFrameCallback(frame);
      video.removeEventListener('seeking', busy);
      video.removeEventListener('seeked', busy);
    };
  }, [video]);
  const seek = (seconds: number) => {
    video.pause();
    moveTo(video, Math.max(0, Math.min(seconds, end)));
    setTime(video.currentTime);
    save.reset();
  };
  const saveFrame = async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    // The frame on screen can trail the requested time; save the one being looked at.
    const now = video.currentTime;
    save.mutate(Math.abs(now - shown.current) < 1.5 / fps ? shown.current : now);
  };
  const frame = save.data && { id: save.data.id, name: 'Picked frame', url: save.data.url };
  return (
    <section
      aria-label="Pick a frame"
      className="flex flex-wrap items-center gap-2 border-t border-line p-3"
    >
      <Tool
        label="Previous frame"
        disabled={save.isPending || time <= 0}
        onClick={() => seek(time - 1 / fps)}
      >
        {icons.previous}
      </Tool>
      <input
        type="range"
        aria-label="Frame position"
        {...{ min: 0, max: end, step: 1 / fps, value: time }}
        disabled={save.isPending}
        onChange={(event) => seek(Number(event.target.value))}
        className="min-w-40 flex-1 accent-accent-ink"
      />
      <Tool
        label="Next frame"
        disabled={save.isPending || time >= end}
        onClick={() => seek(time + 1 / fps)}
      >
        {icons.next}
      </Tool>
      <time className="w-14 text-sm tabular-nums text-white/70">{time.toFixed(2)}s</time>
      <Pill disabled={save.isPending || seeking} onClick={() => void saveFrame()}>
        {save.isPending ? 'Saving…' : 'Save frame'}
      </Pill>
      {frame && (
        <span role="status" className="text-sm text-white/70">
          Saved to Library
        </span>
      )}
      {frame && <Pill onClick={() => props.onView({ ...frame, kind: 'image' })}>View frame</Pill>}
      {save.error && (
        <p role="alert" className="basis-full text-sm text-danger">
          {save.error.message}
        </p>
      )}
    </section>
  );
}

/** Left and right of the media on wide screens; swipes and arrow keys everywhere. */
export function Arrows({ nav }: { nav: PreviewNav }) {
  const percent = nav.slots?.[nav.index + 1]?.percent;
  const round =
    'absolute top-1/2 size-11! -translate-y-1/2 rounded-full! border border-line bg-surface/85';
  if (nav.total < 2 && !nav.more) return null;
  return ([-1, 1] as const).map((by) => (
    <Tool
      key={by}
      label={`${by < 0 ? 'Previous' : 'Next'} ${nav.noun}`}
      disabled={by < 0 ? !nav.index : last(nav)}
      onClick={() => step(nav, by)}
      className={cx(round, by < 0 ? 'left-2' : 'right-2 sm:right-5')}
    >
      {by < 0 ? icons.previous : icons.next}
      {by === 1 && percent !== undefined && (
        <>
          <svg
            aria-hidden="true"
            className="absolute inset-0 size-full -rotate-90"
            viewBox="0 0 44 44"
          >
            <circle
              cx="22"
              cy="22"
              r="20"
              pathLength="100"
              fill="none"
              className="stroke-accent-ink"
              strokeWidth="2"
              strokeDasharray={`${percent} 100`}
            />
          </svg>
          <small className="absolute top-full whitespace-nowrap">Next {percent}%</small>
        </>
      )}
    </Tool>
  ));
}

/** ArrowLeft and ArrowRight, only in the topmost dialog and never from a field or player. */
export function useArrowKeys(dialog: React.RefObject<HTMLElement | null>, nav?: PreviewNav) {
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
      if (!nav || modified || event.defaultPrevented || !/^Arrow(Left|Right)$/.test(event.key))
        return;
      if (target?.closest('input,textarea,select,video,audio,[contenteditable="true"]')) return;
      const dialogs = document.querySelectorAll('[role="dialog"],[role="alertdialog"]');
      if ([...dialogs].at(-1) !== dialog.current) return;
      event.preventDefault();
      step(nav, event.key === 'ArrowLeft' ? -1 : 1);
    };
    addEventListener('keydown', keydown);
    return () => removeEventListener('keydown', keydown);
  }, [dialog, nav]);
}

/** The file's name and its position in the set. */
export function Heading({ name, badge, nav }: { name?: string; badge?: string; nav?: PreviewNav }) {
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

export function Filmstrip({ nav }: { nav: PreviewNav }) {
  const reveal = useCallback((slot: HTMLButtonElement | null) => {
    if (slot?.parentElement?.contains(document.activeElement)) slot.focus({ preventScroll: true });
    slot?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);
  if (!nav.slots || nav.slots.length < 2) return null;
  return (
    <nav
      aria-label="Batch outputs"
      className="col-span-full row-start-3 flex justify-center-safe gap-2 overflow-x-auto border-t border-line bg-panel p-3"
    >
      {nav.slots.map((slot, i) => (
        <button
          type="button"
          key={slot.key}
          ref={i === nav.index ? reveal : undefined}
          tabIndex={i === nav.index ? 0 : -1}
          aria-label={`View output ${i + 1}`}
          aria-current={i === nav.index}
          className="group grid h-11 shrink-0 place-items-center sm:h-[52px]"
          onClick={() => nav.go(i)}
        >
          <span
            style={{ aspectRatio: slot.ratio ?? 1 }}
            className="flex h-full items-center justify-center overflow-hidden rounded-md border-2 border-transparent bg-surface text-xs group-aria-current:border-accent-ink"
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
          </span>
        </button>
      ))}
    </nav>
  );
}

/** Input editors and the note, beside the media on wide screens and below it on phones. */
export function ViewerDetails(props: {
  localNote?: React.ReactNode;
  controls?: React.ReactNode;
  media?: PreviewMedia;
  job?: JobRecord;
  video: HTMLVideoElement | null;
  onDismiss: () => void;
}) {
  const startY = useRef<number>(undefined);
  const [expanded, setExpanded] = useState(false);
  const prompt = props.media?.prompt ?? props.job?.request.prompt;
  const job = props.job;
  return (
    <aside
      aria-label="File details"
      className="grid shrink-0 content-start gap-5 overflow-y-auto border-line bg-surface p-4 text-fg max-sm:max-h-[60%] max-sm:border-t max-sm:rounded-t-xl sm:w-[min(360px,40vw)] sm:border-l [&_h3]:mb-2 [&_h3]:text-xs [&_h3]:uppercase [&_h3]:tracking-wide [&_h3]:text-muted"
    >
      <header
        className="sticky -top-4 z-10 -mx-4 -mt-4 touch-none bg-surface px-4 pb-2 sm:hidden"
        onPointerDown={(event) => {
          startY.current = event.clientY;
          if (event.target instanceof Element) event.target.setPointerCapture(event.pointerId);
        }}
        onPointerCancel={() => {
          startY.current = undefined;
        }}
        onPointerUp={(event) => {
          if (startY.current !== undefined && event.clientY - startY.current > 50) {
            startY.current = undefined;
            props.onDismiss();
          }
        }}
      >
        <button
          type="button"
          aria-label="Dismiss details"
          className="grid h-8 w-full place-items-center"
          onClick={(event) => {
            if (!event.detail || startY.current !== undefined) props.onDismiss();
          }}
        >
          <span className="h-1 w-10 rounded-full bg-line-strong" />
        </button>
        <h2 className="font-semibold">Details</h2>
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
      {props.media?.id && <AssetNote id={props.media.id} onSaved={props.onDismiss} />}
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
      {props.media && <Info media={props.media} video={props.video} />}
      {props.controls}
    </aside>
  );
}

export function Download({ media, className }: { media?: PreviewMedia; className: string }) {
  if (!media)
    return (
      <Tool label="Download file" className={className} disabled>
        {icons.download}
      </Tool>
    );
  return (
    <a
      href={media.url}
      download={media.name}
      aria-label="Download file"
      className={cx(tool, className)}
    >
      {icons.download}
    </a>
  );
}
