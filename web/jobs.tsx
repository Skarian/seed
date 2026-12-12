import React, { useState } from 'react';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { progressLabel, progressParts } from '../shared/generation-progress.js';
import { jobActive, jobState, jobStateLabels } from '../shared/jobs.js';
import { VIDEO_DETAIL_LABELS, videoDetail, videoSteps } from '../shared/video-settings.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { useLoraNames } from './loras.js';
import { content, thumbnail } from './media-files.js';
import { Menu } from './overlays.js';
import { navigate, useRoute } from './router.js';
import { useStore } from './store.js';
import { Button, Spinner, cx, icons, useNow } from './ui.js';

// A job's tile and progress, branching from it, and the summary of what a request asked for.

const useProgressClock = (job: JobRecord) =>
  useNow(1000, !!job.progress && job.progress.phase !== 'generating');
/** "Generating · 42%" or "Loading models · 18 s". */
export function ProgressText({ job }: { job: JobRecord }) {
  const now = useProgressClock(job);
  return job.progress ? <>{progressLabel(job.progress, job.request.workflow, now)}</> : null;
}
/** Branches into Generate, which reads `fromJob`, `seed` and `outputs` from the address, or
 *  into a Chat draft in the request's chat (or a new one) that is proposed when sent. */
export function branchJobs(jobs: JobRecord[], fresh: boolean, destination: 'chat' | 'generate') {
  const [first] = jobs;
  if (!first) return;
  useStore.setState({ activityOpen: false });
  const query = new URLSearchParams({
    fromJob: first.id,
    seed: fresh ? 'new' : 'same',
    outputs: jobs.map((job) => job.id).join(','),
  });
  const chat = first.source?.chat_id;
  if (destination === 'generate') navigate(`/?${query}`);
  else navigate(`/chat?${chat ? `chat=${encodeURIComponent(chat)}&` : ''}${query}`);
}

