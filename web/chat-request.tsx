import React, { useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { requestMentionPattern, type ChatDetails } from '../shared/contracts/chat.js';
import type { Mode } from '../shared/contracts/common.js';
import type { AssetDetails } from '../shared/contracts/library.js';
import { dimensionLabel, resolveDimensions, type Dimensions } from '../shared/resolution.js';
import { inputLabels } from '../shared/reference-labels.js';
import type { GenerationRequest, InputReference } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { ApiError, readAsset, readJob } from './api.js';
import { plural, workflowNames } from './format.js';
import { MediaPreview } from './preview.js';
import { RequestSettings } from './jobs.js';
import { useLoraNames } from './loras.js';
import { MediaThumb, content, thumbnail } from './media-files.js';
import { Dialog } from './overlays.js';
import { navigate, useSearch } from './router.js';
import { cx, Disclosure, ErrorText, IconButton, icons } from './ui.js';

type Open = (ids: string[], initial: string) => void;

type RequestMedia = { request?: GenerationRequest; output?: string; onOpen: Open };

function RequestThumbnail({ request, output, onOpen }: RequestMedia) {
  const refs = request?.references ?? [];
  const asset = refs[0]?.asset_id ?? output;
  if (!asset) return null;
  const kind = refs[0]?.kind ?? (request && isVideoWorkflow(request.workflow) ? 'video' : 'image');
  const ids = refs.length ? [...new Set(refs.map((ref) => ref.asset_id))] : [asset];
  return (
    <button
      type="button"
      aria-label={refs.length ? 'Preview first input' : 'Preview output'}
      onClick={() => onOpen(ids, asset)}
      className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-md bg-sunken text-subtle"
    >
      <MediaThumb kind={kind} image={thumbnail(asset)} />
    </button>
  );
}

function LoraNames({ request }: { request: GenerationRequest }) {
  const names = useLoraNames(request).map(({ name }) => name);
  return names.length ? (
    <p className="flex items-center gap-1 text-xs text-muted" title={names.join(', ')}>
      {icons.layers}
      <span className="truncate">{names[0]}</span>
      {names.length > 1 && <span className="shrink-0">+{names.length - 1}</span>}
    </p>
  ) : null;
}

export type Branch = { jobs: JobRecord[]; fresh: boolean };

/** Loads `?fromJob=&seed=&outputs=`, checking the outputs share one request in this mode. */
async function loadBranch(from: string, outputs: string[], mode: Mode) {
  const jobs = await Promise.all(
    outputs.map((id) =>
      readJob(id).catch(() => {
        throw new Error('An original output is no longer available.');
      }),
    ),
  );
  const [first] = jobs;
  if (
    !first ||
    !outputs.includes(from) ||
    jobs.some((j) => j.submission_id !== first.submission_id)
  )
    throw new Error('Choose outputs from one request.');
  if (first.request.mode !== mode)
    throw new Error('Switch to the original request’s mode to use this draft.');
  return jobs;
}

/** The branch draft named by the address, until it is sent or removed. */
export function useBranchDraft(mode: Mode, chatId?: string) {
  const query = new URLSearchParams(useSearch());
  const from = query.get('fromJob') ?? '';
  const outputs = (query.get('outputs') || from).split(',');
  const fresh = query.get('seed') === 'new';
  const jobs = useQuery({
    queryKey: ['branch-draft', mode, from, outputs],
    queryFn: () => loadBranch(from, outputs, mode),
    enabled: !!from,
    staleTime: Infinity,
  });
  const clear = () =>
    navigate(chatId ? `/chat?chat=${encodeURIComponent(chatId)}` : '/chat', { replace: true });
  return {
    pending: !!from,
    branch: from && jobs.data ? { jobs: jobs.data, fresh } : undefined,
    error: from ? jobs.error?.message : undefined,
    clear,
  };
}

export function requestAttachments(chat: ChatDetails | undefined, text: string, before?: string) {
  const tokens = new Map<string, string>();
  const body = text.replace(
    new RegExp(requestMentionPattern.source + ' ?', 'g'),
    (token, _name: string, id: string) => {
      tokens.set(id, token.trimEnd());
      return '';
    },
  );
  if (!tokens.size) return { requests: [], body };
  const index = before ? chat?.messages.findIndex((message) => message.id === before) : undefined;
  const earlier =
    index === undefined
      ? undefined
      : new Set(chat?.messages.slice(0, index).map((message) => message.id));
  const cards = chat?.groups.flatMap((group) => group.cards);
  const requests = Array.from(tokens, ([id, token]) => {
    const revisions = cards?.find((card) => card.id === id)?.revisions;
    const revision =
      revisions
        ?.filter((item) => !earlier || !item.after_message_id || earlier.has(item.after_message_id))
        .at(-1) ?? revisions?.[0];
    const output = chat?.jobs.find(
      (job) => revision?.job_ids.includes(job.id) && job.outputs.length,
    )?.outputs[0];
    return { token, id, revision: revision?.number, request: revision?.request, output };
  });
  return { requests, body };
}

export function RequestHeader(
  props: RequestMedia & {
    onReview: () => void;
    cardLabel?: string;
    onRemove?: () => void;
    caption?: string;
    children?: React.ReactNode;
  },
) {
  const { request, cardLabel, onRemove, caption } = props;
  const count = request?.references?.length;
  const kind = caption ? 'draft' : onRemove ? 'feedback' : 'attached';
  return (
    <header
      className={cx(
        'flex items-center gap-2 px-3 py-3 text-sm',
        !cardLabel && 'border-b',
        onRemove ? 'border-line' : 'border-line-strong',
      )}
    >
      <RequestThumbnail {...props} />
      <div className="min-w-0 flex-1">
        <button
          type="button"
          aria-label={cardLabel ?? `View ${kind} request`}
          className="flex flex-col justify-center text-left hover:underline"
          onClick={props.onReview}
        >
          <strong>{request ? workflowNames[request.workflow] : 'Request unavailable'}</strong>
          {request && (
            <span className="text-xs text-muted">
              {count ? `${plural(count, 'input')} → ` : ''}
              {plural(request.count, 'output')}
            </span>
          )}
        </button>
        {request && <LoraNames request={request} />}
        {caption && <small className="text-xs text-muted">{caption}</small>}
      </div>
      {props.children}
      {onRemove && (
        <IconButton label={`Remove ${kind} request`} size="sm" onClick={onRemove}>
          {icons.close}
        </IconButton>
      )}
    </header>
  );
}

export function BranchAttachment({
  branch,
  error,
  clear,
  onOpen,
}: ReturnType<typeof useBranchDraft> & { onOpen: Open }) {
  const [details, setDetails] = useState(false);
  const first = branch?.jobs[0];
  if (error)
    return (
      <div className="flex items-center justify-between p-2">
        <ErrorText>{error}</ErrorText>
        <IconButton label="Remove draft request" onClick={clear}>
          {icons.close}
        </IconButton>
      </div>
    );
  if (!branch || !first) return null;
  const request = first.request;
  return (
    <>
      <RequestHeader
        request={request}
        output={branch.jobs.find((job) => job.outputs.length)?.outputs[0]}
        caption={`Draft · ${branch.fresh ? 'new seed' : 'same seed'}`}
        onReview={() => setDetails(true)}
        onOpen={onOpen}
        onRemove={clear}
      />
      {details && (
        <Dialog
          title={workflowNames[request.workflow]}
          description="Draft"
          onClose={() => setDetails(false)}
        >
          <RequestSummary
            request={{ ...request, count: branch.jobs.length }}
            seed={branch.fresh ? 'Random' : branch.jobs.map((job) => job.seed).join(', ')}
            inputs={first.input_snapshot}
          />
        </Dialog>
      )}
    </>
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
                  {input.range && ` · ${range(input)} s`}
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
                Selected clip: {range(shown)} seconds · Preview plays the full source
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
