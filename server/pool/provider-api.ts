import { SeedError } from '../../shared/client-failure.js';
import { randomUUID } from 'node:crypto';
import { Type, type Static, type TSchema } from 'typebox';
import { hardwareProfile } from '../../shared/hardware.js';
import { type Diagnostics, boundedText, diagnosticId } from '../core/diagnostics.js';
import { matches } from '../core/storage.js';
import type { PinnedImage, RentalRecord, RentalResource } from '../worker/contracts.js';
import type { Provider, WorkerClass } from '../../shared/contracts/pool.js';
import { PoolError, poolError, providerFailure, retryAfter } from '../worker/errors.js';

type Call = { method?: string; body?: unknown; key?: string; invalid?: string };
/**
 * One provider request. The reply must match `schema`, or the call throws `invalid`.
 * A GET that finds nothing (HTTP 404) replies null.
 */
export type ProviderApi = <T extends TSchema>(
  route: string,
  schema: T,
  call?: Call,
) => Promise<Static<T>>;

export const Rejected = Type.Object({ success: Type.Literal(false) });
/** A number that a provider may send as a numeric string. Seed reads it with `Number()`. */
export const Numeric = Type.Union([Type.Number(), Type.String()]);
/** A field Seed reads only when it has the expected type, so an odd value never drops an entry. */
export const Loose = Type.Optional(Type.Unknown());
export function startupStage(message?: string | null): RentalResource['startup_stage'] {
  const text = message?.slice(0, 4096) ?? '';
  if (/retrying|retry in \d/i.test(text)) return 'retrying_container';
  if (/verifying checksum|extracting|unpacking/i.test(text)) return 'verifying_container';
  if (/downloading|pulling (?:fs layer|image|container)/i.test(text))
    return 'downloading_container';
  return undefined;
}
export function startupWarning(message: string) {
  const text = message.replace(/\b(?:0|no)\s+(?:failed|failures?|errors?)\b/gi, '');
  if (/denied|unauthorized/i.test(text))
    return 'Container access denied. Check registry credentials.';
  if (/no space left|disk full/i.test(text)) return 'Container storage is full.';
  if (/timeout|timed out/i.test(text)) return 'Container startup timed out.';
  if (/retrying|retry in \d/i.test(text)) return 'Retrying container startup.';
  if (/\b(?:error|failed|failure)\b/i.test(text))
    return 'The provider reported a container startup problem.';
  return undefined;
}
const StartupMessage = Type.Object({ instances: Type.Object({ status_msg: Type.String() }) });

/** Entries that match the schema. A malformed entry is skipped like an unavailable one. */
export const matching = <T extends TSchema>(schema: T, items: unknown[]) =>
  items.filter((item): item is Static<T> => matches(schema, item));

