import React, { useEffect, useRef, useState } from 'react';
import type { AssetDetails } from '../../shared/contracts/library.js';
import { useSaveFrame } from './library-api.js';
import { bytes } from './format.js';
import { marks } from './organize.js';
import { Popover } from './overlays.js';
import { Spinner, cx } from './ui.js';

// The parts of the media viewer: its buttons, gestures, zoom, file information and frame picker.

export type PreviewMedia = Partial<Omit<AssetDetails, 'kind' | 'name'>> & {
  /** A saved file: favorites, collections, Edit image and Pick Frame need it. */
  id?: string;
  name: string;
  url: string;
  kind: AssetDetails['kind'];
};
/** Position in a set of files. `more`: stepping past the end loads another page. */
export type PreviewNav = {
  index: number;
  total: number;
  noun: 'file' | 'output' | 'input';
  go: (index: number) => void;
  more?: boolean;
  loading?: boolean;
};
export const step = (nav: PreviewNav, by: -1 | 1) => {
  const next = nav.index + by;
  if (next >= 0 && (next < nav.total || (next === nav.total && nav.more && !nav.loading)))
    nav.go(next);
};
const last = (nav: PreviewNav) => nav.index >= nav.total - 1 && (!nav.more || !!nav.loading);

export const tool =
  'grid size-9 shrink-0 place-items-center rounded-md text-white/75 transition-colors hover:bg-white/10 hover:text-white disabled:pointer-events-none disabled:opacity-40 aria-expanded:bg-white/15 aria-expanded:text-white';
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
export const Pill = ({ className, ...props }: React.ComponentProps<'button'>) => (
  <button
    type="button"
    {...props}
    className={cx(
      'h-9 shrink-0 rounded-md bg-white/10 px-3 text-sm font-medium text-white transition-colors hover:bg-white/15 disabled:opacity-40 aria-pressed:bg-white aria-pressed:text-black',
      className,
    )}
  />
);

/** A deliberate one-finger horizontal swipe. Screen edges stay free for the system Back
 *  gesture and the bottom of a video for its scrubber; the click ending a swipe is dropped. */
export function useSwipe(onSwipe?: (by: -1 | 1) => void) {
  const start = useRef<{ id: number; x: number; y: number }>(undefined);
  const swiped = useRef(false);
  const begin = (event: React.PointerEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const { clientX: x, clientY: y, pointerType, isPrimary } = event;
    if (!onSwipe || !target || pointerType !== 'touch' || !isPrimary) return;
    if (x < 24 || x > innerWidth - 24 || target.closest('button,a,input,select,audio')) return;
    const video = target.closest('video');
    if (!video || y < video.getBoundingClientRect().bottom - 64)
      start.current = { id: event.pointerId, x, y };
  };
  return {
    onPointerDown: (event: React.PointerEvent) => {
      swiped.current = false;
      start.current = undefined;
      begin(event);
    },
    onPointerMove: (event: React.PointerEvent) => {
      const from = start.current;
      const dy = Math.abs(event.clientY - (from?.y ?? 0));
      if (from && dy > 48 && dy > Math.abs(event.clientX - from.x)) start.current = undefined;
    },
    onPointerUp: (event: React.PointerEvent) => {
      const from = start.current;
      start.current = undefined;
      const dx = event.clientX - (from?.x ?? event.clientX);
      if (from?.id !== event.pointerId || Math.abs(dx) < 64) return;
      if (Math.abs(dx) <= 1.5 * Math.abs(event.clientY - from.y)) return;
      swiped.current = true;
      onSwipe?.(dx < 0 ? 1 : -1);
    },
    onPointerCancel: () => void (start.current = undefined),
    onClickCapture: (event: React.MouseEvent) => {
      if (!swiped.current) return;
      swiped.current = false;
      event.stopPropagation();
    },
  };
}

/** Double-click or double-tap zooms to 2.5× around that point, then scroll to pan. Pinch is
 *  the browser's own. */
function ZoomImage(props: { media: PreviewMedia; zoomed: boolean; onZoom: (on: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState({ x: 0.5, y: 0.5 });
  useEffect(() => {
    const element = box.current;
    if (!element || !props.zoomed) return;
    element.scrollLeft = focus.x * element.scrollWidth - element.clientWidth / 2;
    element.scrollTop = focus.y * element.scrollHeight - element.clientHeight / 2;
  }, [focus, props.zoomed]);
  return (
    <div
      ref={box}
      className={cx('size-full', props.zoomed ? 'overflow-auto' : 'grid place-items-center')}
    >
      <img
        src={props.media.url}
        alt={props.media.name}
        draggable={false}
        onDoubleClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setFocus({
            x: (event.clientX - rect.left) / rect.width,
            y: (event.clientY - rect.top) / rect.height,
          });
          props.onZoom(!props.zoomed);
        }}
        className={cx(
          'select-none',
          props.zoomed
            ? 'w-[250%] max-w-none cursor-zoom-out'
            : 'max-h-full max-w-full cursor-zoom-in object-contain',
        )}
      />
    </div>
  );
}

