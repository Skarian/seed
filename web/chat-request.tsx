import { SeedError } from '../shared/client-failure.js';
import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  isOpen,
  reviewLimit,
  requestMentionPattern,
  type ChatDetails,
} from '../shared/contracts/chat.js';
import type { Mode } from '../shared/contracts/common.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { readJob } from './api.js';
import { plural, workflowNames } from './format.js';
import { RequestSummary } from './jobs.js';
import { useLoraNames } from './loras.js';
import { MediaThumb, thumbnail } from './media-files.js';
import { Dialog } from './overlays.js';
import { navigate, useSearch } from './router.js';
import { cx, ErrorText, IconButton, icons } from './ui.js';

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
        throw new SeedError('An original output is no longer available.');
      }),
    ),
  );
  const [first] = jobs;
  if (
    !first ||
    !outputs.includes(from) ||
    jobs.some((j) => j.submission_id !== first.submission_id)
  )
    throw new SeedError('Choose outputs from one request.');
  if (first.request.mode !== mode)
    throw new SeedError('Switch to the original request’s mode to use this draft.');
  return jobs;
}

/** The branch draft named by the address, until it is sent or removed. */
export function useBranchDraft(mode: Mode, chatId?: string, chat?: ChatDetails) {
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
  const error =
    jobs.error?.message ??
    (chat?.activity === 'thinking' || chat?.activity === 'preparing'
      ? 'Wait for the current turn or request preparation to finish before sending this draft.'
      : reviewLimit(chat?.groups.find(isOpen)));
  const clear = () =>
    navigate(chatId ? `/chat?chat=${encodeURIComponent(chatId)}` : '/chat', { replace: true });
  return {
    pending: !!from,
    branch: from && !error && jobs.data ? { jobs: jobs.data, fresh } : undefined,
    error: from ? error : undefined,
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
            request={request}
            seed={branch.fresh ? 'Random' : branch.jobs.map((job) => job.seed).join(', ')}
            inputs={first.input_snapshot}
          />
        </Dialog>
      )}
    </>
  );
}
