// Generate's client rules: approval capacity, idempotent resubmission and the remembered size.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GenerationRequest, InputReference } from '../shared/contracts/generation.js';
import type { LocalWorkerView, PoolSnapshot, PoolWorker } from '../shared/contracts/pool.js';
import type { WorkflowId } from '../shared/studio.js';
import { patchGeneration } from '../shared/generation.js';
import { emptyDraft } from '../web/drafts.js';
import { hasCapacity, sendAttempt, sizeToApply } from '../web/generation.js';
import { RequestForm, pickSize } from '../web/request-form.js';
import { poolWorker as cloud } from './fake-pool.js';

afterEach(() => vi.unstubAllGlobals());

const lora = { id: 'style', revision: 'r2', scale: 1 };
const installed = {
  route: 'image' as const,
  name: 'Style',
  filename: 'style.safetensors',
  sha256: 'abc',
};
const thisPc = (values: Partial<LocalWorkerView> = {}): LocalWorkerView => ({
  id: 'local',
  gpu: 'Synthetic GPU',
  vram_gb: 32,
  worker_class: 'image',
  installed_loras: [],
  created_at: '2026-01-01T00:00:00Z',
  executor: 'local',
  enabled: true,
  paused: false,
  state: 'sleeping',
  workflows: ['text-to-image', 'image-to-image'],
  ready: true,
  runtime_revision: 'r1',
  ...values,
});
const pool = (workers: PoolWorker[], local: LocalWorkerView | null = null): PoolSnapshot => ({
  local,
  server_time: '2026-01-01T00:00:00Z',
  workers,
  summary: {
    active: 0,
    ready: 0,
    busy: 0,
    preparing: 0,
    needs_attention: 0,
    hourly: 0,
    estimated_spend: 0,
    image: 0,
    video: 0,
  },
});
const request = (workflow: WorkflowId, values: Partial<GenerationRequest> = {}) =>
  patchGeneration(emptyDraft(workflow).request, values);

describe('approval capacity', () => {
  it('counts cloud workers of the right kind that are starting or can take the request', () => {
    const image = request('text-to-image');
    expect(hasCapacity(undefined, image)).toBe(false);
    expect(hasCapacity(pool([]), image)).toBe(false);
    expect(hasCapacity(pool([cloud()]), image)).toBe(true);
    expect(hasCapacity(pool([cloud({ state: 'generating' })]), image)).toBe(true);
    expect(hasCapacity(pool([cloud()]), request('text-to-video'))).toBe(false);
    expect(hasCapacity(pool([cloud({ worker_class: 'video' })]), request('text-to-video'))).toBe(
      true,
    );
    for (const state of ['needs_attention', 'reconnecting', 'releasing', 'released'] as const)
      expect(hasCapacity(pool([cloud({ state })]), image)).toBe(false);
    expect(hasCapacity(pool([cloud({ quit_mode: 'finish' })]), image)).toBe(false);
    expect(hasCapacity(pool([cloud()]), request('text-to-image', { target: 'local' }))).toBe(false);
  });

  it('needs a ready cloud worker to hold the LoRA revision, unless it is still starting', () => {
    const styled = request('text-to-image', { loras: [lora] });
    expect(hasCapacity(pool([cloud()]), styled)).toBe(false);
    const holding = cloud({ installed_loras: [{ ...installed, id: 'style', revision: 'r2' }] });
    expect(hasCapacity(pool([holding]), styled)).toBe(true);
    const older = cloud({ installed_loras: [{ ...installed, id: 'style', revision: 'r1' }] });
    expect(hasCapacity(pool([older]), styled)).toBe(false);
    expect(hasCapacity(pool([cloud({ state: 'preparing' })]), styled)).toBe(true);
  });

  it('needs image editing support on a cloud worker for image editing', () => {
    const editing = request('image-to-image');
    expect(hasCapacity(pool([cloud()]), editing)).toBe(false);
    expect(hasCapacity(pool([cloud({ workflows: ['image-to-image'] })]), editing)).toBe(true);
  });

  it('counts This PC when it is on, not paused, runs the workflow and the target allows it', () => {
    const image = request('text-to-image');
    expect(hasCapacity(pool([], thisPc()), image)).toBe(true);
    expect(hasCapacity(pool([], thisPc()), { ...image, target: 'local' })).toBe(true);
    expect(hasCapacity(pool([], thisPc()), { ...image, target: 'cloud' })).toBe(false);
    expect(hasCapacity(pool([], thisPc({ paused: true })), image)).toBe(false);
    expect(hasCapacity(pool([], thisPc({ enabled: false })), image)).toBe(false);
    expect(hasCapacity(pool([], thisPc()), request('text-to-video'))).toBe(false);
    expect(hasCapacity(pool([], thisPc()), request('image-to-image'))).toBe(true);
  });
});

