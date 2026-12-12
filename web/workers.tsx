import React, { useEffect, useRef, useState } from 'react';
import type { PoolSnapshot, PoolWorker } from '../shared/contracts/pool.js';
import { workerClassLabels } from '../shared/pool.js';
import { hasUndismissedLaunchFailure, isRejectedLaunch } from '../shared/worker-outcome.js';
import { usePool, usePoolAction, usePoolBusy } from './api.js';
import { AddWorkers } from './add-workers.js';
import { elapsed, money, providerName, spend } from './format.js';
import { notifyIssue } from './results.js';
import { Confirm, Dialog } from './overlays.js';
import { useStore } from './store.js';
import { Button, Disclosure, Empty, Notice, TabPanel, Tabs, cx, icons, toast } from './ui.js';
import { LaunchFailure, StartupLogs, WorkerCard, type Shutdown } from './worker-card.js';
import { ThisPc } from './worker-setup.js';

/** Finishing workers count as busy, as on the server. */
function workerGroup(worker: PoolWorker) {
  if (worker.quit_mode || worker.state === 'releasing') return 'finishing';
  if (worker.issue || ['needs_attention', 'reconnecting'].includes(worker.state))
    return 'need attention';
  if (worker.state === 'ready') return 'ready';
  return ['generating', 'saving', 'finishing'].includes(worker.state) ? 'busy' : 'preparing';
}
function localStatus(local: PoolSnapshot['local']) {
  if (!local?.enabled) return '';
  if (local.issue) return 'This PC needs attention';
  if (local.paused) return 'This PC paused';
  return local.current_job_id ? 'This PC working' : 'This PC on demand';
}
function workerSummary(snapshot: PoolSnapshot) {
  const counts = new Map<string, number>(
    ['preparing', 'ready', 'busy', 'need attention', 'finishing'].map((group) => [group, 0]),
  );
  for (const worker of snapshot.workers)
    if (worker.state !== 'released') {
      const group = workerGroup(worker);
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
  const local = snapshot.local;
  const failed = snapshot.workers.filter(hasUndismissedLaunchFailure).length;
  const parts = [
    ...[...counts].map(([group, count]) => (count ? `${count} ${group}` : '')),
    localStatus(local),
    failed && `${failed} launch${failed === 1 ? '' : 'es'} failed`,
  ];
  const attention = snapshot.summary.needs_attention || local?.issue;
  const ready = counts.get('ready') || local?.state === 'ready';
  return {
    text: parts.filter(Boolean).join(' · ') || 'No workers running',
    attention,
    ready,
    failed,
  };
}

/** The sidebar button: what the pool is doing and what it costs. */
export function WorkersStatus({ className, onOpen }: { className: string; onOpen: () => void }) {
  const pool = usePool();
  const openWorkers = useStore((state) => state.openWorkers);
  const status = pool.data && workerSummary(pool.data);
  const summary = pool.data?.summary;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className={cx(className, 'items-start py-2')}
      onClick={() => {
        openWorkers();
        onOpen();
      }}
    >
      <span className="mt-px text-muted">{icons.gpu}</span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="flex items-center gap-2 font-medium">
          GPU workers
          <span
            aria-hidden="true"
            className={cx(
              'size-1.5 rounded-full',
              pool.isError || status?.failed
                ? 'bg-danger-fill'
                : status?.attention
                  ? 'bg-warn'
                  : status?.ready
                    ? 'bg-success'
                    : 'bg-line-strong',
            )}
          />
        </span>
        <span className="truncate text-sm text-muted">
          {pool.isError ? 'Reconnect needed' : (status?.text ?? 'Checking workers…')}
        </span>
        {!!summary?.active && (
          <span className="text-sm tabular-nums text-subtle">
            {money(summary.hourly)}/hr · {spend(summary.estimated_spend)} spent
          </span>
        )}
      </span>
      <span aria-hidden="true" className="text-subtle">
        ↗
      </span>
    </button>
  );
}

const usable = (worker: PoolWorker) =>
  !!worker.ready_at || ['ready', 'generating', 'saving'].includes(worker.state);
/** Announces launches that fail and workers that become ready, once each. The first snapshot
 *  is a silent baseline, and ready is announced only for workers seen preparing first. */
