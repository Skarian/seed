import { Mode } from '../shared/contracts/common.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app/http.js';
import { openDatabase } from '../server/core/db.js';
import { resolvePaths } from '../server/core/storage.js';
import type { AssetCollection, CollectionList, LibraryPage } from '../shared/contracts/library.js';

let app: Awaited<ReturnType<typeof createApp>>, db: ReturnType<typeof openDatabase>, root: string;
const host = '127.0.0.1:4311',
  headers = { host, origin: `http://${host}` };
beforeEach(async () => {
  mkdirSync('.local/tests', { recursive: true });
  root = mkdtempSync(path.resolve('.local/tests/asset-organization-'));
  app = await createApp({ paths: resolvePaths(root), port: 4311 });
  db = openDatabase(resolvePaths(root).data);
});
afterEach(async () => {
  db.close();
  await app.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  rmSync(root, { recursive: true, force: true });
});
function asset(
  id: string,
  kind = 'image',
  metadata: Record<string, unknown> = {},
  createdAt = '2026-09-26T00:00:00Z',
) {
  const relative = `media/outputs/${id}.png`,
    file = path.join(resolvePaths(root).data, relative);
  writeFileSync(file, 'saved media');
  db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
    id,
    kind,
    id,
    relative,
    JSON.stringify(metadata),
    createdAt,
  );
  return file;
}
/** A same-origin mutation of `/api/v1/<url>`, unless other request headers are given. */
const send = (
  method: 'POST' | 'PUT' | 'PATCH',
  url: string,
  payload: object,
  sent: Record<string, string> = headers,
) => app.inject({ method, url: '/api/v1/' + url, headers: sent, payload });
async function createCollection(name = 'Ideas', mode = 'sfw') {
  const result = await send('POST', 'collections', { name, mode });
  expect(result.statusCode, result.body).toBe(201);
  return result.json<AssetCollection>();
}
const favorite = (id: string, value = true) =>
  send('PUT', `assets/${id}/favorite`, { favorite: value });
const include = (id: string, collectionId: string, included = true) =>
  send('PUT', `assets/${id}/collections/${collectionId}`, { included });
const organization = (id: string) =>
  app.inject({ url: `/api/v1/assets/${id}/organization`, headers: { host } });
const listing = (query = '') => app.inject({ url: '/api/v1/assets' + query, headers: { host } });

const select = (action: string, token?: string, mode = 'sfw') =>
  send('POST', 'assets/selection', { action, mode, token, visible: [] });
