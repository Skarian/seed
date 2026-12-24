// Synthetic chat studios and a fake OpenRouter transport for the chat tests.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach } from 'vitest';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { optional } from '../shared/contracts/common.js';
import type { GenerationRequest, LoraSelection } from '../shared/contracts/generation.js';
import { openDatabase } from '../server/core/db.js';
import { Jobs } from '../server/jobs/jobs.js';
import { transcode } from '../server/library/media.js';
import { Chats } from '../server/chat/service.js';
import { ChatStore } from '../server/chat/store.js';
import { prepareToolRequest } from '../server/chat/request-tools.js';
import type { RequestToolContext } from '../server/chat/tool-inputs.js';
import { fakePool, tempStudio } from './fake-pool.js';

const Part = Type.Object({ type: Type.String(), text: optional.string });
const ProviderBody = Type.Object({
  model: optional.string,
  max_tokens: optional.number,
  reasoning: Type.Optional(Type.Unknown()),
  provider: Type.Optional(Type.Unknown()),
  messages: Type.Array(
    Type.Object({
      role: Type.String(),
      content: Type.Optional(Type.Union([Type.Null(), Type.String(), Type.Array(Part)])),
    }),
  ),
  tools: Type.Optional(
    Type.Array(
      Type.Object({
        function: Type.Object({
          name: Type.String(),
          parameters: Type.Object({
            properties: Type.Record(Type.String(), Type.Object({ pattern: optional.string })),
          }),
        }),
      }),
    ),
  ),
});
/** A chat completion request as the provider adapter sends it. */
export type ProviderBody = Static<typeof ProviderBody>;
export function providerBody(init?: RequestInit): ProviderBody {
  const value: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '');
  if (!Value.Check(ProviderBody, value)) throw Error('Unexpected provider request.');
  return value;
}
/** The content parts of every message with this role. */
const parts = (body: ProviderBody, role = 'user') =>
  body.messages
    .filter((m) => m.role === role)
    .flatMap((m) =>
      typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content ?? []),
    );
export const partText = (body: ProviderBody, role = 'user') =>
  parts(body, role)
    .map((p) => p.text ?? '')
    .join('');
