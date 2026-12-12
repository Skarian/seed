import React, { useEffect, useRef, useState } from 'react';
import type { PoolWorker, StartupLogSnapshot } from '../shared/contracts/pool.js';
import { workerClassLabels, preparationFallback } from '../shared/pool.js';
import { workerStatusLabel } from '../shared/worker-outcome.js';
import { usePoolAction, usePoolBusy, useStartupLogs } from './api.js';
import { elapsed, money, providerName, spend } from './format.js';
import { Menu } from './overlays.js';
import { useStore } from './store.js';
import { Badge, Button, ChevronIcon, ErrorText, cx } from './ui.js';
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
export function QuitMenu(props: {
  all?: boolean;
  busy: boolean;
  finish: boolean;
  quit: boolean;
  onShutdown: (action: Shutdown['action']) => void;
}) {
  if (!props.finish && !props.quit) return null;
  return (
    <Menu
      align="end"
      trigger={
        <Button size="sm" disabled={props.busy}>
          {props.all ? 'Quit all' : 'Quit'}
        </Button>
      }
      items={[
        {
          label: 'Finish jobs, then quit',
          disabled: !props.finish,
          onSelect: () => props.onShutdown('finish'),
        },
        {
          label: 'Cancel jobs and quit now',
          danger: true,
          disabled: !props.quit,
          onSelect: () => props.onShutdown('quit'),
        },
      ]}
    />
  );
}
function activity(worker: PoolWorker) {
  const text = worker.current_activity?.trim();
  if (!text) return null;
  const label = workerStatusLabel(worker).toLowerCase();
  const plain = text.toLowerCase().replace(/[.…]+$/, '');
  return [label, label + ' ' + worker.worker_class].includes(plain) ? null : (
    <p className="text-sm">{text}</p>
  );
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
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 sm:grid-cols-[minmax(0,auto)_1fr_auto]">
          <h3 className="col-start-1 row-start-1 truncate font-semibold" title={worker.gpu}>
            {worker.gpu}
          </h3>
          <div className="col-span-2 row-start-2 flex gap-2 sm:col-span-1 sm:row-start-1">
            <RoleBadge worker={worker} />
            <Badge tone={workerTone(worker)}>{workerStatusLabel(worker)}</Badge>
          </div>
          <strong className="col-start-2 row-start-1 whitespace-nowrap text-sm font-semibold tabular-nums sm:col-start-3">
            {money(worker.hourly)}/hr
          </strong>
        </div>
        <p className="text-sm text-pretty text-muted">
          {providerName(worker.provider)} · {worker.region} ·{' '}
          <span className="whitespace-nowrap">{worker.vram_gb} GB VRAM</span> ·{' '}
          <span className="whitespace-nowrap">{elapsed(worker.elapsed_seconds)} rented</span> ·{' '}
          <span className="whitespace-nowrap">{spend(worker.estimated_spend)} spent</span>
        </p>
      </div>
      {activity(worker)}
      <Preparation
        worker={worker}
        serverTime={props.serverTime}
        latest={<Acquisition worker={worker} />}
      >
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
      <StartupLogs
        key={String(props.selected)}
        worker={worker}
        selected={props.selected}
        action={
          <QuitMenu
            busy={busy}
            finish={worker.actions.includes('finish')}
            quit={worker.actions.includes('quit')}
            onShutdown={props.onShutdown}
          />
        }
      />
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

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', hourCycle: 'h23' });
function localTimes(text: string) {
  return text.replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, (stamp) => {
    const ms = Date.parse(stamp);
    return Number.isNaN(ms) ? stamp : clock.format(ms);
  });
}
function Acquisition({ worker }: { worker: PoolWorker }) {
  const { data } = useStartupLogs(worker.id, true, worker.state);
  if (data?.worker_id !== worker.id) return null;
  const line = data.sections
    .find((section) => section.source !== 'Worker setup' && section.text.trim())
    ?.text.trim()
    .split(/\r?\n/)
    .at(-1);
  return line ? <p className="line-clamp-2 text-sm text-muted">{localTimes(line)}</p> : null;
}
export function StartupLogs({
  worker,
  selected = false,
  action,
}: {
  worker: PoolWorker;
  selected?: boolean;
  action?: React.ReactNode;
}) {
  const [open, setOpen] = useState(selected);
  const root = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected) root.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  const logs = useStartupLogs(worker.id, open, worker.state);
  const record = logs.data?.worker_id === worker.id ? logs.data : undefined;
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <button
          ref={root}
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-7 items-center gap-1 text-sm font-medium text-muted hover:text-fg pointer-coarse:min-h-11"
        >
          <ChevronIcon className={cx('-ml-0.5 transition-transform', !open && '-rotate-90')} />
          Details
        </button>
        {action}
      </div>
      {open && (
        <div className="min-w-0">
          {worker.state !== 'released' && <WorkerDetails worker={worker} />}
          <LogRecord logs={logs} record={record} />
        </div>
      )}
    </>
  );
}

function LogRecord(props: {
  logs: ReturnType<typeof useStartupLogs>;
  record?: StartupLogSnapshot;
}) {
  const { logs, record } = props;
  return (
    <div className="grid gap-2 text-sm">
      <div className="flex items-center justify-between gap-3">
        <strong className="font-medium">Startup logs</strong>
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
      {logs.isError && (
        <p role="alert" className="text-danger">
          {record
            ? 'Could not refresh startup logs. Previous logs are still shown.'
            : 'Could not load startup logs.'}
        </p>
      )}
      {record?.reason && <p className="text-muted">{record.reason}</p>}
      {!logs.isError && !record?.reason && !record?.sections.some((section) => section.text) && (
        <p role="status" className="text-muted">
          {logs.isFetching ? 'Loading…' : 'No startup logs available.'}
        </p>
      )}
      {record?.sections
        .filter((section) => section.text)
        .map((section) => (
          <section key={section.source} aria-label={section.source} className="grid gap-1">
            <strong className="text-xs font-medium text-muted">{section.source}</strong>
            <pre
              tabIndex={0}
              aria-label={`${section.source} log text`}
              className="max-h-[210px] overflow-auto whitespace-pre-wrap rounded-md bg-sunken p-2.5 font-mono text-xs leading-relaxed sm:max-h-72"
            >
              {localTimes(section.text)}
            </pre>
          </section>
        ))}
      {record?.truncated && <p className="text-xs text-subtle">Older lines were trimmed.</p>}
    </div>
  );
}
