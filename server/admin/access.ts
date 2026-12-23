import { SeedError } from '../../shared/client-failure.js';
import type { AccessSettings } from '../../shared/contracts/admin.js';
import type { StudioPaths } from '../core/storage.js';
import { settings, saveSettings } from '../core/settings.js';

export function normalizePublicOrigin(value: unknown, localUrl: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
    throw new SeedError('Enter an HTTPS address, or clear the remote URL.');
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new SeedError('Enter a complete HTTPS address, such as https://seed.example.com.');
  }
  // The pattern already rules out other schemes, paths, queries and fragments.
  if (
    !/^https:\/\/[^/?#\\\s]+\/?$/i.test(value.trim()) ||
    url.username ||
    url.password ||
    url.hostname.includes('*')
  ) {
    throw new SeedError('Use an HTTPS address without a path, query, login, or wildcard.');
  }
  if (url.host === new URL(localUrl).host)
    throw new SeedError(
      'The remote URL must use a different hostname or port from the local address.',
    );
  return url.origin;
}

/** Explicit browser origins; proxy headers never establish trust. */
export class HttpAccess {
  private state: AccessSettings;
  private paths: StudioPaths;
  constructor(paths: StudioPaths, host: string, port: number) {
    this.paths = paths;
    const localUrl = `http://${host}:${port}`;
    this.state = {
      localUrl,
      publicOrigin: normalizePublicOrigin(settings(paths).publicOrigin, localUrl),
    };
  }

  snapshot(): AccessSettings {
    return { ...this.state };
  }
  originFor(host: string | undefined): string | undefined {
    const { localUrl, publicOrigin } = this.state;
    return (
      [localUrl, publicOrigin].find((o) => o && new URL(o).host === host?.toLowerCase()) ??
      undefined
    );
  }

  update(value: string | null): AccessSettings {
    const next = { ...this.state, publicOrigin: normalizePublicOrigin(value, this.state.localUrl) };
    try {
      saveSettings(this.paths, { ...settings(this.paths), publicOrigin: next.publicOrigin });
    } catch {
      throw new SeedError('Could not save access settings.');
    }
    this.state = next;
    return this.snapshot();
  }
}
