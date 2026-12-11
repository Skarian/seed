import { expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { createReadInputTool } from '../server/chat/visual-context.js';
import { createChatAgent } from '../server/chat/provider.js';
import { Value } from 'typebox/value';
import { validateToolArguments } from '@earendil-works/pi-ai';
import {
  colorVideo,
  images,
  pixel,
  providerBody,
  sse,
  tempRoots,
  toolCalls,
  type ProviderBody,
} from './chat-fixture.js';

const temp = tempRoots('read-input');
async function fixture() {
  const root = temp();
  await sharp({ create: { width: 32, height: 24, channels: 3, background: 'red' } })
    .png()
    .toFile(path.join(root, 'photo.png'));
  await colorVideo(path.join(root, 'movie.mp4'), '64x64', [
    ['red', 4],
    ['blue', 2],
  ]);
  const records = [
    { id: 'photo', kind: 'image', relative_path: 'photo.png' },
    { id: 'movie', kind: 'video', relative_path: 'movie.mp4', metadata: { duration: 6 } },
    { id: 'sound', kind: 'audio', relative_path: 'sound.wav' },
  ];
  const tool = () =>
    createReadInputTool({
      data: root,
      assets: [
        { handle: 'input1', asset_id: 'photo', kind: 'image' },
        { handle: 'input2', asset_id: 'movie', kind: 'video', aliases: ['clipA'] },
        { handle: 'input3', asset_id: 'sound', kind: 'audio' },
      ],
      getAsset: (id) => records.find((value) => value.id === id),
    });
  return { root, tool };
}
type ReadTool = ReturnType<typeof createReadInputTool>;
const execute = (tool: ReadTool, raw: Parameters<ReadTool['execute']>[1]) =>
  tool.execute('test', raw);
/** Calls the tool as the agent does: arguments are converted and checked first. */
async function agentCall(tool: ReadTool, raw: Record<string, unknown>) {
  const call = { type: 'toolCall' as const, id: 'test', name: tool.name, arguments: raw };
  const args: unknown = validateToolArguments(tool, call);
  if (!Value.Check(tool.parameters, args)) throw Error('The agent passed unchecked arguments.');
  return await tool.execute('test', args);
}

it('returns actual frames from a requested later clip through its known alias', async () => {
  const { tool } = await fixture(),
    result = await execute(tool(), { asset: 'clipA', start_seconds: 4, duration_seconds: 2 });
  expect(result.details).toMatchObject({
    requested_range: { start_seconds: 4, duration_seconds: 2 },
    visual_evidence_in_order: [4, 5, 5.85].map((timestamp_seconds) => ({ timestamp_seconds })),
  });
  const frames = result.content.filter((part) => part.type === 'image');
  expect(frames).toHaveLength(3);
  for (const image of frames) {
    const color = await pixel(image.data);
    expect(color[2]!).toBeGreaterThan(color[0]! + 100);
  }
  expect(result.details).toHaveProperty(
    'evidence_note',
    expect.stringContaining('Audio has not been supplied'),
  );
}, 30000);

it('limits repeated inspections and rejects invented sources, audio and image clip fields', async () => {
  const { tool } = await fixture(),
    bounded = tool();
  for (let i = 0; i < 3; i++)
    expect(
      (await execute(bounded, { asset: 'photo' })).content.filter((p) => p.type === 'image'),
    ).toHaveLength(1);
  await expect(execute(bounded, { asset: 'photo' })).rejects.toThrow('budget');
  await expect(execute(tool(), { asset: 'Picture 1' })).rejects.toThrow('Unknown');
  await expect(execute(tool(), { asset: 'sound' })).rejects.toThrow('cannot listen');
  await expect(execute(tool(), { asset: 'photo', start_seconds: 0 })).rejects.toThrow(
    'only to video',
  );
  await expect(
    execute(tool(), { asset: 'movie', start_seconds: 5, duration_seconds: 2 }),
  ).rejects.toThrow('exceeds');
  // The agent converts arguments to the tool schema before it calls the tool, so a numeric
  // string is read as its number and a non-numeric one never reaches the tool.
  const called = await agentCall(tool(), {
    asset: 'movie',
    start_seconds: '4',
    duration_seconds: 2,
  });
  expect(called.details).toHaveProperty('requested_range', {
    start_seconds: 4,
    duration_seconds: 2,
  });
  await expect(
    agentCall(tool(), { asset: 'movie', start_seconds: 'four', duration_seconds: 2 }),
  ).rejects.toThrow('start_seconds');
}, 30000);

it('reports unreadable files without returning fabricated visual evidence', async () => {
  const { root, tool } = await fixture();
  writeFileSync(path.join(root, 'photo.png'), 'broken');
  const error = await execute(tool(), { asset: 'input1' }).then(
    () => undefined,
    (value: unknown) => value,
  );
  expect(error).toBeInstanceOf(Error);
  const result: unknown = JSON.parse(error instanceof Error ? error.message : '{}');
  expect(result).toMatchObject({
    ok: false,
    visual_evidence_in_order: [],
    unavailable_inputs: [{ asset_id: 'photo', reason: 'unreadable' }],
  });
  expect(result).toHaveProperty('error', expect.stringContaining('No readable visual evidence'));
}, 30000);

it('passes read_input image results and timestamp metadata to the next actual provider payload', async () => {
  const { tool } = await fixture(),
    requests: ProviderBody[] = [];
  const agent = createChatAgent({
    apiKey: 'fake',
    systemPrompt: 'Inspect only when needed.',
    tools: () => [tool()],
    fetch: (_url, init) => {
      requests.push(providerBody(init));
      const args = { asset: 'input2', start_seconds: 4, duration_seconds: 2 };
      return Promise.resolve(
        requests.length === 1
          ? toolCalls([{ id: 'inspect', name: 'read_input', args }])
          : sse({ content: 'The sampled later frames are blue.' }),
      );
    },
  });
  await agent.prompt('Look at the end of this source.');
  expect(requests).toHaveLength(2);
  expect(images(requests[1]!)).toHaveLength(3);
  const text = JSON.stringify(requests[1]!.messages);
  expect(text).toContain('timestamp_seconds');
  expect(text).toContain('5.85');
  expect(agent.state.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' });
}, 30000);
