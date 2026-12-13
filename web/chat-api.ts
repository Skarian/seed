import { storageKey, modeUrl } from './store.js';
import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  ChatConfig,
  ChatDetails,
  ChatMessage,
  ChatMessageBody,
  ChatSettings,
  ChatSummary,
  QueueEdit,
} from '../shared/contracts/chat.js';
import type { Mode } from '../shared/contracts/common.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { api, jobsChanged, keys, outputPoll, read } from './api.js';
import { hasCapacity } from './generation.js';
import { useStore } from './store.js';

// Chat's server state. Every snapshot passes the version floor: a chat read, stream event or
// action reply older than the one already shown is dropped, so state never steps backwards.

const encode = encodeURIComponent;
const chatKeys = {
  list: (mode: Mode) => ['chats', mode],
  chat: (id: string) => ['chat', id],
  config: ['chat-config'],
};
const fields: Array<keyof ChatDetails> = ['id', 'version', 'messages', 'groups'];
/** The newer of two snapshots of a chat; on equal versions, the one just read. */
export const newer = (current: ChatDetails | undefined, next: ChatDetails) =>
  current && current.version > next.version ? current : next;

/** Writes a chat into the cache unless a newer one is already there. */
export function accept(client: QueryClient, chat: ChatDetails) {
  client.setQueryData<ChatDetails>(chatKeys.chat(chat.id), (current) => newer(current, chat));
  void client.invalidateQueries({ queryKey: ['chats'] });
  return chat;
}

export const useChatConfig = () =>
  useQuery({
    queryKey: chatKeys.config,
    queryFn: read<ChatConfig>('/chat-config', ['configured']),
  });

export const useChats = (mode: Mode) =>
  useQuery({
    queryKey: chatKeys.list(mode),
    queryFn: read<{ items: ChatSummary[] }>(`/chats?mode=${mode}`, ['items']),
    select: (data) => data.items,
    refetchInterval: 2000,
  });

/** The open chat: read on open, polled as a fallback, and patched live by its event stream.
 *  The stream stays open in hidden tabs, so polling there adds nothing. Each failed read
 *  counts towards the connection state, so reads are not retried. */
export function useChat(id: string | undefined) {
  const client = useQueryClient();
  const key = chatKeys.chat(id ?? '');
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const chat = await api<ChatDetails>(`/chats/${encode(id ?? '')}`, fields, { signal });
      // Compared with the chat shown when the read returns: an action may have answered since.
      return newer(client.getQueryData<ChatDetails>(key), chat);
    },
    enabled: !!id,
    refetchInterval: ({ state }) => outputPoll(state.data?.jobs, 2000),
    retry: false,
  });
  useEffect(() => {
    if (!id) return undefined;
    const cached = chatKeys.chat(id);
    const source = new EventSource(modeUrl(`/api/v1/chats/${encode(id)}/events`));
    const refresh = () => void client.invalidateQueries({ queryKey: cached });
    source.onopen = refresh;
    source.onmessage = (event: MessageEvent<string>) => {
      const current = client.getQueryData<ChatDetails>(cached);
      const next = current && patch(current, event.data);
      if (!current || !next) return;
      client.setQueryData(cached, next);
      // Read queued messages and cards when the version changes or the turn settles.
      if (next.version > current.version || next.activity !== 'thinking') refresh();
    };
    return () => source.close();
  }, [client, id]);
  return query;
}

/** A field of an untyped value, if it is an object that has it. */
export const field = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' && key in value ? Reflect.get(value, key) : undefined;
const isMessage = (value: unknown): value is ChatMessage =>
  typeof field(value, 'id') === 'string' &&
  field(value, 'text') !== undefined &&
  field(value, 'assets') !== undefined;
const activities = ['idle', 'thinking', 'preparing', 'generating'] as const;
/** A stream event over the shown chat, or nothing when it is older or malformed. */
export function patch(current: ChatDetails, data: string): ChatDetails | undefined {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  const version = field(value, 'version');
  if (typeof version !== 'number' || version < current.version) return undefined;
  const text = (key: string) => {
    const found = field(value, key);
    return typeof found === 'string' ? found : undefined;
  };
  const activity = activities.find((item) => item === text('activity')) ?? current.activity;
  const message = field(value, 'stream_message');
  const messages = isMessage(message)
    ? current.messages.some((item) => item.id === message.id)
      ? current.messages.map((item) => (item.id === message.id ? message : item))
      : [...current.messages, message]
    : current.messages;
  // A finished reply stays until the read that brings its message replaces it.
  const idle = activity === 'idle';
  return {
    ...current,
    version,
    activity,
    partial: idle ? current.partial : text('partial'),
    partial_reasoning: idle ? current.partial_reasoning : text('partial_reasoning'),
    error: field(value, 'error') !== undefined ? (text('error') ?? null) : current.error,
    messages,
  };
}

export type Connection = 'online' | 'reconnecting' | 'offline';
/** Reconnecting after a failed read, offline after five in a row, online again after a read
 *  or a reconnect probe succeeds. */
export function useConnection(query: UseQueryResult) {
  const { errorUpdateCount: errors, errorUpdatedAt, dataUpdatedAt } = query;
  const [seen, setSeen] = useState({ errors, dataUpdatedAt, failures: 0, probing: false });
  if (seen.errors !== errors || seen.dataUpdatedAt !== dataUpdatedAt) {
    const failed = errorUpdatedAt > dataUpdatedAt;
    const failures = failed ? seen.failures + errors - seen.errors : 0;
    setSeen({ ...seen, errors, dataUpdatedAt, failures });
  }
  const state: Connection =
    seen.failures >= 5 ? 'offline' : seen.failures || seen.probing ? 'reconnecting' : 'online';
  const settle = (failures: number) => setSeen((now) => ({ ...now, failures, probing: false }));
  return {
    state,
    reconnect: () => {
      setSeen((now) => ({ ...now, probing: true }));
      api<ChatConfig>('/chat-config', ['configured']).then(
        () => {
          settle(0);
          if (query.isEnabled) void query.refetch();
        },
        () => settle(5),
      );
    },
  };
}

