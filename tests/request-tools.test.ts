// The request tool adapter: flat tool settings, inputs and resolution ownership.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { validateToolCall } from '@earendil-works/pi-ai';
import { prepareToolRequest, requestToolResultError } from '../server/chat/request-tools.js';
import { requestTools } from '../server/chat/request-actions.js';
import { loraEntry } from './local-fixture.js';
import { requestToolRules, requestToolSchemas } from '../server/chat/prompts.js';
import { ToolRequestError } from '../server/chat/tool-inputs.js';
import { imageRequest } from '../server/requests/workflows.js';
import { VideoRequestError } from '../server/requests/video.js';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  editTool,
  thrown,
  toolBase as base,
  toolContext as context,
  withChats,
} from './chat-fixture.js';

const previous = () => prepareToolRequest(context, base);
afterEach(() => vi.unstubAllEnvs());
describe('simple request adapter', () => {
  it('defaults new videos to 20 steps, preserves omitted steps on edits, and validates explicit choices', () => {
    const original = previous();
    expect(original.steps).toBe(20);
    const selected = editTool(original, { request_id: 'card', steps: 15 });
    expect(selected.steps).toBe(15);
    expect(editTool(selected, { request_id: 'card', note: 'Keep settings' }).steps).toBe(15);
    expect(() => editTool(selected, { request_id: 'card', steps: 8 })).toThrow(/steps/);
    expect(requestToolSchemas('text-to-video', 'sfw').create.properties.steps).toMatchObject({
      enum: [10, 15, 20, 30],
    });
    expect(requestToolSchemas('text-to-image', 'sfw').create.properties.steps).toBeUndefined();
  });
  it('supports model-editable settings and generates ids from supplied handles', () => {
    const result = prepareToolRequest(context, {
      ...base,
      prompt: '<Picture 1> speaks.',
      batch_size: 3,
      seed: '42',
      aspect_ratio: '9:16',
      duration_seconds: 15,
      audio_output: 'silent',
      note: 'Save this note',
    });
    expect(result).toMatchObject({
      count: 3,
      seed: '42',
      note: 'Save this note',
      output: { aspect: '9:16', size: '768p', duration_seconds: 15, format: 'video' },
      audio: { output: 'silent' },
      references: [
        { id: 'image1', asset_id: 'image-a', kind: 'image', role: 'reference' },
        { id: 'video1', kind: 'video', range: { start_seconds: 0, duration_seconds: 3 } },
      ],
    });
  });
  it('edits one duration without losing aspect,size,inputs,note,or source settings', () => {
    const original = { ...previous(), note: 'keep' };
    const copy = structuredClone(original);
    const result = editTool(original, { request_id: 'card', duration_seconds: 9 });
    expect(result).toEqual({ ...original, output: { ...original.output, duration_seconds: 9 } });
    expect(original).toEqual(copy);
  });
  it('updates a single input property while keeping other input fields by id', () => {
    const original = previous();
    const result = editTool(original, {
      inputs: [{ id: 'image1' }, { id: 'video1', duration_seconds: 4 }],
    });
    expect(result.references![1]).toEqual({
      ...original.references![1],
      range: { start_seconds: 0, duration_seconds: 4 },
    });
  });
  it('remaps unchanged prompt by input identity on reorder and rejects removed mentioned input', () => {
    const original = prepareToolRequest(context, {
      prompt: '<Picture 1> meets <Picture 2>.',
      inputs: [{ asset: 'image1' }, { asset: 'image2' }],
    });
    expect(editTool(original, { inputs: [{ id: 'image2' }, { id: 'image1' }] }).prompt).toBe(
      '<Picture 2> meets <Picture 1>.',
    );
    expect(() => editTool(original, { inputs: [{ id: 'image2' }] })).toThrow(
      'no longer has the same input',
    );
  });
  it('validates a simultaneous prompt and input edit against the final inputs', () => {
    const original = previous();
    const result = editTool(original, { prompt: '<Picture 1> walks.', inputs: [{ id: 'image1' }] });
    expect(result.references).toHaveLength(1);
    expect(result.prompt).toBe('<Picture 1> walks.');
  });
  it('reports independent role,clip,and quality problems together without irrelevant revise advice', () => {
    const error = thrown(ToolRequestError, () =>
      prepareToolRequest(context, {
        prompt: 'Scene.',
        size: '720p',
        inputs: [{ asset: 'video1', role: 'first_frame', duration_seconds: 1 }],
      }),
    );
    const result = requestToolResultError(error, 'create');
    expect(result.saved).toBe(false);
    expect(result.errors.map((e) => e.field)).toEqual(
      expect.arrayContaining([
        'inputs[0].role',
        'inputs[0].start_seconds',
        'inputs[0].duration_seconds',
        'size',
      ]),
    );
    expect(result.next_action).toContain('No request was created');
    expect(JSON.stringify(result)).not.toContain('operation revise');
  });
  it('rejects unknown inputs, invented ids, numeric strings and clips exceeding source', () => {
    for (const input of [
      { asset: 'Picture 1' },
      { asset: 'video1', id: 'invented', start_seconds: 0, duration_seconds: 3 },
      { asset: 'video1', start_seconds: '0', duration_seconds: 3 },
      { asset: 'video1', start_seconds: 9, duration_seconds: 3 },
    ])
      expect(() => prepareToolRequest(context, { prompt: 'Scene.', inputs: [input] })).toThrow(
        ToolRequestError,
      );
  });
  it('rejects duplicate handle but permits distinct instances of the same asset', () => {
    expect(() =>
      prepareToolRequest(context, {
        prompt: 'Scene.',
        inputs: [
          { asset: 'video1', start_seconds: 0, duration_seconds: 3 },
          { asset: 'video1', start_seconds: 4, duration_seconds: 3 },
        ],
      }),
    ).toThrow('already used');
    const expanded = {
      ...context,
      assets: [...context.assets, { ...context.assets[2]!, handle: 'clip2' }],
    };
    const result = prepareToolRequest(expanded, {
      prompt: '<Video 1> then <Video 2>.',
      inputs: [
        { asset: 'video1', start_seconds: 0, duration_seconds: 3 },
        { asset: 'clip2', start_seconds: 4, duration_seconds: 3 },
      ],
    });
    expect(result.references!.map((r) => r.id)).toEqual(['video1', 'clip2']);
    expect(
      editTool(
        result,
        { inputs: [{ id: 'video1' }, { id: 'clip2', duration_seconds: 2 }] },
        expanded,
      ).references![1]!.range!.duration_seconds,
    ).toBe(2);
  });
  it('clears note explicitly and invalidates saved output seeds only for seed/batch edits', () => {
    const original = { ...previous(), count: 1, note: 'old', resolved_seeds: ['4'] };
    expect(editTool(original, { note: '' }).note).toBeUndefined();
    expect(editTool(original, { duration_seconds: 7 }).resolved_seeds).toEqual(['4']);
    expect(editTool(original, { batch_size: 2 }).resolved_seeds).toBeUndefined();
  });
  it('text-only workflows reject input settings instead of discarding them', () => {
    for (const workflow of ['text-to-image', 'text-to-video'] as const) {
      const c = { ...context, workflow };
      expect(prepareToolRequest(c, { prompt: 'Scene.' }).workflow).toBe(workflow);
      expect(() => prepareToolRequest(c, { ...base })).toThrow('Unknown setting');
    }
  });
});
describe('Chat resolution ownership', () => {
  const workflows = [
    'text-to-image',
    'image-to-image',
    'text-to-video',
    'reference-to-video',
  ] as const;
  const creation = (workflow: string) => ({
    prompt: 'A quiet scene.',
    ...(['image-to-image', 'reference-to-video'].includes(workflow)
      ? { inputs: [{ asset: 'image1' }] }
      : {}),
  });
  it('omits size from create/edit schemas and rejects it even when it equals the current default', () => {
    for (const workflow of workflows) {
      const c = { ...context, workflow },
        original = prepareToolRequest(c, creation(workflow)),
        copy = structuredClone(original);
      for (const operation of ['create', 'edit'] as const) {
        const schema = requestToolSchemas(workflow, 'sfw')[operation];
        expect(schema.properties).not.toHaveProperty('size');
        const tool = { name: operation + '_request', description: 'test', parameters: schema };
        const raw = {
          ...(operation === 'create'
            ? creation(workflow)
            : { request_id: 'card', prompt: 'A new scene.' }),
          size: original.output.size,
        };
        expect(() => {
          validateToolCall([tool], { id: 't', name: tool.name, arguments: raw, type: 'toolCall' });
        }).toThrow('Validation failed for tool');
        expect(() =>
          prepareToolRequest(
            { ...c, ...(operation === 'edit' ? { previous: original } : {}) },
            raw,
          ),
        ).toThrow('size: Unknown setting');
      }
      expect(original).toEqual(copy);
      expect(requestToolRules('stable', workflow)).toContain('Never send size in a tool call');
    }
  });
  it('uses fixed creation sizes even when candidate resolutions are enabled', () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '1');
    for (const workflow of workflows)
      expect(prepareToolRequest({ ...context, workflow }, creation(workflow)).output.size).toBe(
        workflow.endsWith('video')
          ? '768p'
          : workflow === 'image-to-image'
            ? 'edit-9mp'
            : 'image-768',
      );
  });
  it('preserves manual overrides through prompt, settings, and source edits without mutating the original', () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '1');
    for (const workflow of workflows) {
      const c = { ...context, workflow },
        created = prepareToolRequest(c, creation(workflow));
      const original = imageRequest({
          ...created,
          output: {
            ...created.output,
            size: workflow.endsWith('video')
              ? '480p'
              : workflow === 'image-to-image'
                ? 'edit-16mp'
                : '2mp',
          },
        }),
        copy = structuredClone(original);
      const edits: Record<string, unknown>[] = [
        { prompt: 'A misty scene.' },
        { note: 'Keep this selection' },
        { batch_size: 2 },
        { seed: '7' },
      ];
      if (workflow !== 'image-to-image') edits.push({ aspect_ratio: '9:16' });
      if (original.references?.length)
        edits.push({
          inputs: [{ id: 'image1', replace_asset: 'image2', role: original.references[0]!.role }],
        });
      for (const edit of edits)
        expect(editTool(original, edit, c).output.size).toBe(original.output.size);
      expect(() =>
        editTool(original, { prompt: 'Rejected scene.', size: created.output.size }, c),
      ).toThrow('size: Unknown setting');
      expect(original).toEqual(copy);
    }
  });
  it('rejects tool size before persisting a revision and preserves a manual size on a correctly targeted edit', async () => {
    vi.stubEnv('SEED_QUALIFY_RESOLUTIONS', '1');
    await withChats(async ({ chats, paths, store }) => {
      writeFileSync(
        path.join(paths.config, 'generate-preferences.json'),
        JSON.stringify({ image: '2mp', video: '480p' }),
      );
      for (const workflow of ['text-to-image', 'text-to-video'] as const) {
        const image = workflow === 'text-to-image';
        let chat = chats.create('sfw');
        const tools = () =>
          requestTools(
            store,
            { id: chat.id, epoch: chat.epoch, runId: 'fixture-run' },
            [],
          )(workflow);
        const [create] = tools();
        await expect(
          create!.execute('bad-create', { prompt: 'A scene.', size: image ? 'image-768' : '768p' }),
        ).rejects.toThrow('Unknown setting');
        expect(chats.view(chat.id).groups).toHaveLength(0);
        const result = await create!.execute('create', { prompt: 'A scene.' });
        expect(result.details.request).not.toHaveProperty('size');
        let card = chats.view(chat.id).groups[0]!.cards[0]!;
        const { request } = card.revisions[0]!;
        expect(request.output.size).toBe(image ? 'image-768' : '768p');
        // A Standard chat's review card sends its request without a mode.
        const { mode, ...manual } = request;
        expect(mode).toBe('sfw');
        chats.revise(chat.id, card.id, 1, {
          ...manual,
          output: { ...request.output, size: image ? '2mp' : '480p' },
        });
        card = chats.view(chat.id).groups[0]!.cards[0]!;
        const before = structuredClone(card);
        const [, edit] = tools();
        await expect(
          edit!.execute('bad-edit', {
            request_id: card.id,
            prompt: 'Rejected prompt.',
            size: request.output.size,
          }),
        ).rejects.toThrow('Unknown setting');
        expect(chats.view(chat.id).groups[0]!.cards[0]).toEqual(before);
        const edited = await edit!.execute('edit', {
          request_id: card.id,
          prompt: 'A misty scene.',
        });
        card = chats.view(chat.id).groups[0]!.cards[0]!;
        expect(card.revisions).toHaveLength(3);
        expect(card.revisions.at(-1)!.request).toMatchObject({
          prompt: 'A misty scene.',
          output: { size: image ? '2mp' : '480p' },
        });
        expect(edited.details.request).not.toHaveProperty('size');
      }
    });
  });
});
it('canonical video errors remain useful without the agent adapter', () => {
  const error = thrown(VideoRequestError, () =>
    imageRequest({
      workflow: 'reference-to-video',
      mode: 'sfw',
      prompt: 'Scene.',
      output: { aspect: '16:9', size: '720p', duration_seconds: 5 },
      references: [{ id: 'v', asset_id: 'v', kind: 'video', role: 'first_frame' }],
    }),
  );
  expect(error.issues.map((i) => i.field)).toEqual(
    expect.arrayContaining(['output.size', 'references[0].role', 'references[0].range']),
  );
});
it('accepts video lengths of 5 to 15 whole seconds and tells Chat how to fix any other', () => {
  const video = (duration_seconds: unknown) => ({
    workflow: 'text-to-video',
    mode: 'sfw',
    prompt: 'Synthetic waves.',
    output: { aspect: '16:9', size: '768p', duration_seconds },
  });
  for (const seconds of [5, 10, 15])
    expect(imageRequest(video(seconds)).output).toMatchObject({ duration_seconds: seconds });
  for (const seconds of [4, 16, 7.5, '10', null])
    expect(thrown(VideoRequestError, () => imageRequest(video(seconds))).issues).toEqual([
      {
        field: 'output.duration_seconds',
        message: 'Use a whole number from 5 to 15.',
        fix: 'This is the generated video length, not an input clip length.',
      },
    ]);
  const error = thrown(ToolRequestError, () =>
    prepareToolRequest(context, { ...base, duration_seconds: 16 }),
  );
  expect(requestToolResultError(error, 'create')).toEqual({
    ok: false,
    saved: false,
    errors: [
      expect.objectContaining({
        field: 'duration_seconds',
        message: 'Use a whole number from 5 to 15.',
      }),
    ],
    next_action: 'Correct these fields and retry create_request. No request was created.',
  });
});
it('checks the image editing gallery again on the server: up to 16 images, no videos', () => {
  const image = (id: string, role = 'reference', kind = 'image') => ({
    id,
    asset_id: id,
    kind,
    role,
  });
  const edit = (...references: object[]) =>
    imageRequest({
      workflow: 'image-to-image',
      mode: 'sfw',
      prompt: 'Synthetic edit.',
      references,
      output: { aspect: 'source', size: 'edit-4mp' },
    });
  const references = Array.from({ length: 15 }, (_, index) => image(`ref${index}`));
  expect(edit(image('source', 'source'), ...references).references).toHaveLength(16);
  expect(() => edit(image('source', 'source'), ...references, image('extra'))).toThrow(
    'Choose a source image and up to 15 reference images.',
  );
  expect(() => edit(image('source', 'source'), image('clip', 'reference', 'video'))).toThrow(
    'Choose a valid, distinct image input.',
  );
});

it('offers H3 Image adapters only for edits in Chat', () =>
  withChats(({ store, paths }) => {
    const entries = ['edit', 'image', 'ref', 'fl'].map((route, i) =>
      loraEntry(route, route, String(i)),
    );
    writeFileSync(path.join(paths.config, 'loras.json'), JSON.stringify(entries));
    expect(store.eligibleLoras('sfw', 'image-to-image').map((l) => l.id)).toEqual(['edit']);
    expect(store.eligibleLoras('sfw', 'reference-to-video').map((l) => l.id)).toEqual([
      'ref',
      'fl',
    ]);
  }));
