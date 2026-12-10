import React, { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ClientFailure } from '../../shared/contracts/admin.js';
import { failureAsset, failureClasses } from '../../shared/client-failure.js';
import { Shell } from './shell.js';
import './styles.css';

const routes: ReadonlyArray<string> = ['generate', 'chat', 'library', 'admin'];
const isRoute = (value: string | undefined): value is ClientFailure['route'] =>
  routes.includes(value ?? '');
const isClass = (value: string): value is ClientFailure['error_class'] =>
  (failureClasses as ReadonlyArray<string>).includes(value);

/** Privacy: only the page, the built-in error class and first-party asset coordinates leave. */
function clientFailure(error: unknown, kind: ClientFailure['kind'], buildUrl?: string) {
  const path = location.pathname.replace(/^\/next(?=\/|$)/, '');
  const route = path === '/' || path === '' ? 'generate' : path.split('/')[1];
  const evidence: ClientFailure = {
    kind,
    route: isRoute(route) ? route : 'unknown',
    error_class: error instanceof Error && isClass(error.name) ? error.name : 'Unknown',
  };
  const asset = (raw: string) => {
    try {
      const url = new URL(raw, location.origin);
      const name = url.pathname.slice('/assets/'.length);
      return url.origin === location.origin &&
        !url.search &&
        !url.hash &&
        url.pathname.startsWith('/assets/') &&
        failureAsset(name)
        ? name
        : undefined;
    } catch {
      return undefined;
    }
  };
  const build = buildUrl && asset(buildUrl);
  if (build) evidence.build = build;
  const frame = firstFrame(error, asset);
  if (frame) evidence.frame = frame;
  return evidence;
}

/** Never the message or raw stack. Drop the exact native header first, since a message can
 *  contain lines that look like frames; an unfamiliar stack format yields no coordinates. */
function firstFrame(error: unknown, asset: (raw: string) => string | undefined) {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const header = error.name + (error.message ? ': ' + error.message : '') + '\n';
  if (!error.stack.startsWith(header)) return undefined;
  const frames = error.stack.slice(header.length, header.length + 16000);
  for (const text of frames.split('\n').slice(0, 15)) {
    if (!/^\s*at\s/.test(text)) continue;
    const match = /(https?:\/\/[^\s()]+?):(\d+):(\d+)\)?$/.exec(text);
    const name = match?.[1] && asset(match[1]);
    const line = Number(match?.[2]);
    const column = Number(match?.[3]);
    if (name && line > 0 && column > 0 && line <= 10_000_000 && column <= 10_000_000)
      return { asset: name, line, column };
  }
  return undefined;
}

const sent = new Set<string>();
function reportClientFailure(error: unknown, kind: ClientFailure['kind']) {
  try {
    const build = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
    const body = JSON.stringify(clientFailure(error, kind, build));
    if (sent.has(body) || sent.size >= 10) return;
    sent.add(body);
    void fetch('/api/v1/diagnostics/client-failure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* Recovery must also work when reporting is unavailable. */
  }
}
addEventListener('error', (event) => {
  if (event.error) reportClientFailure(event.error, 'async');
});
addEventListener('unhandledrejection', (event) => reportClientFailure(event.reason, 'async'));

/** Outside every provider, so a failed screen cannot hide the way back. */
class Recovery extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    reportClientFailure(error, 'render');
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="grid min-h-dvh place-items-center p-6">
        <section role="alert" className="max-w-sm">
          <p className="text-sm font-semibold tracking-[-0.01em] text-accent-ink">Seed</p>
          <h1 className="mt-2 text-xl font-semibold">This screen couldn’t load</h1>
          <p className="mt-2 text-muted">
            Reload to try again. Your saved work is safe, and jobs continue in the background.
          </p>
          <div className="mt-6 flex items-center gap-4">
            <button
              type="button"
              className="h-9 rounded-md bg-accent px-4 font-medium text-on-accent hover:bg-accent-hover"
              onClick={() => location.reload()}
            >
              Reload
            </button>
            <a href="/" className="font-medium text-accent-ink hover:underline">
              Open Generate
            </a>
          </div>
        </section>
      </main>
    );
  }
}

// Polls are the retry: a failed read shows its state until the next interval succeeds.
const client = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 1000, refetchIntervalInBackground: true },
    mutations: { retry: false },
  },
});

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <React.StrictMode>
      <Recovery>
        <QueryClientProvider client={client}>
          <Shell />
        </QueryClientProvider>
      </Recovery>
    </React.StrictMode>,
  );