describe('Generate resubmission', () => {
  /** Answers each submission with `replies` in turn and records the keys it was sent with. */
  function server(...replies: Array<'lost' | 'refused' | 'accepted'>) {
    const keys: string[] = [];
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      keys.push(headers.get('Idempotency-Key') ?? '');
      bodies.push(typeof init.body === 'string' ? JSON.parse(init.body) : init.body);
      const reply = replies.shift();
      if (reply === 'lost') return Promise.reject(new TypeError('Failed to fetch'));
      if (reply === 'refused')
        return Promise.resolve(
          Response.json({ error: { message: 'Choose a prompt.' } }, { status: 400 }),
        );
      return Promise.resolve(Response.json({ jobs: [] }));
    });
    return { keys, bodies };
  }
  const scope = 'sfw:text-to-image';
  const draft = { request: request('text-to-image', { prompt: 'A synthetic lighthouse' }) };
  const attempts: Parameters<typeof sendAttempt>[0] = new Map();
  afterEach(() => attempts.clear());

  it('resends a submission whose reply was lost with the same key and body', async () => {
    const sent = server('lost', 'lost', 'accepted');
    expect(await sendAttempt(attempts, scope, draft)).toEqual({
      error: 'Seed is unavailable. Reconnecting… Retrying will check the same submission.',
    });
    await sendAttempt(attempts, scope, structuredClone(draft));
    expect(await sendAttempt(attempts, scope, draft)).toEqual({ jobs: [] });
    expect(new Set(sent.keys).size).toBe(1);
    expect(sent.keys[0]).toMatch(/^[\w-]{16,128}$/);
    expect(sent.bodies[2]).toEqual(sent.bodies[0]);
    expect(attempts.size).toBe(0);
  });

  it('uses a new key after the draft changes, after a refusal and after success', async () => {
    const sent = server('lost', 'refused', 'accepted', 'accepted');
    await sendAttempt(attempts, scope, draft);
    const changed = { request: { ...draft.request, prompt: 'A synthetic harbor' } };
    expect(await sendAttempt(attempts, scope, changed)).toEqual({ error: 'Choose a prompt.' });
    await sendAttempt(attempts, scope, changed);
    await sendAttempt(attempts, scope, changed);
    expect(new Set(sent.keys).size).toBe(4);
  });

  it('keeps each scope’s unanswered submission apart and does not upload inputs again', async () => {
    const sent = server('lost', 'lost', 'accepted');
    const reference: InputReference = {
      id: 'input-1',
      asset_id: 'asset-1',
      kind: 'image',
      role: 'reference',
    };
    const commit = vi.fn(() => Promise.resolve([reference]));
    const inputs = { items: [], commit };
    const video = { request: request('reference-to-video', { prompt: 'Synthetic motion' }) };
    await sendAttempt(attempts, 'sfw:reference-to-video', video, inputs);
    await sendAttempt(attempts, scope, draft);
    await sendAttempt(attempts, 'sfw:reference-to-video', video, inputs);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(sent.keys[2]).toBe(sent.keys[0]);
    expect(sent.keys[1]).not.toBe(sent.keys[0]);
    expect(attempts.get(scope)?.draft).toEqual(draft);
  });
});

