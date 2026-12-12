import { useState } from 'react';
import type { PreviewNav } from './viewer.js';
import { Upload } from 'tus-js-client';
import type { Mode } from '../shared/contracts/common.js';
import { errorText, readAsset } from './api.js';
import type { InputItem, InputSource } from './inputs.js';
import { icons } from './ui.js';

// Showing saved files, reading a chosen file the way the browser will show it, and uploading
// it with tus.

const images = ['jpeg', 'png', 'webp', 'gif', 'avif', 'heic', 'heif', 'tiff'].map(
  (type) => `image/${type}`,
);
export const content = (id: string) => `/api/v1/assets/${encodeURIComponent(id)}/content`;
/** A cached WebP of a saved image, 384 px for grids and tiles or 1280 px for larger views.
 *  The full file is for the viewer and downloads only. Videos and audio have none. */
export const thumbnail = (id: string, size: 384 | 1280 = 384) =>
  `/api/v1/assets/${encodeURIComponent(id)}/preview${size === 1280 ? '?size=1280' : ''}`;
/** A chosen file shows itself; a saved one its preview. */
export const inputThumbnail = (item: Pick<InputItem, 'url' | 'asset_id'>) =>
  item.asset_id && !item.url.startsWith('blob:') ? thumbnail(item.asset_id) : item.url;

/** The inside of a square tile: an image, a video's first frame when `video` is its address
 *  (otherwise the play mark), or the audio mark. */
export function MediaThumb(props: { kind: string; image: string; video?: string }) {
  const cover = 'size-full object-cover';
  if (props.kind === 'image')
    return <img src={props.image} alt="" loading="lazy" decoding="async" className={cover} />;
  if (props.kind !== 'video') return icons.audio;
  if (!props.video) return icons.play;
  const frame = `${props.video}#t=0.1`;
  return <video src={frame} muted playsInline preload="metadata" className={cover} />;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let created = 0;
type Metadata = { width?: number; height?: number; duration?: number };

/** Reads type, size and duration the way the browser will show it; 15 s at most. */
export async function inspect(source: InputSource): Promise<InputItem> {
  const saved =
    source instanceof File
      ? undefined
      : await readAsset(source.id).catch(() => {
          throw new Error(`${source.name}: this file is no longer available.`);
        });
  const type = source instanceof File ? source.type : (saved?.mime_type ?? `${saved?.kind}/*`);
  const kind = type.split('/')[0];
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio')
    throw new Error(`${source.name}: choose an image, video or audio file.`);
  if (!saved && kind === 'image' && !images.includes(type))
    throw new Error(`${source.name}: choose a supported raster image, such as JPEG, PNG or WebP.`);
  const url = source instanceof File ? URL.createObjectURL(source) : content(source.id);
  const element = kind === 'image' ? new Image() : document.createElement(kind);
  try {
    const metadata = await new Promise<Metadata>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Preview could not be read.')), 15000);
      const done = (value: Metadata | Error) => {
        clearTimeout(timer);
        if (value instanceof Error) reject(value);
        else resolve(value);
      };
      element.onerror = () =>
        done(
          new Error(
            kind === 'image'
              ? 'This browser cannot preview this file. Try a valid JPEG, PNG or WebP image.'
              : 'This browser cannot preview this file. Try MP4 or WAV/MP3.',
          ),
        );
      if (element instanceof HTMLImageElement)
        element.onload = () => done({ width: element.naturalWidth, height: element.naturalHeight });
      else {
        element.preload = 'metadata';
        element.onloadedmetadata = () => {
          if (!Number.isFinite(element.duration) || element.duration <= 0)
            return done(new Error('No readable duration.'));
          const size =
            element instanceof HTMLVideoElement
              ? { width: element.videoWidth, height: element.videoHeight }
              : {};
          done({ duration: element.duration, ...size });
        };
      }
      element.src = url;
    });
    return {
      ...(source instanceof File
        ? { file: source, upload: 'queued' }
        : { asset_id: source.id, upload: 'ready' }),
      id: `input-${Date.now()}-${++created}`,
      name: source.name,
      url,
      kind,
      type,
      ...metadata,
      start: 0,
      end: Math.min(15, metadata.duration ?? 0),
      role: 'reference',
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw new Error(`${source.name}: ${errorText(error, 'Preview could not be read.')}`, {
      cause: error,
    });
  } finally {
    element.onerror = null;
    if (!(element instanceof HTMLImageElement)) element.removeAttribute('src');
  }
}

/** tus upload, resumable across reloads by fingerprint, then waits for the server's checks. */
export async function upload(item: InputItem, mode: Mode, progress: (value: number) => void) {
  const file = item.file;
  if (!file) throw new Error(`${item.name}: choose the file again.`);
  const id = await new Promise<string>((resolve, reject) => {
    const tus: Upload = new Upload(file, {
      endpoint: '/api/v1/uploads',
      fingerprint: () =>
        Promise.resolve(
          JSON.stringify(['seed', mode, file.name, file.size, file.lastModified, item.type]),
        ),
      chunkSize: 8 * 1024 * 1024,
      retryDelays: [0, 1000, 3000, 5000],
      removeFingerprintOnSuccess: true,
      metadata: { filename: item.name, filetype: item.type, kind: item.kind, mode },
      onProgress: (sent, total) => progress(total ? sent / total : 0),
      onError: reject,
      onSuccess: () => resolve(tus.url?.split('/').pop() ?? ''),
    });
    tus.findPreviousUploads().then((previous) => {
      if (previous[0]) tus.resumeFromPreviousUpload(previous[0]);
      tus.start();
    }, reject);
  });
  for (let tries = 0; ; tries++) {
    const asset = await readAsset(id);
    if (!asset.state || asset.state === 'ready') return id;
    if (asset.state === 'error') throw new Error(asset.error ?? `${item.name}: the upload failed.`);
    if (tries > 180)
      throw new Error('File verification is taking longer than expected. Try again shortly.');
    await sleep(1000);
  }
}

export function FilmstripThumb({ slot }: { slot: NonNullable<PreviewNav['slots']>[number] }) {
  // Keep the initial shape for this job/output while its metadata and media arrive.
  const [ratio] = useState(slot.ratio ?? 1);
  return (
    <span
      style={{ aspectRatio: ratio }}
      className="flex h-full items-center justify-center overflow-hidden rounded-md border-2 border-transparent bg-surface text-xs group-aria-current:border-accent-ink"
    >
      {slot.id ? (
        <MediaThumb
          kind={slot.kind ?? 'image'}
          image={thumbnail(slot.id)}
          video={slot.kind === 'video' ? content(slot.id) : undefined}
        />
      ) : null}
    </span>
  );
}
