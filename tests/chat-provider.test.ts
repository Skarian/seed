// The Pi agent over OpenRouter: requests, accounting, aborts and turn transcripts.
import { describe, it, expect } from 'vitest';
import { Type, type ToolResultMessage } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { ChatAccounting, TurnTranscript } from '../shared/contracts/chat.js';
import {
  stopError,
  createChatAgent,
  explainToolValidation,
  CHAT_MODEL,
  finishTurn,
  recordTurnEvent,
} from '../server/chat/provider.js';
import { partText, providerBody, toolCalls, type ProviderBody } from './chat-fixture.js';

it.each([
  ['401', 'API key'],
  ['402', 'credits'],
  ['429', 'rate limit'],
  ['504', 'timed out'],
])('classifies OpenRouter %s without echoing the response', (status, guidance) => {
  const reason = stopError({ stopReason: 'error', errorMessage: status + ' privateResponse7462' });
  expect(reason).toContain(guidance);
  expect(reason).not.toContain('privateResponse7462');
});
function response(chunks: object[]) {
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
const done = {
  id: 'gen-test',
  provider: 'Fallback provider',
  choices: [{ index: 0, delta: { content: 'Ready' }, finish_reason: 'stop' }],
  usage: {
    prompt_tokens: 20,
    prompt_tokens_details: { cached_tokens: 16, cache_write_tokens: 0 },
    completion_tokens: 5,
    total_tokens: 25,
    cost: 0.00042,
  },
};

describe('Seed Pi/OpenRouter integration', () => {
  it('sends zero tools before activation and defaults reasoning to off', async () => {
    const requests: ProviderBody[] = [];
    const accounting: ChatAccounting[] = [];
    const agent = createChatAgent({
      apiKey: 'fake',
      systemPrompt: 'Chat',
      onAccounting: (value) => accounting.push(value),
      fetch: (_url, init) => {
        requests.push(providerBody(init));
        return Promise.resolve(response([done]));
      },
    });
    await agent.prompt('Hello');
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.model).toBe(CHAT_MODEL);
    expect(request?.max_tokens).toBe(8192);
    expect(request).not.toHaveProperty('max_completion_tokens');
    expect(request).not.toHaveProperty('store');
    expect(request?.tools ?? []).toHaveLength(0);
    expect(request?.reasoning).toEqual({ enabled: false });
    expect(request?.provider).toEqual({
      order: ['parasail'],
      allow_fallbacks: true,
      require_parameters: true,
      zdr: true,
    });
    expect(accounting.at(-1)).toEqual({
      id: 'gen-test',
      provider: 'Fallback provider',
      inputTokens: 20,
      cacheReadTokens: 16,
      cacheWriteTokens: 0,
      outputTokens: 5,
      cost: 0.00042,
    });
  });

  it('replays images and tool results while exposing the given tools', async () => {
    const requests: ProviderBody[] = [];
    let executions = 0;
    const agent = createChatAgent({
      apiKey: 'fake',
      systemPrompt: 'Workflow guide',
      reasoning: true,
      tools: [
        {
          name: 'prepare_video',
          label: 'Video',
          description: 'Prepare a review card',
          parameters: Type.Object({ prompt: Type.String() }),
          execute: () => {
            executions++;
            return Promise.resolve({
              content: [{ type: 'text', text: 'revision-1' }],
              details: {},
            });
          },
        },
      ],
      fetch: (_url, init) => {
        requests.push(providerBody(init));
        return Promise.resolve(
          requests.length === 1
            ? toolCalls(
                [{ id: 'call-1', name: 'prepare_video', args: { prompt: 'Animate the image' } }],
                'gen-tool',
              )
            : response([done]),
        );
      },
    });
    await agent.prompt('Animate this', [
      { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
    ]);
    expect(executions).toBe(1);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.tools?.map((t) => t.function.name)).toEqual(['prepare_video']);
      expect(request.reasoning).toEqual({ enabled: true });
      expect(JSON.stringify(request.messages)).toContain('data:image/png;base64,aGVsbG8=');
    }
    expect(partText(requests[1]!, 'tool')).toContain('revision-1');
  });

  it('leaves missing accounting unknown and reports stream errors', async () => {
    const accounting: ChatAccounting[] = [];
    const agent = createChatAgent({
      apiKey: 'fake',
      systemPrompt: 'Chat',
      onAccounting: (v) => accounting.push(v),
      fetch: () =>
        Promise.resolve(
          response([{ id: 'failed', error: { message: 'Provider unavailable', code: 503 } }]),
        ),
    });
    await agent.prompt('Hello');
    expect(agent.state.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'error' });
    expect(accounting.at(-1)?.cost).toBeNull();
  });

  it('aborts the outstanding HTTP request without retrying', async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    const agent = createChatAgent({
      apiKey: 'fake',
      systemPrompt: 'Chat',
      fetch: (_url, init) => {
        calls++;
        started();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      },
    });
    const pending = agent.prompt('Hello');
    await ready;
    agent.abort();
    await pending;
    expect(calls).toBe(1);
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: 'aborted' });
  });
});