function decode(text: string): { payload: unknown; malformed: boolean } {
  try {
    return { payload: text ? JSON.parse(text) : {}, malformed: false };
  } catch {
    return { payload: null, malformed: true };
  }
}
function failure(provider: Provider, response: Response, payload: unknown, retry: string | null) {
  if (response.ok && !matches(Rejected, payload)) return undefined;
  const { status } = response;
  const error = providerFailure(status, provider, payload);
  const delay = retryAfter(retry);
  if (status === 429)
    error.retryAfterMs = Number.isFinite(delay) ? Math.max(1000, Math.min(delay, 300000)) : 5000;
  return error;
}
/** Provider transports contain no scheduler state and never retry mutations. */
export function providerApi(
  provider: Provider,
  stored: () => string,
  fetcher: typeof fetch,
  diagnostics?: Diagnostics,
): ProviderApi {
  const base = provider === 'runpod' ? 'https://api.runpod.io/v2/' : 'https://console.vast.ai';
  const exchange = async (route: string, method: string, body: unknown, key: string) => {
    if (!key)
      throw poolError('missing_credentials', 'Add the provider key in Admin.', false, { provider });
    diagnostics?.registerSecret(key);
    const exchange_id = diagnosticId(),
      started = Date.now(),
      [routePath] = route.split('?'),
      operation = method + ' ' + routePath;
    let status: number | undefined;
    try {
      const response = await fetcher(base + route, {
        method,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      status = response.status;
      const text = await boundedText(response, response.ok ? 4 * 1024 * 1024 : 64 * 1024),
        retry = response.headers.get('retry-after');
      const { payload, malformed } = decode(text);
      const warning =
        matches(StartupMessage, payload) && startupWarning(payload.instances.status_msg);
      if (warning)
        diagnostics?.event({
          category: 'provider',
          provider,
          operation: 'container.startup_warning',
          level: 'warn',
          data: { message: warning, exchange_id },
        });
      const rejection = failure(provider, response, payload, retry);
      diagnostics?.event({
        category: 'provider',
        provider,
        operation,
        level: rejection ? 'warn' : 'info',
        data: {
          exchange_id,
          status,
          duration_ms: Date.now() - started,
          provider_request_id: response.headers.get('x-request-id')?.slice(0, 128),
          message: rejection?.issue.message,
          response_bytes: Buffer.byteLength(text),
          retry_after_ms: retryAfter(retry),
        },
      });
      if (status === 404 && method === 'GET') return null;
      if (!response.ok && rejection) throw rejection;
      if (malformed) throw new SeedError('Provider returned malformed JSON.');
      return payload;
    } catch (error) {
      diagnostics?.event({
        category: 'provider',
        provider,
        operation,
        level: 'error',
        data: {
          exchange_id,
          status,
          duration_ms: Date.now() - started,
          error: error instanceof Error ? error : 'Unknown',
        },
      });
      throw error;
    }
  };
  return async (route, schema, { method = 'GET', body, key = stored(), invalid } = {}) => {
    const reply = await exchange(route, method, body, key);
    if (!matches(schema, reply))
      throw new SeedError(invalid ?? 'The provider returned an unexpected response.');
    return reply;
  };
}

type Quote = { provider: Provider; gpu: string; vram: number; region: string; max?: number };
export function quote(
  role: WorkerClass,
  release: PinnedImage,
  q: Quote,
  compute: number,
  storage: number,
) {
  const now = Date.now();
  return {
    id: randomUUID(),
    provider: q.provider,
    worker_class: role,
    gpu: q.gpu,
    ...(role === 'video' ? { hardware_profile: hardwareProfile(q.gpu)?.label } : {}),
    vram_gb: q.vram,
    region: q.region,
    hourly: compute + storage,
    compute_hourly: compute,
    storage_hourly: storage,
    disk_gb: release.disk_gb,
    max_quantity: q.max ?? 1,
    quoted_at: new Date(now).toISOString(),
    expires_at: new Date(now + 120000).toISOString(),
    image: release.image,
    available: true,
  };
}
export function environment(w: RentalRecord, auth: { public_key: string; pairing_secret: string }) {
  return {
    PUBLIC_KEY: auth.public_key,
    SEED_SSH_PUBLIC_KEY: auth.public_key,
    SEED_PAIRING_SECRET: auth.pairing_secret,
    SEED_START_SSH: '1',
    SEED_TRANSPORT: 'ssh',
    SEED_WORKER_CLASS: w.worker_class,
  };
}
/**
 * Refreshes a quote immediately before purchase and refuses one that is gone or
 * costs more; Seed never silently exceeds the reviewed quote.
 */
export async function requote(
  provider: Provider,
  refresh: () => Promise<{ available: boolean; raised: boolean }>,
) {
  let current;
  try {
    current = await refresh();
  } catch (error) {
    // Only pre-purchase checks belong here. Even a timeout is definite evidence
    // of no rental when the create request has not yet been attempted.
    if (error instanceof PoolError) throw new PoolError(error.issue, true);
    throw poolError(
      'provider_unavailable',
      'The provider could not verify this offer. No rental was created. Refresh available GPUs and try again.',
      true,
      { provider, action: 'Refresh offers' },
    );
  }
  if (!current.available)
    throw poolError(
      'capacity_unavailable',
      provider === 'vast'
        ? 'This Vast offer is no longer available. Refresh available GPUs and choose another offer.'
        : 'This GPU capacity is no longer available. Refresh available GPUs and choose another offer.',
      true,
      { provider },
    );
  if (current.raised)
    throw poolError(
      'quote_changed',
      provider === 'vast'
        ? 'This Vast offer price increased. Refresh available GPUs and review a new quote.'
        : 'This GPU price increased. Refresh available GPUs and review a new quote.',
      false,
      { provider },
    );
}
export const requiredRam = (role: WorkerClass, gpu: string) =>
  role === 'image' ? 48 : (hardwareProfile(gpu)?.ram_gb ?? Infinity);
/**
 * A supported GPU with the memory its role needs, in GB. Video needs a hardware
 * profile. Pre-Turing devices are not supported by the pinned PyTorch CUDA 13
 * build, even when host drivers and advertised VRAM satisfy the rest.
 */
export const fits = (role: WorkerClass, gpu: string, vram: number, ram = Infinity) =>
  !/\b(?:V100|P100|P40|P6000|M40|M60|K80|TITAN[ _]V)\b/i.test(gpu) &&
  vram >= (role === 'image' ? 32 : (hardwareProfile(gpu)?.vram_gb ?? Infinity)) &&
  ram >= requiredRam(role, gpu);
export function verifiedResource(w: RentalRecord, resource: RentalResource) {
  if (w.resource && resource.id !== w.resource.id)
    throw new SeedError('The provider returned a different resource than the recorded rental.');
  return resource;
}
/** Finds the one rental a launch created, by the label Seed gave it. */
export function launched<T>(found: T[], noun: string, resource: (p: T) => RentalResource) {
  const [only, ...others] = found;
  if (others.length) throw new SeedError(`More than one ${noun} matches this launch.`);
  return only === undefined ? null : resource(only);
}
/** A replacement key must still see every active or uncertain rental. */
export function ownsAll(workers: RentalRecord[], listed: (id: string) => boolean) {
  if (workers.some((w) => !w.resource || !listed(w.resource.id)))
    throw new SeedError(
      'The replacement key cannot verify every active or uncertain rental. Keep the current key until those workers are resolved.',
    );
}
