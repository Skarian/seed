import React, { useState } from 'react';
import { progressLabel, progressParts } from '../../shared/generation-progress.js';
import type { JobRecord } from '../../shared/contracts/jobs.js';
import { jobState, jobStateLabels } from '../../shared/jobs.js';
import { VIDEO_DETAIL_LABELS, videoDetail, videoSteps } from '../../shared/video-settings.js';
import { isVideoWorkflow } from '../../shared/workflows.js';
import { dimensionLabel } from '../../shared/resolution.js';
import { navigate } from './router.js';
import { useStore } from './store.js';
import { api } from './api.js';
import { Disclosure, Spinner, cx, toast, useNow } from './ui.js';

/** "Generating · 42%" or "Loading models · 18 s". */
export function ProgressText({ job }: { job: JobRecord }) {
  const now = useNow(1000, !!job.progress && job.progress.phase !== 'generating');
  return job.progress ? <>{progressLabel(job.progress, job.request.workflow, now)}</> : null;
}
function TileProgress({ job }: { job: JobRecord }) {
  const now = useNow(1000, !!job.progress && job.progress.phase !== 'generating');
  if (!job.progress) return null;
  const { name, detail } = progressParts(job.progress, job.request.workflow, now);
  return (
    <span role="status" className="grid text-center text-xs leading-tight">
      {name}
      {detail && <span className="tabular-nums text-muted">{detail}</span>}
    </span>
  );
}

/** Branches into Generate, which reads `fromJob`, `seed` and `outputs` from the address, or
 *  proposes the request again in its chat (or a new one) for review. */
export function branchJobs(jobs: JobRecord[], fresh: boolean, destination: 'chat' | 'generate') {
  const [first] = jobs;
  if (!first) return;
  const job_ids = jobs.map((job) => job.id);
  useStore.setState({ activityOpen: false });
  if (destination === 'chat') {
    void api<{ id: string }>(`/jobs/${encodeURIComponent(first.id)}/branch-chat`, ['id'], {
      body: { fresh, job_ids },
    }).then(
      (chat) => navigate(`/chat?chat=${encodeURIComponent(chat.id)}`),
      (error: unknown) => toast.error(error instanceof Error ? error.message : String(error)),
    );
    return;
  }
  const seed = fresh ? 'new' : 'same';
  navigate(`/?${new URLSearchParams({ fromJob: first.id, seed, outputs: job_ids.join(',') })}`);
}

export const content = (asset: string) => `/api/v1/assets/${encodeURIComponent(asset)}/content`;
const dots: Record<string, string> = {
  completed: 'bg-success',
  failed: 'bg-danger-fill',
  unknown: 'bg-warn',
  blocked: 'bg-warn',
  cancelled: 'bg-line-strong',
};
function TileBody({ job, state }: { job: JobRecord; state: string }) {
  const asset = job.outputs[0];
  const [missing, setMissing] = useState('');
  if (state === 'completed' && asset && missing !== asset)
    return isVideoWorkflow(job.request.workflow) ? (
      <>
        <video
          src={`${content(asset)}#t=0.1`}
          muted
          playsInline
          preload="metadata"
          onError={() => setMissing(asset)}
          className="size-full object-cover"
        />
        <span className="absolute grid size-7 place-items-center rounded-full bg-black/55 text-xs text-white">
          ▶
        </span>
      </>
    ) : (
      <img
        src={content(asset)}
        alt="Generated output"
        onError={() => setMissing(asset)}
        className="size-full object-cover"
      />
    );
  if (state === 'completed')
    return <span className="px-1 text-center text-xs text-muted">No longer available</span>;
  return (
    <span className="grid justify-items-center gap-1 px-1 text-muted">
      {['running', 'starting', 'saving', 'cancelling'].includes(state) ? (
        <Spinner />
      ) : (
        <span aria-hidden="true">{state === 'queued' ? '◷' : 'ⓘ'}</span>
      )}
      {job.progress ? (
        <TileProgress job={job} />
      ) : (
        <span className="text-xs">{jobStateLabels[state] ?? state}</span>
      )}
    </span>
  );
}
/** One output: its media when saved, otherwise its state and progress. */
export function OutputTile(props: {
  job: JobRecord;
  onSelect: () => void;
  selected?: boolean;
  label?: string;
  className?: string;
}) {
  const state = jobState(props.job);
  const label = jobStateLabels[state] ?? state;
  return (
    <button
      type="button"
      aria-pressed={props.selected}
      aria-label={
        props.label ??
        (props.selected === undefined
          ? state === 'completed'
            ? 'Open details'
            : label
          : `Select output: ${label}`)
      }
      onClick={props.onSelect}
      className={cx(
        'relative grid shrink-0 place-items-center overflow-hidden rounded-md border bg-sunken transition-colors hover:border-subtle',
        props.className ?? 'size-20',
        props.selected ? 'border-accent ring-2 ring-accent/20' : 'border-line',
      )}
    >
      <TileBody job={props.job} state={state} />
      <span
        title={label}
        className={cx(
          'absolute right-1.5 top-1.5 size-2 rounded-full ring-2 ring-surface',
          dots[state] ?? 'bg-accent',
        )}
      />
    </button>
  );
}