export function WorkerToasts() {
  const snapshot = usePool().data;
  const seen = useRef({ started: false, waiting: new Set<string>(), told: new Set<string>() });
  useEffect(() => {
    if (!snapshot) return;
    const { waiting, told } = seen.current;
    const { activityOpen, workers } = useStore.getState();
    const visible = activityOpen || (workers.open && workers.tab === 'workers');
    const ready = { image: 0, video: 0 };
    for (const worker of snapshot.workers) {
      if (hasUndismissedLaunchFailure(worker) && !told.has(worker.id)) {
        told.add(worker.id);
        if (seen.current.started && !visible)
          notifyIssue(
            'launch-' + worker.id,
            workerClassLabels[worker.worker_class] + ' worker didn’t start',
            () => useStore.getState().openWorkers(),
          );
      }
      if (worker.state === 'released' || worker.quit_mode) waiting.delete(worker.id);
      else if (!usable(worker)) {
        if (!told.has(worker.id)) waiting.add(worker.id);
      } else if (waiting.delete(worker.id)) {
        told.add(worker.id);
        ready[worker.worker_class]++;
      }
    }
    seen.current.started = true;
    const parts = (['image', 'video'] as const)
      .filter((role) => ready[role])
      .map(
        (role) =>
          `${ready[role] === 1 ? '' : `${ready[role]} `}${role} worker${ready[role] === 1 ? '' : 's'} ready`,
      );
    const message = parts.join(' · ');
    if (message && !visible)
      toast.success(`${message[0]?.toUpperCase()}${message.slice(1)}`, {
        id: 'workers-ready',
        duration: 6000,
      });
  }, [snapshot]);
  return null;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-sunken px-3.5 py-3">
      <div className="text-sm text-muted">{label}</div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums tracking-[-0.01em]">{value}</div>
    </div>
  );
}

export function WorkersDialog() {
  const dialog = useStore((state) => state.workers);
  const setWorkers = useStore((state) => state.setWorkers);
  const pool = usePool();
  const summary = pool.data?.summary;
  const active = pool.data?.workers.filter((worker) => worker.state !== 'released').length ?? 0;
  const top = useRef<HTMLDivElement>(null);
  // Each tab starts at the top, also when an action switches tabs.
  const tab = dialog.tab;
  useEffect(() => {
    if (tab) top.current?.scrollIntoView({ block: 'nearest' });
  }, [tab]);
  return (
    <Dialog
      title="GPU workers"
      description="Dedicated workers for your images and videos."
      size="lg"
      onClose={() => setWorkers({ open: false })}
    >
      <div ref={top} className="mb-5 grid grid-cols-3 gap-2">
        <Stat label="Rented" value={summary ? String(summary.active) : '—'} />
        <Stat label="Hourly" value={summary ? `${money(summary.hourly)}/hr` : '—'} />
        <Stat label="Spent" value={summary ? spend(summary.estimated_spend) : '—'} />
      </div>
      {pool.isError && (
        <Notice tone="danger" className="mb-4" onRetry={() => void pool.refetch()}>
          Worker status is unavailable. Reconnecting…
        </Notice>
      )}
      <Tabs
        label="GPU worker views"
        value={dialog.tab}
        onValueChange={(value) => setWorkers({ tab: value === 'add' ? 'add' : 'workers' })}
        tabs={[
          { value: 'workers', label: 'Workers', ...(active ? { count: active } : {}) },
          { value: 'add', label: 'Add workers' },
        ]}
      >
        <TabPanel value="workers">
          <WorkersTab />
        </TabPanel>
        <TabPanel value="add">
          <AddWorkers />
        </TabPanel>
      </Tabs>
    </Dialog>
  );
}

function shutdownText({ action, worker }: Shutdown, count: number) {
  const target = worker
    ? `this ${worker.worker_class} worker (${worker.gpu} on ${providerName(worker.provider)})`
    : `all ${count} cloud workers`;
  const effect =
    action === 'quit'
      ? worker
        ? `Cancel this worker's jobs and delete ${target} and its disk now. Unfinished outputs will be lost.`
        : `Cancel queued cloud-eligible jobs and jobs running on cloud workers, then delete ${target} and their disks now. Unfinished cloud outputs will be lost. This PC keeps its current job and local-only queue.`
      : `Finish already accepted compatible jobs, then delete ${target} and ${worker ? 'its disk' : 'their disks'}. Later requests will not keep ${worker ? 'it' : 'them'} running.`;
  const [title, button] = {
    finish: worker
      ? (['Finish jobs and quit?', 'Finish and quit'] as const)
      : (['Finish jobs and quit cloud workers?', 'Finish and quit cloud workers'] as const),
    quit: worker
      ? (['Quit this worker now?', 'Quit now'] as const)
      : (['Quit all cloud workers now?', 'Quit all cloud workers'] as const),
  }[action];
  return {
    title,
    button,
    description: `${effect} Saved Library items stay. Billing continues until the provider confirms release.`,
  };
}
function ShutdownConfirm({ request, onClose }: { request: Shutdown; onClose: () => void }) {
  const action = usePoolAction(request.worker?.id ?? 'pool');
  const count = usePool().data?.workers.filter((item) => item.state !== 'released').length ?? 0;
  const text = shutdownText(request, count);
  return (
    <Confirm
      title={text.title}
      description={text.description}
      action={text.button}
      onConfirm={async () => {
        await action.mutateAsync({ action: request.action });
      }}
      onClose={onClose}
    />
  );
}