it('explains rejected enum choices without changing original tool evidence', () => {
  const tool: AgentTool = {
    name: 'create_request',
    label: 'Create request',
    description: 'Create a request',
    parameters: Type.Object({ audio_output: Type.String({ enum: ['generated', 'silent'] }) }),
    execute: () => Promise.reject(Error('Not called.')),
  };
  const result: ToolResultMessage = {
    role: 'toolResult',
    toolCallId: 'call-1',
    toolName: 'create_request',
    isError: true,
    timestamp: 0,
    content: [
      {
        type: 'text',
        text: 'Validation failed for tool "create_request":\n  - audio_output: must be equal to one of the allowed values\n\nReceived arguments:\nprivateChat7462',
      },
    ],
  };
  const [explained] = explainToolValidation([result], [tool]);
  const texts =
    explained?.role === 'toolResult'
      ? explained.content.map((c) => (c.type === 'text' ? c.text : ''))
      : [];
  expect(texts[1]).toContain('"enum":["generated","silent"]');
  expect(texts[1]).toContain('"saved":false');
  expect(JSON.stringify(explained)).not.toContain('privateChat7462');
  expect(result.content).toHaveLength(1);
  expect(explainToolValidation([{ ...result, isError: false }], [tool])[0]).toEqual({
    ...result,
    isError: false,
  });
});

it('keeps streaming tool output, stops pending tools, and ignores late events', () => {
  const turn: TurnTranscript = { started_at: '2026-09-13T10:00:00Z', state: 'running', steps: [] };
  recordTurnEvent(
    turn,
    {
      type: 'tool_execution_start',
      toolCallId: 'one',
      toolName: 'prepare_image',
      args: { operations: [] },
    },
    0,
    '2026-09-13T10:00:01Z',
  );
  recordTurnEvent(
    turn,
    {
      type: 'tool_execution_update',
      toolCallId: 'one',
      toolName: 'prepare_image',
      args: {},
      partialResult: {
        content: [
          { type: 'text', text: 'Checking' },
          { type: 'image', data: 'binary', mimeType: 'image/png' },
        ],
      },
    },
    0,
  );
  expect(turn.steps[0]!.result).toEqual({
    content: [
      { type: 'text', text: 'Checking' },
      { type: 'image', mimeType: 'image/png' },
    ],
  });
  finishTurn(turn, 'stopped', '2026-09-13T10:00:02Z');
  recordTurnEvent(
    turn,
    {
      type: 'tool_execution_end',
      toolCallId: 'one',
      toolName: 'prepare_image',
      result: { content: [] },
      isError: false,
    },
    0,
  );
  expect(turn.steps[0]!.state).toBe('stopped');
  expect(turn.ended_at).toBe('2026-09-13T10:00:02Z');
});
