import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { JobRecord } from '../../shared/jobs.js';
import type { PoolAction, PoolSnapshot } from '../../shared/pool.js';
import type { StudioSnapshot } from '../../shared/studio.js';

/** A failed API call. `message` is the server's user-facing text when it sent one. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type Request = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** Lets the server recognise a retried submission. Keep it stable across retries. */
  idempotencyKey?: string;
  signal?: AbortSignal;
};

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
/** A light check at the trust boundary: the body is an object with the fields the caller needs. */
function shaped<T extends object>(value: unknown, fields: ReadonlyArray<keyof T>): value is T {
  return !!value && typeof value === 'object' && fields.every((field) => field in value);
}

function serverError(data: unknown) {
  if (!data || typeof data !== 'object' || !('error' in data)) return {};
  const error = data.error;
  if (!error || typeof error !== 'object') return {};
  return {
    message: 'message' in error && typeof error.message === 'string' ? error.message : undefined,
    code: 'code' in error && typeof error.code === 'string' ? error.code : undefined,
  };
}

/**
 * The one way the app talks to the server. The browser adds the Origin header to writes.
 * `fields` names the response fields the caller relies on; a body without them is an error.
 */
export async function api<T extends object>(
  path: string,
  fields: ReadonlyArray<keyof T>,
  request: Request = {},
): Promise<T> {
  const { body, idempotencyKey, signal } = request;
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let response: Response;
  try {
    response = await fetch('/api/v1' + path, {
      method: request.method ?? (body === undefined ? 'GET' : 'POST'),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, 'Seed is unavailable. Reconnecting…');
  }
  const data = parse(await response.text());
  if (!response.ok) {
    const { message, code } = serverError(data);
    throw new ApiError(response.status, message ?? 'Something went wrong. Try again.', code);
  }
  if (!shaped<T>(data, fields))
    throw new ApiError(response.status, 'Seed sent an unexpected reply.');
  return data;
}

export const keys = {
  studio: ['studio'],
  pool: ['pool'],
  jobs: ['jobs'],
  loras: ['loras'],
} as const;

/**
 * Writes a mutation's response into the cache. Cancelling first means a poll that started
 * before the mutation finished cannot land afterwards and overwrite the fresher state.
 */
async function writeResponse(client: QueryClient, key: readonly unknown[], data: unknown) {
  await client.cancelQueries({ queryKey: key });
  client.setQueryData(key, data);
}

let lorasRevision: number | undefined;
export function useStudio() {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: keys.studio,
    queryFn: ({ signal }) => api<StudioSnapshot>('/studio', ['activity', 'pool'], { signal }),
    refetchInterval: 3000,
  });
  const revision = query.data?.loras_revision;
  useEffect(() => {
    if (revision === undefined) return;
    if (lorasRevision !== undefined && lorasRevision !== revision)
      void client.invalidateQueries({ queryKey: keys.loras });
    lorasRevision = revision;
  }, [client, revision]);
  return query;
}

/** The whole pool, including This PC. One app-wide poll replaces the separate local poll. */
export const usePool = () =>
  useQuery({
    queryKey: keys.pool,
    queryFn: ({ signal }) => api<PoolSnapshot>('/pool', ['workers', 'summary'], { signal }),
    refetchInterval: 2000,
  });

export const useJobs = () =>
  useQuery({
    queryKey: keys.jobs,
    queryFn: ({ signal }) => api<{ items: JobRecord[] }>('/jobs', ['items'], { signal }),
    select: (page) => page.items,
    refetchInterval: 3000,
  });

export function usePoolAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { action: PoolAction; workerId?: string; paths?: string[] }) =>
      api<PoolSnapshot>(
        input.workerId
          ? `/pool/workers/${encodeURIComponent(input.workerId)}/actions`
          : '/pool/actions',
        ['workers', 'summary'],
        { body: { action: input.action, ...(input.paths ? { paths: input.paths } : {}) } },
      ),
    onSuccess: async (snapshot) => {
      await writeResponse(client, keys.pool, snapshot);
      void client.invalidateQueries({ queryKey: keys.studio });
      void client.invalidateQueries({ queryKey: keys.jobs });
    },
  });
}
