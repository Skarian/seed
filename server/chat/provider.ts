import { SeedError } from '../../shared/client-failure.js';
import {
  Agent,
  type AgentEvent,
  type AgentTool,
  type AgentMessage,
} from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Message, Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import type { ChatAccounting, TurnStep, TurnTranscript } from '../../shared/contracts/chat.js';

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

// A response may report usage several times, sometimes before it supplies an id.
export type ReportUsage = (value: ChatAccounting, update: boolean) => void;
/** Observe accounting while forwarding the original SSE bytes without buffering the response. */
function accountingFetch(transport: typeof fetch, report: ReportUsage): typeof fetch {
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
          const details = record(usage.prompt_tokens_details);
          value.cacheReadTokens = number(details.cached_tokens) ?? value.cacheReadTokens ?? null;
          value.cacheWriteTokens =
            number(details.cache_write_tokens) ?? value.cacheWriteTokens ?? null;
          value.inputTokens = number(usage.prompt_tokens) ?? value.inputTokens;
          value.outputTokens = number(usage.completion_tokens) ?? value.outputTokens;
          value.cost = number(usage.cost) ?? value.cost;
        }
        const encoded = JSON.stringify(value);
        if (encoded !== lastReport) {
          report({ ...value }, Boolean(lastReport));
          lastReport = encoded;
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
          if (pending.length > 1024 * 1024)
            throw new SeedError('Provider event exceeds size limit.');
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
const textOf = (content: Array<{ type: string; text?: string }>, separator = '\n') =>
  content
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join(separator);
/** Add the applicable schema fragment to SDK validation errors for model recovery.
 * SDK errors include the arguments. Keep only fields defined by the tool. */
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
    const call = messages
      .flatMap((m) => (m.role === 'assistant' ? m.content : []))
      .find((part) => part.type === 'toolCall' && part.id === message.toolCallId);
    const unknown = Object.keys(call?.type === 'toolCall' ? record(call.arguments) : {}).filter(
      (key) => !(key in record(record(schema).properties)),
    );
    const fields = [...new Set([...text.matchAll(/^  - ([^:]+):/gm)].map((m) => m[1] ?? ''))];
    const expected = fields.map((field) => {
      let node: unknown = schema;
      for (const part of field
        .replace(/\[(\d+)\]/g, '.$1')
        .replace(/^\//, '')
        .split(/[./]/))
        node = /^\d+$/.test(part) ? record(node).items : record(record(node).properties)[part];
      return {
        field: node || field === 'size' ? field : 'request',
        ...(node
          ? { expected: node }
          : {
              message: unknown.includes('inputs')
                ? 'This workflow takes no inputs. To use an existing picture, video or audio, create an image-to-image or reference-to-video request.'
                : unknown.length
                  ? `Remove ${unknown.join(', ')}: not a setting. Sections of the prompt belong inside the prompt text.`
                  : 'Use only properties in the tool schema.',
            }),
      };
    });
    return {
      ...message,
      content: [
        { type: 'text' as const, text: 'Tool validation failed.' },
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

/** A stopped or failed turn leaves a user message without a reply. The next one continues it. */
function joinUserMessages(messages: AgentMessage[]) {
  const joined: AgentMessage[] = [];
  for (const message of messages) {
    const last = joined.at(-1);
    if (message.role === 'user' && last?.role === 'user')
      joined.splice(-1, 1, {
        ...message,
        content: [last, message].flatMap(({ content }) =>
          typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content,
        ),
      });
    else joined.push(message);
  }
  return joined;
}
/** A reply known only by its text, as a message of the conversation. */
export const spoken = (text: string): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'stop',
  timestamp: 0,
});

export function createChatAgent(options: {
  apiKey: string;
  systemPrompt: string;
  /** The conversation before this turn. */
  messages?: Message[];
  tools?: AgentTool[];
  /** Whether the latest tool calls finished the user's request, so no reply is needed. */
  finished?: (message: AssistantMessage) => boolean;
  beforeStep?: (agent: Agent) => Promise<void>;
  reasoning?: boolean;
  maxTokens?: number;
  fetch?: typeof fetch;
  onAccounting?: ReportUsage;
}) {
  if (!options.apiKey.trim())
    throw new SeedError('Add your OpenRouter key in Admin → Credentials.');
  let turns = 0;
  const limit = 8;
  const { tools = [] } = options;
  const agent: Agent = new Agent({
    initialState: {
      model,
      systemPrompt: options.systemPrompt,
      messages: options.messages ?? [],
      tools,
      thinkingLevel: options.reasoning ? 'medium' : 'off',
    },
    toolExecution: 'sequential',
    prepareNextTurnWithContext: async () => {
      if (turns < limit) await options.beforeStep?.(agent);
      return undefined;
    },
    shouldStopAfterTurn: ({ message }) => options.finished?.(message) ?? false,
    transformContext: (messages) =>
      Promise.resolve(joinUserMessages(explainToolValidation(messages, tools))),
    streamFn: (_model, context, streamOptions) => {
      if (++turns > limit)
        throw new SeedError('Agent turn limit reached. Send another message to continue.');
      return streamSimple(model, context, {
        ...streamOptions,
        apiKey: options.apiKey,
        maxTokens: options.maxTokens ?? 8192,
        maxRetries: 0,
        timeoutMs: 600_000,
        fetch: accountingFetch(options.fetch ?? fetch, options.onAccounting ?? (() => {})),
        onPayload(payload) {
          const body = record(payload);
          // OpenRouter's strict parameter routing uses max_tokens and does not
          // advertise OpenAI's response-storage parameter for these endpoints.
          body.max_tokens = body.max_completion_tokens ?? 8192;
          delete body.max_completion_tokens;
          delete body.store;
          // zdr: only companies that do not keep the conversation.
          body.provider = {
            order: ['parasail'],
            allow_fallbacks: true,
            require_parameters: true,
            zdr: true,
          };
          body.reasoning = { enabled: options.reasoning ?? false };
          delete body.reasoning_effort;
          body.stream_options = { include_usage: true };
          return body;
        },
      });
    },
  });
  return agent;
}
// Keep display data structured; never persist binary media from tool output here.
function displayResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(displayResult);
  if (value && typeof value === 'object') {
    const v = record(value);
    if (v.type === 'image' || v.type === 'audio') return { type: v.type, mimeType: v.mimeType };
    return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, displayResult(item)]));
  }
  return value;
}
const toolFailure = 'Tool failed. Check the tool arguments and retry.';
export function recordTurnEvent(
  turn: TurnTranscript,
  event: AgentEvent,
  messageIndex: number,
  at = new Date().toISOString(),
  failures?: ReadonlyMap<string, string>,
) {
  if (turn.state !== 'running') return;
  if (
    (event.type === 'message_update' || event.type === 'message_end') &&
    event.message.role === 'assistant'
  ) {
    event.message.content.forEach((part, index) => {
      if (part.type !== 'thinking' && part.type !== 'text') return;
      if (part.type === 'thinking' && part.redacted) return;
      const id = `message-${messageIndex}-${index}`,
        text = part.type === 'thinking' ? part.thinking : part.text;
      let step = turn.steps.find((s) => s.id === id);
      if (!step) {
        step = { id, kind: part.type === 'thinking' ? 'reasoning' : 'text', started_at: at };
        turn.steps.push(step);
      }
      step.text = text;
      if (event.type === 'message_end') step.ended_at = at;
    });
  }
  if (event.type === 'tool_execution_start' && !turn.steps.some((s) => s.id === event.toolCallId))
    turn.steps.push({
      id: event.toolCallId,
      kind: 'tool',
      name: event.toolName,
      input: displayResult(event.args),
      state: 'running',
      started_at: at,
    });
  if (event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
    const step = turn.steps.find((s) => s.id === event.toolCallId);
    if (step) {
      step.result =
        event.type === 'tool_execution_end' && event.isError
          ? Object.hasOwn(record(step.input), 'size')
            ? 'Set size in the request editor. Omit size from the tool call.'
            : (failures?.get(event.toolCallId) ?? toolFailure)
          : displayResult(event.type === 'tool_execution_end' ? event.result : event.partialResult);
      if (event.type === 'tool_execution_end') {
        step.state = event.isError ? 'failed' : 'succeeded';
        step.ended_at = at;
      }
    }
  }
}
export function finishTurn(
  turn: TurnTranscript,
  state: 'completed' | 'failed' | 'stopped',
  at = new Date().toISOString(),
) {
  turn.state = state;
  turn.ended_at = at;
  for (const step of turn.steps)
    if (step.state === 'running') {
      step.state = 'stopped';
      step.ended_at = at;
    }
}
/** The text of an agent's completed final reply. */
export function finalText(agent: Agent, incomplete: string, separator = '\n') {
  const final = agent.state.messages.at(-1);
  if (final?.role !== 'assistant' || final.stopReason !== 'stop') throw new SeedError(incomplete);
  return textOf(final.content, separator);
}
export const stepText = (steps: TurnStep[], kind: TurnStep['kind']) =>
  steps
    .filter((s) => s.kind === kind)
    .map((s) => s.text ?? '')
    .join('\n');
