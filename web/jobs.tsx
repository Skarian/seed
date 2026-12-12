import React, { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { GenerationRequest, InputReference } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import type { AssetDetails } from '../shared/contracts/library.js';
import { progressLabel, progressParts } from '../shared/generation-progress.js';
import { outputRatio, jobActive, jobState, jobStateLabels } from '../shared/jobs.js';
import { inputLabels } from '../shared/reference-labels.js';
import { dimensionLabel, resolveDimensions, type Dimensions } from '../shared/resolution.js';
import { VIDEO_DETAIL_LABELS, videoDetail, videoSteps } from '../shared/video-settings.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { ApiError, readAsset } from './api.js';
import { useLoraNames } from './loras.js';
import { MediaThumb, content, thumbnail } from './media-files.js';
import { SamplingBar } from './sampling-bar.js';
import { MediaPreview } from './preview.js';
import { Menu } from './overlays.js';
import { navigate, useRoute } from './router.js';
import { useStore } from './store.js';
import { Button, Disclosure, Spinner, cx, icons, useNow } from './ui.js';

// A job's tile and progress, branching from it, and the summary of what a request asked for.

const useProgressClock = (job: JobRecord) =>
  useNow(1000, !!job.progress && job.progress.phase !== 'generating');
/** "Generating · 42%" or "Loading models · 18s". */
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

export function BranchMenu(
  props: Pick<React.ComponentProps<typeof Menu>, 'align' | 'dark'> & {
    jobs: JobRecord[];
    disabled?: boolean;
    variant?: React.ComponentProps<typeof Button>['variant'];
    close?: (then: () => void) => void;
  },
) {
  const { jobs, close = (branch: () => void) => branch() } = props;
  const activity = useStore((state) => state.activityOpen);
  const chat = useRoute().page === 'chat' && !activity;
  const destinations: ('chat' | 'generate')[] = chat ? ['chat'] : ['chat', 'generate'];
  return (
    <Menu
      align={props.align}
      dark={props.dark}
      trigger={
        <Button size="sm" variant={props.variant ?? 'ghost'} disabled={props.disabled}>
          {icons.edit} Edit request
        </Button>
      }
      items={destinations.flatMap((to) =>
        [false, true].map((fresh) => ({
          label:
            (fresh ? 'New seed' : 'Same seed') +
            (chat ? '' : to === 'chat' ? ' in Chat' : ' in Generate'),
          onSelect: () => close(() => branchJobs(jobs, fresh, to)),
        })),
      )}
    />
  );
}

const dots: Record<string, string> = {
  completed: 'bg-success',
  failed: 'bg-danger-fill',
  unknown: 'bg-warn',
  blocked: 'bg-warn',
  cancelled: 'bg-line-strong',
};
function TileBody({ job, state, card }: { job: JobRecord; state: string; card?: boolean }) {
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
    const progress = job.progress;
    return (
      <span className="request-shimmer">
        <TilePlaceholder job={job} state={state} />
        {progress?.phase === 'generating' && (
          <SamplingBar key={progress.since} percent={progress.percent ?? 0} />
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
        {state === 'completed' || state === 'missing' ? 'Missing' : jobStateLabels[state]}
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
    <span className="grid justify-items-center gap-1 px-1 text-center text-xs text-muted [@container(height<74px)]:grid-flow-col [@container(height<74px)]:items-center @max-[82px]:text-[11px]/3 @max-[82px]:tracking-tight">
      {state === 'queued' ? icons.clock : jobActive(job) ? <Spinner /> : icons.info}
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
  rowHeight?: number;
  selected?: boolean;
  label?: string;
  className?: string;
}) {
  // Grow widths in proportion to aspect ratio, including when the only tile is a portrait.
  const { rowHeight } = props;
  const ratio = outputRatio(props.job);
  const state = rowHeight ? requestJobState(props.job) : jobState(props.job);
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
      style={
        rowHeight
          ? {
              aspectRatio: ratio,
              flex: `${ratio * 10} 1 ${ratio * rowHeight}px`,
              maxWidth: ratio * 288,
            }
          : undefined
      }
      aria-pressed={props.selected}
      aria-label={props.label ?? name}
      onClick={props.onSelect}
      className={cx(
        'relative grid shrink-0 place-items-center overflow-hidden rounded-md border bg-sunken transition-colors hover:border-subtle',
        rowHeight
          ? 'min-w-0 rounded-lg wrap-anywhere [container-type:size]'
          : (props.className ?? 'size-20'),
        props.selected ? 'border-accent ring-2 ring-accent/20' : 'border-line',
      )}
    >
      <TileBody job={props.job} state={state} card={!!rowHeight} />
      {!rowHeight && (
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

function Clamped({ text, label }: { text: string; label: string }) {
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
          {open ? 'Show less' : `Show full ${label}`}
        </button>
      )}
    </>
  );
}

/** A request's inputs as saved with it, or the files it names. */
type Inputs = ReadonlyArray<{ id: string; name: string; note?: string }>;
type Summary = {
  request: GenerationRequest;
  /** The seed shown; by default the request's resolved seeds, or its seed. */
  seed?: string;
  inputs?: Inputs;
  /** The notes at the time of the request, in place of the inputs' notes. */
  notes?: Record<string, string>;
  /** A job's recorded output size; `null` when it has none. Left out, it is worked out. */
  dimensions?: Dimensions | null;
};

function resolution({ request, dimensions }: Summary, assets: Array<AssetDetails | undefined>) {
  if (dimensions) return dimensionLabel(dimensions);
  if (dimensions === null) return 'Not recorded';
  const index = request.references?.findIndex((ref) => ref.role === 'source') ?? -1;
  const { width, height } = assets[index] ?? {};
  try {
    const source = width && height ? { width, height } : undefined;
    const { workflow, output } = request;
    return dimensionLabel(resolveDimensions(workflow, output.size, output.aspect, source));
  } catch {
    return 'Source dimensions unavailable';
  }
}
function settings(summary: Summary, loras: string[], size: string) {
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
    ['Length', output.duration_seconds ? `${output.duration_seconds}s` : undefined],
    ['Steps', video ? videoSteps(request) : undefined],
    ['Detail', video ? VIDEO_DETAIL_LABELS[videoDetail(request)] : undefined],
    ['LoRAs', loras.join(', ') || undefined],
    ['Seed', summary.seed ?? request.resolved_seeds?.join(', ') ?? request.seed],
    ['Resolution', size],
    ['Soundtrack', audio?.output === 'silent' ? 'Silent' : audio ? 'Generated' : undefined],
  ];
  return rows.filter((row): row is [string, string | number] => row[1] !== undefined);
}

const range = (input: InputReference) =>
  input.range &&
  `${input.range.start_seconds}–${Number((input.range.start_seconds + input.range.duration_seconds).toFixed(2))}`;
const roleLabel = (role: InputReference['role']) =>
  role === 'first_frame' ? 'First frame' : role === 'last_frame' ? 'Last frame' : 'Input';
/** Each input's thumbnail, name, role and note, opening the preview. */
function SummaryInputs(props: Summary & { assets: ReturnType<typeof useAssets> }) {
  const references = props.request.references ?? [];
  const { assets } = props;
  const [open, setOpen] = useState<number>();
  const labels = inputLabels(references);
  const gone = (index: number) => {
    const error = assets[index]?.error;
    return error instanceof ApiError && error.status === 404;
  };
  const shown = open === undefined ? undefined : references[open];
  const details = open === undefined ? undefined : assets[open]?.data;
  return (
    <>
      <ul className="grid gap-2 text-sm">
        {references.map((input, index) => {
          const saved = props.inputs?.find((item) => item.id === input.asset_id);
          const note = props.notes ? props.notes[input.asset_id] : saved?.note;
          const missing = gone(index);
          const name = missing
            ? 'No longer available'
            : (saved?.name ?? assets[index]?.data?.name ?? input.kind);
          return (
            <li key={input.id} className="flex items-start gap-3">
              <button
                type="button"
                aria-label={`Open ${name}`}
                disabled={missing}
                onClick={() => setOpen(index)}
                className="relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-md bg-sunken text-subtle disabled:cursor-default"
              >
                {missing ? (
                  '–'
                ) : (
                  <MediaThumb
                    kind={input.kind}
                    image={thumbnail(input.asset_id)}
                    video={content(input.asset_id)}
                  />
                )}
              </button>
              <span className="min-w-0">
                <span className="block truncate font-medium">{name}</span>
                <span className="text-muted">
                  {input.role.replaceAll('_', ' ')}
                  {input.framing && ` · ${input.framing}`}
                  {input.range && ` · ${range(input)}s`}
                  {input.include_audio && ' · Audio on'}
                </span>
                {note && <span className="block text-muted">{note}</span>}
              </span>
            </li>
          );
        })}
      </ul>
      {shown && open !== undefined && (
        <MediaPreview
          label="Input preview"
          badge={labels.get(shown.id)?.slice(1, -1) ?? roleLabel(shown.role)}
          media={details && { ...details, id: shown.asset_id, url: content(shown.asset_id) }}
          error={gone(open) ? 'This input is no longer available.' : undefined}
          nav={{ noun: 'input', index: open, total: references.length, go: setOpen }}
          controls={
            shown.range && (
              <p className="text-sm text-muted">
                Selected clip: {range(shown)}s · Preview plays the full source
              </p>
            )
          }
          onClose={() => setOpen(undefined)}
        />
      )}
    </>
  );
}

const useAssets = (references: InputReference[] = []) =>
  useQueries({
    queries: references.map((input) => ({
      queryKey: ['asset', input.asset_id],
      queryFn: ({ signal }: { signal: AbortSignal }) => readAsset(input.asset_id, signal),
    })),
  });

/** What was asked for: prompt, inputs, note and settings. A sent or drafted request works out
 *  its output size; a job shows the size it recorded. */
export function RequestSummary(props: Summary) {
  const { request } = props;
  const assets = useAssets(request.references);
  const size = resolution(
    props,
    assets.map((asset) => asset.data),
  );
  const section = (title: string, body: React.ReactNode) => (
    <section>
      <h3 className="mb-1 text-xs font-medium text-subtle">{title}</h3>
      {body}
    </section>
  );
  return (
    <div className="grid content-start gap-4">
      {section('Prompt', <Clamped text={request.prompt} label="prompt" />)}
      {!!request.references?.length &&
        section('Inputs', <SummaryInputs {...props} assets={assets} />)}
      {request.note && section('Note', <Clamped text={request.note} label="note" />)}
      <Disclosure summary="Settings">
        <RequestSettings {...props} size={size} />
      </Disclosure>
    </div>
  );
}

export function RequestSettings(props: Summary & { size: string }) {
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
