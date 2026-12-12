import React, { useEffect, useRef, useState } from 'react';
import type { PoolWorker, StartupLogSnapshot } from '../shared/contracts/pool.js';
import { workerClassLabels, preparationFallback } from '../shared/pool.js';
import { workerStatusLabel } from '../shared/worker-outcome.js';
import { usePoolAction, usePoolBusy, useStartupLogs } from './api.js';
import { elapsed, money, providerName, spend } from './format.js';
import { Menu } from './overlays.js';
import { useStore } from './store.js';
import { Badge, Button, Disclosure, ErrorText, cx } from './ui.js';
import { Preparation } from './worker-setup.js';

export type Shutdown = { action: 'finish' | 'quit'; worker?: PoolWorker };

export const credentialIssue = (code = '') => /credential|account|auth|config/i.test(code);
/** Admin's credentials, when an issue is about a provider key. The store keeps the worker
 *  selection for the way back. */
export function CredentialsButton(props: { code?: string; size?: 'sm' }) {
  const openCredentials = useStore((state) => state.openCredentials);
  if (!credentialIssue(props.code)) return null;
  return (
    <Button size={props.size} onClick={openCredentials}>
      Open Credentials
    </Button>
  );
}

const card = 'grid min-w-0 gap-3 rounded-lg border bg-surface p-4 [overflow-wrap:anywhere]';
const RoleBadge = ({ worker }: { worker: Pick<PoolWorker, 'worker_class'> }) => (
  <Badge>{workerClassLabels[worker.worker_class]}</Badge>
);

export function LaunchFailure({ worker }: { worker: PoolWorker }) {
  const dismiss = usePoolAction(worker.id);
  const findAnother = useStore((state) => state.findAnother);
  return (
    <article
      aria-label={`${workerClassLabels[worker.worker_class]} worker launch failed`}
      className={cx(card, 'border-danger/40')}
    >
      <div className="flex items-center gap-2">
        <RoleBadge worker={worker} />
        <span className="text-sm font-medium text-danger">Launch failed</span>
      </div>
      <div>
        <h3 className="font-semibold">{worker.gpu}</h3>
        <p className="text-sm text-muted">
          {providerName(worker.provider)} · {worker.region}
        </p>
      </div>
      <p role="alert">{worker.issue?.message ?? 'The provider rejected this launch.'}</p>
      <p className="text-sm text-muted">No rental was created.</p>
      <StartupLogs worker={worker} />
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => findAnother(worker.worker_class)}>
          Find another GPU
        </Button>
        <CredentialsButton code={worker.issue?.code} />
        <Button
          disabled={dismiss.isPending}
          onClick={() => dismiss.mutate({ action: 'dismiss_launch_failure' })}
        >
          Dismiss
        </Button>
      </div>
      <ErrorText>{dismiss.error?.message}</ErrorText>
    </article>
  );
}

