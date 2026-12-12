import React, { useState } from 'react';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobState, jobStateLabels } from '../shared/jobs.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { useJobAction, useRecoverJob } from './api.js';
import { elapsed, workflowNames } from './format.js';
import { Dialog } from './overlays.js';
import { content, thumbnail } from './media-files.js';
import { OutputPreview } from './preview.js';
import { useStore } from './store.js';
import { Button, Disclosure, Empty, Notice, icons, useNow } from './ui.js';
import {
  requestJobState,
  jobText,
  BranchMenu,
  OutputTile,
  ProgressText,
  RequestSummary,
  branchJobs,
} from './jobs.js';

function unknownText(job: JobRecord) {
  const recovery = job.recovery;
  if (!recovery) return 'The worker hasn’t confirmed whether it received this request.';
  if (recovery.action === 'retry_local')
    return 'The local engine was interrupted. Retry on This PC checks saved output before starting a new attempt.';
  if (recovery.action === 'retry' || recovery.pending)
    return 'Seed couldn’t confirm this request. Retry checks with the worker before sending it again.';
  const reasons: Partial<Record<typeof recovery.reason, string>> = {
    worker_unavailable:
      'The original worker is unavailable. View its status to check the connection.',
    local_preparation_failed:
      'A selected LoRA could not be prepared. Open This PC and retry the download.',
    local_stop_pending:
      'This PC is confirming that the previous engine has stopped. The request is retained.',
    submission_unavailable:
      'The saved submission is incomplete. Seed cannot safely retry this request.',
    engine_interrupted:
      'The worker accepted this request before its engine was interrupted. Seed cannot safely start it again.',
    cancelled: 'Cancellation has been requested for this output.',
  };
  return reasons[recovery.reason] ?? 'Seed still cannot confirm this request.';
}
export function explanation(job: JobRecord, state: string) {
  const media = isVideoWorkflow(job.request.workflow) ? 'video' : 'image';
  const reason = job.error
    ?.trim()
    .split(/\n|(?<=\.)\s+/)[0]
    ?.trim();
  const texts: Record<string, string> = {
    blocked: reason || job.waiting_reason || `No compatible ${media} worker is ready.`,
    unknown: unknownText(job),
    failed: job.recovery_blocked
      ? 'This output is already generated. Fix the connection or storage issue, then retry saving. This does not generate again.'
      : reason || 'The worker didn’t return an output.',
    queued: job.waiting_reason ?? `Waiting for a compatible ${media} worker.`,
    saving: 'Saving the output to Library.',
    cancelled: 'This output was cancelled.',
    starting: 'Sending to the worker.',
    cancelling: 'Cancellation requested. The worker remains rented until you quit it.',
  };
  return texts[state] ?? 'Waiting for the worker to report progress.';
}

/** Every output of one submission, with the request and what can be done about each output. */
export function JobDetails(props: { jobs: JobRecord[]; initial?: string; onClose: () => void }) {
  const [selectedId, setSelectedId] = useState(props.initial);
  const job = props.jobs.find((item) => item.id === selectedId) ?? props.jobs[0];
  if (!job) return null;
  return (
    <Dialog
      title={workflowNames[job.request.workflow]}
      description={
        <>
          <RelativeTime iso={job.created_at} />
          {job.source?.chat_id && (
            <>
              {' · '}
              <a
                href={'/chat?chat=' + encodeURIComponent(job.source.chat_id)}
                className="font-medium hover:underline"
              >
                View chat ↗
              </a>
            </>
          )}
        </>
      }
      size="lg"
      onClose={props.onClose}
    >
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="min-w-0 grid grid-cols-1 content-start gap-2 pointer-coarse:gap-0">
          <RequestSummary
            request={job.request}
            seed={job.seed}
            inputs={job.input_snapshot}
            dimensions={job.output_dimensions ?? null}
          />
          <Technical job={job} />
        </div>
        <section aria-label="Outputs" className="min-w-0 grid grid-cols-1 content-start gap-3">
          <h3 className="font-semibold">Outputs</h3>
          {props.jobs.length > 1 && (
            <div className="flex flex-wrap gap-2">
              {props.jobs.map((item) => (
                <OutputTile
                  key={item.id}
                  job={item}
                  selected={item.id === job.id}
                  onSelect={() => setSelectedId(item.id)}
                />
              ))}
            </div>
          )}
          <SelectedOutput key={job.id} job={job} jobs={props.jobs} onClose={props.onClose} />
        </section>
      </div>
    </Dialog>
  );
}

