import { workerPhaseLabel } from '../shared/generation-progress.js';
import React, { useState } from 'react';
import type { LocalSetupStatus, LocalWorkerView, PoolWorker } from '../shared/contracts/pool.js';
import { LOCAL_MODEL_IDLE_MINUTES } from '../shared/local-worker.js';
import { useLocalAction, useLocalSetup, usePool, type LocalAction } from './api.js';
import { bytes } from './format.js';
import { Confirm, Menu } from './overlays.js';
import { Badge, Button, Disclosure, ErrorText, Progress, cx } from './ui.js';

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
  if (!prep) return 'Waiting for the provider to start the container and connect.';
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
  children,
}: {
  worker: PoolWorker;
  serverTime?: string;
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
            <span className="tabular-nums text-muted">{fileStatus(file)}</span>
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

function localButtons(worker: LocalWorkerView | null, setup?: LocalSetupStatus) {
  const buttons: { label: string; input: LocalAction; blocked?: boolean }[] = [];
  if (worker?.issue)
    buttons.push({
      label:
        worker.issue.code === 'local_adapter_failed' ? 'Retry LoRA download' : 'Retry recovery',
      input: { action: 'recover' },
    });
  if (worker && (worker.current_job_id || (worker.enabled && !worker.paused))) {
    buttons.push(
      { label: 'Pause after current', input: { action: 'pause' } },
      { label: 'Turn off after current', input: { action: 'disable' } },
    );
    if (worker.current_job_id)
      buttons.push({ label: 'Cancel current and stop', input: { action: 'cancel' } });
    else if (worker.state === 'ready')
      buttons.push({ label: 'Unload now', input: { action: 'unload' } });
  } else if (setup?.installed || worker?.paused)
    buttons.push({
      label: worker?.paused ? 'Resume This PC' : 'Enable This PC',
      input: { action: 'enable' },
    });
  else
    buttons.push({
      label: setup?.state === 'failed' ? 'Resume setup' : 'Set up',
      input: { action: 'setup' },
      blocked: !setup,
    });
  return buttons;
}
const localTone = (worker: LocalWorkerView | null) =>
  worker?.issue ? 'warn' : worker?.state === 'ready' ? 'success' : 'neutral';

/** This PC: the user's own GPU. Its worker comes with the pool; setup has its own read. */
export function ThisPc() {
  const worker = usePool().data?.local ?? null;
  const read = useLocalSetup();
  const setup = read.data;
  const action = useLocalAction();
  const [confirmSetup, setConfirmSetup] = useState(false);
  const [cleanup, setCleanup] = useState<keyof typeof cleanupText | null>(null);
  const error = action.error?.message || setup?.error || worker?.issue?.message;
  return (
    <section
      aria-label="This PC worker"
      className="grid gap-2 rounded-lg border border-line px-4 py-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold" title={worker?.gpu}>
          This PC
        </h3>
        <Badge tone={localTone(worker)}>
          {setup?.state === 'running'
            ? 'Setting up'
            : worker
              ? (workerPhaseLabel(worker.current_phase) ?? localLabels[worker.state])
              : 'Off'}
        </Badge>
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

      <ErrorText>{error}</ErrorText>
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

const gib = (value: number) => (value / 1024 ** 3).toFixed(1);
const mib = (value: number) => (value / 1024 ** 2).toFixed(0);

function LocalProgress(props: { worker: LocalWorkerView | null; setup?: LocalSetupStatus }) {
  const { setup } = props;
  const download = props.worker?.adapter_download;
  return (
    <>
      {setup?.state === 'running' && (
        <div role="status" className="grid gap-1.5 text-sm">
          <span>{setup.phase}</span>
          <Progress
            label="Local setup"
            value={setup.bytes_total ? setup.bytes_done / setup.bytes_total : undefined}
          />
          <span className="tabular-nums text-muted">
            {gib(setup.bytes_done)} / {gib(setup.bytes_total)} GiB downloaded
          </span>
        </div>
      )}
      {props.worker?.current_activity && !props.worker.current_phase && (
        <p role="status" className="text-sm font-medium">
          {props.worker.current_activity}
        </p>
      )}
      {download && (
        <div role="status" className="grid gap-1.5 text-sm">
          <Progress
            label="LoRA download"
            value={download.bytes_total ? download.bytes_done / download.bytes_total : undefined}
          />
          <span className="tabular-nums text-muted">
            {mib(download.bytes_done)} / {mib(download.bytes_total)} MiB
          </span>
        </div>
      )}
    </>
  );
}

function LocalControls(props: {
  worker: LocalWorkerView | null;
  setup?: LocalSetupStatus;
  pending: boolean;
  run: (input: LocalAction) => void;
  remove: (kind: keyof typeof cleanupText) => void;
}) {
  const { worker, setup, pending, run, remove } = props;
  if (setup?.state === 'running') return null;
  if (setup?.supported === false)
    return <span className="ml-auto text-sm text-muted">Requires Windows</span>;
  const buttons = localButtons(worker, setup);
  const first = buttons[0];
  const storage = setup && Boolean(setup.installed || setup.bytes_done || setup.state === 'failed');
  const items = buttons.map((button) => ({
    label: button.label,
    disabled: button.blocked,
    danger: button.input.action === 'cancel',
    onSelect: () => run(button.input),
  }));
  if (storage)
    for (const kind of ['models', 'runtime', 'all'] as const)
      items.push({
        label: 'Remove ' + (kind === 'all' ? 'models and runtime' : kind),
        disabled: !!worker?.current_job_id,
        danger: true,
        onSelect: () => remove(kind),
      });
  if (items.length === 1 && first)
    return (
      <Button
        className="ml-auto"
        size="sm"
        disabled={pending || first.blocked}
        onClick={() => run(first.input)}
      >
        {first.label}
      </Button>
    );
  return (
    <Menu
      align="end"
      trigger={
        <Button className="ml-auto" size="sm" disabled={pending}>
          Manage
        </Button>
      }
      items={items}
    />
  );
}
