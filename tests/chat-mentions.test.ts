import { displayMentions } from '../shared/chat-mentions.js';
import { expect, it } from 'vitest';
import { bindChatMentions, agentText } from '../server/chat/context.js';
import type { ToolAsset } from '../server/chat/tool-inputs.js';
import type { InputReference } from '../shared/contracts/generation.js';
const assets: Array<{ id: string; kind: ToolAsset['kind'] }> = [
  { id: 'a', kind: 'image' },
  { id: 'b', kind: 'image' },
  { id: 'v', kind: 'video' },
  { id: 's', kind: 'audio' },
];
const handles = assets.map((asset, index): ToolAsset => ({
  asset_id: asset.id,
  handle: 'input' + (index + 1),
  kind: asset.kind,
}));
const refs: InputReference[] = [
  {
    id: 'early',
    asset_id: 'v',
    kind: 'video',
    role: 'reference',
    range: { start_seconds: 0, duration_seconds: 2 },
    include_audio: true,
  },
  {
    id: 'late',
    asset_id: 'v',
    kind: 'video',
    role: 'reference',
    range: { start_seconds: 4, duration_seconds: 2 },
    include_audio: true,
  },
];
const scope = { card_id: 'card', revision: 2, references: refs };
it('resolves source identity rather than displayed numbering', () => {
  const text = 'Move [Picture 1](asset:b) toward [Picture 2](asset:a).';
  const stored = bindChatMentions(text, undefined, assets);
  expect(agentText({ text, mention_bindings: stored }, handles)).toBe(
    'Move [[input2]] toward [[input1]].',
  );
  expect(text).toContain('[Picture 1](asset:b)');
});
it('maps old and new image mentions to the same request input', () => {
  const references: InputReference[] = [
    { id: 'still', asset_id: 'a', kind: 'image', role: 'source' },
  ];
  for (const name of ['Picture 1', 'image1', 'Image 1']) {
    const text = '[' + name + '](asset:a)';
    expect(displayMentions(text)).toBe('[Image 1](asset:a)');
    expect(bindChatMentions(text, undefined, assets, { ...scope, references })[0]?.input_id).toBe(
      'still',
    );
  }
});
it('distinguishes a standalone audio source from a video soundtrack', () => {
  const text = 'Use [Audio 1](asset:s) and [Audio 2](asset:v).';
  const mention_bindings = bindChatMentions(text, undefined, assets);
  expect(agentText({ text, mention_bindings }, handles)).toBe(
    'Use [[input4]] and [[input3:audio]].',
  );
});
it('binds separate clips and their soundtrack channels immutably to a revision', () => {
  const text = 'Match [Video 2](asset:v), using [Audio 1](asset:v).';
  const bindings = bindChatMentions(
    text,
    [
      { token: '[Video 2](asset:v)', asset_id: 'v', input_id: 'late' },
      { token: '[Audio 1](asset:v)', asset_id: 'v', input_id: 'early', channel: 'audio' },
    ],
    assets,
    scope,
  );
  expect(bindings.map((b) => [b.input_id, b.channel, b.card_id, b.revision])).toEqual([
    ['late', undefined, 'card', 2],
    ['early', 'audio', 'card', 2],
  ]);
  expect(bindings[0]!.input_settings).toEqual({
    role: 'reference',
    start_seconds: 4,
    duration_seconds: 2,
    include_audio: true,
  });
  expect(agentText({ text, mention_bindings: bindings }, handles)).toBe(
    'Match [[input3]], using [[input3:audio]].',
  );
});
it('reads the mentions of old messages that saved no bindings', () =>
  expect(agentText({ text: 'Old [Video 2](asset:v)' }, handles)).toBe('Old [[input3]]'));
it('rejects unavailable media, mismatched claims, foreign instances and client revision scope', () => {
  expect(() => bindChatMentions('[Picture 1](asset:missing)', undefined, assets)).toThrow(
    'no longer',
  );
  expect(() =>
    bindChatMentions(
      '[Picture 1](asset:a)',
      [{ token: '[Picture 1](asset:a)', asset_id: 'b' }],
      assets,
    ),
  ).toThrow('does not match');
  expect(() =>
    bindChatMentions(
      '[Video 1](asset:v)',
      [{ token: '[Video 1](asset:v)', asset_id: 'v', input_id: 'foreign' }],
      assets,
      scope,
    ),
  ).toThrow('instance changed');
  expect(() =>
    bindChatMentions(
      '[Video 1](asset:v)',
      [{ token: '[Video 1](asset:v)', asset_id: 'v', card_id: 'foreign' }],
      assets,
      scope,
    ),
  ).toThrow('server');
});
it('never treats standalone audio as a video soundtrack even when explicitly requested in binding', () => {
  expect(() =>
    bindChatMentions(
      '[Audio 1](asset:s)',
      [{ token: '[Audio 1](asset:s)', asset_id: 's', channel: 'audio' }],
      assets,
    ),
  ).toThrow('video input');
});
it('marks deleted historical mentions unavailable instead of pointing to a new source', () => {
  expect(
    agentText(
      {
        text: '[Picture 1](asset:a)',
        mention_bindings: [{ token: '[Picture 1](asset:a)', asset_id: 'a' }],
      },
      handles.filter((a) => a.asset_id !== 'a'),
    ),
  ).toBe('[Input no longer available]');
});