function Technical({ job }: { job: JobRecord }) {
  const json = JSON.stringify(job, null, 2);
  const download = () => {
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `job-${job.id}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Disclosure className="min-w-0" summary="Technical details">
      {job.worker?.executor && (
        <span className="text-sm text-muted wrap-anywhere">
          Executor: {job.worker.executor === 'local' ? 'This PC' : 'Cloud'}
          {job.worker.profile && ` · ${job.worker.profile}`}
        </span>
      )}
      <div className="my-2 flex gap-2">
        <Copy text={json} label="Copy" />
        <Button size="sm" onClick={download}>
          Download
        </Button>
      </div>
      <pre
        aria-label="Request JSON"
        tabIndex={0}
        className="max-h-64 max-w-full overflow-auto whitespace-pre rounded-md bg-sunken p-2.5 font-mono text-xs"
      >
        {json}
      </pre>
    </Disclosure>
  );
}

type OutputButton = { label: string; onClick: () => void; tone?: 'primary' | 'ghost' };
type Handlers = {
  run: (action: 'cancel' | 'continue' | 'retry-save') => void;
  recover: () => void;
  retry: () => void;
  viewWorker: (id: string) => void;
  openWorkers: () => void;
};
export function outputButtons(job: JobRecord, state: string, checking: boolean, on: Handlers) {
  const buttons: OutputButton[] = [];
  const primary = 'primary' as const;
  if (state === 'failed' && !job.recovery_blocked)
    buttons.push({ label: 'Retry', tone: primary, onClick: on.retry });
  if (job.recovery_blocked)
    buttons.push({ label: 'Retry saving', tone: primary, onClick: () => on.run('retry-save') });
  if (state === 'blocked') {
    buttons.push({ label: 'Continue request', tone: primary, onClick: () => on.run('continue') });
    buttons.push({ label: 'View workers', onClick: on.openWorkers });
  }
  const recovering = state === 'unknown' || checking;
  const recovery = job.recovery;
  if (recovering && recovery?.action && !checking)
    buttons.push({
      label: recovery.action === 'retry_local' ? 'Retry on This PC' : 'Retry',
      tone: primary,
      onClick: on.recover,
    });
  const workerId = recovery?.worker_id;
  if (recovering && workerId)
    buttons.push({ label: 'View worker', onClick: () => on.viewWorker(workerId) });
  if (state === 'queued') buttons.push({ label: 'Open workers', onClick: on.openWorkers });
  if (canCancelJob(job))
    buttons.push({ label: 'Cancel', tone: 'ghost', onClick: () => on.run('cancel') });
  return buttons;
}

function OutputMedia({ job, jobs }: { job: JobRecord; jobs: JobRecord[] }) {
  const [viewing, setViewing] = useState(false);
  const asset = job.outputs[0];
  if (!asset) return <Empty icon={icons.library} title="Output deleted" />;
  return (
    <div className="overflow-hidden rounded-md bg-sunken">
      {isVideoWorkflow(job.request.workflow) ? (
        <video
          src={`${content(asset)}#t=0.1`}
          controls
          playsInline
          className="max-h-[50dvh] w-full"
        />
      ) : (
        <button type="button" aria-label="Open preview" onClick={() => setViewing(true)}>
          <img
            src={thumbnail(asset, 1280)}
            alt="Generated output"
            className="max-h-[50dvh] w-full cursor-zoom-in object-contain"
          />
        </button>
      )}
      {viewing && <OutputPreview jobs={jobs} initial={asset} onClose={() => setViewing(false)} />}
    </div>
  );
}

function Copy({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState('');
  const copy = () =>
    // Clipboard is missing over plain HTTP; the promise turns that into a message.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => setStatus('Copied'),
        () => setStatus('Couldn’t copy.'),
      );
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <Button size="sm" onClick={() => void copy()}>
        {label}
      </Button>
      <span role="status" className="text-muted">
        {status}
      </span>
    </span>
  );
}

