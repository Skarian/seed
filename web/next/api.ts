import { useEffect } from 'react';
import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import type { ClearedActivity } from '../../shared/activity.js';
import type { ChatMode } from '../../shared/chat.js';
import type { JobRecord } from '../../shared/jobs.js';
import type { LoraImportActivity } from '../../shared/loras.js';
import type {
  LaunchRequest,
  OffersResponse,
  PoolAction,
  PoolSnapshot,
  WorkerClass,
} from '../../shared/pool.js';
import type { StartupLogSnapshot } from '../../shared/startup-logs.js';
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
  if (!text) return {}; // 204 No Content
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
  offers: ['offers'],
  localSetup: ['local-setup'],
  activity: ['activity'],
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

export const jobsChanged = (client: QueryClient) => {
  void client.invalidateQueries({ queryKey: keys.studio });
  void client.invalidateQueries({ queryKey: keys.jobs });
  void client.invalidateQueries({ queryKey: keys.activity });
};

/** `scope` is a worker id, or 'pool' for actions on every cloud worker; see `usePoolBusy`. */
export function usePoolAction(scope: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ['pool-action', scope],
    mutationFn: (input: { action: PoolAction; paths?: string[] }) =>
      api<PoolSnapshot>(
        scope === 'pool' ? '/pool/actions' : `/pool/workers/${encodeURIComponent(scope)}/actions`,
        ['workers', 'summary'],
        { body: { action: input.action, ...(input.paths ? { paths: input.paths } : {}) } },
      ),
    onSuccess: async (snapshot) => {
      await writeResponse(client, keys.pool, snapshot);
      jobsChanged(client);
    },
  });
}
/** True while an action on this worker, or on the whole pool, is running. */
export const usePoolBusy = (workerId: string) =>
  useIsMutating({ mutationKey: ['pool-action', workerId] }) +
    useIsMutating({ mutationKey: ['pool-action', 'pool'] }) >
  0;

/** Fresh offers each time Add workers opens; the last result shows while it searches. */
export const useOffers = (workerClass: WorkerClass) =>
  useQuery({
    queryKey: [...keys.offers, workerClass],
    queryFn: ({ signal }) =>
      api<OffersResponse>(`/pool/offers?worker_class=${workerClass}`, ['items', 'issues'], {
        signal,
      }),
    refetchOnMount: 'always',
  });

/** The key is stable for one request body, so a retried launch never rents twice. */
export function useLaunch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { request: LaunchRequest; key: string }) =>
      api<PoolSnapshot>('/pool/launch', ['workers', 'summary'], {
        body: input.request,
        idempotencyKey: input.key,
      }),
    onSuccess: async (snapshot) => {
      await writeResponse(client, keys.pool, snapshot);
      jobsChanged(client);
    },
  });
}

/** This PC's installation. The worker itself comes with the pool; only setup needs this. */
export type LocalSetup = {
  supported: boolean;
  installed: boolean;
  state: string;
  phase: string;
  error?: string;
  bytes_done: number;
  bytes_total: number;
};
export const useLocalSetup = () =>
  useQuery({
    queryKey: keys.localSetup,
    queryFn: ({ signal }) => api<{ setup: LocalSetup }>('/pool/local', ['setup'], { signal }),
    select: (data) => data.setup,
    refetchInterval: (query) => (query.state.data?.setup.state === 'running' ? 2000 : false),
  });

export type LocalAction =
  | { action: 'enable' | 'disable' | 'pause' | 'cancel' | 'recover' | 'unload' }
  | { action: 'setup' }
  | { action: 'cleanup'; kind: 'models' | 'runtime' | 'all' };
export function useLocalAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: LocalAction) =>
      input.action === 'setup' || input.action === 'cleanup'
        ? api<object>(`/pool/local/${input.action}`, [], {
            body: input.action === 'cleanup' ? { kind: input.kind } : {},
          })
        : api<object>('/pool/local/actions', [], { body: { action: input.action } }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: keys.localSetup });
      void client.invalidateQueries({ queryKey: keys.pool });
    },
  });
}

/** Polls every 5 s until the record is sealed; a worker state change starts a fresh read. */
export const useStartupLogs = (workerId: string, enabled: boolean, state: string) =>
  useQuery({
    queryKey: ['startup-logs', workerId, state],
    queryFn: ({ signal }) =>
      api<StartupLogSnapshot>(
        `/pool/workers/${encodeURIComponent(workerId)}/startup-logs`,
        ['worker_id', 'sections'],
        { signal },
      ),
    enabled,
    placeholderData: (previous) => previous,
    refetchInterval: (query) => (query.state.data?.collection === 'sealed' ? false : 5000),
  });

/** Activity's lists poll only while it is open. Workers come from the pool. */
export function useActivity(mode: ChatMode) {
  const poll = { refetchInterval: 2000 } as const;
  const jobs = useQuery({
    queryKey: [...keys.activity, 'jobs', mode],
    queryFn: ({ signal }) =>
      api<{ items: JobRecord[] }>(`/jobs?mode=${mode}`, ['items'], { signal }),
    ...poll,
  });
  const imports = useQuery({
    queryKey: [...keys.activity, 'imports', mode],
    queryFn: ({ signal }) =>
      api<{ items: LoraImportActivity[] }>(`/lora-imports?mode=${mode}`, ['items'], { signal }),
    ...poll,
  });
  const cleared = useQuery({
    queryKey: [...keys.activity, 'cleared'],
    queryFn: ({ signal }) =>
      api<ClearedActivity>('/activity/cleared', ['jobs', 'imports', 'workers'], { signal }),
    ...poll,
  });
  return { jobs, imports, cleared };
}

export function useClearActivity() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (mode: ChatMode) =>
      api<ClearedActivity>('/activity/clear', ['jobs', 'imports', 'workers'], { body: { mode } }),
    onSuccess: async (cleared) => {
      await writeResponse(client, [...keys.activity, 'cleared'], cleared);
      void client.invalidateQueries({ queryKey: keys.studio });
    },
  });
}

const jobPath = (id: string, action: string) => `/jobs/${encodeURIComponent(id)}/${action}`;
export function useJobAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; action: 'cancel' | 'continue' | 'retry-save' }) =>
      api<object>(jobPath(input.id, input.action), [], { body: {} }),
    onSuccess: () => jobsChanged(client),
  });
}

/** Returns the accepted record, which can be newer than the next poll. */
export function useRecoverJob() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api<JobRecord>(jobPath(id, 'recover'), ['id', 'updated_at'], { body: {} }),
    onSuccess: () => {
      jobsChanged(client);
      void client.invalidateQueries({ queryKey: keys.pool });
    },
  });
}
