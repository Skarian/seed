import React, { useState } from 'react';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobReason, jobStateLabels } from '../shared/jobs.js';
import { progressLabel } from '../shared/generation-progress.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { useJobAction } from './api.js';
import { elapsed, workflowNames } from './format.js';
import { Dialog } from './overlays.js';
import { content, thumbnail } from './media-files.js';
import { OutputPreview } from './preview.js';
import { useStore } from './store.js';
import { Button, Disclosure, Notice, useNow } from './ui.js';
import { requestJobState, jobText, BranchMenu, OutputTile, RequestSummary } from './jobs.js';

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

function OutputMedia({ job, jobs }: { job: JobRecord; jobs: JobRecord[] }) {
  const [viewing, setViewing] = useState(false);
  const asset = job.outputs[0];
  if (!asset) return <p className="text-sm text-muted">Output deleted</p>;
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

function SelectedOutput(props: { job: JobRecord; jobs: JobRecord[]; onClose: () => void }) {
  const { job, jobs, onClose } = props;
  const { state, failure } = job;
  const { mutate, isPending: pending, error } = useJobAction();
  const openWorkers = useStore((store) => store.openWorkers);
  const reason = jobReason(job);
  const technical = failure ? failure.code + '\n' + failure.message : job.error;
  const label = requestJobState(job);
  const retry = (
    <Button
      size="sm"
      variant={state === 'failed' ? 'primary' : 'secondary'}
      disabled={pending}
      onClick={() => mutate({ id: job.id, action: 'retry' })}
    >
      Retry
    </Button>
  );
  return (
    <div
      aria-busy={pending}
      className="grid min-w-0 grid-cols-1 gap-3 rounded-lg border border-line p-4"
    >
      {label !== 'missing' && (
        <h4 className={`font-semibold ${jobText[label] ?? ''}`}>
          {job.progress && state === 'running'
            ? progressLabel(job.progress)
            : jobStateLabels[label]}
        </h4>
      )}
      {state === 'completed' && <OutputMedia job={job} jobs={jobs} />}
      {reason && <p className="text-sm wrap-anywhere">{reason}</p>}
      {jobActive(job) && (
        <div className="flex flex-wrap gap-2">
          {state === 'queued' && (
            <Button
              size="sm"
              onClick={() => {
                onClose();
                openWorkers(isVideoWorkflow(job.request.workflow) ? 'video' : 'image');
              }}
            >
              Open workers
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => mutate({ id: job.id, action: 'cancel' })}
          >
            Cancel
          </Button>
        </div>
      )}
      {state === 'failed' && <div>{retry}</div>}
      {state === 'failed' && technical && (
        <Disclosure summary="Error details" className="min-w-0">
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md bg-sunken p-2.5 font-mono text-xs">
            {technical}
          </pre>
          <Copy text={technical} label="Copy error" />
        </Disclosure>
      )}
      {error && <Notice tone="danger">{error.message}</Notice>}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3 text-sm text-muted">
        <span className="tabular-nums">
          <span className="whitespace-nowrap">Seed {job.seed}</span> ·{' '}
          <RelativeTime iso={job.metrics?.terminal_at ?? job.updated_at} />
        </span>
        {['completed', 'cancelled'].includes(state) && (
          <div className="flex flex-wrap items-center gap-2">
            {state === 'cancelled' && retry}
            <BranchMenu
              align="end"
              jobs={[job]}
              disabled={pending}
              close={(branch) => {
                onClose();
                branch();
              }}
            />
          </div>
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
