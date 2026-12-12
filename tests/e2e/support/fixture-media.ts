import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import path from 'node:path';
import sharp from 'sharp';

const ffmpeg: unknown = createRequire(import.meta.url)('ffmpeg-static');
export async function encodeFixture(args: string[]) {
  if (typeof ffmpeg !== 'string') throw Error('Missing fixture encoder');
  await promisify(execFile)(ffmpeg, ['-nostdin', '-loglevel', 'error', '-y', ...args], {
    windowsHide: true,
    timeout: 20000,
    killSignal: 'SIGKILL',
  });
}

let media: Promise<{ image: string; video: string }> | undefined;
export function fixtureMedia() {
  return (media ??= (async () => {
    mkdirSync('.local', { recursive: true });
    const dir = mkdtempSync(path.resolve('.local/e2e-media-'));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    const image = path.join(dir, 'output.png'),
      video = path.join(dir, 'output.mp4');
    const art =
      '<svg width="1344" height="768"><rect width="1344" height="768" fill="#6d8063"/>' +
      '<path d="M0 520 300 200 600 530 900 230 1344 560V768H0" fill="#425e55"/></svg>';
    await sharp(Buffer.from(art)).png().toFile(image);
    await encodeFixture([
      '-loop',
      '1',
      '-i',
      image,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=32000',
      '-t',
      '2',
      '-vf',
      'format=yuv420p',
      '-r',
      '12',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      video,
    ]);
    return { image, video };
  })());
}
