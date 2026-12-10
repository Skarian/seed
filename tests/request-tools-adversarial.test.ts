// Request tool inputs under edits that could silently change which source an input means.
import { describe, expect, it } from 'vitest';
import { prepareToolRequest, requestToolSchemas } from '../server/chat/request-tools.js';
import { compileStablePrompt, type RequestToolContext } from '../server/chat/tool-inputs.js';
import { toolBase, toolContext as context } from './chat-fixture.js';

const previous = () => prepareToolRequest(context, toolBase);

const stable: RequestToolContext = {
  workflow: 'reference-to-video',
  mode: 'sfw',
  referenceMode: 'stable',
  assets: [
    { handle: 'input1', asset_id: 'photo-a', kind: 'image' },
    { handle: 'input2', asset_id: 'photo-b', kind: 'image' },
    { handle: 'input3', asset_id: 'video-a', kind: 'video', duration_seconds: 8 },
  ],
};

it('does not let a new asset silently reuse an existing custom input identity', () => {
  const prior = prepareToolRequest(stable, {
    prompt: 'Keep [[input1]].',
    inputs: [{ asset: 'input2', instance: 'input1' }],
  });
  expect(prior.references![0]!.asset_id).toBe('photo-b');
  // The omitted id means NEW input. Its default handle must not impersonate the old instance.
  expect(() =>
    prepareToolRequest({ ...stable, previous: prior }, { inputs: [{ asset: 'input1' }] }),
  ).toThrow('This name belongs to an existing input.');
});

it('preserves two instances of one source when only one audio channel changes', () => {
  const prior = prepareToolRequest(stable, {
    prompt: 'Follow [[early]], then [[late]].',
    inputs: [
      {
        asset: 'input3',
        instance: 'early',
        start_seconds: 0,
        duration_seconds: 2,
        include_audio: false,
      },
      {
        asset: 'input3',
        instance: 'late',
        start_seconds: 6,
        duration_seconds: 2,
        include_audio: false,
      },
    ],
  });
  const result = prepareToolRequest(
    { ...stable, previous: prior },
    { inputs: [{ id: 'early' }, { id: 'late', include_audio: true }] },
  );
  expect(result.references!.map((r) => [r.id, r.asset_id, r.range, r.include_audio])).toEqual([
    ['early', 'video-a', { start_seconds: 0, duration_seconds: 2 }, false],
    ['late', 'video-a', { start_seconds: 6, duration_seconds: 2 }, true],
  ]);
  expect(result.prompt).toBe(prior.prompt);
});

const roles = ['reference', 'first_frame', 'last_frame'] as const;
it.each(roles.flatMap((from) => roles.filter((to) => to !== from).map((to) => [from, to])))(
  'preserves image identity across %s to %s',
  (from, to) => {
    const prior = prepareToolRequest(stable, {
      prompt: 'Match [[input1]].',
      inputs: [{ asset: 'input1', role: from }],
    });
    const result = prepareToolRequest(
      { ...stable, previous: prior },
      { inputs: [{ id: 'input1', role: to }] },
    );
    expect(result.references![0]).toMatchObject({ id: 'input1', asset_id: 'photo-a', role: to });
    // An ending guide has no numbered label, so its opening-guide wording must not linger.
    expect(result.prompt).toBe(
      `Match ${to === 'last_frame' ? 'the ending-frame guide' : '<Picture 1>'}.`,
    );
  },
);

it('accepts a known source ID without confusing it with an input instance', () => {
  const result = prepareToolRequest(stable, {
    prompt: 'Use [[photo-a]] and [[video-a]] with [[video-a:audio]].',
    inputs: [
      { asset: 'photo-a' },
      { asset: 'video-a', start_seconds: 1, duration_seconds: 2, include_audio: true },
    ],
  });
  expect(result.prompt).toBe('Use <Picture 1> and <Video 1> with <Audio 1>.');
  expect(result.references!.map((r) => r.id)).toEqual(['input1', 'input3']);
  expect(() =>
    prepareToolRequest(stable, {
      prompt: 'Use [[video-a]].',
      inputs: [
        { asset: 'video-a', instance: 'early', start_seconds: 0, duration_seconds: 2 },
        { asset: 'video-a', instance: 'late', start_seconds: 4, duration_seconds: 2 },
      ],
    }),
  ).toThrow('not available');
});

it('a new request may resolve a known source handle placed in id without guessing unknown identities', () => {
  const result = prepareToolRequest(stable, {
    prompt: 'Use [[input1]].',
    inputs: [{ id: 'input1', role: 'first_frame' }],
  });
  expect(result.references![0]).toMatchObject({
    id: 'input1',
    asset_id: 'photo-a',
    role: 'first_frame',
  });
  expect(() =>
    prepareToolRequest(stable, { prompt: 'Scene.', inputs: [{ id: 'missing' }] }),
  ).toThrow('Unknown input id');
});