describe('remembered resolution', () => {
  const scope = 'sfw:text-to-image';
  const draft = emptyDraft('text-to-image');
  const hold = { scope, touched: '', draft, wanted: '2mp' as const, candidates: false };

  it('applies the remembered size when a workflow opens untouched', () => {
    expect(draft.request.output.size).not.toBe('2mp');
    expect(sizeToApply(hold)).toBe('2mp');
    expect(sizeToApply({ ...hold, wanted: draft.request.output.size })).toBeUndefined();
    expect(sizeToApply({ ...hold, wanted: undefined })).toBeUndefined();
  });

  it('never overrides a size the user chose before the preferences arrived', () => {
    expect(sizeToApply({ ...hold, touched: scope })).toBeUndefined();
    expect(sizeToApply({ ...hold, touched: 'sfw:text-to-video' })).toBe('2mp');
    expect(sizeToApply({ ...hold, draft: { ...draft, sourceJob: 'job-1' } })).toBeUndefined();
    expect(sizeToApply({ ...hold, pending: draft })).toBeUndefined();
    expect(sizeToApply({ ...hold, scope: '' })).toBeUndefined();
  });

  it('keeps the remembered size when the orientation swaps, and swaps its dimensions', () => {
    const output = { aspect: '9:16' as const, size: '2mp' as const };
    const portrait = { request: request('text-to-image', { output }) };
    expect(sizeToApply({ ...hold, draft: portrait })).toBeUndefined();
    expect(
      resolutionField(request('text-to-image', { output: { ...output, aspect: '16:9' } })),
    ).toMatchObject({ disabled: false, selected: '1920 × 1080' });
    expect(resolutionField(portrait.request)).toMatchObject({
      disabled: false,
      selected: '1080 × 1920',
    });
  });

  it('waits for a source image before offering sizes for image editing', () => {
    const editing = request('image-to-image');
    expect(resolutionField(editing)).toEqual({
      disabled: true,
      selected: 'Choose a source image first.',
      options: ['Choose a source image first.'],
    });
    const source = [{ role: 'source', width: 1600, height: 1200 }];
    expect(resolutionField(editing, source)).toEqual({
      disabled: false,
      selected: '1184 × 864',
      options: ['736 × 544', '1184 × 864', '1600 × 1216'],
    });
  });

  it('saves a picked size as a preference in Generate only, never from Chat review', () => {
    const onChange = vi.fn();
    const choose = vi.fn();
    const image = request('text-to-image');
    pickSize({ request: image, onChange }, '2mp');
    expect(onChange).toHaveBeenCalledWith({ output: { ...image.output, size: '2mp' } });
    expect(choose).not.toHaveBeenCalled();
    onChange.mockClear();
    pickSize({ request: image, onChange, resolution: { ready: true, choose, note: '' } }, '2mp');
    expect(choose).toHaveBeenCalledWith('2mp');
    expect(onChange).not.toHaveBeenCalled();
  });
});

/** The Resolution select of the request settings form, rendered as static markup. */
function resolutionField(
  value: GenerationRequest,
  inputs?: Array<{ role: string; width: number; height: number }>,
) {
  const client = new QueryClient();
  const form = createElement(RequestForm, { request: value, onChange: () => undefined, inputs });
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, form));
  const [, tag = '', body = ''] =
    /Resolution<\/label><span[^>]*>(<select[^>]*>)(.*?)<\/select>/.exec(html) ?? [];
  const options = [...body.matchAll(/<option[^>]*>(.*?)<\/option>/g)];
  return {
    disabled: tag.includes(' disabled=""'),
    selected: options.find(([option]) => option.includes('selected'))?.[1],
    options: options.map(([, label]) => label),
  };
}