export function BranchMenu({
  jobs,
  disabled,
  dark,
  variant = 'ghost',
  close,
}: {
  jobs: JobRecord[];
  disabled?: boolean;
  dark?: boolean;
  variant?: React.ComponentProps<typeof Button>['variant'];
  close?: (then: () => void) => void;
}) {
  const route = useRoute();
  const activity = useStore((state) => state.activityOpen);
  const chat = route.page === 'chat' && !activity;
  const destinations: ('chat' | 'generate')[] = chat ? ['chat'] : ['chat', 'generate'];
  return (
    <Menu
      dark={dark}
      align="end"
      trigger={
        <Button size="sm" variant={variant} disabled={disabled}>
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

/** " · View chat ↗" after a date, for a request made in Chat. */
export function ChatLink({ chat }: { chat?: string }) {
  if (!chat) return null;
  return (
    <>
      {' · '}
      <a
        href={`/chat?chat=${encodeURIComponent(chat)}`}
        className="font-medium text-accent-ink hover:underline"
      >
        View chat ↗
      </a>
    </>
  );
}

const dots: Record<string, string> = {
  completed: 'bg-success',
  failed: 'bg-danger-fill',
  unknown: 'bg-warn',
  blocked: 'bg-warn',
  cancelled: 'bg-line-strong',
};
function TileBody({ job, state, card }: { job: JobRecord; state: string; card?: string }) {
  const asset = job.outputs[0];
  const [missing, setMissing] = useState('');
  const failed = () => setMissing(asset ?? '');
  if (state === 'completed' && asset && missing !== asset)
    return isVideoWorkflow(job.request.workflow) ? (
      <>
        <video
          src={`${content(asset)}#t=0.1`}
          muted
          playsInline
          preload="metadata"
          onError={failed}
          className="size-full object-cover"
        />
        <span className="absolute grid size-7 place-items-center rounded-full bg-black/55 text-xs text-white">
          ▶
        </span>
      </>
    ) : (
      <img
        src={thumbnail(asset)}
        alt="Generated output"
        loading="lazy"
        decoding="async"
        onError={failed}
        className="size-full object-cover"
      />
    );
  if (card && jobActive(job)) {
    const percent = job.progress?.percent;
    return (
      <span className="request-shimmer text-[clamp(0.875rem,15cqi,1.5rem)] font-semibold tabular-nums">
        {percent !== undefined && (
          <>
            {percent}%
            <span
              className="absolute bottom-0 left-0 h-0.5 bg-accent"
              style={{ width: percent + '%' }}
            />
          </>
        )}
      </span>
    );
  }
  if (card)
    return (
      <span
        className={cx(
          'grid justify-items-center gap-1 px-1 text-center text-xs',
          state === 'failed' ? 'text-danger' : 'text-muted',
        )}
      >
        {icons.info}
        {state === 'completed' || state === 'missing'
          ? 'Missing'
          : state !== card && jobStateLabels[state]}
      </span>
    );
  return <TilePlaceholder job={job} state={state} />;
}
function TilePlaceholder({ job, state }: { job: JobRecord; state: string }) {
  const label = state === 'completed' ? 'No longer available' : jobStateLabels[state];
  const now = useProgressClock(job);
  const stage =
    jobActive(job) && job.progress
      ? progressParts(job.progress, job.request.workflow, now)
      : undefined;
  return (
    <span className="grid justify-items-center gap-1 px-1 text-center text-xs text-muted">
      {jobActive(job) && state !== 'queued' ? (
        <Spinner />
      ) : (
        <span aria-hidden="true">{state === 'queued' ? '◷' : 'ⓘ'}</span>
      )}
      <span role={stage ? 'status' : undefined}>{stage?.name ?? label}</span>
      {stage?.detail && <span className="tabular-nums">{stage.detail}</span>}
    </span>
  );
}
export function requestJobState(job: JobRecord) {
  if (job.recovery_blocked) return 'blocked';
  return job.state === 'completed' && !job.outputs[0] ? 'missing' : jobState(job);
}
/** One output: its media when saved, otherwise its state and progress. */
export function OutputTile(props: {
  job: JobRecord;
  onSelect: () => void;
  requestCard?: string;
  selected?: boolean;
  label?: string;
  className?: string;
}) {
  const state = props.requestCard ? requestJobState(props.job) : jobState(props.job);
  const d = props.job.output_dimensions;
  const ratio = d ? d.width + '/' + d.height : props.job.request.output.aspect.replace(':', '/');
  const label = state === 'missing' ? 'Missing' : (jobStateLabels[state] ?? state);
  const name =
    props.selected !== undefined
      ? `Select output: ${label}`
      : state === 'completed'
        ? 'Open details'
        : label;
  return (
    <button
      type="button"
      style={props.requestCard ? { aspectRatio: ratio === 'source' ? 1 : ratio } : undefined}
      aria-pressed={props.selected}
      aria-label={props.label ?? name}
      onClick={props.onSelect}
      className={cx(
        'relative grid shrink-0 place-items-center overflow-hidden rounded-md border bg-sunken transition-colors hover:border-subtle',
        props.requestCard ? '@container w-full rounded-lg' : (props.className ?? 'size-20'),
        props.selected ? 'border-accent ring-2 ring-accent/20' : 'border-line',
      )}
    >
      <TileBody job={props.job} state={state} card={props.requestCard} />
      {!props.requestCard && (
        <span
          title={label}
          className={cx(
            'absolute right-1.5 top-1.5 size-2 rounded-full ring-2 ring-surface',
            dots[state] ?? 'bg-accent',
          )}
        />
      )}
    </button>
  );
}

type Settings = { request: GenerationRequest; seed?: string };
function settings(summary: Settings, loras: string[], size: string) {
  const { request } = summary;
  const video = isVideoWorkflow(request.workflow);
  const { output, target, audio } = request;
  const rows: Array<[string, string | number | undefined]> = [
    ['Run on', target === 'local' ? 'This PC' : target === 'cloud' ? 'Cloud' : 'Auto'],
    ['Quantity', request.count],
    [
      'Orientation',
      { source: 'Source image', '9:16': 'Portrait', '16:9': 'Landscape' }[output.aspect],
    ],
    ['Length', output.duration_seconds ? `${output.duration_seconds} seconds` : undefined],
    ['Steps', video ? videoSteps(request) : undefined],
    ['Detail', video ? VIDEO_DETAIL_LABELS[videoDetail(request)] : undefined],
    ['LoRAs', loras.join(', ') || undefined],
    ['Seed', summary.seed ?? request.resolved_seeds?.join(', ') ?? request.seed],
    ['Resolution', size],
    ['Soundtrack', audio?.output === 'silent' ? 'Silent' : audio ? 'Generated' : undefined],
  ];
  return rows.filter((row): row is [string, string | number] => row[1] !== undefined);
}

export function RequestSettings(props: Settings & { size: string }) {
  const { request, size } = props;
  const loras = useLoraNames(request).map(({ name, scale }) => `${name} · ${scale}`);
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {settings(props, loras, size).map(([label, value]) => (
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
  );
}
