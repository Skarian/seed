import { Agent, type AgentTool, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import type { ChatAccounting } from '../../shared/contracts/chat.js';

export const CHAT_MODEL = 'google/gemma-4-31b-it';

// Static prices are deliberately not used for charged-cost reporting.
const model: Model<'openai-completions'> = {
  id: CHAT_MODEL,
  name: 'Gemma 4 31B',
  api: 'openai-completions',
  provider: 'openrouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  reasoning: true,
  input: ['text', 'image'],
  contextWindow: 262144,
  maxTokens: 8192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/** An object's fields; other JSON values have none. */
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? { ...value } : {};

/** Observe accounting while forwarding the original SSE bytes without buffering the response. */
function accountingFetch(
  transport: typeof fetch,
  report: (value: ChatAccounting) => void,
): typeof fetch {
  return async (input, init) => {
    const response = await transport(input, init);
    if (!response.body || !response.ok) return response;
    const decoder = new TextDecoder();
    let pending = '';
    const value: ChatAccounting = {
      id: null,
      provider: null,
      inputTokens: null,
      outputTokens: null,
      cost: null,
    };
    let lastReport = '';
    const number = (v: unknown) =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
    const observe = (line: string) => {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') return;
      try {
        const parsed: unknown = JSON.parse(data);
        if (parsed === null) return;
        const chunk = record(parsed);
        if (typeof chunk.id === 'string') value.id = chunk.id;
        if (typeof chunk.provider === 'string') value.provider = chunk.provider;
        if (chunk.usage) {
          const usage = record(chunk.usage);
          value.inputTokens = number(usage.prompt_tokens) ?? value.inputTokens;
          value.outputTokens = number(usage.completion_tokens) ?? value.outputTokens;
          value.cost = number(usage.cost) ?? value.cost;
        }
        const encoded = JSON.stringify(value);
        if (encoded !== lastReport) {
          lastReport = encoded;
          report({ ...value });
        }
      } catch {
        /* The provider adapter handles malformed protocol content. */
      }
    };
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          pending += decoder.decode(bytes, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) observe(line);
          if (pending.length > 1024 * 1024) throw new Error('Provider event exceeds size limit.');
          controller.enqueue(bytes);
        },
        flush() {
          observe(pending + decoder.decode());
        },
      }),
    );
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

/** The text parts of a message, joined. */
export const textOf = (content: Array<{ type: string; text?: string }>, separator = '\n') =>
  content
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join(separator);
/** Add the applicable schema fragment to SDK validation errors for model recovery.
 * The original transcript keeps the exact rejected call and SDK result. */
export function explainToolValidation(
  messages: AgentMessage[],
  tools: AgentTool[],
): AgentMessage[] {
  return messages.map((message) => {
    if (message.role !== 'toolResult' || !message.isError) return message;
    const text = textOf(message.content);
    if (!text.startsWith('Validation failed for tool ')) return message;
    const schema: unknown = tools.find((t) => t.name === message.toolName)?.parameters;
    if (!schema) return message;
    const fields = [...new Set([...text.matchAll(/^  - ([^:]+):/gm)].map((m) => m[1] ?? ''))];
    const expected = fields.map((field) => {
      let node: unknown = schema;
      for (const part of field
        .replace(/\[(\d+)\]/g, '.$1')
        .replace(/^\//, '')
        .split(/[./]/))
        node = /^\d+$/.test(part) ? record(node).items : record(record(node).properties)[part];
      return {
        field,
        ...(node ? { expected: node } : { message: 'Use only properties in the tool schema.' }),
      };
    });
    return {
      ...message,
      content: [
        ...message.content,
        {
          type: 'text' as const,
          text: JSON.stringify({
            saved: false,
            correction: expected,
            next_action:
              'Correct the rejected fields and retry. Preserve all other requested settings; do not omit them to bypass an error.',
          }),
        },
      ],
    };
  });
}

export function createChatAgent(options: {
  apiKey: string;
  systemPrompt: string;
  tools?: AgentTool[];
  reasoning?: boolean;
  maxTokens?: number;
  fetch?: typeof fetch;
  onAccounting?: (value: ChatAccounting) => void;
}) {
  if (!options.apiKey.trim()) throw new Error('Add your OpenRouter key in Admin → Credentials.');
  let turns = 0;
  return new Agent({
    initialState: {
      model,
      systemPrompt: options.systemPrompt,
      messages: [],
      tools: options.tools ?? [],
      thinkingLevel: options.reasoning === false ? 'off' : 'medium',
    },
    toolExecution: 'sequential',
    transformContext: (messages) =>
      Promise.resolve(explainToolValidation(messages, options.tools ?? [])),
    streamFn: (_model, context, streamOptions) => {
      if (++turns > 8)
        throw new Error('Agent turn limit reached. Send another message to continue.');
      return streamSimple(model, context, {
        ...streamOptions,
        apiKey: options.apiKey,
        maxTokens: options.maxTokens ?? 8192,
        maxRetries: 0,
        timeoutMs: 600_000,
        fetch: accountingFetch(options.fetch ?? fetch, options.onAccounting ?? (() => {})),
        onPayload(payload) {
          const body = payload as Record<string, unknown>;
          // OpenRouter's strict parameter routing uses max_tokens and does not
          // advertise OpenAI's response-storage parameter for these endpoints.
          body.max_tokens = body.max_completion_tokens ?? 8192;
          delete body.max_completion_tokens;
          delete body.store;
          body.provider = { order: ['parasail'], allow_fallbacks: true, require_parameters: true };
          body.reasoning = { enabled: options.reasoning !== false };
          delete body.reasoning_effort;
          body.stream_options = { include_usage: true };
          return body;
        },
      });
    },
  });
}
