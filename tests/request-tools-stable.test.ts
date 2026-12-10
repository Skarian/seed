// Stable [[input]] prompt tokens and the provider-readable tool schemas.
import { describe, it, expect } from 'vitest';
import { validateToolCall } from '@earendil-works/pi-ai';
import { prepareToolRequest, requestToolSchemas } from '../server/chat/request-tools.js';
import { requestToolRules } from '../server/chat/prompts.js';
import { compileStablePrompt, ToolRequestError } from '../server/chat/tool-inputs.js';
import { inputLabels } from '../shared/reference-labels.js';
import { thrown, toolBase as base, toolContext as context } from './chat-fixture.js';

const previous = () => prepareToolRequest(context, base);
describe('stable prompt experiment', () => {
  it('compiles instance tokens and soundtrack channels with exact audio numbering', () => {
    const refs = prepareToolRequest(context, {
      ...base,
      inputs: [...base.inputs, { asset: 'audio1', start_seconds: 0, duration_seconds: 2 }],
    }).references!;
    expect(
      compileStablePrompt('[[image1]] in [[video1]], using [[video1:audio]] and [[audio1]].', refs),
    ).toBe('<Picture 1> in <Video 1>, using <Audio 1> and <Audio 2>.');
    expect(inputLabels(refs).get('audio1')).toBe('<Audio 2>');
  });
  it('does not invent a Picture label for mixed-route opening guides', () => {
    const refs = previous().references!.map((r) =>
      r.kind === 'image' ? { ...r, role: 'first_frame' as const } : r,
    );
    expect(compileStablePrompt('Use [[image1]] and [[video1]].', refs)).toBe(
      'Use the opening-frame guide and <Video 1>.',
    );
    expect(
      compileStablePrompt('End at [[image1]].', [{ ...refs[0]!, role: 'last_frame' }, refs[1]!]),
    ).toBe('End at the ending-frame guide.');
    expect(compileStablePrompt('[[image1]]', [refs[0]!])).toBe('<Picture 1>');
  });
  it('rejects raw provider labels, missing tokens, and malformed tokens', () => {
    for (const prompt of ['<Picture 1>', '[[missing]]', '[[image1]'])
      expect(() => compileStablePrompt(prompt, previous().references!)).toThrow(ToolRequestError);
  });
  it('rejects a shared source token after naming clips and reports only actual instance tokens', () => {
    const refs = prepareToolRequest(context, {
      prompt: 'Scene.',
      inputs: [
        {
          asset: 'video1',
          instance: 'clipA',
          start_seconds: 0,
          duration_seconds: 2,
          include_audio: true,
        },
        {
          asset: 'video1',
          instance: 'clipB',
          start_seconds: 4,
          duration_seconds: 2,
          include_audio: false,
        },
      ],
    }).references!;
    expect(() =>
      compileStablePrompt('[[clipA]] then [[clipB]], excluding colors from [[video1]].', refs),
    ).toThrow('Available prompt tokens: [[clipA:audio]], [[clipA]], [[clipB]].');
    const [issue] = thrown(ToolRequestError, () => compileStablePrompt('[[video1]]', refs)).issues;
    expect(issue?.fix).toContain('shared source in plain words');
    expect(issue?.fix).not.toContain('include_audio');
    expect(
      compileStablePrompt(
        '[[clipA]] then [[clipB]], excluding colors from the source video.',
        refs,
      ),
    ).toBe('<Video 1> then <Video 2>, excluding colors from the source video.');
    expect(() => compileStablePrompt('[[clipB:audio]]', refs)).toThrow(
      'That video soundtrack is excluded',
    );
    expect(requestToolRules('stable')).toContain('never selects one clip or adds the whole video');
  });
  it('compiles a known shared video source without selecting one of its clips', () => {
    const original = prepareToolRequest(
      { ...context, referenceMode: 'stable' },
      {
        prompt: '[[clipA]] then [[clipB]]. Exclude colors from [[video1]].',
        inputs: [
          {
            asset: 'video1',
            instance: 'clipA',
            start_seconds: 0,
            duration_seconds: 2,
            include_audio: true,
          },
          {
            asset: 'video1',
            instance: 'clipB',
            start_seconds: 4,
            duration_seconds: 2,
            include_audio: false,
          },
        ],
      },
    );
    expect(original.prompt).toBe(
      '<Video 1> then <Video 2>. Exclude colors from the source video shared by <Video 1> and <Video 2>.',
    );
    expect(original.references).toHaveLength(2);
    const refs = original.references!;
    expect(() => compileStablePrompt('[[video1:audio]]', refs, context.assets)).toThrow(
      'not available',
    );
    expect(() => compileStablePrompt('[[invented]]', refs, context.assets)).toThrow(
      'not available',
    );
    expect(() => compileStablePrompt('[[video1]]', refs.slice(0, 1), context.assets)).toThrow(
      'not available',
    );
    const ambiguousAssets = [
      ...context.assets,
      { handle: 'video1', asset_id: 'other-video', kind: 'video' as const },
    ];
    expect(() => compileStablePrompt('[[video1]]', refs, ambiguousAssets)).toThrow('not available');
    expect(
      compileStablePrompt('[[video1]]', [{ ...refs[0]!, id: 'video1' }, refs[1]!], context.assets),
    ).toBe('<Video 1>');
    const reordered = prepareToolRequest(
      { ...context, referenceMode: 'stable', previous: original },
      { inputs: [{ id: 'clipB' }, { id: 'clipA' }] },
    );
    expect(reordered.prompt).toBe(
      '<Video 2> then <Video 1>. Exclude colors from the source video shared by <Video 2> and <Video 1>.',
    );
    expect(() =>
      prepareToolRequest(
        { ...context, referenceMode: 'stable', previous: original },
        { inputs: [{ id: 'clipA' }] },
      ),
    ).toThrow('no longer has the same input');
  });
  it('compiles supplied edits once and preserves canonical prompt on settings-only edit', () => {
    const original = prepareToolRequest(
      { ...context, referenceMode: 'stable' },
      { ...base, prompt: '[[image1]] in [[video1]].' },
    );
    expect(original.prompt).toBe('<Picture 1> in <Video 1>.');
    expect(
      prepareToolRequest(
        { ...context, referenceMode: 'stable', previous: original },
        { duration_seconds: 8 },
      ).prompt,
    ).toBe(original.prompt);
  });
});
describe('provider-readable enums and input instance contract', () => {
  it('emits ordinary string enums rather than anyOf constant alternatives', () => {
    for (const workflow of ['text-to-image', 'text-to-video', 'reference-to-video'] as const) {
      const schemas = requestToolSchemas(workflow, 'nsfw');
      for (const schema of [schemas.create, schemas.edit]) {
        expect(JSON.stringify(schema)).not.toContain('anyOf');
        expect(schema.properties.aspect_ratio).toMatchObject({
          type: 'string',
          enum: ['16:9', '9:16'],
        });
      }
    }
    for (const workflow of ['text-to-video', 'reference-to-video'] as const)
      for (const schema of Object.values(requestToolSchemas(workflow, 'nsfw')))
        expect(schema.properties.audio_output).toMatchObject({
          type: 'string',
          enum: ['generated', 'silent'],
        });
  });
  it('rejects invented audio enum values in the real SDK and names real choices in adapter errors', () => {
    const tool = {
      name: 'create_request',
      description: 'test',
      parameters: requestToolSchemas('text-to-video', 'sfw').create,
    };
    for (const audio_output of ['none', 'video']) {
      const call = { id: 't', name: tool.name, arguments: { prompt: 'Scene.', audio_output } };
      expect(() => {
        validateToolCall([tool], { ...call, type: 'toolCall' });
      }).toThrow('audio_output: must be equal to one of the allowed values');
      expect(() =>
        prepareToolRequest(
          { ...context, workflow: 'text-to-video' },
          { prompt: 'Scene.', audio_output },
        ),
      ).toThrow('audio_output: Choose generated or silent');
    }
    expect(JSON.stringify(tool.parameters.properties.audio_output)).toContain(
      'For silence, set silent explicitly',
    );
    expect(requestToolRules()).toContain('Do not omit a setting to bypass a rejection');
  });
  it('explains new asset versus existing id and accepts only genuine existing ids', () => {
    expect(requestToolRules()).toContain('For a new input, use asset, not id.');
    expect(() =>
      prepareToolRequest(context, {
        prompt: 'Scene.',
        inputs: [{ id: 'not-a-source', role: 'first_frame' }],
      }),
    ).toThrow('Unknown input id');
    expect(
      prepareToolRequest(context, {
        prompt: 'Scene.',
        inputs: [{ asset: 'image1', role: 'first_frame' }],
      }).references![0]!.role,
    ).toBe('first_frame');
  });
  it('supports two new clipped instances of one asset and compiles their independent soundtracks', () => {
    const result = prepareToolRequest(
      { ...context, referenceMode: 'stable' },
      {
        prompt: '[[clipA]] followed by [[clipB]], with [[clipA:audio]] only.',
        inputs: [
          {
            asset: 'video1',
            instance: 'clipA',
            start_seconds: 0,
            duration_seconds: 2,
            include_audio: true,
          },
          {
            asset: 'video1',
            instance: 'clipB',
            start_seconds: 4,
            duration_seconds: 3,
            include_audio: false,
          },
        ],
      },
    );
    expect(result.prompt).toBe('<Video 1> followed by <Video 2>, with <Audio 1> only.');
    expect(result.references!.map((r) => [r.id, r.asset_id])).toEqual([
      ['clipA', 'video-a'],
      ['clipB', 'video-a'],
    ]);
    const edit = prepareToolRequest(
      { ...context, previous: result },
      { inputs: [{ id: 'clipB' }, { id: 'clipA' }] },
    );
    expect(edit.prompt).toBe('<Video 2> followed by <Video 1>, with <Audio 1> only.');
  });
  it('rejects ambiguous or invalid instance names and id plus instance', () => {
    for (const instance of ['', 'bad name', 'clip:audio', 'x'.repeat(101)])
      expect(() =>
        prepareToolRequest(context, { prompt: 'Scene.', inputs: [{ asset: 'image1', instance }] }),
      ).toThrow('inputs[0].instance');
    expect(() =>
      prepareToolRequest(context, {
        prompt: 'Scene.',
        inputs: [
          { asset: 'image1', instance: 'same' },
          { asset: 'image2', instance: 'same' },
        ],
      }),
    ).toThrow('already used');
    expect(() =>
      prepareToolRequest(
        { ...context, previous: previous() },
        { inputs: [{ id: 'image1', instance: 'new' }] },
      ),
    ).toThrow('Do not combine instance with id');
    expect(() =>
      prepareToolRequest(
        { ...context, previous: previous() },
        { inputs: [{ asset: 'image2', instance: 'image1' }] },
      ),
    ).toThrow('belongs to an existing input');
  });
});
it('keeps guide-token compilation deterministic through a simultaneous role and prompt edit', () => {
  const original = previous();
  const revised = prepareToolRequest(
    { ...context, previous: original, referenceMode: 'stable' },
    { inputs: [{ id: 'image1', role: 'first_frame' }], prompt: 'Start at [[image1]].' },
  );
  expect(revised.prompt).toBe('Start at <Picture 1>.');
  expect(requestToolRules('stable')).toContain(
    'Keep image framing fit unless the user asks to crop.',
  );
  expect(requestToolRules('stable')).toContain(
    'include_audio true even when final audio_output is silent',
  );
});
