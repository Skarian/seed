import React, { useState } from 'react';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobState, jobStateLabels } from '../shared/jobs.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { useJobAction, useRecoverJob } from './api.js';
import { dateTime, workflowNames } from './format.js';
import { useRoute } from './router.js';
import { Dialog, Menu } from './overlays.js';
import { content, thumbnail } from './media-files.js';
import { OutputPreview } from './preview.js';
import { useStore } from './store.js';
import { Button, Disclosure, ErrorText, Notice, icons } from './ui.js';
import { ChatLink, OutputTile, ProgressText, RequestSummary, branchJobs } from './jobs.js';

function unknownText(job: JobRecord) {
  const recovery = job.recovery;
  if (!recovery)
    return 'The worker has not confirmed this output yet. Reconnect it to recover its receipt before trying again.';
  if (recovery.action === 'retry_local')
    return 'The local engine was interrupted. Retry on This PC checks saved output before starting a new attempt.';
  if (recovery.action === 'retry' || recovery.pending)
    return 'Seed couldn’t confirm this request. Retry checks the original worker and resumes or safely resends the same request.';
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
  return (
    reasons[recovery.reason] ??
    'Seed still cannot confirm this request. View the original worker for its status.'
  );
}
export function explanation(job: JobRecord, state: string) {
  const media = isVideoWorkflow(job.request.workflow) ? 'video' : 'image';
  const texts: Record<string, string> = {
    blocked:
      'This output is waiting for a compatible worker. Resolve the issue below, then continue this request.',
    unknown: unknownText(job),
    failed: job.recovery_blocked
      ? 'This output is already generated. Fix the connection or storage issue, then retry saving. This does not generate again.'
      : 'This output could not be completed. See the error below before trying again.',
    queued: job.waiting_reason ?? `Waiting for a compatible ${media} worker.`,
    saving: 'Saving the output to Library.',
    cancelled: 'This output was cancelled.',
    starting: 'Sending to the worker.',
    cancelling: 'Cancellation requested. The worker remains rented until you quit it.',
  };
  return texts[state] ?? 'Generating this output.';
}
const lostConnection = /\bdisconnected\b|\bunreachable\b|\bconnection (lost|closed|failed)\b/i;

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
          {dateTime(job.created_at)}
          <ChatLink chat={job.source?.chat_id} />
        </>
      }
      size="lg"
      onClose={props.onClose}
    >
      <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="grid content-start gap-4">
          <RequestSummary
            request={job.request}
            seed={job.seed}
            inputs={job.input_snapshot}
            dimensions={job.output_dimensions ?? null}
          />
          <Technical job={job} />
        </div>
        <section aria-label="Outputs" className="grid content-start gap-3">
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="font-semibold">Outputs</h3>
            {job.worker?.executor && (
              <span className="text-sm text-muted">
                Executor: {job.worker.executor === 'local' ? 'This PC' : 'Cloud'}
                {job.worker.profile && ` · ${job.worker.profile}`}
              </span>
            )}
          </div>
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
  const [error, setError] = useState('');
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
    <Disclosure summary="Technical details">
      <p className="text-sm text-muted">
        Saved request, worker receipt, selected adapters, and timing.
      </p>
      <div className="my-2 flex gap-2">
        <Button
          size="sm"
          onClick={() =>
            void Promise.resolve()
              .then(() => navigator.clipboard.writeText(json))
              .catch(() => setError('Could not copy. Use Download instead.'))
          }
        >
          Copy
        </Button>
        <Button size="sm" onClick={download}>
          Download
        </Button>
      </div>
      <ErrorText>{error}</ErrorText>
      <pre
        tabIndex={0}
        className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-sunken p-2.5 font-mono text-xs"
      >
        {json}
      </pre>
    </Disclosure>
  );
}

type OutputButton = { label: string; onClick: () => void; tone?: 'primary' | 'danger' };
type Handlers = {
  run: (action: 'cancel' | 'continue' | 'retry-save') => void;
  recover: () => void;
  viewWorker: (id: string) => void;
  openWorkers: () => void;
};
export function outputButtons(job: JobRecord, state: string, checking: boolean, on: Handlers) {
  const buttons: OutputButton[] = [];
  const primary = 'primary' as const;
  if (state === 'failed' && !job.recovery_blocked)
    buttons.push({
      label: 'Retry',
      tone: primary,
      onClick: () => branchJobs([job], false, job.source?.chat_id ? 'chat' : 'generate'),
    });
  if (job.recovery_blocked)
    buttons.push({ label: 'Retry saving', tone: primary, onClick: () => on.run('retry-save') });
  if (state === 'blocked')
    buttons.push({ label: 'Continue request', tone: primary, onClick: () => on.run('continue') });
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
  if (jobActive(job) || state === 'blocked')
    buttons.push({ label: 'Cancel', tone: 'danger', onClick: () => on.run('cancel') });
  return buttons;
}

