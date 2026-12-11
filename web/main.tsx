import React, { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { setNonce } from 'get-nonce';
import type { ClientFailure } from '../shared/contracts/admin.js';
import { clientFailure } from './client-failure.js';
import { Shell } from './shell.js';
import './styles.css';

// Dialogs lock page scrolling with a <style> element; the page's CSP admits it by this nonce.
setNonce(document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content ?? '');

const sent = new Set<string>();
function reportClientFailure(error: unknown, kind: ClientFailure['kind']) {
  try {
    const build = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
    const body = JSON.stringify(clientFailure(error, kind, location, build));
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
            <a
              href="/"
              className="inline-flex items-center font-medium text-accent-ink hover:underline pointer-coarse:min-h-11"
            >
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
