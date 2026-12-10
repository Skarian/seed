import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import ffprobe from 'ffprobe-static';

/** The repository root when run from source, or `dist/` when built. Holds worker/, web/ and scripts/. */
export const packageRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export { ffmpegPath };
export const ffprobePath = ffprobe.path;

export async function fileDigest(file: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file, { signal }), hash);
  return hash.digest('hex');
}