function OutputMedia({ job, jobs }: { job: JobRecord; jobs: JobRecord[] }) {
  const [viewing, setViewing] = useState(false);
  const asset = job.outputs[0];
  if (!asset) return <p className="text-muted">No longer available</p>;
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

function OutputState(props: { job: JobRecord; jobs: JobRecord[]; state: string }) {
  const { job, state } = props;
  if (state === 'completed') return <OutputMedia job={job} jobs={props.jobs} />;
  return (
    <>
      <p className="text-sm">
        {job.progress && jobActive(job) ? <ProgressText job={job} /> : explanation(job, state)}
      </p>
      {['failed', 'unknown', 'blocked'].includes(state) && (
        <Disclosure summary="Error details">
          <pre className="whitespace-pre-wrap rounded-md bg-sunken p-2.5 font-mono text-xs">
            {job.error || 'No additional error details.'}
          </pre>
          {job.error && <CopyError text={job.error} />}
        </Disclosure>
      )}
    </>
  );
}

function CopyError({ text }: { text: string }) {
  const [status, setStatus] = useState('');
  const copy = () =>
    // Clipboard is missing over plain HTTP; the promise turns that into a message.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => setStatus('Copied'),
        () => setStatus('Could not copy error.'),
      );
  return (
    <p className="mt-2 flex items-center gap-2 text-sm">
      <Button size="sm" onClick={() => void copy()}>
        Copy error
      </Button>
      <span role="status" className="text-muted">
        {status}
      </span>
    </p>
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
    viewWorker: (id) => {
      onClose();
      openWorkers(undefined, id);
    },
    openWorkers: () => openWorkers(isVideoWorkflow(job.request.workflow) ? 'video' : 'image'),
  });
  return (
    <div aria-busy={checking} className="grid gap-3 rounded-lg border border-line p-4">
      <h4 className="font-semibold">
        {state === 'failed' && lostConnection.test(job.error ?? '')
          ? 'Worker connection lost'
          : (jobStateLabels[state] ?? state)}
      </h4>
      <OutputState job={job} jobs={jobs} state={state} />
      {checking && (
        <p role="status" className="text-sm text-muted">
          Checking the original worker for this request…
        </p>
      )}
      {(buttons.length > 0 || checking) && (
        <div className="flex flex-wrap gap-2">
          {checking && job.recovery && (
            <Button variant="primary" disabled>
              Checking worker…
            </Button>
          )}
          {buttons.map((button) => (
            <Button
              key={button.label}
              variant={button.tone ?? 'secondary'}
              disabled={pending && button.label !== 'View worker'}
              onClick={button.onClick}
            >
              {button.label}
            </Button>
          ))}
        </div>
      )}
      {error && <Notice tone="danger">{error.message}</Notice>}
      <div className="flex items-center justify-between gap-3 border-t border-line pt-3 text-sm text-muted">
        <span className="tabular-nums">
          Seed {job.seed} · {dateTime(job.metrics?.terminal_at ?? job.updated_at)}
        </span>
        {['completed', 'cancelled'].includes(state) && (
          <BranchMenu jobs={[job]} disabled={pending} />
        )}
      </div>
    </div>
  );
}

export function BranchMenu({
  jobs,
  disabled,
  close,
}: {
  jobs: JobRecord[];
  disabled?: boolean;
  close?: (then: () => void) => void;
}) {
  const route = useRoute();
  const activity = useStore((state) => state.activityOpen);
  const chat = route.page === 'chat' && !activity;
  const destinations: ('chat' | 'generate')[] = chat ? ['chat'] : ['chat', 'generate'];
  return (
    <Menu
      dark={!!close}
      align="end"
      trigger={
        <Button size="sm" variant="ghost" disabled={disabled}>
          {icons.edit} Edit request
        </Button>
      }
      items={destinations.flatMap((to) =>
        [false, true].map((fresh) => ({
          label:
            (fresh ? 'New seed' : 'Same seed') +
            (chat ? '' : to === 'chat' ? ' in Chat' : ' in Generate'),
          onSelect: () => {
            const branch = () => branchJobs(jobs, fresh, to);
            if (close) close(branch);
            else branch();
          },
        })),
      )}
    />
  );
}