export type Size = { url: string; width: number; height: number; duration: number };
export function Info({ media, size }: { media: PreviewMedia; size?: Size }) {
  const width = media.width ?? size?.width;
  const height = media.height ?? size?.height;
  const duration = media.duration ?? size?.duration;
  const rows = [
    media.mime_type ?? media.kind,
    width && height && `${width} × ${height}`,
    duration && `${duration.toFixed(1)} seconds`,
    media.size && bytes(media.size),
    media.executor && `Generated on ${media.executor === 'local' ? 'This PC' : 'Cloud'}`,
    media.execution_profile,
    media.has_audio === undefined ? '' : media.has_audio ? 'Includes audio' : 'No audio track',
  ];
  return (
    <Popover
      label="File information"
      align="end"
      trigger={<Tool label="File information">{marks.info}</Tool>}
    >
      <p className="break-words font-medium">{media.name}</p>
      <ul className="mt-1.5 grid gap-0.5 text-muted">
        {rows
          .filter((row) => !!row)
          .map((row) => (
            <li key={row}>{row}</li>
          ))}
      </ul>
    </Popover>
  );
}

const moveTo = (video: HTMLVideoElement, seconds: number) => {
  video.currentTime = seconds;
};
/** Step frame by frame through the paused video and save the frame on screen as an image. */
export function FramePicker(props: {
  video: HTMLVideoElement;
  id: string;
  duration: number;
  fps: number;
  onView: (frame: PreviewMedia) => void;
}) {
  const { video, fps } = props;
  const [time, setTime] = useState(video.currentTime);
  const [seeking, setSeeking] = useState(false);
  const save = useSaveFrame(props.id);
  const shown = useRef(video.currentTime);
  const end = Math.max(0, props.duration - 1 / fps);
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
      className="flex flex-wrap items-center gap-2 border-t border-white/10 p-3"
    >
      <Tool
        label="Previous frame"
        disabled={save.isPending || time <= 0}
        onClick={() => seek(time - 1 / fps)}
      >
        {marks.previous}
      </Tool>
      <input
        type="range"
        aria-label="Frame position"
        {...{ min: 0, max: end, step: 1 / fps, value: time }}
        disabled={save.isPending}
        onChange={(event) => seek(Number(event.target.value))}
        className="min-w-40 flex-1 accent-[var(--accent-ink)]"
      />
      <Tool
        label="Next frame"
        disabled={save.isPending || time >= end}
        onClick={() => seek(time + 1 / fps)}
      >
        {marks.next}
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
        <p role="alert" className="basis-full text-sm text-[#f19a8c]">
          {save.error.message}
        </p>
      )}
    </section>
  );
}

/** Left and right of the media on wide screens; swipes and arrow keys everywhere. */
export function Arrows({ nav }: { nav: PreviewNav }) {
  const round = 'absolute top-1/2 size-11 -translate-y-1/2 rounded-full bg-black/40 max-sm:hidden';
  if (nav.total < 2 && !nav.more) return null;
  return (
    <>
      <Tool
        label={`Previous ${nav.noun}`}
        disabled={!nav.index}
        onClick={() => step(nav, -1)}
        className={cx(round, 'left-2')}
      >
        {marks.previous}
      </Tool>
      <Tool
        label={`Next ${nav.noun}`}
        disabled={last(nav)}
        onClick={() => step(nav, 1)}
        className={cx(round, 'right-2')}
      >
        {marks.next}
      </Tool>
    </>
  );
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

type StageProps = {
  media?: PreviewMedia;
  error?: string;
  onRetry?: () => void;
  zoomed: boolean;
  onZoom: (zoomed: boolean) => void;
  video: (element: HTMLVideoElement | null) => void;
  onPlay: () => void;
  onSize: (size: Size) => void;
};
/** The file itself, or why it is not here yet. */
export function Stage({ media, error, onRetry, ...props }: StageProps) {
  if (!media)
    return (
      <div className="grid justify-items-center gap-3 text-white/70">
        {error ? <p role="alert">{error}</p> : <Spinner label="Loading preview…" />}
        {error && onRetry && <Pill onClick={onRetry}>Retry</Pill>}
      </div>
    );
  if (media.kind === 'image')
    return <ZoomImage key={media.url} media={media} zoomed={props.zoomed} onZoom={props.onZoom} />;
  if (media.kind === 'audio')
    return (
      <div className="grid w-full max-w-md justify-items-center gap-6 text-white/60">
        <span className="scale-[2.5]">{marks.audio}</span>
        <audio key={media.url} src={media.url} controls preload="metadata" className="w-full" />
      </div>
    );
  return (
    <video
      key={media.url}
      ref={props.video}
      src={media.url}
      controls
      playsInline
      preload="metadata"
      className="max-h-full max-w-full"
      onPlay={props.onPlay}
      onLoadedMetadata={({ currentTarget: { videoWidth: width, videoHeight: height, duration } }) =>
        props.onSize({ url: media.url, width, height, duration })
      }
    />
  );
}
