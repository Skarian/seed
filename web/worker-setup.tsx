import { workerPhaseLabel } from '../shared/generation-progress.js';
import React, { useState } from 'react';
import type { LocalSetupStatus, LocalWorkerView, PoolWorker } from '../shared/contracts/pool.js';
import { LOCAL_MODEL_IDLE_MINUTES } from '../shared/local-worker.js';
import { useLocalAction, useLocalSetup, usePool, type LocalAction } from './api.js';
import { bytes } from './format.js';
import { Confirm, Menu, type MenuEntry } from './overlays.js';
import { Badge, Button, Disclosure, ErrorText, Progress, cx, icons } from './ui.js';

// A cloud worker's setup progress, and This PC: the user's own GPU.

type Preparation = NonNullable<PoolWorker['preparation']>;
type File = Preparation['files'][number];
const startupTitles = {
  downloading_container: 'Downloading worker container',
  verifying_container: 'Verifying worker container',
  retrying_container: 'Provider retrying container startup',
  waiting_for_ssh: 'Connecting to your worker',
};
function preparationTitle(worker: PoolWorker, failed: boolean) {
  const prep = worker.preparation;
  if (worker.quit_mode) return 'Finishing accepted requests';
  if (failed) return 'Setup paused';
  if (!prep)
    return worker.startup_stage ? startupTitles[worker.startup_stage] : 'Starting your worker';
  if (prep.stage === 'starting_engine') return 'Starting generation engine';
  return prep.stage === 'verifying' ? 'Checking model files' : 'Downloading models';
}
function downloadTime(seconds: number) {
  if (seconds < 60) return 'Less than a minute';
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `About ${minutes}m` : `About ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
function preparationHint(worker: PoolWorker) {
  const prep = worker.preparation;
  if (worker.quit_mode) return 'This worker will quit after its accepted requests are saved.';
  if (!prep) return null;
  if (prep.stage === 'starting_engine')
    return 'Models are downloaded. Loading the runtime and checking the GPU.';
  if (prep.stage === 'verifying') return 'Verifying downloaded files before starting the engine.';
  if (prep.stalled) return 'Waiting for transfer updates. The worker may still be downloading.';
  if (prep.eta_seconds != null && (prep.bytes_per_second ?? 0) > 0)
    return `${downloadTime(prep.eta_seconds)} of downloads left. Engine startup follows.`;
  if (prep.bytes_total && prep.bytes_done >= prep.bytes_total)
    return 'Downloads finished. Checking files before engine startup.';
  return null;
}
function freshness(prep: Preparation, serverTime?: string) {
  const age = Math.floor(
    (Date.parse(serverTime ?? '') - Date.parse(prep.last_transfer_update_at ?? '')) / 1000,
  );
  if (!Number.isFinite(age)) return '';
  if (age < 5) return 'just now';
  if (age < 60) return `${Math.max(0, age)}s ago`;
  if (age < 3600) return `${Math.floor(age / 60)}m ago`;
  return `${Math.floor(age / 3600)}h ${Math.floor((age % 3600) / 60)}m ago`;
}
function fileLabel(file: File, worker: PoolWorker) {
  const media = worker.worker_class === 'image' ? 'Image' : 'Video';
  if (file.path.startsWith('text_encoders/')) return 'Text encoder';
  if (file.path.includes('audio')) return 'Audio model';
  if (file.path.startsWith('vae/')) return `${media} decoder`;
  return file.path.includes('ref2va') ? 'Reference video model' : `${media} model`;
}
function fileStatus(file: File) {
  if (file.omitted) return 'Skipped';
  if (file.error) return 'Failed';
  if (file.ready) return 'Verified';
  if (file.state === 'verifying' || file.state === 'checking') return 'Checking';
  return file.state === 'downloading'
    ? `${bytes(file.bytes ?? 0)} / ${bytes(file.total ?? 0)}`
    : 'Waiting';
}
function Stages({ step }: { step: number }) {
  return (
    <ol aria-label="Setup stages" className="grid grid-cols-3 gap-1.5 text-xs">
      {['Acquire', 'Models', 'Engine'].map((label, index) => (
        <li key={label} aria-current={index === step ? 'step' : undefined}>
          <div
            className={cx(
              'mb-1 h-1 rounded-full',
              index < step ? 'bg-success' : index === step ? 'bg-subtle' : 'bg-selected',
            )}
          />
          <span className={index <= step ? 'font-medium text-fg' : 'text-subtle'}>
            {index < step ? '✓ ' : ''}
            {label}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** Acquire → Models → Engine, until the worker is first ready. */
export function Preparation({
  worker,
  serverTime,
  latest,
  children,
}: {
  worker: PoolWorker;
  serverTime?: string;
  latest?: React.ReactNode;
  children?: React.ReactNode;
}) {
  if (
    worker.ready_at ||
    ['ready', 'generating', 'saving', 'released', 'releasing'].includes(worker.state)
  )
    return children;
  const prep = worker.preparation;
  const failed = !!worker.issue || ['needs_attention', 'reconnecting'].includes(worker.state);
  const step = !prep ? 0 : prep.stage === 'starting_engine' ? 2 : 1;
  const title = <strong className="font-semibold">{preparationTitle(worker, failed)}</strong>;
  const hint = !failed && preparationHint(worker);
  return (
    <section
      aria-label="Setup progress"
      className={cx('grid gap-2.5 rounded-md p-3', failed ? 'bg-warn-soft' : 'bg-sunken')}
    >
      <Stages step={step} />
      {!failed && step === 1 && prep && prep.bytes_done > 0 ? (
        <Transfer prep={prep} serverTime={serverTime} title={title} />
      ) : (
        title
      )}
      {hint && <p className="text-sm text-muted">{hint}</p>}
      {!prep && !failed && !worker.quit_mode && latest}
      {children}
      {step === 1 && prep && <ModelFiles worker={worker} prep={prep} />}
    </section>
  );
}

function Transfer(props: { prep: Preparation; serverTime?: string; title: React.ReactNode }) {
  const { prep } = props;
  const checking = prep.stage === 'verifying';
  const total = prep.bytes_total;
  const done = Math.max(0, Math.min(total, prep.bytes_done));
  const rate = !checking && !prep.stalled ? prep.bytes_per_second : null;
  const seen = checking ? '' : freshness(prep, props.serverTime);
  return (
    <>
      <div className="flex items-baseline justify-between gap-3">
        {props.title}
        {total > 0 && (
          <span className="text-sm tabular-nums">{Math.floor((done / total) * 100)}%</span>
        )}
      </div>
      <Progress label="Model download progress" value={total ? done / total : undefined} />
      <div className="flex flex-wrap justify-between gap-x-4 text-sm tabular-nums text-muted">
        <span>{total ? `${bytes(done)} of ${bytes(total)}` : 'Connecting to model storage'}</span>
        {rate != null && <span>{rate > 0 ? bytes(rate) + '/s' : 'Measuring rate'}</span>}
      </div>
      {seen && <span className="text-xs text-subtle">Last transfer update {seen}</span>}
    </>
  );
}

function ModelFiles({ worker, prep }: { worker: PoolWorker; prep: Preparation }) {
  const adapters = prep.files.filter((file) => file.optional).map((file) => file.path);
  const verified = prep.files.filter((file) => file.ready).length;
  const counted = prep.files.filter((file) => !file.omitted).length;
  return (
    <Disclosure summary={`Model files · ${verified} of ${counted} verified`}>
      <ul className="grid gap-1 text-sm">
        {prep.files.map((file) => (
          <li key={file.path} className="flex justify-between gap-3">
            <span>
              {file.optional
                ? `Adapter ${adapters.indexOf(file.path) + 1}`
                : fileLabel(file, worker)}
            </span>
            <span
              className={cx(
                'tabular-nums',
                file.error && !file.omitted ? 'text-danger' : 'text-muted',
              )}
            >
              {fileStatus(file)}
            </span>
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}

const localLabels: Record<LocalWorkerView['state'], string> = {
  sleeping: 'Ready on demand',
  disabled: 'Off',
  starting: 'Starting engine',
  preparing: 'Preparing',
  generating: 'Running',
  saving: 'Saving output',
  recovering: 'Recovering output',
  ready: 'Ready',
  needs_attention: 'Needs attention',
  releasing: 'Stopping',
};
const cleanupText = {
  models: 'its downloaded models',
  runtime: 'its installed runtime',
  all: 'its downloaded models and runtime',
};

type LocalProps = { worker: LocalWorkerView | null; setup?: LocalSetupStatus };
function LocalBadge({ worker, setup }: LocalProps) {
  if (setup?.state === 'failed') return <Badge tone="warn">Setup failed</Badge>;
  if (setup?.state === 'running') return <Badge>Setting up</Badge>;
  if (!worker) return <Badge>Off</Badge>;
  return (
    <Badge tone={worker.issue ? 'warn' : worker.state === 'ready' ? 'success' : 'neutral'}>
      {workerPhaseLabel(worker.current_phase) ?? localLabels[worker.state]}
    </Badge>
  );
}
/** This PC: the user's own GPU. Its worker comes with the pool; setup has its own read. */
export function ThisPc() {
  const worker = usePool().data?.local ?? null;
  const read = useLocalSetup();
  const setup = read.data;
  const gpu = worker?.gpu ?? setup?.gpu;
  const action = useLocalAction();
  const [confirmSetup, setConfirmSetup] = useState(false);
  const [cleanup, setCleanup] = useState<keyof typeof cleanupText | null>(null);
  const error = action.error?.message || setup?.error || worker?.issue?.message;
  return (
    <section
      aria-label="This PC worker"
      className="grid gap-2 rounded-lg border border-line px-4 py-2"
    >
      <div className="flex items-center gap-2">
        <h3 className="flex min-w-0 items-center gap-1.5 whitespace-nowrap font-semibold">
          This PC
          {gpu && (
            <span className="truncate text-sm font-normal text-muted" title={gpu}>
              · {gpu.replace(/^NVIDIA (GeForce )?/i, '')}
            </span>
          )}
        </h3>
        <LocalBadge worker={worker} setup={setup} />
        <LocalControls
          worker={worker}
          setup={setup}
          pending={action.isPending}
          run={(input) =>
            input.action === 'setup' && setup?.state !== 'failed'
              ? setConfirmSetup(true)
              : action.mutate(input)
          }
          remove={setCleanup}
        />
      </div>
      {confirmSetup && setup && (
        <Confirm
          title="Set up local GPU?"
          tone="primary"
          description={`${Math.ceil(setup.bytes_total / 1024 ** 3)} GiB of models. Allow 140 GiB of free space for initial setup. Models unload after ${LOCAL_MODEL_IDLE_MINUTES} minutes of inactivity.`}
          action="Start setup"
          onClose={() => setConfirmSetup(false)}
          onConfirm={async () => {
            await action.mutateAsync({ action: 'setup' });
          }}
        />
      )}
      <LocalProgress worker={worker} setup={setup} />

      {error && (
        <p
          role="alert"
          className={cx('text-sm', setup?.state === 'failed' ? 'text-warn' : 'text-danger')}
        >
          {error}
        </p>
      )}
      {read.error && (
        <ErrorText>
          Could not check local setup.{' '}
          <Button size="sm" variant="ghost" onClick={() => void read.refetch()}>
            Retry
          </Button>
        </ErrorText>
      )}
      {cleanup && (
        <Confirm
          title="Remove local GPU files?"
          description={`This turns off This PC and removes ${cleanupText[cleanup]}. Setup will be required before using it again. Library outputs and recovery receipts are kept.`}
          action="Remove files"
          onClose={() => setCleanup(null)}
          onConfirm={async () => {
            await action.mutateAsync({ action: 'cleanup', kind: cleanup });
          }}
        />
      )}
    </section>
  );
}

function LocalProgress({ worker, setup }: LocalProps) {
  const installing = setup?.state === 'running';
  const transfer = installing ? setup : worker?.adapter_download;
  const show = (value: number) =>
    installing ? (value / 1024 ** 3).toFixed(1) : (value / 1024 ** 2).toFixed(0);
  const activity = installing ? setup.phase : !worker?.current_phase && worker?.current_activity;
  if (!transfer && !activity) return null;
  return (
    <div role="status" className="grid gap-1.5 text-sm">
      {activity && <span>{activity}</span>}
      {transfer && (
        <>
          <Progress
            label={installing ? 'Local setup' : 'LoRA download'}
            value={transfer.bytes_total ? transfer.bytes_done / transfer.bytes_total : undefined}
          />
          <span className="tabular-nums text-muted">
            {show(transfer.bytes_done)} / {show(transfer.bytes_total)}{' '}
            {installing ? 'GiB downloaded' : 'MiB'}
          </span>
        </>
      )}
    </div>
  );
}
type Controls = LocalProps & {
  pending: boolean;
  run: (input: LocalAction) => void;
  remove: (kind: keyof typeof cleanupText) => void;
};
function localMenu({ worker, setup, run, remove }: Controls) {
  const items: MenuEntry[] = [];
  const add = (label: string, action: 'recover' | 'pause' | 'disable' | 'cancel' | 'unload') =>
    items.push({ label, danger: action === 'cancel', onSelect: () => run({ action }) });
  if (worker?.issue)
    add(
      worker.issue.code === 'local_adapter_failed' ? 'Retry LoRA download' : 'Retry recovery',
      'recover',
    );
  const active = worker && (worker.current_job_id || (worker.enabled && !worker.paused));
  if (active) {
    add('Pause after current', 'pause');
    add('Turn off after current', 'disable');
    if (worker.current_job_id) add('Cancel current and stop', 'cancel');
    else if (worker.state === 'ready') add('Unload now', 'unload');
  }
  if (setup && (setup.installed || setup.bytes_done || setup.state === 'failed'))
    for (const kind of ['models', 'runtime', 'all'] as const)
      items.push({
        label: 'Remove ' + (kind === 'all' ? 'models and runtime' : kind),
        disabled: !!worker?.current_job_id,
        danger: true,
        onSelect: () => remove(kind),
      });
  return { items, active };
}
function LocalControls(props: Controls) {
  const { worker, setup, pending, run } = props;
  const { items, active } = localMenu(props);
  if (setup?.state === 'running') return null;
  if (setup?.supported === false)
    return <span className="ml-auto text-sm text-muted">Requires Windows</span>;

  const installed = setup?.state !== 'failed' && (setup?.installed || worker?.paused);
  const label = installed
    ? worker?.enabled
      ? 'Resume This PC'
      : 'Turn on'
    : setup?.state === 'failed'
      ? 'Resume setup'
      : 'Set up';
  return (
    <div className="ml-auto flex items-center gap-1">
      {!active && (
        <Button
          size="sm"
          disabled={pending || !setup}
          onClick={() => run(installed ? { action: 'enable' } : { action: 'setup' })}
        >
          {label}
        </Button>
      )}
      {items.length > 0 && (
        <Menu
          align="end"
          trigger={
            !active ? (
              <Button size="icon" variant="ghost" aria-label="More actions" disabled={pending}>
                {icons.more}
              </Button>
            ) : (
              <Button size="sm" disabled={pending}>
                Manage
              </Button>
            )
          }
          items={items}
        />
      )}
    </div>
  );
}