export const images = (body: ProviderBody) => parts(body).filter((p) => p.type === 'image_url');
const TurnPayload = Type.Object({
  visual_evidence_in_order: Type.Array(Type.Unknown()),
  last_attempt: Type.Optional(Type.Object({ result: Type.Unknown() })),
  assets: Type.Array(Type.Object({ id: Type.String() })),
  conversation: Type.Array(
    Type.Object({
      role: Type.String(),
      text: Type.String(),
      mention_bindings: Type.Optional(Type.Array(Type.Object({ source_handle: optional.string }))),
    }),
  ),
});
/** The application context a chat turn sends after its first line. */
export function turnPayload(body: ProviderBody): Static<typeof TurnPayload> {
  const text = parts(body)[0]?.text ?? '';
  const value: unknown = JSON.parse(text.slice(text.indexOf('\n') + 1));
  if (!Value.Check(TurnPayload, value)) throw Error('Unexpected turn context.');
  return value;
}
/** One streamed provider chunk. */
export const sse = (delta: object, finish = 'stop', id?: string) =>
  new Response(
    'data: ' +
      JSON.stringify({
        ...(id ? { id } : {}),
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
/** A streamed reply that calls these tools. */
export const toolCalls = (calls: Array<{ id: string; name: string; args: unknown }>, id?: string) =>
  sse(
    {
      tool_calls: calls.map((call, index) => ({
        index,
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    },
    'tool_calls',
    id,
  );

export type Studio = {
  root: string;
  paths: ReturnType<typeof tempStudio>['paths'];
  db: ReturnType<typeof openDatabase>;
  jobs: Jobs;
  chats: Chats;
  /** The saved chats, read and written below the `Chats` API, as the agent's tools do. */
  store: ChatStore;
};
/** Runs `run` against a fresh studio whose chat provider answers with `respond`. */
export async function withChats(
  run: (studio: Studio) => void | Promise<void>,
  respond: (body: ProviderBody, signal?: AbortSignal | null) => Response | Promise<Response> = () =>
    sse({ content: 'Ready.' }),
) {
  const { root, paths } = tempStudio('chat-');
  writeFileSync(
    path.join(paths.config, 'credentials.json'),
    JSON.stringify({ openrouterApiKey: 'fake' }),
  );
  const db = openDatabase(paths.data),
    jobs = new Jobs(db, paths, fakePool(db, paths).pool);
  // A thrown response becomes the failed provider call.
  const chats = new Chats(db, paths, jobs, (_url, init) =>
    Promise.resolve().then(() => respond(providerBody(init), init?.signal)),
  );
  try {
    await run({ root, paths, db, jobs, chats, store: new ChatStore(db, paths, jobs) });
  } finally {
    await chats.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
/** Adds a ready synthetic image to the Library. */
export async function addImage({ db, paths }: Studio, id: string, background = 'blue') {
  const relative = `media/originals/${id}.png`;
  await sharp({ create: { width: 32, height: 24, channels: 3, background } })
    .png()
    .toFile(path.join(paths.data, relative));
  db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(
    id,
    'image',
    id,
    relative,
    JSON.stringify({ mode: 'sfw', state: 'ready' }),
    '2026-01-01',
  );
}
/** The chat once its turn and any approval have settled. Its jobs may still run. */
export async function idle(chats: Chats, id: string) {
  for (let i = 0; i < 300; i++) {
    const chat = chats.view(id);
    if (chat.activity === 'idle' || chat.activity === 'generating') return chat;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error('Chat did not settle.');
}

/** The request the scripted agent saves, in canonical form. */
export type TestRequest = {
  prompt: string;
  seed: string;
  count: number;
  mode?: 'sfw' | 'nsfw';
  output: { aspect: '16:9' | '9:16'; size: 'image-768' | '768p'; duration_seconds?: number };
  loras?: LoraSelection[];
  note?: string;
};
export const request: TestRequest = {
  prompt: 'A quiet landscape',
  seed: 'random',
  count: 1,
  output: { aspect: '16:9', size: 'image-768' },
};
/** A request in the flat form of the request tools. */
export function flatRequest({ output, count, ...rest }: Partial<TestRequest>) {
  return {
    ...rest,
    ...(count !== undefined ? { batch_size: count } : {}),
    ...(output
      ? {
          aspect_ratio: output.aspect,
          ...(output.duration_seconds !== undefined
            ? { duration_seconds: output.duration_seconds }
            : {}),
        }
      : {}),
  };
}
export type ToolOp =
  | { operation: 'create'; request: TestRequest }
  | { operation: 'revise'; request_id: string; changes: Partial<TestRequest> };
export type ScriptedStudio = Studio & {
  /** Each turn takes the next tool calls, or the error its provider call fails with. */
  queue: Array<ToolOp[] | Error>;
  requests: ProviderBody[];
  titleRequests: ProviderBody[];
};
/** A studio whose agent makes the queued tool calls, then replies, and names chats. */
export function scripted(run: (studio: ScriptedStudio) => void | Promise<void>) {
  const queue: ScriptedStudio['queue'] = [],
    requests: ProviderBody[] = [],
    titleRequests: ProviderBody[] = [];
  return withChats(
    (studio) => run({ ...studio, queue, requests, titleRequests }),
    (body) => {
      if (JSON.stringify(body.messages[0]).includes('Generate a concise chat title')) {
        titleRequests.push(body);
        return sse({ content: 'Quiet Mountain Landscape' });
      }
      if (!body.tools?.length) return sse({ content: 'Keep draft' });
      requests.push(body);
      const ops = queue.shift();
      if (ops instanceof Error) throw ops;
      const id = 'fake-' + requests.length;
      if (!ops)
        return sse(
          { reasoning: 'I will prepare the requested scene.', content: 'Ready for review.' },
          'stop',
          id,
        );
      return toolCalls(
        ops.map((op, index) => ({
          id: `call-${requests.length}-${index}`,
          name: op.operation === 'create' ? 'create_request' : 'edit_request',
          args:
            op.operation === 'create'
              ? flatRequest(op.request)
              : { request_id: op.request_id, ...flatRequest(op.changes) },
        })),
        id,
      );
    },
  );
}
/** A text-to-image chat after one turn that made `calls`. */
export function drafted(
  { chats, queue }: ScriptedStudio,
  text = 'Image',
  calls: ToolOp[] = [{ operation: 'create', request }],
) {
  const c = chats.create('sfw');
  queue.push(calls);
  chats.send(c.id, { version: c.version, text, assets: [], workflow: 'text-to-image' });
  return idle(chats, c.id);
}

/** A reference-to-video request tool context with one input of each kind. */
export const toolContext: RequestToolContext = {
  workflow: 'reference-to-video',
  mode: 'sfw',
  assets: [
    { handle: 'image1', asset_id: 'image-a', kind: 'image' },
    { handle: 'image2', asset_id: 'image-b', kind: 'image' },
    { handle: 'video1', asset_id: 'video-a', kind: 'video', duration_seconds: 10 },
    { handle: 'audio1', asset_id: 'audio-a', kind: 'audio', duration_seconds: 8 },
  ],
};
export const toolBase = {
  prompt: '<Picture 1> speaks in <Video 1>.',
  inputs: [
    { asset: 'image1' },
    { asset: 'video1', start_seconds: 0, duration_seconds: 3, include_audio: true },
  ],
};
/** Prepares a tool call that edits `previous` in `context`. */
export const editTool = (
  previous: GenerationRequest,
  raw: unknown,
  context: RequestToolContext = toolContext,
) => prepareToolRequest({ ...context, previous }, raw);
/** A named clip of a supplied video for a request tool call. */
export const toolClip = (
  asset: string,
  instance: string,
  start_seconds: number,
  duration_seconds: number,
  include_audio: boolean,
) => ({ asset, instance, start_seconds, duration_seconds, include_audio });
/** The error `run` throws, which must be a `type`. */
export function thrown<T>(type: new (...args: never[]) => T, run: () => unknown): T {
  try {
    run();
  } catch (error) {
    if (error instanceof type) return error;
    throw error;
  }
  throw Error('Expected a rejection.');
}

/** Makes fresh directories under .local/tests that are removed after each test. */
export function tempRoots(prefix: string) {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  return () => {
    mkdirSync('.local/tests', { recursive: true });
    const root = mkdtempSync(path.resolve(`.local/tests/${prefix}-`));
    roots.push(root);
    return root;
  };
}
/** Encodes 10 fps solid-colour segments of `size`, in order, as an H.264 video. */
export function colorVideo(file: string, size: string, segments: [string, number][]) {
  return transcode([
    ...segments.flatMap(([color, seconds]) => [
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=${size}:r=10:d=${seconds}`,
    ]),
    '-filter_complex',
    segments.map((_, i) => `[${i}:v]`).join('') + `concat=n=${segments.length}:v=1:a=0[v]`,
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    file,
  ]);
}
/** The average colour of a base64 image as raw channel bytes. */
export const pixel = (data: string) =>
  sharp(Buffer.from(data, 'base64')).resize(1, 1).raw().toBuffer();