/** Reads the chat fresh, since every change must name the version it applies to. */
async function latest(client: QueryClient, id: string) {
  return accept(client, await api<ChatDetails>(`/chats/${encode(id)}`, fields));
}
const post = (client: QueryClient, path: string, body: object, method?: 'PATCH') =>
  api<ChatDetails>(path, fields, { body, method }).then((chat) => accept(client, chat));

/** Opens GPU workers when nothing can take an approved request. */
function offerWorkers(client: QueryClient, request: GenerationRequest) {
  if (!hasCapacity(client.getQueryData(keys.pool), request))
    useStore.getState().openWorkers(isVideoWorkflow(request.workflow) ? 'video' : 'image');
}

export const hold = (
  id: string,
  { id: message, token }: QueueEdit,
  action: 'hold' | 'unhold' = 'hold',
) =>
  api<{ held: boolean }>(`/chats/${encode(id)}/messages/${action}`, ['held'], {
    body: { id: message, token },
  });

/** Every chat action. Each answers with the chat, which goes through the version floor. */
export function useChatActions() {
  const client = useQueryClient();
  const card = (id: string, cardId: string, action: string) =>
    `/chats/${encode(id)}/cards/${encode(cardId)}/${action}`;
  return {
    create: (mode: Mode) => post(client, '/chats', { mode }),
    settings: async (id: string, change: Omit<ChatSettings, 'version'>) => {
      const { version } = await latest(client, id);
      return post(client, `/chats/${encode(id)}`, { version, ...change }, 'PATCH');
    },
    send: async (id: string, body: Omit<ChatMessageBody, 'version'>) => {
      const { version } = await latest(client, id);
      const result = await post(client, `/chats/${encode(id)}/messages`, { version, ...body });
      return field(result, 'updated') !== false;
    },
    sendQueued: (id: string) => post(client, `/chats/${encode(id)}/messages/send`, {}),
    removePending: (id: string, message: string) =>
      post(client, `/chats/${encode(id)}/messages/remove`, { id: message }),
    stop: (id: string) => post(client, `/chats/${encode(id)}/stop`, {}),
    remove: async (id: string) => {
      await api<object>(`/chats/${encode(id)}`, [], { method: 'DELETE' });
      client.removeQueries({ queryKey: chatKeys.chat(id) });
      await client.invalidateQueries({ queryKey: ['chats'] });
    },
    decide: async (id: string, cardId: string, revision: number, approved: boolean) => {
      const decision = approved ? 'approved' : 'denied';
      const chat = await post(client, card(id, cardId, 'decision'), { revision, decision });
      const group = chat.groups.find((item) => item.cards.some((entry) => entry.id === cardId));
      const latestRevision = group?.cards.find((item) => item.id === cardId)?.revisions.at(-1);
      if (approved && latestRevision?.decision === 'approved')
        offerWorkers(client, latestRevision.request);
      jobsChanged(client);
      return chat;
    },
    revise: (id: string, cardId: string, revision: number, request: object) =>
      post(client, card(id, cardId, 'revise'), { revision, request }),
    restore: (id: string, cardId: string, revision: number, request: object) =>
      post(client, card(id, cardId, 'restore'), { revision, request }),
    retry: (id: string, cardId: string, revision: number) =>
      post(client, card(id, cardId, 'repeat'), { revision, fresh: false, failed_only: true }),
    branch: (jobIds: string[], fresh: boolean) => {
      const [first = ''] = jobIds;
      const body = { fresh, job_ids: jobIds, draft: true };
      return post(client, `/jobs/${encode(first)}/branch-chat`, body);
    },
  };
}

// The open chat per mode (per tab), each chat's unsent text (per tab), and the last reply
// seen in each chat (kept), under the previous app's keys.
const storage = (kind: 'session' | 'local') => {
  try {
    return kind === 'session' ? sessionStorage : localStorage;
  } catch {
    return undefined;
  }
};
export const remembered = {
  get: (key: string) => storage('session')?.getItem(storageKey(`seed.chat.v2.${key}`)) ?? '',
  set: (key: string, value: string) => {
    try {
      if (value) storage('session')?.setItem(storageKey(`seed.chat.v2.${key}`), value);
      else storage('session')?.removeItem(storageKey(`seed.chat.v2.${key}`));
    } catch {
      /* Keep it in memory only. */
    }
  },
};
const readKey = storageKey('seed.chat.read-replies');
function readReplies(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(storage('local')?.getItem(readKey) ?? '{}');
    return value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).filter(([, id]) => typeof id === 'string'))
      : {};
  } catch {
    return {};
  }
}
let replies = readReplies();
const readers = new Set<() => void>();
/** The last reply seen in each chat. */
export const useReadReplies = () =>
  useSyncExternalStore(
    (listener) => {
      readers.add(listener);
      return () => readers.delete(listener);
    },
    () => replies,
  );
export function markRead(changes: Record<string, string>) {
  replies = { ...replies, ...changes };
  readers.forEach((listener) => listener());
  try {
    storage('local')?.setItem(readKey, JSON.stringify(replies));
  } catch {
    /* Unread dots fall back to this session. */
  }
}
