// Library favorites and collections: a confirmed change survives reads that started before it.
import { afterEach, expect, it, vi } from 'vitest';
import { MutationObserver, QueryClient, type InfiniteData } from '@tanstack/react-query';
import type { LibraryAsset, LibraryPage } from '../shared/contracts/library.js';
import { api, errorText } from '../web/api.js';
import { inspect } from '../web/media-files.js';
import {
  assetQuery,
  collectionMutation,
  favoriteMutation,
  refreshFirstPage,
} from '../web/library-api.js';

afterEach(() => vi.unstubAllGlobals());

it('reports the file type without copying an upload name or a browser exception', async () => {
  const file = new File([], 'privateUpload7462.png', { type: 'text/plain' });
  await expect(inspect(file)).rejects.toThrow(/^Choose an image, video or audio file\.$/);
  expect(errorText(Error(file.name))).not.toContain(file.name);
});

/** A fake server whose replies the test sends, in any order, to requests already made. */
function server() {
  const requests: Array<{ method: string; path: string; reply: (body: object) => void }> = [];
  vi.stubGlobal(
    'fetch',
    (url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
        const reply = (body: object) => resolve(Response.json(body));
        requests.push({ method: init.method ?? 'GET', path: url.replace('/api/v1', ''), reply });
      }),
  );
  return async (method: string, path: string, body: object) => {
    const request = await vi.waitFor(() => {
      const found = requests.find((item) => item.method === method && item.path === path);
      if (!found) throw Error(`No ${method} ${path} is waiting.`);
      return found;
    });
    requests.splice(requests.indexOf(request), 1);
    request.reply(body);
  };
}

const file = (values: Partial<LibraryAsset> = {}): LibraryAsset => ({
  id: 'a1',
  kind: 'image',
  name: 'Synthetic still',
  created_at: '2026-01-01T00:00:00Z',
  mode: 'sfw',
  ...values,
});
const details = (favorite: boolean, collections: string[]) => ({
  ...file(),
  mode: 'sfw',
  favorite,
  collection_ids: collections,
});
const list = (...items: LibraryAsset[]): InfiniteData<LibraryPage> => ({
  pages: [{ items, next_cursor: null }],
  pageParams: [''],
});
/** A client holding one Library list and the file's details, both read long ago. */
function cached(key: unknown[], items: LibraryAsset[], favorite: boolean, collections: string[]) {
  const client = new QueryClient();
  client.setQueryData(key, list(...items), { updatedAt: 1 });
  client.setQueryData(['asset', 'a1'], details(favorite, collections), { updatedAt: 1 });
  return client;
}
const listed = (client: QueryClient, key: unknown[]) =>
  client.getQueryData<InfiniteData<LibraryPage>>(key)?.pages.flatMap((page) => page.items);
const all = ['library', 'sfw', 'all', false, ''];
const path = '/assets?mode=sfw';

it('merges a polled first page when nothing changed meanwhile', async () => {
  const reply = server();
  const client = cached(all, [file()], false, []);
  const poll = refreshFirstPage(client, all, path, new AbortController().signal);
  await reply('GET', path, { items: [file({ id: 'a2' }), file()], next_cursor: null });
  await poll;
  expect(listed(client, all)?.map((item) => item.id)).toEqual(['a2', 'a1']);
});

it('keeps a saved favorite over list and file reads that started before it', async () => {
  const reply = server();
  const client = cached(all, [file({ favorite: false })], false, []);
  const read = client.fetchQuery(assetQuery('a1')).catch(() => undefined);
  const poll = refreshFirstPage(client, all, path, new AbortController().signal);
  const saving = new MutationObserver(client, favoriteMutation(client, 'a1')).mutate(true);
  await reply('PUT', '/assets/a1/favorite', { favorite: true });
  await saving;
  await reply('GET', '/assets/a1', details(false, []));
  await reply('GET', path, { items: [file({ favorite: false })], next_cursor: null });
  await Promise.all([read, poll]);
  expect(client.getQueryData(['asset', 'a1'])).toMatchObject({ favorite: true });
  expect(listed(client, all)).toMatchObject([{ id: 'a1', favorite: true }]);
});

it('drops a full list read that started before a favorite was saved', async () => {
  const reply = server();
  const client = cached(all, [file({ favorite: false })], false, []);
  const queryFn = ({ signal }: { signal: AbortSignal }) =>
    api<LibraryPage>(path, ['items'], { signal }).then((page) => list(...page.items));
  const read = client.fetchQuery({ queryKey: all, queryFn }).catch(() => undefined);
  const saving = new MutationObserver(client, favoriteMutation(client, 'a1')).mutate(true);
  await reply('PUT', '/assets/a1/favorite', { favorite: true });
  await saving;
  await reply('GET', path, { items: [file({ favorite: false })], next_cursor: null });
  await read;
  expect(listed(client, all)).toMatchObject([{ id: 'a1', favorite: true }]);
});

it('keeps a file out of a collection it left despite reads that started before', async () => {
  const reply = server();
  const inCollection = ['library', 'sfw', 'all', false, 'c1'];
  const client = cached(inCollection, [file()], false, ['c1']);
  const collectionPath = '/assets?mode=sfw&collection_id=c1';
  const read = client.fetchQuery(assetQuery('a1')).catch(() => undefined);
  const poll = refreshFirstPage(client, inCollection, collectionPath, new AbortController().signal);
  const change = { collection: 'c1', included: false };
  const saving = new MutationObserver(client, collectionMutation(client, 'a1')).mutate(change);
  await reply('PUT', '/assets/a1/collections/c1', { ...details(false, []), collection_ids: [] });
  await saving;
  await reply('GET', '/assets/a1', details(false, ['c1']));
  await reply('GET', collectionPath, { items: [file()], next_cursor: null });
  await Promise.all([read, poll]);
  expect(client.getQueryData(['asset', 'a1'])).toMatchObject({ collection_ids: [] });
  expect(listed(client, inCollection)).toEqual([]);
});