// Text following the latest tool is the currently streamed response.
export const replyText = (steps: TurnStep[]) =>
  stepText(steps.slice(steps.map((s) => s.kind).lastIndexOf('tool') + 1), 'text');
export function stopError(final: { stopReason: string; errorMessage?: string }) {
  const reason = final.errorMessage ?? '';
  if (final.stopReason === 'length')
    return 'Agent output limit reached. Send feedback to continue.';
  if (/\b401\b|invalid api key/i.test(reason))
    return 'OpenRouter rejected the API key. Update it in Admin under Credentials.';
  if (/\b402\b|insufficient credits/i.test(reason))
    return 'OpenRouter has insufficient credits. Add credits before continuing.';
  if (/\b429\b|rate limit/i.test(reason))
    return 'OpenRouter rate limit reached. Wait a moment before continuing.';
  if (/\b(408|504)\b|timed out|timeout/i.test(reason))
    return 'The model response timed out. Saved request changes are preserved; send a follow-up to continue.';
  return 'The model response was interrupted. Send a follow-up to continue.';
}

/** What this turn adds to the conversation, as later turns send it again. */
export function storedMessages(
  agent: Agent,
  tools: AgentTool[],
  from: number,
  /** The version to keep of each user message sent. */
  kept: ReadonlyMap<AgentMessage, Message>,
): Message[] {
  return explainToolValidation(agent.state.messages, tools)
    .slice(from)
    .flatMap((m): Message[] => {
      if (m.role === 'user') return [kept.get(m) ?? m];
      if (m.role === 'toolResult')
        return [
          { ...m, content: m.content.filter((part) => part.type === 'text'), details: undefined },
        ];
      if (m.role !== 'assistant' || ['error', 'aborted'].includes(m.stopReason)) return [];
      return [{ ...m, content: m.content.filter((part) => part.type !== 'thinking') }];
    });
}
