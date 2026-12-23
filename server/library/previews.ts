import { SeedError } from '../../shared/client-failure.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ffmpegPath } from '../core/runtime.js';
import sharp from 'sharp';
import { mkdir, rename, readFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

async function videoStill(file: string) {
  if (!ffmpegPath) throw new SeedError('FFmpeg is unavailable.');
  const { stdout } = await promisify(execFile)(
    ffmpegPath,
    [
      ...'-nostdin -loglevel error -threads 1 -i'.split(' '),
      file,
      ...'-map 0:v:0 -frames:v 1 -vf'.split(' '),
      "scale='min(384,iw)':'min(384,ih)':force_original_aspect_ratio=decrease",
      ...'-f image2pipe -vcodec png pipe:1'.split(' '),
    ],
    { encoding: 'buffer', timeout: 10000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
  );
  return stdout;
}
export class Previews {
  private pending = new Map<string, Promise<string>>();
  private blocked = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();
  private data: string;
  private root: string;
  private cache: string;
  private readonly saveColor?: (id: string, color: string) => void;
  constructor(data: string, cache: string, saveColor?: (id: string, color: string) => void) {
    this.saveColor = saveColor;
    this.data = data;
    this.root = realpathSync.native(data) + path.sep;
    this.cache = cache;
  }
  drain = () => this.chain;
  async withDeletion<T>(assetIds: string[], operation: () => T | Promise<T>): Promise<T> {
    // Fence admission before waiting: another size must not join behind the drain.
    for (const id of assetIds) this.blocked.add(id);
    try {
      await Promise.allSettled(
        [...this.pending]
          .filter(([key]) => this.blocked.has(key.slice(0, key.lastIndexOf('-'))))
          .map(([, task]) => task),
      );
      return await operation();
    } finally {
      for (const id of assetIds) this.blocked.delete(id);
    }
  }
  cached(id: string, relative: string, size: 384 | 1280) {
    if (this.blocked.has(id)) return undefined;
    const target = path.join(this.cache, 'previews', id + '-' + size + '.webp');
    if (!existsSync(target)) return undefined;
    const file = path.resolve(this.data, relative),
      root = this.root;
    if (!realpathSync.native(file).startsWith(root)) throw new SeedError('Invalid preview source.');
    return target;
  }
  async warm(id: string, relative: string, kind: 'image' | 'video' | 'audio') {
    if (kind === 'audio') return;
    try {
      await this.get(id, relative, 384, kind);
    } catch {
      // A failed derivative must never invalidate a save. GET can try again.
    }
  }
  get(id: string, relative: string, size: 384 | 1280, kind: 'image' | 'video' = 'image') {
    const key = id + '-' + size,
      existing = this.pending.get(key);
    if (this.blocked.has(id)) return Promise.reject(new SeedError('This asset is being deleted.'));
    if (existing) return existing;
    const cached = this.cached(id, relative, size);
    if (cached) return Promise.resolve(cached);
    const operation = this.chain.then(async () => {
      const file = path.resolve(this.data, relative),
        root = this.root;
      if (!realpathSync.native(file).startsWith(root))
        throw new SeedError('Invalid preview source.');
      const directory = path.join(this.cache, 'previews'),
        target = path.join(directory, key + '.webp');
      if (existsSync(target)) return target;
      await mkdir(directory, { recursive: true });
      await sharp(kind === 'video' ? await videoStill(file) : file)
        .rotate()
        .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 92 })
        .toFile(target + '.part');
      if (size === 384 && this.saveColor) {
        const {
          dominant: { r, g, b },
        } = await sharp(await readFile(target + '.part')).stats();
        this.saveColor(id, `rgb(${r},${g},${b})`);
      }
      await rename(target + '.part', target);
      return target;
    });
    this.chain = operation.catch(() => {});
    this.pending.set(key, operation);
    void operation.finally(() => this.pending.delete(key)).catch(() => {});
    return operation;
  }
}
