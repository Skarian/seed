import { workerPhaseLabel } from '../shared/generation-progress.js';
import React, { useState } from 'react';
import type { LocalSetupStatus, LocalWorkerView, PoolWorker } from '../shared/contracts/pool.js';
import { LOCAL_MODEL_IDLE_MINUTES } from '../shared/local-worker.js';
import { useLocalAction, useLocalSetup, usePool, type LocalAction } from './api.js';
import { bytes } from './format.js';
import { Confirm } from './overlays.js';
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
function preparationHint(worker: PoolWorker, failed: boolean, eta: number | null | undefined) {
  const prep = worker.preparation;
  if (failed) return 'Use the recovery options below, or quit at any time.';
  if (worker.quit_mode) return 'This worker will quit after its accepted requests are saved.';
  if (!prep) return 'Waiting for the provider to start the container and connect.';
  if (prep.stage === 'starting_engine')
    return 'Models are downloaded. Loading the runtime and checking the GPU.';
  if (prep.stage === 'verifying') return 'Verifying downloaded files before starting the engine.';
  if (prep.stalled) return 'Waiting for transfer updates. The worker may still be downloading.';
  if (eta != null) return `${downloadTime(eta)} of downloads left. Engine startup follows.`;
  if (prep.bytes_total && prep.bytes_done >= prep.bytes_total)
    return 'Downloads finished. Checking files before engine startup.';
  return prep.bytes_per_second == null
    ? 'Files download directly to this worker. Transfer speed is not reported.'
    : 'Measuring download speed. Files download directly to this worker.';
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
function rateLabel(prep: Preparation, failed: boolean) {
  const rate = prep.bytes_per_second;
  if (failed || prep.stalled || rate == null) return 'Rate unavailable';
  return rate > 0 ? `${bytes(rate)}/s` : 'Measuring rate';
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
export function Preparation({ worker, serverTime }: { worker: PoolWorker; serverTime?: string }) {
  const done = ['ready', 'generating', 'saving', 'released', 'releasing'];
  if (worker.ready_at || done.includes(worker.state)) return null;
  const prep = worker.preparation;
  const failed = ['needs_attention', 'reconnecting'].includes(worker.state);
  const step = !prep ? 0 : prep.stage === 'starting_engine' ? 2 : 1;
  const moving = !failed && !prep?.stalled && (prep?.bytes_per_second ?? 0) > 0;
  const eta = moving && step === 1 && prep?.stage !== 'verifying' ? prep?.eta_seconds : null;
  const title = <strong className="font-semibold">{preparationTitle(worker, failed)}</strong>;
  return (
    <section
      aria-label="Setup progress"
      className={cx('grid gap-2.5 rounded-md p-3', failed ? 'bg-warn-soft' : 'bg-sunken')}
    >
      <Stages step={step} />
      {step === 1 && prep ? (
        <Transfer prep={prep} failed={failed} serverTime={serverTime} title={title} />
      ) : (
        title
      )}
      <p className="text-sm text-muted">{preparationHint(worker, failed, eta)}</p>
      {step === 1 && prep && <ModelFiles worker={worker} prep={prep} />}
    </section>
  );
}

function Transfer(props: {
  prep: Preparation;
  failed: boolean;
  serverTime?: string;
  title: React.ReactNode;
}) {
  const { prep, failed } = props;
  const checking = prep.stage === 'verifying';
  const total = prep.bytes_total;
  const done = Math.max(0, Math.min(total, prep.bytes_done));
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
        {!checking && <span>{rateLabel(prep, failed)}</span>}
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

type LocalButton = {
  label: string;
  input: LocalAction;
  tone?: 'primary' | 'danger';
  blocked?: boolean;
};
function localButtons(worker: LocalWorkerView | null, setup?: LocalSetupStatus) {
  const running = setup?.state === 'running';
  const buttons: LocalButton[] = [];
  if (worker?.issue)
    buttons.push({
      label:
        worker.issue.code === 'local_adapter_failed' ? 'Retry LoRA download' : 'Retry recovery',
      input: { action: 'recover' },
    });
  if (!setup?.installed)
    buttons.push({
      label: setup?.state === 'failed' ? 'Resume setup' : 'Set up local GPU',
      input: { action: 'setup' },
      tone: 'primary',
      blocked: !setup || running,
    });
  else if (!worker?.enabled || worker.paused)
    buttons.push({
      label: worker?.paused ? 'Resume This PC' : 'Enable This PC',
      input: { action: 'enable' },
      tone: 'primary',
      blocked: running,
    });
  else
    buttons.push(
      { label: 'Pause after current', input: { action: 'pause' } },
      { label: 'Turn off after current', input: { action: 'disable' } },
    );
  if (worker?.state === 'ready' && !worker.current_job_id)
    buttons.push({ label: 'Unload now', input: { action: 'unload' } });
  // Unlike quitting a cloud worker, this asks nothing: only one local job can be lost.
  if (worker?.current_job_id)
    buttons.push({ label: 'Cancel current and stop', input: { action: 'cancel' }, tone: 'danger' });
  return buttons;
}
function localNote(worker: LocalWorkerView | null, setup?: LocalSetupStatus) {
  const idle = `Models load when needed and unload ${LOCAL_MODEL_IDLE_MINUTES} minutes after the last output is saved.`;
  if (!setup) return `${idle} Checking local setup…`;
  if (!setup.installed)
    return `${idle} ${Math.ceil(setup.bytes_total / 1024 ** 3)} GiB of models. Allow 140 GiB of free space for initial setup.`;
  if (!worker?.enabled) return idle;
  const media = worker.workflows.some((workflow) => workflow.endsWith('video'))
    ? 'Images and video run on this GPU.'
    : 'Images run on this GPU. It has no video profile.';
  return `${media} ${idle} Selected image LoRAs download on first use and stay cached. Add more in Admin at any time.`;
}

function Problem({ text, onRetry }: { text?: string; onRetry?: () => void }) {
  if (!text) return null;
  return (
    <ErrorText>
      {text}{' '}
      {onRetry && (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          Retry
        </Button>
      )}
    </ErrorText>
  );
}
function useSetupRead() {
  const read = useLocalSetup();
  return {
    setup: read.data,
    readError: read.error ? `Could not check local setup. ${read.error.message}` : '',
    retry: () => void read.refetch(),
  };
}
const localTone = (worker: LocalWorkerView | null) =>
  worker?.issue ? 'warn' : worker?.state === 'ready' ? 'success' : 'neutral';

/** This PC: the user's own GPU. Its worker comes with the pool; setup has its own read. */
export function ThisPc() {
  const worker = usePool().data?.local ?? null;
  const { setup, readError, retry } = useSetupRead();
  const action = useLocalAction();
  const [cleanup, setCleanup] = useState<keyof typeof cleanupText | null>(null);
  const error = action.error?.message || setup?.error || readError || worker?.issue?.message;
  return (
    <section
      aria-label="This PC worker"
      className="grid gap-3 rounded-lg border border-line bg-sunken p-4"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">This PC</h3>
          <p className="text-sm text-muted">
            {worker?.gpu ?? 'Use your own GPU for supported requests.'}
          </p>
        </div>
        <Badge tone={localTone(worker)}>
          {worker ? (workerPhaseLabel(worker.current_phase) ?? localLabels[worker.state]) : 'Off'}
        </Badge>
      </div>
      {setup?.supported === false ? (
        <p className="text-sm text-muted">Native local workers currently require Windows.</p>
      ) : (
        <>
          <p className="text-sm text-muted">{localNote(worker, setup)}</p>
          <LocalProgress worker={worker} setup={setup} />
          <div className="flex flex-wrap gap-2">
            {localButtons(worker, setup).map((button) => (
              <Button
                key={button.label}
                size="sm"
                variant={button.tone ?? 'secondary'}
                disabled={action.isPending || button.blocked}
                onClick={() => action.mutate(button.input)}
              >
                {button.label}
              </Button>
            ))}
          </div>
          <LocalStorage
            setup={setup}
            disabled={action.isPending || !!worker?.current_job_id}
            onRemove={setCleanup}
          />
        </>
      )}
      <Problem text={error} onRetry={error === readError ? retry : undefined} />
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

function LocalStorage(props: {
  setup?: LocalSetupStatus;
  disabled: boolean;
  onRemove: (kind: keyof typeof cleanupText) => void;
}) {
  const { setup } = props;
  if (!setup || !(setup.installed || setup.bytes_done || setup.state === 'failed')) return null;
  return (
    <Disclosure summary="Local storage">
      <p className="text-sm text-muted">
        Remove downloaded files when this worker is stopped. Library outputs and recovery receipts
        are preserved.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {(['models', 'runtime', 'all'] as const).map((kind) => (
          <Button
            key={kind}
            variant="danger-outline"
            size="sm"
            disabled={props.disabled || setup.state === 'running'}
            onClick={() => props.onRemove(kind)}
          >
            Remove {kind === 'all' ? 'models and runtime' : kind}
          </Button>
        ))}
      </div>
    </Disclosure>
  );
}
