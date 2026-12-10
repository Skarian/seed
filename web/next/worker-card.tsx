import React, { useEffect, useRef, useState } from 'react';
import { workerClassLabels, workerStateLabels, type PoolWorker } from '../../shared/pool.js';
import type { StartupLogSnapshot } from '../../shared/startup-logs.js';
import { workerStatusLabel } from '../../shared/worker-outcome.js';
import { usePoolAction, usePoolBusy, useStartupLogs } from './api.js';
import { elapsed, money, providerName, spend } from './format.js';
import { navigate } from './router.js';
import { useStore } from './store.js';
import { Badge, Button, Disclosure, Notice, cx, toast } from './ui.js';
import { Preparation, preparing } from './worker-setup.js';

export type Shutdown = { action: 'finish' | 'quit'; worker?: PoolWorker };

/** Admin's credentials, keeping the worker selection for the way back. */
export function useOpenCredentials() {
  const setWorkers = useStore((state) => state.setWorkers);
  return () => {
    setWorkers({ open: false });
    navigate('/admin?section=credentials');
    toast('Your worker selection is saved.');
  };
}
export const credentialIssue = (code = '') => /credential|account|auth|config/i.test(code);

const card = 'grid gap-3 rounded-lg border bg-surface p-4';
const RoleBadge = ({ worker }: { worker: Pick<PoolWorker, 'worker_class'> }) => (
  <Badge tone={worker.worker_class === 'image' ? 'accent' : 'neutral'}>
    {workerClassLabels[worker.worker_class]}
  </Badge>
);

export function LaunchFailure({ worker }: { worker: PoolWorker }) {
  const dismiss = usePoolAction(worker.id);
  const findAnother = useStore((state) => state.findAnother);
  const openCredentials = useOpenCredentials();
  return (
    <article
      aria-label={`${workerClassLabels[worker.worker_class]} worker launch failed`}
      className={cx(card, 'border-warn/40')}
    >
      <div className="flex items-center gap-2">
        <RoleBadge worker={worker} />
        <span className="text-sm font-medium text-warn">Launch failed</span>
      </div>
      <div>
        <h3 className="font-semibold">{worker.gpu}</h3>
        <p className="text-sm text-muted">
          {providerName(worker.provider)} · {worker.region}
        </p>
      </div>
      <p role="alert">{worker.issue?.message ?? 'The provider rejected this launch.'}</p>
      <p className="text-sm text-muted">
        No rental was created. Estimated rental spend: {spend(worker.estimated_spend)}.
      </p>
      <StartupLogs worker={worker} />
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => findAnother(worker.worker_class)}>
          Find another GPU
        </Button>
        {credentialIssue(worker.issue?.code) && (
          <Button onClick={openCredentials}>Open Credentials</Button>
        )}
        <Button
          disabled={dismiss.isPending}
          onClick={() => dismiss.mutate({ action: 'dismiss_launch_failure' })}
        >
          Dismiss
        </Button>
      </div>
      {dismiss.error && (
        <p role="alert" className="text-sm text-danger">
          {dismiss.error.message}
        </p>
      )}
    </article>
  );
}

function stateDot(worker: PoolWorker) {
  if (worker.issue || ['needs_attention', 'reconnecting'].includes(worker.state)) return 'bg-warn';
  if (worker.quit_mode || ['releasing', 'finishing'].includes(worker.state))
    return 'bg-line-strong';
  if (worker.state === 'ready') return 'bg-success';
  return ['generating', 'saving'].includes(worker.state) ? 'bg-accent' : 'bg-accent animate-pulse';
}

