// What the web app says: assistant Markdown, worker setup progress and job recovery.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { JobRecord } from '../shared/contracts/jobs.js';
import type { PoolWorker } from '../shared/contracts/pool.js';
import { jobState } from '../shared/jobs.js';
import { emptyDraft } from '../web/drafts.js';
import { explanation, outputButtons } from '../web/job-details.js';
import { Markdown } from '../web/markdown.js';
import { Preparation } from '../web/worker-setup.js';
import { poolWorker } from './fake-pool.js';

const markdown = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { text, streaming: false }));

describe('assistant Markdown', () => {
  it('links only web, mail and in-app addresses', () => {
    const html = markdown(
      [
        '[web](https://example.test/a) [mail](mailto:someone@example.test) [app](/library)',
        '[anchor](#top) [script](javascript:alert(1)) [data](data:text/html,hi)',
        '[file](file:///c:/secret) [vb](VBScript:run)',
      ].join('\n\n'),
    );
    const hrefs = [...html.matchAll(/<a[^>]*?(?: href="([^"]*)")?[^>]*>/g)].map(([, href]) => href);
    expect(hrefs).toEqual([
      'https://example.test/a',
      'mailto:someone@example.test',
      '/library',
      '#top',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(html).not.toMatch(/javascript:|data:text|file:|vbscript:/i);
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('renders raw HTML as plain text and images as their description', () => {
    const html = markdown(
      'Before <script>alert(1)</script><b onclick="x()">bold</b> after\n\n![A red door](https://example.test/door.png) ![](https://example.test/x.png)',
    );
    expect(html).not.toMatch(/<script|<b[ >]|<img/);
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('<span>A red door</span>');
    expect(html).toContain('<span>Image</span>');
    expect(html).not.toContain('door.png');
  });
});

type Prep = NonNullable<PoolWorker['preparation']>;
const MB = 1024 ** 2;
const now = '2026-01-01T00:10:00Z';
const prep = (values: Partial<Prep> = {}): Prep => ({
  phase: 'models',
  stage: 'downloading',
  bytes_per_second: 50 * MB,
  eta_seconds: 90,
  last_transfer_update_at: '2026-01-01T00:09:58Z',
  bytes_done: 512 * MB,
  bytes_total: 2048 * MB,
  files: [],
  ...values,
});
/** The setup progress a worker card shows, as its visible text. */
function setup(values: Partial<PoolWorker>) {
  const worker = poolWorker({ state: 'preparing', ...values });
  const html = renderToStaticMarkup(createElement(Preparation, { worker, serverTime: now }));
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('worker setup progress', () => {
  it('names each provider stage before model downloads start', () => {
    expect(setup({ state: 'starting' })).toBe(
      'Acquire Models Engine Starting your worker Waiting for the provider to start the container and connect.',
    );
    const stages = [
      ['downloading_container', 'Downloading worker container'],
      ['verifying_container', 'Verifying worker container'],
      ['retrying_container', 'Provider retrying container startup'],
      ['waiting_for_ssh', 'Connecting to your worker'],
    ] as const;
    for (const [stage, title] of stages)
      expect(setup({ state: 'starting', startup_stage: stage })).toContain(title);
  });

  it('shows download progress, rate, time left and how fresh the last update is', () => {
    const shown = setup({ preparation: prep() });
    for (const text of [
      'Downloading models 25%',
      '512 MB of 2 GB 50 MB/s',
      'Last transfer update just now',
      'About 2m of downloads left. Engine startup follows.',
    ])
      expect(shown).toContain(text);
    expect(setup({ preparation: prep({ eta_seconds: 30 }) })).toContain(
      'Less than a minute of downloads left.',
    );
    expect(setup({ preparation: prep({ eta_seconds: 3720 }) })).toContain(
      'About 1h 2m of downloads left.',
    );
  });

  it('says when a transfer goes quiet, and measures again when it resumes', () => {
    const stale = setup({
      preparation: prep({ stalled: true, last_transfer_update_at: '2026-01-01T00:07:30Z' }),
    });
    expect(stale).toContain('Rate unavailable');
    expect(stale).toContain('Last transfer update 2m ago');
    expect(stale).toContain('Waiting for transfer updates. The worker may still be downloading.');
    expect(stale).not.toContain('downloads left');
    const resumed = setup({ preparation: prep({ bytes_per_second: 0, eta_seconds: null }) });
    expect(resumed).toContain('Measuring rate');
    expect(resumed).toContain('Measuring download speed. Files download directly to this worker.');
    const noEta = setup({ preparation: prep({ eta_seconds: null }) });
    expect(noEta).not.toContain('Measuring download speed');
    expect(noEta).toContain('Files download directly to this worker.');
    const unreported = setup({ preparation: prep({ bytes_per_second: undefined }) });
    expect(unreported).toContain('Rate unavailable');
    expect(unreported).toContain('Transfer speed is not reported.');
    const finished = setup({
      preparation: prep({ bytes_done: 2048 * MB, eta_seconds: null }),
    });
    expect(finished).toContain('Downloads finished. Checking files before engine startup.');
  });

  it('lists model files and their state', () => {
    const files: Prep['files'] = [
      { path: 'diffusion_models/m.safetensors', name: 'm', ready: true, optional: false },
      {
        path: 'text_encoders/t.safetensors',
        name: 't',
        ready: false,
        optional: false,
        state: 'downloading',
        bytes: 1024,
        total: 2048,
      },
      { path: 'loras/a.safetensors', name: 'a', ready: false, optional: true, omitted: true },
    ];
    const shown = setup({ preparation: prep({ files }) });
    expect(shown).toContain(
      'Model files · 1 of 2 verified Image model Verified Text encoder 1 KB / 2 KB Adapter 1 Skipped',
    );
  });

  it('switches to verifying, then engine start, and hides once ready', () => {
    const verifying = setup({ preparation: prep({ stage: 'verifying' }) });
    expect(verifying).toContain('Checking model files');
    expect(verifying).toContain('Verifying downloaded files before starting the engine.');
    expect(verifying).not.toMatch(/MB\/s|Rate unavailable|Last transfer update|downloads left/);
    const engine = setup({ preparation: prep({ stage: 'starting_engine' }) });
    expect(engine).toBe(
      '✓ Acquire ✓ Models Engine Starting generation engine Models are downloaded. Loading the runtime and checking the GPU.',
    );
    expect(setup({ state: 'ready', preparation: prep() })).toBe('');
    expect(setup({ state: 'starting', ready_at: now })).toBe('');
  });

  it('pauses on a problem and finishes accepted requests when quitting', () => {
    const paused = setup({ state: 'needs_attention', preparation: prep() });
    expect(paused).toContain('Setup paused');
    expect(paused).toContain('Rate unavailable');
    expect(paused).not.toContain('downloads left');
    const quitting = setup({ quit_mode: 'finish', preparation: prep() });
    expect(quitting).toContain('Finishing accepted requests');
    expect(quitting).toContain('This worker will quit after its accepted requests are saved.');
  });
});

const job = (values: Partial<JobRecord> = {}): JobRecord => ({
  id: 'job-1',
  state: 'needs_attention',
  submission_id: 'submission-1',
  submission_index: 0,
  request: emptyDraft('text-to-image').request,
  seed: '42',
  outputs: [],
  error: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  ...values,
});
/** What a job's details say about it, and the actions offered. */
function recovery(values: Partial<JobRecord>, checking = false) {
  const value = job(values);
  const state = jobState(value);
  const none = () => undefined;
  const handlers = { run: none, retry: none, recover: none, viewWorker: none, openWorkers: none };
  const buttons = outputButtons(value, state, checking, handlers).map((button) => button.label);
  return { text: explanation(value, state), buttons };
}

describe('job recovery', () => {
  it('offers Retry, or Retry on This PC, only for jobs the server says can be retried', () => {
    const retry = { pending: false, action: 'retry', reason: 'submission_unknown' } as const;
    expect(recovery({ recovery: retry })).toEqual({
      text: 'Seed couldn’t confirm this request. Retry checks with the worker before sending it again.',
      buttons: ['Retry', 'Cancel'],
    });
    const local = { pending: false, action: 'retry_local', reason: 'engine_interrupted' } as const;
    expect(recovery({ recovery: local })).toEqual({
      text: 'The local engine was interrupted. Retry on This PC checks saved output before starting a new attempt.',
      buttons: ['Retry on This PC', 'Cancel'],
    });
    const remote = { recovery: { ...retry, worker_id: 'w1' } };
    expect(recovery(remote).buttons).toEqual(['Retry', 'View worker', 'Cancel']);
    expect(recovery(remote, true).buttons).toEqual(['View worker', 'Cancel']);
  });

  it('explains why a job cannot be retried', () => {
    const reasons = [
      [
        'worker_unavailable',
        'The original worker is unavailable. View its status to check the connection.',
      ],
      [
        'local_preparation_failed',
        'A selected LoRA could not be prepared. Open This PC and retry the download.',
      ],
      [
        'local_stop_pending',
        'This PC is confirming that the previous engine has stopped. The request is retained.',
      ],
      [
        'submission_unavailable',
        'The saved submission is incomplete. Seed cannot safely retry this request.',
      ],
      [
        'engine_interrupted',
        'The worker accepted this request before its engine was interrupted. Seed cannot safely start it again.',
      ],
      ['cancelled', 'Cancellation has been requested for this output.'],
      ['submission_unknown', 'Seed still cannot confirm this request.'],
    ] as const;
    for (const [reason, text] of reasons)
      expect(recovery({ recovery: { pending: false, reason } })).toEqual({
        text,
        buttons: reason === 'cancelled' ? [] : ['Cancel'],
      });
    expect(recovery({ recovery: { pending: true, reason: 'submission_unknown' } }).text).toMatch(
      /^Seed couldn’t confirm this request/,
    );
    expect(recovery({ worker: { id: 'w1' } }).buttons).toEqual(['View worker', 'Cancel']);
    expect(recovery({})).toEqual({
      text: 'The worker hasn’t confirmed whether it received this request.',
      buttons: ['Cancel'],
    });
  });

  it('retries failed jobs as a new request and saves generated output again without generating', () => {
    expect(recovery({ state: 'failed', error: 'Out of memory\nRaw diagnostics' })).toEqual({
      text: 'Out of memory',
      buttons: ['Retry'],
    });
    expect(recovery({ state: 'running', recovery_blocked: true })).toEqual({
      text: 'This output is already generated. Fix the connection or storage issue, then retry saving. This does not generate again.',
      buttons: ['Retry saving'],
    });
    expect(
      recovery({ state: 'blocked', waiting_reason: 'The selected model is unavailable.' }),
    ).toEqual({
      text: 'The selected model is unavailable.',
      buttons: ['Continue request', 'View workers', 'Cancel'],
    });
  });
});