/** The accepted recovery stays shown until a poll catches up, so Retry never flashes back. */
function useRecovery(job: JobRecord) {
  const recover = useRecoverJob();
  const held =
    recover.data?.id === job.id && recover.data.updated_at >= job.updated_at ? recover.data : null;
  const checking = recover.isPending || !!job.recovery?.pending || !!held?.recovery?.pending;
  return { recover, checking };
}

function SelectedOutput(props: { job: JobRecord; jobs: JobRecord[]; onClose: () => void }) {
  const { job, jobs, onClose } = props;
  const state = jobState(job);
  const action = useJobAction();
  const { recover, checking } = useRecovery(job);
  const openWorkers = useStore((store) => store.openWorkers);
  const pending = action.isPending || recover.isPending;
  const error = action.error ?? recover.error;
  const buttons = outputButtons(job, state, checking, {
    run: (name) => action.mutate({ id: job.id, action: name }),
    recover: () => recover.mutate(job.id),
    retry: () => {
      onClose();
      branchJobs([job], false, job.source?.chat_id ? 'chat' : 'generate');
    },
    viewWorker: (id) => {
      onClose();
      openWorkers(undefined, id);
    },
    openWorkers: () => {
      onClose();
      openWorkers(
        state === 'blocked' ? undefined : isVideoWorkflow(job.request.workflow) ? 'video' : 'image',
      );
    },
  });
  const label = requestJobState(job);
  const actions = (buttons.length > 0 || checking) && (
    <div className="flex flex-wrap justify-center gap-2">
      {checking && job.recovery && (
        <Button size="sm" variant="primary" disabled>
          Checking worker…
        </Button>
      )}
      {buttons.map((button) => (
        <Button
          key={button.label}
          size="sm"
          variant={button.tone ?? 'secondary'}
          disabled={pending && button.label !== 'View worker'}
          onClick={button.onClick}
        >
          {button.label}
        </Button>
      ))}
    </div>
  );
  const heading = <span className={jobText[label]}>{jobStateLabels[label]}</span>;
  return (
    <div
      aria-busy={checking}
      className="grid min-w-0 grid-cols-1 gap-3 rounded-lg border border-line p-4"
    >
      {['failed', 'unknown', 'blocked'].includes(state) ? (
        <>
          <Empty title={heading} icon={icons.info} action={actions}>
            {explanation(job, state)}
          </Empty>
          {job.error && (
            <Disclosure summary="Error details" className="min-w-0">
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-sunken p-2.5 font-mono text-xs">
                {job.error}
              </pre>
              <Copy text={job.error} label="Copy error" />
            </Disclosure>
          )}
        </>
      ) : (
        <>
          {label !== 'missing' && (
            <h4 className="font-semibold">
              {job.progress && jobActive(job) ? <ProgressText job={job} /> : heading}
            </h4>
          )}
          {state === 'completed' ? (
            <OutputMedia job={job} jobs={jobs} />
          ) : (
            !job.progress && <p className="text-sm">{explanation(job, state)}</p>
          )}
          {actions}
        </>
      )}
      {error && <Notice tone="danger">{error.message}</Notice>}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3 text-sm text-muted">
        <span className="tabular-nums">
          <span className="whitespace-nowrap">Seed {job.seed}</span> ·{' '}
          <RelativeTime iso={job.metrics?.terminal_at ?? job.updated_at} />
        </span>
        {['completed', 'cancelled'].includes(state) && (
          <BranchMenu
            align="end"
            jobs={[job]}
            disabled={pending}
            close={(branch) => {
              onClose();
              branch();
            }}
          />
        )}
      </div>
    </div>
  );
}

export function RelativeTime({ iso }: { iso: string }) {
  const seconds = (useNow(30000) - Date.parse(iso)) / 1000;
  const age = seconds >= 86400 ? Math.floor(seconds / 86400) + 'd' : elapsed(seconds);
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString()} className="whitespace-nowrap">
      {seconds < 60 ? 'Just now' : age + ' ago'}
    </time>
  );
}
export const canCancelJob = (job: JobRecord) =>
  job.state !== 'cancel_requested' && (jobActive(job) || job.state === 'blocked');