it('skips active inputs and unfinished outputs, and updates completed owners', async () => {
  const input = asset('input'),
    saving = asset('saving'),
    first = asset('first'),
    second = asset('second');
  const time = '2026-09-25T00:00:00Z';
  for (const state of ['needs_attention', 'completed']) {
    const job = {
      id: state,
      state,
      request: {
        workflow: 'image-to-image',
        mode: 'sfw',
        prompt: 'Fixture',
        count: 1,
        seed: '42',
        references: [{ id: 'input', asset_id: 'input', kind: 'image', role: 'source' }],
        output: { aspect: 'source', size: 'image-768' },
      },
      outputs: state === 'completed' ? ['first', 'second'] : ['saving'],
      created_at: time,
      updated_at: time,
      seed: '42',
      submission_id: state,
      submission_index: 0,
      error: null,
    };
    db.prepare('INSERT INTO submissions VALUES (?,?,?)').run(state, state, '{}');
    const insert = db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)');
    insert.run(state, job.request.workflow, state, JSON.stringify(job), time, time, state, 0);
  }

  asset('unsafe');
  db.exec("UPDATE assets SET relative_path='../outside' WHERE id='unsafe'");
  // Simulate one selected row disappearing before its turn, in either scan order.
  db.exec(`INSERT INTO assets VALUES ('a','image','a','a','{}','2026'),('b','image','b','b','{}','2026');
    CREATE TRIGGER gone AFTER DELETE ON assets WHEN OLD.id IN ('a','b')
    BEGIN DELETE FROM assets WHERE id IN ('a','b'); END;`);
  const { token } = (await select('all')).json<{ token: string }>();
  expect((await select('delete', token)).json()).toMatchObject({
    count: 3,
    inUse: ['input', 'saving'],
    failed: ['unsafe'],
  });
  const history = db.prepare(
    "SELECT json_extract(snapshot_json,'$.deleted_outputs') FROM jobs WHERE id='completed'",
  );
  expect(history.pluck().get()).toBe('["first","second"]');
  await expect
    .poll(() => [input, saving, first, second].map((file) => existsSync(file)))
    .toEqual([true, true, false, false]);
});
it('resumes unfinished file cleanup on startup', async () => {
  const original = asset('queued');
  db.exec('INSERT INTO pending_unlinks SELECT relative_path FROM assets; DELETE FROM assets');
  await app.close();
  app = await createApp({ paths: resolvePaths(root), port: 4311 });
  await app.ready();
  await expect.poll(() => existsSync(original)).toBe(false);
});
it('consumes a 100k selection once, leaving later arrivals and other modes alone', async () => {
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
    INSERT INTO assets SELECT 'id-'||i,'image','Fixture','media/originals/'||i,'{}','2026-09-01' FROM n`);
  asset('other', 'image', { mode: 'nsfw' });

  const { token, count } = (await select('all')).json<{ token: string; count: number }>();
  expect(count).toBe(100000);
  asset('later');
  expect((await select('delete', token, 'nsfw')).statusCode).toBe(404);
  const result = await select('delete', token);
  expect(result.json()).toEqual({ count, inUse: [], failed: [] });
  expect((await select('delete', token)).statusCode).toBe(404);
  expect(db.prepare('SELECT id FROM assets ORDER BY id').pluck().all()).toEqual(['later', 'other']);
  expect(db.prepare('SELECT count(*) FROM pending_unlinks').pluck().get()).toBeGreaterThan(0);
}, 30000);

describe('asset favorites and collections', () => {
  it('persists explicit favorite and membership setters without changing saved files or metadata', async () => {
    const file = asset('one'),
      collection = await createCollection('  Ideas  ');
    expect(collection).toMatchObject({ name: 'Ideas', mode: 'sfw', count: 0 });
    expect((await organization('one')).json()).toEqual({
      id: 'one',
      mode: 'sfw',
      favorite: false,
      collection_ids: [],
    });
    for (let i = 0; i < 2; i++) {
      expect((await favorite('one')).json()).toEqual({ id: 'one', favorite: true });
      expect((await include('one', collection.id)).json()).toEqual({
        id: 'one',
        mode: 'sfw',
        favorite: true,
        collection_ids: [collection.id],
      });
    }
    expect(
      (await app.inject({ url: '/api/v1/assets/one', headers: { host } })).json(),
    ).toMatchObject({ favorite: true, collection_ids: [collection.id], mode: 'sfw' });
    expect((await listing()).json<LibraryPage>().items[0]?.favorite).toBe(true);
    expect(
      (await app.inject({ url: '/api/v1/collections', headers: { host } })).json<CollectionList>()
        .items[0]?.count,
    ).toBe(1);
    expect(db.prepare('SELECT metadata_json FROM assets WHERE id=?').get('one')).toEqual({
      metadata_json: '{}',
    });
    db.close();
    await app.close();
    app = await createApp({ paths: resolvePaths(root), port: 4311 });
    db = openDatabase(resolvePaths(root).data);
    expect((await organization('one')).json()).toMatchObject({
      favorite: true,
      collection_ids: [collection.id],
    });
    expect(readFileSync(file, 'utf8')).toBe('saved media');
    for (let i = 0; i < 2; i++) {
      expect((await favorite('one', false)).statusCode).toBe(200);
      expect((await include('one', collection.id, false)).statusCode).toBe(200);
    }
    expect((await organization('one')).json()).toMatchObject({
      favorite: false,
      collection_ids: [],
    });
  });

  it('filters favorites, collection, type and mode before pagination, retaining an unfavorited cursor', async () => {
    const collection = await createCollection();
    for (let i = 0; i < 54; i++) {
      const id = 'image-' + String(i).padStart(2, '0');
      asset(id);
      await favorite(id);
      await include(id, collection.id);
    }
    asset('newer-not-favorite', 'image', {}, '2026-09-27T00:00:00Z');
    await include('newer-not-favorite', collection.id);
    asset('video', 'video');
    await favorite('video');
    await include('video', collection.id);
    asset('other-mode', 'image', { mode: 'nsfw' });
    expect((await favorite('other-mode')).statusCode).toBe(404);
    db.prepare('INSERT INTO asset_favorites VALUES (?)').run('other-mode');
    const query = `?mode=sfw&kind=image&favorites=true&collection_id=${collection.id}`;
    const first = (await listing(query)).json<LibraryPage>();
    expect(first.items).toHaveLength(50);
    expect(first.items[0]?.id).toBe('image-53');
    expect(
      first.items.every((item) => item.favorite && item.kind === 'image' && item.mode === 'sfw'),
    ).toBe(true);
    await favorite(String(first.next_cursor), false);
    await include(String(first.next_cursor), collection.id, false);
    const next = (await listing(query + '&cursor=' + first.next_cursor)).json<LibraryPage>();
    expect(next.items.map((item) => item.id)).toEqual([
      'image-03',
      'image-02',
      'image-01',
      'image-00',
    ]);
    expect(next.next_cursor).toBeNull();
    expect(
      (await listing('?mode=sfw&kind=video&favorites=true'))
        .json<LibraryPage>()
        .items.map((item) => item.id),
    ).toEqual(['video']);
    expect(
      (await listing('?mode=nsfw&favorites=true')).json<LibraryPage>().items.map((item) => item.id),
    ).toEqual(['other-mode']);
    expect(
      (await listing('?favorites=false'))
        .json<LibraryPage>()
        .items.some((item) => item.id === 'newer-not-favorite'),
    ).toBe(true);
  });

  it('enforces collection names and mode boundaries', async () => {
    const standard = await createCollection('Ideas'),
      second = await createCollection(
        'ideas',
        Mode.enum.find((value) => value !== 'sfw'),
      );
    expect((await send('POST', 'collections', { name: ' IDEAS ', mode: 'sfw' })).statusCode).toBe(
      409,
    );
    for (const name of ['  ', 'x'.repeat(81)])
      expect((await send('POST', 'collections', { name, mode: 'sfw' })).statusCode).toBe(400);
    const unicode = await createCollection('ÉTUDES');
    expect((await send('POST', 'collections', { name: 'études', mode: 'sfw' })).statusCode).toBe(
      409,
    );
    expect((await send('PATCH', 'collections/' + unicode.id, { name: 'ideas' })).statusCode).toBe(
      409,
    );
    expect(
      (
        await send('PATCH', 'collections/' + standard.id, { name: '  Favorites to print  ' })
      ).json(),
    ).toMatchObject({ name: 'Favorites to print' });
    asset('frame', 'image', { mode: 'nsfw' });
    for (const target of [standard, second])
      expect((await include('frame', target.id)).statusCode).toBe(404);
    expect((await send('PATCH', 'collections/' + second.id, { name: 'Changed' })).statusCode).toBe(
      404,
    );
    expect(
      (await listing('?mode=sfw&collection_id=' + second.id)).json<LibraryPage>().items,
    ).toEqual([]);
    expect(
      (await app.inject({ url: '/api/v1/collections?mode=sfw', headers: { host } }))
        .json<CollectionList>()
        .items.map((item) => item.id),
    ).not.toContain(second.id);
    expect(
      (
        await app.inject({ url: '/api/v1/collections?mode=nsfw', headers: { host } })
      ).json<CollectionList>().items,
    ).toEqual([second]);
  });

  it('deletes collection associations only, and cascades asset deletion', async () => {
    const file = asset('one'),
      collection = await createCollection();
    await favorite('one');
    await include('one', collection.id);
    for (let i = 0; i < 2; i++)
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: '/api/v1/collections/' + collection.id,
            headers,
          })
        ).statusCode,
      ).toBe(204);
    expect(existsSync(file)).toBe(true);
    expect((await organization('one')).json()).toMatchObject({
      favorite: true,
      collection_ids: [],
    });
    const remaining = await createCollection();
    await include('one', remaining.id);
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/v1/assets/one', headers })).statusCode,
    ).toBe(204);
    expect(existsSync(file)).toBe(false);
    const frameFile = asset('frame');
    await favorite('frame');
    await include('frame', remaining.id);
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/v1/assets/frame', headers })).statusCode,
    ).toBe(204);
    expect(existsSync(frameFile)).toBe(false);
    expect(db.prepare('SELECT * FROM asset_favorites').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM collection_assets').all()).toEqual([]);
    expect(
      (await app.inject({ url: '/api/v1/collections', headers: { host } })).json<CollectionList>()
        .items,
    ).toEqual([{ ...remaining, count: 0 }]);
  });

  it('rejects missing and unready assets and malformed or cross-origin mutations', async () => {
    const collection = await createCollection();
    asset('ready');
    asset('upload', 'image', { state: 'uploading' });
    expect((await favorite('missing')).statusCode).toBe(404);
    expect((await organization('missing')).statusCode).toBe(404);
    expect((await include('ready', 'missing')).statusCode).toBe(404);
    expect((await favorite('upload')).statusCode).toBe(409);
    expect((await include('upload', collection.id)).statusCode).toBe(409);
    expect((await organization('upload')).statusCode).toBe(409);
    expect((await app.inject({ url: '/api/v1/assets/upload', headers: { host } })).statusCode).toBe(
      200,
    );
    expect(
      (await send('PUT', 'assets/ready/favorite', { favorite: true }, { host })).statusCode,
    ).toBe(403);
    expect(
      (
        await send(
          'POST',
          'collections',
          { name: 'Bad', mode: 'sfw' },
          { host, origin: 'https://evil.test' },
        )
      ).statusCode,
    ).toBe(403);
    for (const payload of [{}, { favorite: 'not-a-boolean' }, { favorite: true, extra: 'x' }])
      expect((await send('PUT', 'assets/ready/favorite', payload)).statusCode).toBe(400);
    expect(
      (await send('PUT', `assets/ready/collections/${collection.id}`, { included: 'wrong' }))
        .statusCode,
    ).toBe(400);
    expect((await send('PATCH', 'collections/missing', { name: 'Name' })).statusCode).toBe(404);
    expect((await listing('?favorites=wrong')).statusCode).toBe(400);
    asset('pending', 'image', { state: 'verifying' });
    expect((await favorite('pending')).statusCode).toBe(409);
  });

  it('keeps the Library working around assets with damaged details, reporting each once by id', async () => {
    asset('good');
    asset('truncated');
    asset('array');
    const unreadable = '{"prompt":"Private words';
    db.prepare("UPDATE assets SET metadata_json=? WHERE id='truncated'").run(unreadable);
    db.prepare("UPDATE assets SET metadata_json='[1]' WHERE id='array'").run();
    const collection = await createCollection();
    db.prepare('INSERT INTO collection_assets VALUES (?,?)').run(collection.id, 'truncated');
    db.prepare('INSERT INTO asset_favorites VALUES (?)').run('truncated');

    for (const query of ['', '?favorites=true', `?collection_id=${collection.id}`]) {
      const page = await listing(query);
      expect(page.statusCode, page.body).toBe(200);
      expect(page.json<LibraryPage>().items.every((item) => item.id === 'good')).toBe(true);
    }
    const counts = await app.inject({ url: '/api/v1/collections?mode=sfw', headers: { host } });
    expect(counts.json<CollectionList>().items).toMatchObject([{ id: collection.id, count: 0 }]);
    for (const id of ['truncated', 'array']) {
      expect((await organization(id)).statusCode).toBe(409);
      expect((await favorite(id)).statusCode).toBe(409);
      for (let i = 0; i < 2; i++)
        for (const url of [`/api/v1/assets/${id}`, `/api/v1/assets/${id}/content`]) {
          const read = await app.inject({ url, headers: { host } });
          expect(read.statusCode, url).toBe(409);
          expect(read.json()).toMatchObject({
            error: {
              code: 'asset_damaged',
              message: 'The details of this saved file are damaged.',
            },
          });
        }
    }
    expect((await app.inject({ url: '/api/v1/assets/good', headers: { host } })).statusCode).toBe(
      200,
    );
    const events = db
      .prepare<[], { data_json: string }>(
        "SELECT data_json FROM diagnostic_events WHERE operation='asset.damaged' ORDER BY id",
      )
      .all();
    expect(events.map((e) => JSON.parse(e.data_json) as unknown)).toEqual([
      { asset_id: 'truncated', error: 'The details of a saved file are damaged.' },
      { asset_id: 'array', error: 'The details of a saved file are damaged.' },
    ]);
    expect(JSON.stringify(events)).not.toContain('Private words');
  });
});