function WorkersTab() {
  const pool = usePool();
  const dialog = useStore((state) => state.workers);
  const setWorkers = useStore((state) => state.setWorkers);
  const quitAll = usePoolBusy('pool');
  const [shutdown, setShutdown] = useState<Shutdown | null>(null);
  const workers = pool.data?.workers ?? [];
  const active = workers.filter((worker) => worker.state !== 'released');
  const failures = workers.filter(hasUndismissedLaunchFailure);
  return (
    <div className="grid gap-4">
      <ThisPc />
      {failures.length > 0 && (
        <section aria-label="Failed launches" className="grid gap-3">
          {failures.map((worker) => (
            <LaunchFailure key={worker.id} worker={worker} />
          ))}
        </section>
      )}
      {!pool.data && !pool.isError && (
        <p role="status" className="py-6 text-center text-muted">
          Loading workers…
        </p>
      )}
      {pool.data && !active.length && !failures.length && (
        <Empty
          icon={icons.gpu}
          title={pool.data.local?.enabled ? 'Cloud workers' : 'Your next idea starts here'}
          action={
            <Button variant="primary" onClick={() => setWorkers({ tab: 'add' })}>
              Find workers ↗
            </Button>
          }
        >
          {pool.data.local?.enabled
            ? 'No cloud workers are rented. Add one when you want more capacity.'
            : 'Start an Image or Video worker. Approved requests wait safely until a compatible worker is ready.'}
        </Empty>
      )}
      {active.map((worker) => (
        <WorkerCard
          key={worker.id}
          worker={worker}
          serverTime={pool.data?.server_time}
          selected={worker.id === dialog.workerId}
          onShutdown={(action) => setShutdown({ action, worker })}
        />
      ))}
      {active.length > 0 && (
        <>
          <p className="text-sm text-subtle">
            Workers stay running until you quit them. Preparation and idle time count toward
            estimated spend; provider invoices may include other charges.
          </p>
          <div className="flex flex-wrap items-center gap-2 rounded-md bg-sunken p-3">
            <span className="mr-auto text-sm font-medium tabular-nums">
              {active.length === 1 ? '1 worker' : `All ${active.length} workers`} ·{' '}
              {money(pool.data?.summary.hourly ?? 0)}/hr
            </span>
            <Button
              disabled={quitAll || !active.some((worker) => worker.actions.includes('finish'))}
              onClick={() => setShutdown({ action: 'finish' })}
            >
              Finish jobs and quit cloud workers
            </Button>
            <Button
              variant="danger-outline"
              disabled={quitAll}
              onClick={() => setShutdown({ action: 'quit' })}
            >
              Cancel cloud jobs and quit now
            </Button>
          </div>
        </>
      )}
      <RecentlyReleased workers={workers} selectedId={dialog.workerId} />
      {shutdown && <ShutdownConfirm request={shutdown} onClose={() => setShutdown(null)} />}
    </div>
  );
}

function RecentlyReleased({ workers, selectedId }: { workers: PoolWorker[]; selectedId?: string }) {
  const released = workers
    .filter((worker) => worker.state === 'released' && !isRejectedLaunch(worker))
    .sort((a, b) => (b.released_at ?? '').localeCompare(a.released_at ?? ''));
  if (!released.length) return null;
  const selected = released.find((worker) => worker.id === selectedId);
  const recent = released.slice(0, 12);
  if (selected && !recent.includes(selected)) recent.push(selected);
  return (
    <Disclosure
      key={selected?.id ?? 'recent'}
      open={selected ? true : undefined}
      summary="Recently released"
      className="border-t border-line pt-4"
    >
      <ul className="grid divide-y divide-line">
        {recent.map((worker) => (
          <li key={worker.id} className="grid gap-2 py-3">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium">
                  {workerClassLabels[worker.worker_class]} · {worker.gpu}
                </div>
                <div className="text-sm text-muted">
                  {providerName(worker.provider)} · {elapsed(worker.elapsed_seconds)}
                </div>
              </div>
              <div className="text-right text-sm tabular-nums">
                <div className="font-medium">{spend(worker.estimated_spend)}</div>
                <div className="text-subtle">estimated total</div>
              </div>
            </div>
            <StartupLogs worker={worker} selected={worker.id === selectedId} />
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}
