import sharp from 'sharp';
import { mkdir, rename, readFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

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
  async withDeletion<T>(assetIds: string[], operation: () => T | Promise<T>): Promise<T> {
    const prefixes = assetIds.map((id) => id + '-');
    // Fence admission before waiting: another size must not join behind the drain.
    for (const prefix of prefixes) this.blocked.add(prefix);
    try {
      await Promise.allSettled(
        [...this.pending]
          .filter(([key]) => prefixes.some((prefix) => key.startsWith(prefix)))
          .map(([, task]) => task),
      );
      return await operation();
    } finally {
      for (const prefix of prefixes) this.blocked.delete(prefix);
    }
  }
  cached(id: string, relative: string, size: 384 | 1280) {
    if (this.blocked.has(id + '-')) return undefined;
    const target = path.join(this.cache, 'previews', id + '-' + size + '.webp');
    if (!existsSync(target)) return undefined;
    const file = path.resolve(this.data, relative),
      root = this.root;
    if (!realpathSync.native(file).startsWith(root)) throw Error('Invalid preview source.');
    return target;
  }
  get(id: string, relative: string, size: 384 | 1280) {
    const key = id + '-' + size,
      existing = this.pending.get(key);
    if (this.blocked.has(id + '-')) return Promise.reject(Error('This image is being deleted.'));
    if (existing) return existing;
    const cached = this.cached(id, relative, size);
    if (cached) return Promise.resolve(cached);
    if (this.pending.size >= 128) return Promise.reject(Error('Preview queue is busy.'));
    const operation = this.chain.then(async () => {
      const file = path.resolve(this.data, relative),
        root = this.root;
      if (!realpathSync.native(file).startsWith(root)) throw Error('Invalid preview source.');
      const directory = path.join(this.cache, 'previews'),
        target = path.join(directory, key + '.webp');
      if (existsSync(target)) return target;
      await mkdir(directory, { recursive: true });
      await sharp(file)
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
