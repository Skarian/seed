import { setTimeout as delay } from 'node:timers/promises';
import type { StudioPaths } from '../core/storage.js';
import { stripVTControlCharacters } from 'node:util';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { ProviderStartupLog, RentalRecord } from '../worker/contracts.js';
import { credential } from '../core/credential-store.js';
import { Diagnostics } from '../core/diagnostics.js';
import { retryAfter } from '../worker/errors.js';
import { bootstrap } from './ssh-session.js';

export class LogCollectionError extends Error {
  readonly auth: boolean;
  readonly retryAfterMs: number;
  constructor(message: string, auth: boolean = false, retryAfterMs: number = 30000) {
    super(message);
    this.auth = auth;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The last 100 lines of a log, at most 8 KiB. */
export function lastLines(text: string) {
  const tail = text.split('\n').slice(-100).join('\n').slice(-8192);
  return { text: tail, truncated: tail.length < text.length };
}

const Message = Type.Object({ message: Type.String() });
/** The message of a sanitized `{ message }`, without terminal escapes or control characters. */
export function plainText(cleaned: unknown) {
  const text = Value.Check(Message, cleaned) ? cleaned.message : '';
  return stripVTControlCharacters(text).replace(/[^\P{Cc}\t\n]/gu, '');
}
const SystemLine = Type.Object({
  source: Type.Literal('system'),
  line: Type.String(),
  ts: Type.Optional(Type.Unknown()),
});
const LogExport = Type.Object({
  result_url: Type.String(),
  success: Type.Optional(Type.Unknown()),
});

/** Provider boot sources only. Scheduling and persistence belong to StartupLogs. */
export class ProviderLogs {
  private paths: StudioPaths;
  private diagnostics: Diagnostics;
  private fetcher: typeof fetch;
  constructor(paths: StudioPaths, diagnostics: Diagnostics, fetcher: typeof fetch = fetch) {
    this.paths = paths;
    this.diagnostics = diagnostics;
    this.fetcher = fetcher;
  }
  async collect(
    w: RentalRecord,
    signal: AbortSignal,
    cursor?: string,
  ): Promise<ProviderStartupLog> {
    const key = credential(this.paths, w.provider === 'vast' ? 'vastApiKey' : 'runpodApiKey');
    if (!key)
      throw new LogCollectionError('Add the provider key in Admin to read startup logs.', true);
    this.diagnostics.registerSecret(key);
    try {
      this.diagnostics.registerSecret(bootstrap(this.paths, w.id).pairing_secret);
    } catch {
      // Workers that have not bootstrapped yet have no pairing secret to hide.
    }
    const id = w.resource?.id;
    if (!id) throw new LogCollectionError('The provider has not created this rental yet.');
    const result =
      w.provider === 'runpod'
        ? await this.runpod(id, key, signal, cursor)
        : await this.vast(id, key, signal);
    signal.throwIfAborted();
    return { ...result, text: plainText(this.diagnostics.clean({ message: result.text })) };
  }
  private check(response: Response) {
    if (response.ok) return;
    const retry = retryAfter(response.headers.get('retry-after'));
    throw new LogCollectionError(
      [401, 403].includes(response.status)
        ? 'The provider denied access to startup logs. Check its key in Admin.'
        : response.status === 404
          ? 'The provider has no startup logs available yet.'
          : response.status === 429
            ? 'The provider limited log updates. Updates will retry shortly.'
            : `Provider startup logs are temporarily unavailable (HTTP ${response.status}).`,
      [401, 403].includes(response.status),
      Number.isFinite(retry) ? Math.max(30000, Math.min(300000, retry)) : 30000,
    );
  }
  private async body(response: Response, limit: number, partialOnTimeout = false) {
    if (!response.body) return { text: '', truncated: false };
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (size < limit) {
        const item = await reader.read();
        if (item.done) break;
        const chunk = item.value.subarray(0, limit - size);
        chunks.push(chunk);
        size += chunk.length;
      }
    } catch (error) {
      const timedOut =
        error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name);
      if (!partialOnTimeout || !timedOut) throw error;
    } finally {
      await reader.cancel().catch(() => {});
    }
    // Reading stops at the limit, so a full buffer means the body was cut.
    return { text: Buffer.concat(chunks).toString('utf8'), truncated: size === limit };
  }
  private async runpod(
    id: string,
    key: string,
    signal: AbortSignal,
    cursor?: string,
  ): Promise<ProviderStartupLog> {
    const response = await this.fetcher(
      `https://api.runpod.io/v2/pods/${encodeURIComponent(id)}/logs?source=system&tail=100`,
      {
        headers: { Authorization: `Bearer ${key}`, ...(cursor ? { 'Last-Event-ID': cursor } : {}) },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      },
    );
    this.check(response);
    const raw = await this.body(response, 65536, true);
    signal.throwIfAborted();
    const lines: string[] = [];
    let next = cursor;
    for (const frame of raw.text.replace(/\r\n/g, '\n').split('\n\n').slice(0, -1)) {
      const field = (name: string) =>
        frame
          .split('\n')
          .filter((l) => l.startsWith(name + ':'))
          .map((l) => l.slice(name.length + 1).trim());
      try {
        const data: unknown = JSON.parse(field('data').join('\n'));
        if (!Value.Check(SystemLine, data)) continue;
        const eventId = field('id')[0];
        if (eventId && eventId === cursor) continue;
        lines.push(`${typeof data.ts === 'string' ? data.ts + ' ' : ''}${data.line}`);
        if (eventId && eventId.length <= 256) next = eventId;
      } catch {
        /* Partial frames are replayed on reconnect. */
      }
    }
    const tail = lastLines(lines.join('\n'));
    return {
      source: 'RunPod startup',
      ...tail,
      truncated: raw.truncated || tail.truncated,
      cursor: next,
    };
  }
  private async vast(id: string, key: string, parent: AbortSignal): Promise<ProviderStartupLog> {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(15000)]);
    const response = await this.fetcher(
      `https://console.vast.ai/api/v0/instances/request_logs/${encodeURIComponent(id)}/`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tail: '100', daemon_logs: 'true' }),
        redirect: 'error',
        signal,
      },
    );
    this.check(response);
    const raw = await this.body(response, 65536);
    let url: URL;
    try {
      const result: unknown = JSON.parse(raw.text);
      if (raw.truncated || !Value.Check(LogExport, result) || result.success === false)
        throw Error();
      url = new URL(result.result_url);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        !url.hostname.endsWith('.amazonaws.com')
      )
        throw Error();
    } catch {
      throw new LogCollectionError('The provider returned an invalid startup-log export.');
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const log = await this.fetcher(url, { redirect: 'error', signal });
      if (log.ok) {
        const body = await this.body(log, 1024 * 1024),
          tail = lastLines(body.text);
        return { source: 'Vast startup', ...tail, truncated: body.truncated || tail.truncated };
      }
      await log.body?.cancel();
      if (![403, 404].includes(log.status)) this.check(log);
      await delay(500, undefined, { signal });
    }
    throw new LogCollectionError(
      'The provider is preparing startup logs. Updates will retry shortly.',
    );
  }
}
