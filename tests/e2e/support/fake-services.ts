// Fake Civitai, Hugging Face, provider key checks and OpenRouter chat for journey tests.
import { createHash, randomUUID } from 'node:crypto';

type ChatBody = {
  messages: Array<{ role: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string; parameters?: unknown } }>;
};
/** One assistant step: plain text, a create_request tool call with these arguments, a
 *  use_workflow call, or a reply that never comes, so the chat thinks until it is stopped. */
export type ChatReply =
  | { text: string; reasoning?: string; wait?: Promise<void> }
  | { request: Record<string, unknown>; wait?: Promise<void> }
  | { workflow: string; wait?: Promise<void> }
  | 'until stopped';

/** A one-tensor LoRA file in the given family's key layout. */
function safetensors(keys: string[], value = 1) {
  const header = Buffer.from(
    JSON.stringify(
      Object.fromEntries(
        keys.map((key, i) => [key, { dtype: 'F32', shape: [1], data_offsets: [i * 4, i * 4 + 4] }]),
      ),
    ),
  );
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(header.length));
  const data = Buffer.alloc(keys.length * 4);
  data.writeFloatLE(value);
  return Buffer.concat([prefix, header, data]);
}

const krea = safetensors(['model.lokr_w1']);
const h3 = [1, 2].map((value) =>
  safetensors(
    ['blocks.0.attn.qkv_proj.lora_A.weight', 'blocks.0.attn.qkv_proj.lora_B.weight'],
    value,
  ),
);
const file = (id: number, name: string, bytes: Buffer, url: string) => ({
  id,
  name,
  sizeKB: bytes.length / 1024,
  hashes: { SHA256: createHash('sha256').update(bytes).digest('hex') },
  downloadUrl: url,
});
/** Civitai versions: a Krea 2 LoRA, H3 video and image LoRAs and an unsupported family. */
const versions = [
  {
    id: 10,
    modelId: 5,
    name: 'v1',
    baseModel: 'Krea 2',
    model: { name: 'Watercolor study', type: 'LORA' },
    trainedWords: ['watercolor'],
    files: [file(20, 'watercolor.safetensors', krea, 'https://civitai.com/api/download/models/10')],
  },
  {
    id: 11,
    modelId: 6,
    name: 'v2',
    baseModel: 'MiniMax H3',
    model: { name: 'Tonal study', type: 'LORA' },
    trainedWords: ['tonal'],
    files: [
      file(30, 'tone-a.safetensors', h3[0]!, 'https://civitai.com/api/download/models/11?fp=fp16'),
      file(31, 'tone-b.safetensors', h3[1]!, 'https://civitai.com/api/download/models/11?fp=fp32'),
      { id: 32, name: 'readme.txt', sizeKB: 1 },
    ],
  },
  {
    id: 12,
    modelId: 8,
    name: 'v1',
    baseModel: 'MiniMax H3 Image',
    model: { name: 'Watercolor study', type: 'LORA' },
    trainedWords: ['watercolor'],
    files: [file(20, 'edit.safetensors', h3[0]!, 'https://civitai.com/api/download/models/12')],
  },
  {
    id: 13,
    modelId: 7,
    name: 'v1',
    baseModel: 'Other family',
    model: { name: 'Unsupported study', type: 'LORA' },
    trainedWords: [],
    files: [file(40, 'other.safetensors', krea, 'https://civitai.com/api/download/models/13')],
  },
];

