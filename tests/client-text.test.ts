// What the web app says: assistant Markdown, worker setup progress and job reasons.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PoolWorker } from '../shared/contracts/pool.js';
import { jobReason } from '../shared/jobs.js';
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
    expect(setup({ state: 'starting' })).toBe('Acquire Models Engine Starting your worker');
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
    expect(stale).not.toContain('Rate unavailable');
    expect(stale).toContain('Last transfer update 2m ago');
    expect(stale).toContain('Waiting for transfer updates. The worker may still be downloading.');
    expect(stale).not.toContain('downloads left');
    const resumed = setup({ preparation: prep({ bytes_per_second: 0, eta_seconds: null }) });
    expect(resumed).toContain('Measuring rate');
    const noEta = setup({ preparation: prep({ eta_seconds: null }) });
    expect(noEta).not.toContain('downloads left');
    const unreported = setup({ preparation: prep({ bytes_per_second: undefined }) });
    expect(unreported).not.toContain('Rate unavailable');
    expect(unreported).not.toContain('MB/s');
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
    expect(paused).not.toContain('Rate unavailable');
    expect(paused).not.toContain('downloads left');
    const quitting = setup({ quit_mode: 'finish', preparation: prep() });
    expect(quitting).toContain('Finishing accepted requests');
    expect(quitting).toContain('This worker will quit after its accepted requests are saved.');
  });
});

it('keeps technical messages out of job explanations', () => {
  const failed = { state: 'failed' } as const;
  const failure = { code: 'engine_crashed', message: 'technical details' };
  expect(jobReason({ ...failed, failure, retries_left: 0 })).toBe(
    'Stopped after 4 tries. The engine kept crashing.',
  );
  expect(jobReason({ ...failed, failure: { ...failure, code: 'out_of_memory' } })).toBe(
    'The GPU ran out of memory.',
  );
  expect(
    jobReason({ ...failed, retries_left: 0, failure: { ...failure, code: 'save_timeout' } }),
  ).toBe('Stopped after 4 tries. Saving the output took too long.');
  expect(jobReason({ ...failed, failure: { ...failure, code: 'unrecognized' } })).toBe(
    'Generation failed before the output was ready.',
  );
  expect(
    jobReason({ ...failed, state: 'cancelled', waiting_reason: 'Old reason' }),
  ).toBeUndefined();
});
