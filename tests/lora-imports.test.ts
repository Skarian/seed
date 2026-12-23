import { it, expect, vi, afterEach } from 'vitest';
import { rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { Loras } from '../server/loras/loras.js';
import { LoraImports, civitaiLocation } from '../server/loras/imports.js';
import { credentialFields } from '../server/core/credential-store.js';
import { tempStudio } from './fake-pool.js';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const { root, paths } = tempStudio('source-import-');
  roots.push(root);
  writeFileSync(
    path.join(paths.config, 'credentials.json'),
    JSON.stringify({
      ...Object.fromEntries(Object.keys(credentialFields).map((k) => [k, null])),
      civitaiKey: 'fixture-civitai',
    }),
  );
  const version = {
    id: 10,
    modelId: 5,
    name: 'v1',
    baseModel: 'Krea 2',
    model: { name: 'Watercolor', type: 'LORA' },
    trainedWords: ['watercolor'],
    files: [
      {
        id: 20,
        name: 'arbitrary.safetensors',
        sizeKB: 1024,
        hashes: { SHA256: 'a'.repeat(64) },
        downloadUrl: 'https://civitai.com/api/download/models/10?format=SafeTensor',
      },
    ],
  };
  const fetcher = vi.fn<typeof fetch>((url, init) => {
    expect(url instanceof Request ? url.url : url.toString()).toBe(
      'https://civitai.com/api/v1/model-versions/10',
    );
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-civitai');
    return Promise.resolve(Response.json(version));
  });
  const loras = new Loras(paths),
    imports = new LoraImports(paths, loras, fetcher);
  const input = {
    version_id: 10,
    files: [{ file_id: 20, route: 'image' }],
    mode: 'sfw',
    name: 'Watercolor',
    description: 'Gentle color',
    default_scale: 0.8,
    trigger_words: ['watercolor'],
  };
  return { root, paths, version, fetcher, loras, imports, input };
}
it('only accepts supported Civitai page URLs', () => {
  expect(civitaiLocation('https://civitai.com/models/5?modelVersionId=10')).toEqual({
    modelId: 5,
    versionId: 10,
  });
  for (const url of [
    'http://civitai.com/models/1',
    'https://evil.test/models/1',
    'https://civitai.com@evil.test/models/1',
  ])
    expect(() => civitaiLocation(url)).toThrow('Use an HTTPS Civitai model URL.');
  expect(() => civitaiLocation('https://civitai.com/api/v1/me')).toThrow(
    'Choose a Civitai model or model-version page.',
  );
});
it('previews a model page whose versions omit modelId and carry odd files', async () => {
  const f = fixture();
  const { id, name, baseModel, trainedWords, files } = f.version;
  const odd = [
    { id: 21, name: 'sizeless.safetensors', hashes: { SHA256: 'b'.repeat(64) } },
    { id: '22', name: 'text-id.safetensors', sizeKB: 1 },
    { id: 23, name: 'hashless.safetensors', sizeKB: '1024', hashes: null },
  ];
  // Civitai's /models/:id lists each version without its modelId or model.
  const model = {
    id: 5,
    ...f.version.model,
    modelVersions: [
      { id, name, baseModel, trainedWords: [...trainedWords, 7], files: [...files, ...odd] },
      { name: 'idless' },
    ],
  };
  f.fetcher.mockImplementationOnce(() => Promise.resolve(Response.json(model)));
  const preview = await f.imports.inspect('https://civitai.com/models/5');
  expect(preview.versions).toHaveLength(1);
  expect(preview.versions[0]).toMatchObject({
    id: 10,
    family: 'krea2',
    trigger_words: ['watercolor'],
  });
  expect(preview.versions[0]!.files).toEqual([
    { id: 20, name: 'arbitrary.safetensors', size_bytes: 1024 ** 2, supported: true },
    { id: 21, name: 'sizeless.safetensors', size_bytes: 0, supported: false },
    { id: 23, name: 'hashless.safetensors', size_bytes: 1024 ** 2, supported: false },
  ]);
});
it('Apply pins metadata without downloading, uploading, or creating local adapter files', async () => {
  const f = fixture();
  const preview = await f.imports.inspect('https://civitai.com/models/5?modelVersionId=10');
  expect(preview.versions[0]!.family).toBe('krea2');
  const activity = await f.imports.add(f.input);
  expect(activity.state).toBe('ready');
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(existsSync(path.join(f.paths.data, 'loras'))).toBe(false);
  const entry = f.loras.list('sfw')[0]!;
  expect(entry).toMatchObject({
    name: 'Watercolor',
    availability: 'all',
    source_status: 'ready',
    compatibility: 'untested',
  });
  expect(entry).not.toHaveProperty('file');
  expect(f.loras.manifestSources('image')).toMatchObject([
    {
      name: 'Watercolor',
      revision: 'a'.repeat(64),
      path: `loras/seed-${'a'.repeat(64)}.safetensors`,
      source: { model_id: 5, version_id: 10, file_id: 20 },
    },
  ]);
  expect(f.loras.manifestSources('video')).toEqual([]);
  expect(f.loras.list('nsfw')).toHaveLength(1);
  expect(JSON.stringify(activity)).not.toContain('fixture-civitai');
  await f.imports.close();
});
it('supports explicit mapping of one file to both video workflows without guessing names', async () => {
  const f = fixture();
  f.version.baseModel = 'MiniMax H3';
  const input = {
    ...f.input,
    files: [
      { file_id: 20, route: 'fl' },
      { file_id: 20, route: 'ref' },
    ],
  };
  await f.imports.add(input);
  expect(f.loras.groups('sfw')).toHaveLength(1);
  expect(f.loras.groups('sfw')[0]!.files.map((file) => file.route)).toEqual(['fl', 'ref']);
  expect(f.loras.manifestSources('video')).toHaveLength(2);
  await expect(
    f.imports.add({
      ...input,
      files: [
        { file_id: 20, route: 'fl' },
        { file_id: 20, route: 'fl' },
      ],
    }),
  ).rejects.toThrow('one file');
  await expect(
    f.imports.add({ ...input, files: [{ file_id: 20, route: 'image' }] }),
  ).rejects.toThrow('one file');
});
it('rejects unsupported families, missing hashes, invalid source hosts and wrong version responses atomically', async () => {
  const f = fixture();
  await f.imports.add(f.input);
  const original = f.loras.all();
  f.version.baseModel = 'Other';
  await expect(f.imports.add(f.input)).rejects.toThrow('not supported');
  f.version.baseModel = 'Krea 2';
  f.version.files[0]!.hashes.SHA256 = 'invalid';
  await expect(f.imports.add(f.input)).rejects.toThrow('checksum');
  f.version.files[0]!.hashes.SHA256 = 'a'.repeat(64);
  f.version.files[0]!.downloadUrl = 'https://evil.test/file';
  await expect(f.imports.add(f.input)).rejects.toThrow('unsupported adapter source');
  f.version.id = 11;
  await expect(f.imports.add(f.input)).rejects.toThrow('different model version');
  expect(f.loras.all()).toEqual(original);
});
it('strips token query strings and preserves only immutable download selectors', async () => {
  const f = fixture();
  // Consecutive unsupported keys: deleting while iterating would skip the second.
  f.version.files[0]!.downloadUrl += '&token=private-token&signature=private-sig&fp=bf16';
  await f.imports.add(f.input);
  const stored = readFileSync(path.join(f.paths.config, 'loras.json'), 'utf8');
  expect(stored).not.toContain('private-token');
  expect(stored).not.toContain('private-sig');
  expect(f.loras.manifestSources('image')[0]!.url).toBe(
    'https://civitai.com/api/download/models/10?fileId=20',
  );
});
it('pins different files from the same Civitai version to distinct worker URLs', async () => {
  const f = fixture();
  f.version.baseModel = 'MiniMax H3';
  f.version.files[0]!.downloadUrl = 'https://civitai.com/api/download/models/10';
  f.version.files.push({
    ...f.version.files[0]!,
    id: 21,
    name: 'second.safetensors',
    hashes: { SHA256: 'b'.repeat(64) },
  });
  await f.imports.add({
    ...f.input,
    files: [
      { file_id: 20, route: 'fl' },
      { file_id: 21, route: 'ref' },
    ],
  });
  expect(f.loras.manifestSources('video').map((s) => s.url)).toEqual([
    'https://civitai.com/api/download/models/10?fileId=20',
    'https://civitai.com/api/download/models/10?fileId=21',
  ]);
});
it('edits metadata and mappings for later launches while old launch snapshots stay immutable', async () => {
  const f = fixture();
  f.version.baseModel = 'MiniMax H3';
  await f.imports.add({ ...f.input, files: [{ file_id: 20, route: 'fl' }] });
  const before = f.loras.manifestSources('video'),
    group = f.loras.groups('sfw')[0]!;
  f.imports.edit(group.id, {
    ...f.input,
    name: 'Changed',
    files: [{ id: group.files[0]!.id, route: 'ref' }],
    enabled: true,
  });
  expect(before[0]).toMatchObject({ name: 'Watercolor', route: 'fl' });
  expect(f.loras.manifestSources('video')[0]).toMatchObject({
    name: 'Changed',
    route: 'ref',
    revision: 'a'.repeat(64),
  });
  const current = f.loras.groups('sfw')[0]!;
  f.imports.edit(current.id, {
    ...f.input,
    files: current.files.map((file) => ({ id: file.id, route: file.route })),
    enabled: false,
  });
  expect(f.loras.manifestSources('video')).toEqual([]);
});
it('standard sources are visible in both modes and private catalog entries retain visibility rules', async () => {
  const f = fixture();
  await f.imports.add({ ...f.input, mode: 'nsfw' });
  expect(f.loras.list('sfw')).toEqual([]);
  expect(f.imports.list('sfw')).toEqual([]);
  expect(f.loras.list('nsfw')).toHaveLength(1);
  expect(f.loras.manifestSources('image')).toHaveLength(1);
});
it('deletes all mappings in a group without changing other modes, worker snapshots or history', async () => {
  const f = fixture();
  f.version.baseModel = 'MiniMax H3';
  const input = {
    ...f.input,
    files: [
      { file_id: 20, route: 'fl' },
      { file_id: 20, route: 'ref' },
    ],
  };
  await f.imports.add(input);
  const group = f.loras.groups('sfw')[0]!,
    snapshot = f.loras.manifestSources('video');
  // Editing away one mapping leaves a superseded entry that deletion must remove too.
  f.imports.edit(group.id, {
    ...input,
    enabled: false,
    files: [{ id: group.files[1]!.id, route: 'ref' }],
  });
  await f.imports.add({ ...input, mode: 'nsfw' });
  const history = f.imports.list('nsfw'),
    privateGroup = f.loras.groups('nsfw').find((g) => g.availability === 'spicy')!;
  f.loras.deleteGroup(group.id);
  const restored = new Loras(f.paths);
  expect(restored.groups('sfw')).toEqual([]);
  expect(restored.groups('nsfw')).toEqual([privateGroup]);
  expect(restored.all()).toHaveLength(2);
  expect(restored.manifestSources('video').map((l) => l.id)).toEqual(
    privateGroup.files.map((file) => file.id),
  );
  expect(() =>
    restored.resolve([{ id: snapshot[0]!.id, revision: snapshot[0]!.revision, scale: 1 }], 'fl'),
  ).toThrow('LoRA version or model variant does not match');
  restored.markVerified(
    [{ id: snapshot[0]!.id, revision: snapshot[0]!.revision, scale: 1 }],
    'old-job',
    'worker:existing',
  );
  expect(restored.groups('sfw')).toEqual([]);
  expect(snapshot.map((l) => l.route)).toEqual(['fl', 'ref']);
  expect(f.imports.list('nsfw')).toEqual(history);
  restored.deleteGroup(group.id); // Repeated requests are harmless.
  await f.imports.add(input);
  expect(restored.groups('sfw')[0]!.files).toHaveLength(2);
});
it('removes catalog entries without deleting local binaries or unrelated entries', () => {
  const f = fixture(),
    binary = path.join(f.paths.data, 'original.safetensors');
  writeFileSync(binary, 'keep');
  const entry = {
    id: 'legacy',
    name: 'Legacy',
    revision: 'a'.repeat(64),
    route: 'image',
    file: binary,
    format: 'lora',
    compatibility: 'untested',
  };
  writeFileSync(
    path.join(f.paths.config, 'loras.json'),
    JSON.stringify([entry, { ...entry, id: 'other' }]),
  );
  f.loras.deleteGroup('legacy');
  expect(f.loras.all().map((l) => l.id)).toEqual(['other']);
  expect(readFileSync(binary, 'utf8')).toBe('keep');
});

it('keeps H3 Image adapters on the edit route even when video uses the same tensor layout', async () => {
  const f = fixture();
  f.version.baseModel = 'MiniMax H3 Image';
  const input = { ...f.input, files: [{ file_id: 20, route: 'edit' }] };
  await f.imports.add(input);
  expect(f.loras.groups('sfw')).toMatchObject([{ family: 'h3image' }]);
  expect(f.loras.manifestSources('image')).toMatchObject([{ route: 'edit' }]);
  expect(f.loras.manifestSources('video')).toEqual([]);
  await expect(f.imports.add(f.input)).rejects.toThrow('one file');
  f.version.baseModel = 'MiniMax H3';
  await expect(f.imports.add(input)).rejects.toThrow('one file');
  await f.imports.close();
});
