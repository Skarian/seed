import { tempStudio } from './fake-pool.js';
import { Mode } from '../shared/contracts/common.js';
import { it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, statSync, copyFileSync, readFileSync } from 'node:fs';
import sharp from 'sharp';
import { Media, transcode, verifyMediaTools } from '../server/library/media.js';
import { prepareReference } from '../server/library/prepare.js';
import { openDatabase } from '../server/core/db.js';
import { Diagnostics } from '../server/core/diagnostics.js';
import { isRecord, prepareStorage } from '../server/core/storage.js';
import path from 'node:path';
import { createApp } from '../server/app/http.js';
import { resolvePaths } from '../server/core/storage.js';
import { imageRequest } from '../server/requests/workflows.js';
import { loraRoute } from '../shared/workflows.js';
it('resumes a real tus upload and makes a verified original available', async () => {
  mkdirSync('.local/tests', { recursive: true });
  const root = mkdtempSync(path.resolve('.local/tests/media-'));
  const app = await createApp({
    paths: resolvePaths(root),
    port: 4317,
    webRoot: path.resolve('dist/web'),
  });
  await app.listen({ host: '127.0.0.1', port: 4317 });
  const origin = 'http://127.0.0.1:4317';
  const headers = { Origin: origin, 'Tus-Resumable': '1.0.0' };
  try {
    const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'green' } })
      .png()
      .toBuffer();
    const metadata = Object.entries({
      kind: 'image',
      filename: 'test.png',
      filetype: 'text/html',
      mode: 'sfw',
    })
      .map(([k, v]) => k + ' ' + Buffer.from(v).toString('base64'))
      .join(',');
    const start = await fetch(origin + '/api/v1/uploads', {
      method: 'POST',
      headers: { ...headers, 'Upload-Length': String(image.length), 'Upload-Metadata': metadata },
    });
    expect(start.status).toBe(201);
    const location = new URL(start.headers.get('location')!, origin).href;
    const content = origin + '/api/v1/assets/' + location.split('/').pop() + '/content';
    expect((await fetch(content)).status).toBe(409);
    for (const mode of Mode.enum.filter((value) => value !== 'sfw')) {
      for (const method of ['HEAD', 'DELETE'])
        expect(
          (await fetch(location, { method, headers: { ...headers, 'x-seed-mode': mode } })).status,
        ).toBe(404);
    }
    for (const [offset, chunk] of [
      [0, image.subarray(0, 32)],
      [32, image.subarray(32)],
    ] as const) {
      const patched = await fetch(location, {
        method: 'PATCH',
        headers: {
          ...headers,
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': String(offset),
        },
        body: chunk,
      });
      expect(patched.status).toBe(204);
      const head = await fetch(location, { method: 'HEAD', headers });
      expect(head.headers.get('upload-offset')).toBe(String(offset + chunk.length));
    }
    let asset: unknown;
    for (let i = 0; i < 30; i++) {
      asset = await (await fetch(origin + '/api/v1/assets/' + location.split('/').pop())).json();
      if (isRecord(asset) && asset.state === 'ready') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(asset).toMatchObject({ state: 'ready', kind: 'image', width: 1, height: 1 });
    const preview = path.join(
      resolvePaths(root).cache,
      'previews',
      location.split('/').pop() + '-384.webp',
    );
    expect((await sharp(readFileSync(preview)).metadata()).format).toBe('webp');
    expect(isRecord(asset) ? asset.sha256 : undefined).toMatch(/^[a-f0-9]{64}$/);
    expect((await fetch(content)).headers.get('content-type')).toBe('image/png');
    const cancelled = await fetch(origin + '/api/v1/uploads', {
      method: 'POST',
      headers: { ...headers, 'Upload-Length': '100', 'Upload-Metadata': metadata },
    });
    const cancelledLocation = new URL(cancelled.headers.get('location')!, origin).href;
    expect((await fetch(cancelledLocation, { method: 'DELETE', headers })).status).toBe(204);
    expect(
      await (await fetch(origin + '/api/v1/assets/' + cancelledLocation.split('/').pop())).json(),
    ).toMatchObject({ state: 'error' });
  } finally {
    await app.close();
    await new Promise((r) => setTimeout(r, 30));
    rmSync(root, { recursive: true, force: true });
  }
});
it('prepares oriented phone photos without stretching and expires abandoned reservations', async () => {
  const root = mkdtempSync(path.resolve('.local/tests/oriented-')),
    paths = resolvePaths(root);
  prepareStorage(paths);
  const db = openDatabase(paths.data),
    media = new Media(db, paths);
  try {
    const file = path.join(media.directory, 'photo');
    await sharp({ create: { width: 640, height: 320, channels: 3, background: 'red' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(file);
    db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
      'photo',
      'image',
      'photo.jpg',
      'media/originals/photo',
      JSON.stringify({ state: 'ready', sha256: 'a'.repeat(64) }),
      new Date().toISOString(),
    );
    const prepared = await prepareReference(
      media,
      { id: 'ref', asset_id: 'photo', kind: 'image', role: 'reference' },
      '16:9',
      5,
    );
    const info = await sharp(prepared.file).metadata();
    expect(info.width).toBe(320);
    expect(info.height).toBe(640);
    db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
      'old',
      'image',
      'old.png',
      'media/originals/old',
      JSON.stringify({ state: 'uploading', size: 100 }),
      new Date(Date.now() - 86400001).toISOString(),
    );
    await media.scan();
    expect(media.get('old')?.metadata.state).toBe('error');
  } finally {
    await media.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it('ends an upload with damaged details once, keeping its details', async () => {
  const root = mkdtempSync(path.resolve('.local/tests/damaged-upload-')),
    paths = resolvePaths(root);
  prepareStorage(paths);
  const db = openDatabase(paths.data),
    media = new Media(db, paths, new Diagnostics(db, paths));
  try {
    const insert = db.prepare(
      "INSERT INTO assets VALUES (?,'image','a.png','media/originals/a',?,?)",
    );
    insert.run(
      'damaged',
      JSON.stringify({ state: 'verifying', size: '100' }),
      new Date().toISOString(),
    );
    await media.scan();
    await media.scan();
    expect(db.prepare("SELECT metadata_json AS json FROM assets WHERE id='damaged'").get()).toEqual(
      {
        json: JSON.stringify({
          state: 'error',
          size: '100',
          error: 'The details of this upload are damaged. Choose the file again.',
        }),
      },
    );
    expect(db.prepare('SELECT operation, data_json FROM diagnostic_events').all()).toMatchObject([
      { operation: 'upload.damaged', data_json: expect.stringContaining('damaged') as unknown },
    ]);
  } finally {
    await media.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it('routes anchors through FL and mixed conditioning through Ref', () => {
  const request = imageRequest({
    workflow: 'reference-to-video',
    prompt: 'A scene',
    mode: 'nsfw',
    output: { aspect: '16:9', size: '768p', duration_seconds: 5 },
    references: [{ id: 'first', asset_id: 'asset', kind: 'image', role: 'last_frame' }],
  });
  expect(loraRoute(request)).toBe('fl');
  request.references?.unshift(
    { id: 'start', asset_id: 'asset', kind: 'image', role: 'first_frame' },
    { id: 'ref', asset_id: 'second', kind: 'image', role: 'reference' },
  );
  expect(loraRoute(request)).toBe('ref');
  expect(() =>
    imageRequest({ ...request, prompt: 'From <Picture 1> through <Picture 2> to <Picture 3>' }),
  ).toThrow('only the midpoint is <Picture 1>');
  expect(() => imageRequest({ ...request, prompt: 'Use [removed reference]' })).toThrow(
    'reference mention',
  );
  expect(
    imageRequest({
      ...request,
      prompt: 'From the first frame through <Picture 1> to the last frame',
    }).references,
  ).toHaveLength(3);
  expect(
    imageRequest({
      ...request,
      references: request.references?.slice(1, 2),
      prompt: 'Use <Picture 1>',
    }).prompt,
  ).toBe('Use <Picture 1>');
});

it('prepares a saved generation that has no upload state metadata', async () => {
  const root = mkdtempSync(path.resolve('.local/tests/gallery-')),
    paths = resolvePaths(root);
  prepareStorage(paths);
  const db = openDatabase(paths.data),
    media = new Media(db, paths);
  try {
    const file = path.join(paths.data, 'media/outputs/saved.png');
    mkdirSync(path.dirname(file), { recursive: true });
    await sharp({ create: { width: 64, height: 48, channels: 3, background: 'green' } })
      .png()
      .toFile(file);
    db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
      'saved',
      'image',
      'Saved image',
      'media/outputs/saved.png',
      JSON.stringify({ sha256: 'b'.repeat(64), mime_type: 'image/png', job_id: 'old-job' }),
      new Date().toISOString(),
    );
    const prepared = await prepareReference(
      media,
      { id: 'ref', asset_id: 'saved', kind: 'image', role: 'reference' },
      '16:9',
      5,
    );
    expect((await sharp(prepared.file).metadata()).format).toBe('png');
  } finally {
    await media.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('restores saved video metadata and prepares its soundtrack from the Library', async () => {
  const root = mkdtempSync(path.resolve('.local/tests/saved-video-')),
    paths = resolvePaths(root);
  prepareStorage(paths);
  const db = openDatabase(paths.data),
    media = new Media(db, paths);
  try {
    const file = path.join(media.directory, 'video.mp4');
    await transcode([
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=64x64:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=32000',
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      file,
    ]);
    db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
      'video',
      'video',
      'Video',
      'media/originals/video.mp4',
      JSON.stringify({ sha256: 'a'.repeat(64), mime_type: 'video/mp4' }),
      new Date().toISOString(),
    );
    expect((await media.describe('video'))?.metadata).toMatchObject({
      has_audio: true,
      width: 64,
      height: 64,
      duration: 3,
    });
    const prepared = await prepareReference(
      media,
      {
        id: 'video',
        asset_id: 'video',
        kind: 'video',
        role: 'reference',
        range: { start_seconds: 0, duration_seconds: 3 },
        include_audio: true,
      },
      '16:9',
      5,
    );
    expect(prepared.audio_file).toBeTruthy();
    expect(media.get('video')?.metadata.has_audio).toBe(true);
    for (const id of ['clip', 'blocked']) {
      copyFileSync(file, path.join(media.directory, id));
      db.prepare("INSERT INTO assets VALUES (?,'video',?,?,?,?)").run(
        id,
        id,
        'media/originals/' + id,
        JSON.stringify({ state: 'verifying', size: statSync(file).size }),
        new Date().toISOString(),
      );
      const target = path.join(paths.cache, 'previews', id + '-384.webp');
      if (id === 'blocked') mkdirSync(target + '.part', { recursive: true });
      await media.scan();
      expect(media.get(id)?.metadata.state).toBe('ready');
    }
    const preview = path.join(paths.cache, 'previews', 'clip-384.webp');
    expect((await sharp(readFileSync(preview)).metadata()).format).toBe('webp');
    expect(media.get('clip')?.metadata).toHaveProperty(
      'dominant_color',
      expect.stringMatching(/^rgb/),
    );
  } finally {
    await media.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it('reports missing media executables before startup', async () => {
  await expect(verifyMediaTools('missing-ffmpeg-fixture')).rejects.toThrow(
    'install scripts enabled',
  );
  await verifyMediaTools();
});

it('identifies invalid fields without echoing submitted text or file names', async () => {
  const { root, paths } = tempStudio('private-http-');
  const host = '127.0.0.1:4311';
  const app = await createApp({ paths, port: 4311, webRoot: path.resolve('dist/web') });
  try {
    const marker = 'privateHttp7462';
    const headers = { host, origin: 'http://' + host, 'idempotency-key': 'private-field-fixture' };
    for (const [extra, field] of [
      [{ note: marker.repeat(300) }, 'note'],
      [{ loras: [{ name: marker }] }, 'LoRA'],
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs',
        headers,
        payload: {
          workflow: 'text-to-image',
          prompt: marker,
          mode: 'sfw',
          output: { aspect: '16:9', size: 'image-768' },
          ...extra,
        },
      });
      expect(response.statusCode).toBe(409);
      expect(response.body).toContain(field);
      expect(response.body).not.toContain(marker);
    }
    const create = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/collections',
        headers,
        payload: { mode: 'sfw', name: marker },
      });
    expect((await create()).statusCode).toBe(201);
    const duplicate = await create();
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.body).not.toContain(marker);
    const upload = await app.inject({
      method: 'POST',
      url: '/api/v1/uploads',
      headers: {
        ...headers,
        'tus-resumable': '1.0.0',
        'upload-length': '1',
        'upload-metadata': 'filename ' + Buffer.from(marker).toString('base64'),
      },
    });
    expect(upload.statusCode).toBe(400);
    expect(upload.body).not.toContain(marker);
    expect(upload.body).toContain('Choose a supported media file.');
    expect(JSON.stringify(app.seedDiagnostics.events())).not.toContain(marker);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