describe('edit source identity', () => {
  it('rejects swapping sources under existing ids without mutating the original', () => {
    const original = prepareToolRequest(context, {
      prompt: '<Picture 1> approaches <Picture 2>.',
      inputs: [{ asset: 'image1' }, { asset: 'image2' }],
    });
    const copy = structuredClone(original);
    expect(() =>
      prepareToolRequest(
        { ...context, previous: original },
        {
          inputs: [
            { id: 'image1', asset: 'image2' },
            { id: 'image2', asset: 'image1' },
          ],
        },
      ),
    ).toThrow('To reorder, list existing ids');
    expect(original).toEqual(copy);
  });
  it('preserves uniquely identified existing instances when asset handles are supplied for reorder', () => {
    const original = prepareToolRequest(context, {
      prompt: '<Picture 1> approaches <Picture 2>.',
      inputs: [
        { asset: 'image1', instance: 'orb' },
        { asset: 'image2', instance: 'sign' },
      ],
    });
    const result = prepareToolRequest(
      { ...context, previous: original },
      { inputs: [{ asset: 'image2' }, { asset: 'image1' }] },
    );
    expect(result.references).toEqual([original.references![1], original.references![0]]);
    expect(result.prompt).toBe('<Picture 2> approaches <Picture 1>.');
  });
  it('rejects ambiguous source-only edits when two clips share the source', () => {
    const original = prepareToolRequest(context, {
      prompt: 'Scene.',
      inputs: [
        { asset: 'video1', instance: 'early', start_seconds: 0, duration_seconds: 3 },
        { asset: 'video1', instance: 'late', start_seconds: 4, duration_seconds: 3 },
      ],
    });
    expect(() =>
      prepareToolRequest({ ...context, previous: original }, { inputs: [{ asset: 'video1' }] }),
    ).toThrow('multiple existing inputs');
    expect(
      prepareToolRequest(
        { ...context, previous: original },
        { inputs: [{ id: 'late' }, { id: 'early' }] },
      ).references,
    ).toEqual([original.references![1], original.references![0]]);
  });
  it('replaces a source only through replace_asset and clears incompatible clip fields', () => {
    const original = previous();
    const result = prepareToolRequest(
      { ...context, previous: original },
      {
        prompt: 'The images meet.',
        inputs: [{ id: 'image1' }, { id: 'video1', replace_asset: 'image2' }],
      },
    );
    expect(result.references![1]).toEqual({
      id: 'video1',
      asset_id: 'image-b',
      kind: 'image',
      role: 'reference',
    });
    expect(() =>
      prepareToolRequest(context, { prompt: 'Scene.', inputs: [{ replace_asset: 'image1' }] }),
    ).toThrow('Replacement needs an existing id');
    expect(() =>
      prepareToolRequest(
        { ...context, previous: original },
        { inputs: [{ id: 'image1', asset: 'image1', replace_asset: 'image2' }] },
      ),
    ).toThrow('cannot be combined');
  });
});
it('requires source handles in the create schema and distinguishes missing sources', () => {
  const schema = requestToolSchemas('reference-to-video', 'sfw').create;
  expect(schema.properties.inputs!.items.required).toContain('asset');
  expect(() =>
    prepareToolRequest(context, { prompt: 'Scene.', inputs: [{ role: 'reference' }] }),
  ).toThrow('Missing asset handle. Copy a supplied asset handle: image1, image2, video1, audio1.');
});

it('normalizes redundant standalone audio flags and aliases without changing source meaning', () => {
  const result = prepareToolRequest(
    { ...context, referenceMode: 'stable' },
    {
      prompt: 'Use [[audio1:audio]] for timing.',
      inputs: [{ asset: 'audio1', include_audio: true, start_seconds: 1, duration_seconds: 3 }],
    },
  );
  expect(result.prompt).toBe('Use <Audio 1> for timing.');
  expect(result.references).toEqual([
    {
      id: 'audio1',
      asset_id: 'audio-a',
      kind: 'audio',
      role: 'reference',
      range: { start_seconds: 1, duration_seconds: 3 },
    },
  ]);
  expect(() =>
    prepareToolRequest(context, {
      prompt: 'Scene.',
      inputs: [{ asset: 'audio1', include_audio: false, start_seconds: 1, duration_seconds: 3 }],
    }),
  ).toThrow('Remove that input from the list');
  const refs = previous().references!;
  expect(() => compileStablePrompt('[[image1:audio]]', refs)).toThrow('not available');
  expect(() =>
    compileStablePrompt(
      '[[video1:audio]]',
      refs.map((r) => (r.kind === 'video' ? { ...r, include_audio: false } : r)),
    ),
  ).toThrow('not available');
});
