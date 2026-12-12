import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { requestMentionPattern, type ChatDetails } from '../shared/contracts/chat.js';
import type { Mode } from '../shared/contracts/common.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { api } from './api.js';
import { plural, workflowNames } from './format.js';
import { RequestSummary } from './jobs.js';
import { useLoraNames } from './loras.js';
import { MediaThumb, thumbnail } from './media-files.js';
import { Dialog } from './overlays.js';
import { navigate, useSearch } from './router.js';
import { ErrorText, IconButton, icons } from './ui.js';

// A request as Chat shows it outside its card: the input and LoRA summary of a card header,
// and a branch from finished outputs, attached to the message being written and proposed
// when it is sent.

type Open = (ids: string[], initial: string) => void;

/** The first input of a request, opening the request's inputs. */
export function FirstInput(props: { request: GenerationRequest; onOpen: Open }) {
  const refs = props.request.references ?? [];
  const [first] = refs;
  if (!first) return null;
  const ids = [...new Set(refs.map((ref) => ref.asset_id))];
  return (
    <button
      type="button"
      aria-label="Preview first input"
      onClick={() => props.onOpen(ids, first.asset_id)}
      className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-md bg-sunken text-subtle"
    >
      <MediaThumb kind={first.kind} image={thumbnail(first.asset_id)} />
    </button>
  );
}

/** The request's LoRAs by name and strength. */
export function LoraChips({ request }: { request: GenerationRequest }) {
  const picked = request.loras ?? [];
  const names = useLoraNames(request.mode, picked);
  if (!picked.length) return null;
  return (
    <ul aria-label="LoRAs" className="flex flex-wrap gap-1.5">
      {picked.map((pick, index) => (
        <li key={pick.id} className="rounded-full bg-sunken px-2 py-0.5 text-xs text-muted">
          {names[index]}
        </li>
      ))}
    </ul>
  );
}

export type Branch = { jobs: JobRecord[]; fresh: boolean };

/** Loads `?fromJob=&seed=&outputs=`, checking the outputs share one request in this mode. */
async function loadBranch(from: string, outputs: string[], mode: Mode) {
  const jobs = await Promise.all(
    outputs.map((id) =>
      api<JobRecord>(`/jobs/${encodeURIComponent(id)}`, ['request', 'submission_id']).catch(() => {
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
  const index = before ? chat?.messages.findIndex((message) => message.id === before) : undefined;
  const earlier =
    index === undefined || !tokens.size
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

type Attachment = { request?: GenerationRequest; output?: string; branch?: Branch };
export function AttachedRequest(
  props: Attachment & { onOpen: Open; onReview: () => void; onRemove?: () => void },
) {
  const { branch, onRemove } = props;
  const first = branch?.jobs[0];
  const { request = first?.request, output = first?.outputs[0] } = props;
  const kind = branch ? 'draft' : onRemove ? 'feedback' : 'attached';
  const count = request?.references?.length;
  return (
    <div
      className={
        onRemove
          ? 'm-2 flex w-fit max-w-[calc(100%-1rem)] items-center gap-2 rounded-md border border-line bg-canvas p-2 text-sm'
          : 'flex w-fit max-w-full items-start gap-2 rounded-md border border-line bg-surface p-2 text-sm'
      }
    >
      {request && count ? (
        <FirstInput request={request} onOpen={props.onOpen} />
      ) : (
        output && <img alt="" src={thumbnail(output)} className="size-9 rounded-md object-cover" />
      )}
      <div className="min-w-0 flex-1">
        <button
          type="button"
          aria-label={`View ${kind} request`}
          className="min-h-0 text-left font-semibold hover:underline"
          onClick={props.onReview}
        >
          {request ? workflowNames[request.workflow] : 'Request unavailable'}
        </button>
        {count ? <div className="text-xs text-muted">{plural(count, 'input')}</div> : null}
        {request && <LoraChips request={request} />}
        {branch && <small>Draft · {branch.fresh ? 'new seed' : 'same seed'} · not sent</small>}
      </div>
      {onRemove && (
        <IconButton label={`Remove ${kind} request`} size="sm" onClick={onRemove}>
          {icons.close}
        </IconButton>
      )}
    </div>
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
      <AttachedRequest
        branch={branch}
        onReview={() => setDetails(true)}
        onOpen={onOpen}
        onRemove={clear}
      />
      {details && (
        <Dialog
          title={workflowNames[request.workflow]}
          description="Draft · not sent"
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