/** What the worker is doing. While it prepares, the setup panel says it instead. */
function statusLine(worker: PoolWorker) {
  if (worker.current_activity) return worker.current_activity;
  if (worker.state === 'ready') return 'Ready for your next request';
  return preparing(worker) ? '' : workerStateLabels[worker.state];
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
  const openCredentials = useOpenCredentials();
  const failed =
    worker.preparation?.files.filter((file) => file.optional && file.error && !file.omitted) ?? [];
  const retrying = action.isPending && action.variables.action === 'retry_preparation';
  const run = (name: 'reconnect' | 'retry_preparation' | 'local_fallback') =>
    action.mutate({ action: name });
  return (
    <article
      aria-label={`${workerClassLabels[worker.worker_class]} worker ${worker.gpu}`}
      className={cx(card, props.selected ? 'border-accent ring-2 ring-accent/15' : 'border-line')}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <RoleBadge worker={worker} />
            <span className="inline-flex items-center gap-1.5 text-sm font-medium">
              <span aria-hidden="true" className={cx('size-2 rounded-full', stateDot(worker))} />
              {workerStatusLabel(worker)}
            </span>
          </div>
          <h3 className="mt-2 font-semibold">{worker.gpu}</h3>
          <p className="text-sm text-muted">
            {providerName(worker.provider)} · {worker.vram_gb} GB · {worker.region}
          </p>
        </div>
        <div className="text-right tabular-nums">
          <div className="font-semibold">{money(worker.hourly)}/hr</div>
          <div className="text-sm text-muted">{elapsed(worker.elapsed_seconds)} rented</div>
        </div>
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-line pt-3 text-sm">
        <span className="font-medium">{statusLine(worker)}</span>
        <span className="tabular-nums text-muted">
          Estimated spend <strong className="text-fg">{spend(worker.estimated_spend)}</strong>
        </span>
      </div>
      <Preparation worker={worker} serverTime={props.serverTime} />
      {worker.issue && (
        <Notice
          action={
            credentialIssue(worker.issue.code) && (
              <Button size="sm" onClick={openCredentials}>
                Open Credentials
              </Button>
            )
          }
        >
          {worker.issue.message}
        </Notice>
      )}
      {worker.actions.includes('local_fallback') && (
        <Notice
          tone="neutral"
          role="status"
          action={
            <Button size="sm" disabled={busy} onClick={() => run('local_fallback')}>
              Download through this PC
            </Button>
          }
        >
          Use this PC to download missing base models and transfer them to this worker. Adapters
          still download directly.
        </Notice>
      )}
      {failed.length > 0 && (
        <div
          role="group"
          aria-label="LoRA failures"
          className="rounded-md border border-warn/25 bg-warn-soft p-3"
        >
          <p className="font-medium">Some LoRAs could not be prepared</p>
          <ul className="mt-1.5 grid gap-1 text-sm">
            {failed.map((file, index) => (
              <li key={file.path}>
                <span className="font-medium">Adapter {index + 1}</span>{' '}
                <span className="text-muted">{file.error}</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => run('retry_preparation')}>
              {retrying ? 'Retrying…' : 'Retry preparation'}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                action.mutate({ action: 'omit_loras', paths: failed.map((file) => file.path) })
              }
            >
              Continue without {failed.length === 1 ? 'this LoRA' : 'these LoRAs'}
            </Button>
          </div>
        </div>
      )}
      {action.error && (
        <p role="alert" className="text-sm text-danger">
          {action.error.message}
        </p>
      )}
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <StartupLogs worker={worker} selected={props.selected} />
        <WorkerDetails worker={worker} />
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {worker.actions.includes('reconnect') && (
          <Button disabled={busy} onClick={() => run('reconnect')}>
            Reconnect
          </Button>
        )}
        {worker.actions.includes('retry_preparation') && !failed.length && (
          <Button disabled={busy} onClick={() => run('retry_preparation')}>
            {retrying ? 'Retrying…' : 'Retry preparation'}
          </Button>
        )}
        {worker.actions.includes('finish') && (
          <Button disabled={busy} onClick={() => props.onShutdown('finish')}>
            Finish jobs and quit
          </Button>
        )}
        {worker.actions.includes('quit') && (
          <Button variant="danger-outline" disabled={busy} onClick={() => props.onShutdown('quit')}>
            Cancel jobs and quit now
          </Button>
        )}
      </div>
    </article>
  );
}

function WorkerDetails({ worker }: { worker: PoolWorker }) {
  const count = worker.installed_loras.length;
  return (
    <Disclosure summary={`Worker details · ${count} ${count === 1 ? 'LoRA' : 'LoRAs'} prepared`}>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:w-fit">
        <dt className="text-muted">Compute</dt>
        <dd className="tabular-nums">{money(worker.compute_hourly)}/hr</dd>
        <dt className="text-muted">Storage</dt>
        <dd className="tabular-nums">{money(worker.storage_hourly)}/hr</dd>
      </dl>
      <p className="mt-2 text-sm">
        {count ? 'Choose prepared adapters in Generate or Chat.' : 'No custom LoRAs prepared.'}
      </p>
      <p className="mt-1 text-sm text-muted">
        The prepared LoRA set is fixed for this worker. New imports are included when you start
        another worker.
      </p>
      {worker.console_url && (
        <a
          href={worker.console_url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 inline-block text-sm font-medium text-accent-ink hover:underline"
        >
          Open {providerName(worker.provider)} ↗
        </a>
      )}
    </Disclosure>
  );
}

const time = (value?: string) =>
  value
    ? new Date(value).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '';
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

/** Read while open, or while still acquiring so the summary can show the provider's latest line.
 *  A selected worker (a deep link from Activity or a job) opens its logs and scrolls to them. */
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
  const preview =
    !worker.preparation &&
    !worker.ready_at &&
    !worker.quit_mode &&
    !['released', 'releasing', 'generating', 'saving'].includes(worker.state);
  const logs = useStartupLogs(worker.id, open || preview, worker.state);
  const record = logs.data?.worker_id === worker.id ? logs.data : undefined;
  const provider = record?.sections.find((section) => section.source !== 'Worker setup');
  const latest = !open && preview && provider?.text.split(/\r?\n/).filter(Boolean).at(-1);
  const summary = (
    <span className="flex min-w-0 items-center gap-2">
      {open ? 'Startup logs' : 'View startup logs'}
      {record?.collection === 'sealed' && <Badge>Saved</Badge>}
      {latest && <span className="truncate font-normal text-subtle">{latest}</span>}
    </span>
  );
  return (
    <Disclosure
      ref={root}
      open={open}
      onToggle={setOpen}
      summary={summary}
      className="min-w-0 basis-full"
    >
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
        <p role="alert" className="text-warn">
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