function preparationProblems(worker: PoolWorker) {
  const adapters = worker.preparation?.files.filter((file) => file.optional) ?? [];
  const failed = adapters.filter((file) => file.error && !file.omitted);
  const problem =
    worker.issue?.message === preparationFallback
      ? worker.preparation?.files.find((file) => file.error && !file.optional)?.error
      : worker.issue?.message;
  return { adapters, failed, problem };
}
function workerTone(worker: PoolWorker) {
  if (worker.issue || ['needs_attention', 'reconnecting'].includes(worker.state)) return 'warn';
  return worker.state === 'ready' ? 'success' : 'neutral';
}
export function WorkerCard(props: {
  worker: PoolWorker;
  serverTime?: string;
  selected: boolean;
  onShutdown: (action: Shutdown['action']) => void;
}) {
  const { worker } = props;
  const action = usePoolAction(worker.id);
  const busy = usePoolBusy(worker.id);
  const { adapters, failed, problem } = preparationProblems(worker);
  const retrying = action.isPending && action.variables.action === 'retry_preparation';
  const run = (name: 'reconnect' | 'retry_preparation' | 'local_fallback') =>
    action.mutate({ action: name });
  return (
    <article
      aria-label={`${workerClassLabels[worker.worker_class]} worker ${worker.gpu}`}
      className={cx(card, props.selected ? 'border-accent ring-2 ring-accent/15' : 'border-line')}
    >
      <div className="grid gap-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">{worker.gpu}</h3>
            <RoleBadge worker={worker} />
            <Badge tone={workerTone(worker)}>{workerStatusLabel(worker)}</Badge>
          </div>
          <div className="flex items-baseline gap-2 text-sm tabular-nums">
            <strong className="font-semibold">{money(worker.hourly)}/hr</strong>
            <span className="text-muted">{elapsed(worker.elapsed_seconds)} rented</span>
          </div>
        </div>
        <p className="text-sm text-muted">
          {providerName(worker.provider)} · {worker.region} · {worker.vram_gb} GB ·{' '}
          {spend(worker.estimated_spend)} spent
        </p>
      </div>
      {worker.current_activity && <p className="text-sm">{worker.current_activity}</p>}
      <Preparation worker={worker} serverTime={props.serverTime}>
        {problem && <p className="text-sm">{problem}</p>}
        {failed.map((file) => (
          <p className="text-sm" key={file.path}>
            Adapter {adapters.indexOf(file) + 1} · {file.error}
          </p>
        ))}
        <div className="flex flex-wrap gap-2 empty:hidden">
          <CredentialsButton size="sm" code={worker.issue?.code} />
          {worker.actions.includes('reconnect') && (
            <Button size="sm" disabled={busy} onClick={() => run('reconnect')}>
              Reconnect
            </Button>
          )}
          {(worker.actions.includes('retry_preparation') || failed.length > 0) && (
            <Button size="sm" disabled={busy} onClick={() => run('retry_preparation')}>
              {retrying ? 'Retrying…' : 'Retry preparation'}
            </Button>
          )}
          {failed.length > 0 && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                action.mutate({ action: 'omit_loras', paths: failed.map((file) => file.path) })
              }
            >
              Continue without {failed.length === 1 ? 'this LoRA' : 'these LoRAs'}
            </Button>
          )}
          {worker.actions.includes('local_fallback') && (
            <Button size="sm" disabled={busy} onClick={() => run('local_fallback')}>
              Download through this PC
            </Button>
          )}
        </div>
        <ErrorText>{action.error?.message}</ErrorText>
      </Preparation>
      <div className="relative min-w-0">
        {(worker.actions.includes('finish') || worker.actions.includes('quit')) && (
          <Menu
            align="end"
            trigger={
              <Button className="absolute right-0 top-0" size="sm" disabled={busy}>
                Quit
              </Button>
            }
            items={[
              {
                label: 'Finish jobs, then quit',
                disabled: !worker.actions.includes('finish'),
                onSelect: () => props.onShutdown('finish'),
              },
              {
                label: 'Cancel jobs and quit now',
                disabled: !worker.actions.includes('quit'),
                onSelect: () => props.onShutdown('quit'),
              },
            ]}
          />
        )}
        <StartupLogs worker={worker} selected={props.selected} />
      </div>
    </article>
  );
}
function WorkerDetails({ worker }: { worker: PoolWorker }) {
  const count = worker.installed_loras.length;
  return (
    <div className="mb-3">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:w-fit">
        <dt className="text-muted">Compute</dt>
        <dd className="tabular-nums">{money(worker.compute_hourly)}/hr</dd>
        <dt className="text-muted">Storage</dt>
        <dd className="tabular-nums">{money(worker.storage_hourly)}/hr</dd>
      </dl>
      <p className="mt-2 text-sm">
        {count
          ? `${count} LoRA${count === 1 ? '' : 's'} prepared. Start another worker to include new imports.`
          : 'No custom LoRAs prepared.'}
      </p>
      {worker.console_url && (
        <a
          href={worker.console_url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 inline-flex items-center text-sm font-medium text-accent-ink hover:underline pointer-coarse:min-h-11"
        >
          Open {providerName(worker.provider)} ↗
        </a>
      )}
    </div>
  );
}

const clock = { hour: '2-digit', minute: '2-digit', second: '2-digit' } as const;
const time = (value?: string) => (value ? new Date(value).toLocaleTimeString([], clock) : '');
function logStatus(record: StartupLogSnapshot | undefined, error: boolean) {
  if (!record) return error ? 'Could not refresh startup logs.' : 'Loading startup logs…';
  if (record.sealed_reason === 'not_captured') return 'Startup logs unavailable';
  if (record.collection === 'sealed')
    return record.sealed_reason === 'ready'
      ? 'Startup complete · saved logs'
      : 'Saved startup logs';
  if (record.availability === 'unavailable') return 'Log updates delayed';
  if (record.phase !== 'acquire') return 'Recording setup progress';
  return record.sections.some((section) => section.source !== 'Worker setup' && section.text)
    ? 'Receiving provider startup logs'
    : 'Waiting for provider output';
}
function logTime(record: StartupLogSnapshot) {
  if (record.sealed_at) return `Saved at ${time(record.sealed_at)}`;
  if (record.checked_at) return `Last checked ${time(record.checked_at)}`;
  return record.attempted_at
    ? `Last attempt ${time(record.attempted_at)}`
    : 'Waiting for the first check';
}

export function StartupLogs({
  worker,
  selected = false,
}: {
  worker: PoolWorker;
  selected?: boolean;
}) {
  const [open, setOpen] = useState(selected);
  const [wasSelected, setWasSelected] = useState(selected);
  if (selected !== wasSelected) {
    setWasSelected(selected);
    if (selected) setOpen(true);
  }
  const root = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (selected) root.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  const logs = useStartupLogs(worker.id, open, worker.state);
  const record = logs.data?.worker_id === worker.id ? logs.data : undefined;
  return (
    <Disclosure
      ref={root}
      open={open}
      onToggle={setOpen}
      summary="Details"
      className="min-w-0 [&>summary]:min-h-7 pointer-coarse:[&>summary]:min-h-11"
    >
      {worker.state !== 'released' && <WorkerDetails worker={worker} />}
      {open && <LogRecord logs={logs} record={record} />}
    </Disclosure>
  );
}

function LogRecord(props: {
  logs: ReturnType<typeof useStartupLogs>;
  record?: StartupLogSnapshot;
}) {
  const { logs, record } = props;
  const notes = record && [
    record.truncated && 'Showing the latest captured lines. Older lines were trimmed.',
    record.sealed_reason !== 'not_captured' &&
      'Startup and setup only. Generation logs are not included.',
  ];
  return (
    <div className="grid gap-2 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span role="status" className="font-medium">
          {logStatus(record, logs.isError)}
        </span>
        <Button
          size="sm"
          variant="ghost"
          aria-label="Refresh startup logs"
          disabled={logs.isFetching}
          onClick={() => void logs.refetch()}
        >
          {logs.isFetching ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {record && <p className="text-xs text-subtle">{logTime(record)}</p>}
      {record?.reason && <p className="text-muted">{record.reason}</p>}
      {logs.isError && record && (
        <p role="alert" className="text-danger">
          Could not refresh startup logs. Previous logs are still shown.
        </p>
      )}
      {record?.sections.map((section) => (
        <section key={section.source} aria-label={section.source} className="grid gap-1">
          <div className="flex justify-between text-xs text-muted">
            <strong className="font-medium">{section.source}</strong>
            <span>{time(section.captured_at)}</span>
          </div>
          <pre
            tabIndex={0}
            aria-label={`${section.source} log text`}
            className="max-h-[210px] overflow-auto whitespace-pre-wrap rounded-md bg-sunken p-2.5 font-mono text-xs leading-relaxed sm:max-h-72"
          >
            {section.text}
          </pre>
        </section>
      ))}
      {notes?.filter(Boolean).map((note) => (
        <p key={String(note)} className="text-xs text-subtle">
          {note}
        </p>
      ))}
    </div>
  );
}
