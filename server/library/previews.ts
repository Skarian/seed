import sharp from 'sharp';
import { mkdir, rename } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

export class Previews {
  private pending = new Map<string, Promise<string>>();
  private blocked = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();
  private data: string;
  private cache: string;
  constructor(data: string, cache: string) {
    this.data = data;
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
  get(id: string, relative: string, size: 384 | 1280) {
    const key = id + '-' + size,
      existing = this.pending.get(key);
    if (this.blocked.has(id + '-')) return Promise.reject(Error('This image is being deleted.'));
    if (existing) return existing;
    if (this.pending.size >= 128) return Promise.reject(Error('Preview queue is busy.'));
    const operation = this.chain.then(async () => {
      const file = path.resolve(this.data, relative),
        root = realpathSync(this.data) + path.sep;
      if (!realpathSync(file).startsWith(root)) throw Error('Invalid preview source.');
      const directory = path.join(this.cache, 'previews'),
        target = path.join(directory, key + '.webp');
      if (existsSync(target)) return target;
      await mkdir(directory, { recursive: true });
      await sharp(file)
        .rotate()
        .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 92 })
        .toFile(target + '.part');
      await rename(target + '.part', target);
      return target;
    });
    this.chain = operation.catch(() => {});
    this.pending.set(key, operation);
    void operation.finally(() => this.pending.delete(key)).catch(() => {});
    return operation;
  }
}