function Clamped({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 400;
  return (
    <>
      <p className={cx('whitespace-pre-wrap', long && !open && 'line-clamp-6')}>{text}</p>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="mt-1 text-sm font-medium text-accent-ink hover:underline"
        >
          {open ? 'Show less' : 'Show full text'}
        </button>
      )}
    </>
  );
}
function settings(job: JobRecord) {
  const { request } = job;
  const video = isVideoWorkflow(request.workflow);
  const aspect = { source: 'Source image', '9:16': 'Portrait', '16:9': 'Landscape' }[
    request.output.aspect
  ];
  const rows: Array<[string, string | number | undefined]> = [
    [
      'Run on',
      request.target === 'local' ? 'This PC' : request.target === 'cloud' ? 'Cloud' : 'Auto',
    ],
    ['Quantity', request.count],
    ['Orientation', aspect],
    [
      'Length',
      request.output.duration_seconds ? `${request.output.duration_seconds} seconds` : undefined,
    ],
    ['Steps', video ? videoSteps(request) : undefined],
    ['Detail', video ? VIDEO_DETAIL_LABELS[videoDetail(request)] : undefined],
    ['LoRAs', request.loras?.length || undefined],
    ['Seed', job.seed],
    ['Resolution', job.output_dimensions ? dimensionLabel(job.output_dimensions) : 'Not recorded'],
    [
      'Soundtrack',
      request.audio?.output === 'silent' ? 'Silent' : request.audio ? 'Generated' : undefined,
    ],
  ];
  return rows.filter((row): row is [string, string | number] => row[1] !== undefined);
}
/** What was asked for: prompt, inputs, note and the saved settings. */
export function RequestSummary({ job }: { job: JobRecord }) {
  const { request } = job;
  const heading = 'mb-1 text-xs font-medium text-subtle';
  return (
    <div className="grid content-start gap-4">
      <section>
        <h3 className={heading}>Prompt</h3>
        <Clamped text={request.prompt} />
      </section>
      {!!request.references?.length && (
        <section>
          <h3 className={heading}>Inputs</h3>
          <ul className="grid gap-1.5 text-sm">
            {request.references.map((input) => {
              const saved = job.input_snapshot?.find((item) => item.id === input.asset_id);
              return (
                <li key={input.id}>
                  <span className="font-medium">{saved?.name ?? input.kind}</span>{' '}
                  <span className="text-muted">
                    {input.role.replaceAll('_', ' ')}
                    {input.framing && ` · ${input.framing}`}
                    {input.range &&
                      ` · ${input.range.start_seconds}–${input.range.start_seconds + input.range.duration_seconds} s`}
                    {input.include_audio && ' · Audio on'}
                  </span>
                  {saved?.note && <span className="block text-muted">{saved.note}</span>}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {request.note && (
        <section>
          <h3 className={heading}>Note</h3>
          <Clamped text={request.note} />
        </section>
      )}
      <Disclosure summary="Settings">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          {settings(job).map(([label, value]) => (
            <React.Fragment key={label}>
              <dt
                className="text-muted"
                title={
                  label === 'Seed'
                    ? 'The seed used to reproduce this request.'
                    : `${label} saved with this request.`
                }
              >
                {label}
              </dt>
              <dd className="tabular-nums">{value}</dd>
            </React.Fragment>
          ))}
        </dl>
      </Disclosure>
    </div>
  );
}