/** Answers every outside call the server makes with fixture data, or fails loudly. */
export const providerFetch: typeof fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname.startsWith('/api/download/models/')) {
    const id = Number(url.pathname.split('/').at(-1));
    return new Response(
      id === 12 ? h3[0] : id === 11 ? h3[url.searchParams.get('fp') === 'fp32' ? 1 : 0] : krea,
    );
  }
  if (url.hostname === 'civitai.com' && url.pathname.includes('/model-versions/')) {
    const id = Number(url.pathname.split('/').at(-1));
    const version = versions.find((v) => v.id === id);
    return version ? Response.json(version) : new Response('Not found', { status: 404 });
  }
  if (url.hostname === 'civitai.com' && url.pathname.includes('/models/')) {
    const id = Number(url.pathname.split('/').at(-1));
    const own = versions.filter((v) => v.modelId === id);
    // Like Civitai, a model lists its versions without their modelId or model.
    const modelVersions = own.map((v) => ({
      id: v.id,
      name: v.name,
      baseModel: v.baseModel,
      trainedWords: v.trainedWords,
      files: v.files,
    }));
    return own[0]
      ? Response.json({ ...own[0].model, id, modelVersions })
      : new Response('Not found', { status: 404 });
  }
  // Key checks for Vast, RunPod, OpenRouter, Civitai and Hugging Face.
  if (/\/(users\/current\/|v2\/pods|key|me|whoami-v2)$/.test(url.pathname))
    return Response.json({ valid: true });
  throw Error(`No fake for ${url.hostname}${url.pathname}`);
};

const sse = (delta: Record<string, unknown>) =>
  new Response(
    `data: ${JSON.stringify({
      id: randomUUID(),
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
    })}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );

/**
 * A scripted OpenRouter model. Queue replies with `say`; with an empty queue it
 * writes a request for the user's last message, then confirms it in text.
 */
export function fakeChat() {
  const queue: ChatReply[] = [];
  const bodies: ChatBody[] = [];
  const reply = (body: ChatBody): ChatReply => {
    const tool = body.tools?.find((t) => t.function?.name === 'create_request');
    // Before a request with no workflow active (create_request has no settings yet), it picks
    // Text to image, as the assistant would for a scene.
    const [next] = queue;
    const inactive = !JSON.stringify(tool?.function?.parameters ?? {}).includes('"prompt"');
    if (inactive && (!next || (typeof next === 'object' && 'request' in next)))
      return { workflow: 'text-to-image' };
    const queued = queue.shift();
    if (queued) return queued;
    const last = body.messages.at(-1);
    if (last?.role === 'tool' && !JSON.stringify(last).includes('Active workflow'))
      return { text: 'I prepared the request. Review it when you are ready.' };
    const edit = JSON.stringify(tool?.function?.parameters ?? {}).includes('"source"');
    return {
      request: edit
        ? {
            prompt: 'Make the sky in [[input1]] pink; keep the landscape.',
            inputs: [{ asset: 'input1', role: 'source' }],
            seed: '42',
            batch_size: 1,
          }
        : {
            prompt: 'A quiet mountain lake at dawn',
            aspect_ratio: '16:9',
            seed: '42',
            batch_size: 1,
          },
    };
  };
  const fetcher: typeof fetch = async (_input, init) => {
    if (typeof init?.body !== 'string') throw Error('The fake chat expected a JSON body.');
    const body = JSON.parse(init.body) as ChatBody;
    if (JSON.stringify(body.messages[0]).includes('Generate a concise chat title'))
      return sse({ content: 'Mountain lake' });
    if (!body.tools?.length) return sse({ content: 'Keep draft' });
    bodies.push(body);
    const next = reply(body);
    if (next === 'until stopped')
      return new Promise((_resolve, reject) => {
        const signal = init.signal;
        if (!signal) throw Error('The fake chat expected an abort signal.');
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    if ('wait' in next) await next.wait;
    if ('text' in next) return sse({ reasoning: next.reasoning, content: next.text });
    const [name, args] =
      'workflow' in next
        ? ['use_workflow', { workflow: next.workflow }]
        : [next.request.request_id ? 'edit_request' : 'create_request', next.request];
    return sse({
      tool_calls: [
        {
          index: 0,
          id: randomUUID(),
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
  };
  return {
    fetch: fetcher,
    bodies,
    say: (...replies: ChatReply[]) => {
      queue.push(...replies);
    },
  };
}
