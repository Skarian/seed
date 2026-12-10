import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ChatCard, ChatMessage, ChatRevision } from '../shared/contracts/chat.js';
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
// a sent request, and the request attached to the message being written: feedback on a
// prepared request, or a branch from finished outputs that is proposed when it is sent.

type Open = (ids: string[], initial: string) => void;

function RequestDialog(
  props: React.ComponentProps<typeof RequestSummary> & { caption: string; onClose: () => void },
) {
  return (
    <Dialog
      title={workflowNames[props.request.workflow]}
      description={props.caption}
      onClose={props.onClose}
    >
      <RequestSummary {...props} />
    </Dialog>
  );
}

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
    <ul aria-label="LoRAs" className="flex flex-wrap gap-1.5 px-4 pb-3">
      {picked.map((pick, index) => (
        <li key={pick.id} className="rounded-full bg-sunken px-2 py-0.5 text-xs text-muted">
          {names[index]}
        </li>
      ))}
    </ul>
  );
}

/** The request a message was sent with. */
export function SentRequest(props: {
  names: Array<{ id: string; name: string }>;
  attachment: NonNullable<ChatMessage['request_attachment']>;
  onOpen: Open;
}) {
  const { request, revision, notes } = props.attachment;
  const [open, setOpen] = useState(false);
  const count = request.references?.length ?? 0;
  return (
    <div
      aria-label="Attached request"
      className="flex items-center gap-2.5 rounded-md border border-line bg-surface px-2.5 py-2 text-sm"
    >
      <FirstInput request={request} onOpen={props.onOpen} />
      <button
        type="button"
        aria-label="View attached request"
        onClick={() => setOpen(true)}
        className="text-left font-medium hover:underline"
      >
        {workflowNames[request.workflow]}
      </button>
      {count > 0 && <span className="text-subtle">{plural(count, 'input')}</span>}
      {open && (
        <RequestDialog
          caption={`Request sent with this message · revision ${revision}`}
          request={request}
          inputs={props.names}
          notes={notes}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

export type Feedback = { card: ChatCard; revision: ChatRevision };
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

/** The attached request's row above the composer: open it, or remove it. A branch draft opens
 *  as it will be proposed: its request for as many outputs, and their seeds. */
export function AttachedRequest(props: {
  feedback?: Feedback;
  branch?: Branch;
  error?: string;
  onReview: (card: string) => void;
  onRemove: () => void;
}) {
  const { feedback, branch } = props;
  const [details, setDetails] = useState(false);
  const first = branch?.jobs[0];
  const request = feedback?.revision.request ?? first?.request;
  if (!request && !props.error) return null;
  const name = request ? workflowNames[request.workflow] : '';
  const label = feedback
    ? `Feedback on ${name} · revision ${feedback.revision.number}`
    : `Draft · ${name} · ${branch?.fresh ? 'new seed' : 'same seed'} · not sent`;
  return (
    <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-sm">
      <span className="text-accent-ink">{icons.generate}</span>
      {props.error ? (
        <ErrorText className="min-w-0 flex-1">{props.error}</ErrorText>
      ) : (
        <button
          type="button"
          aria-label={feedback ? 'View feedback request' : 'View draft request'}
          onClick={() => (feedback ? props.onReview(feedback.card.id) : setDetails(true))}
          className="min-w-0 flex-1 truncate text-left hover:underline"
        >
          {label}
        </button>
      )}
      <IconButton
        label={feedback ? 'Remove feedback request' : 'Remove draft request'}
        size="sm"
        onClick={props.onRemove}
      >
        {icons.close}
      </IconButton>
      {details && branch && first && (
        <RequestDialog
          caption="Draft · not sent"
          request={{ ...first.request, count: branch.jobs.length }}
          seed={branch.fresh ? 'Random' : branch.jobs.map((job) => job.seed).join(', ')}
          inputs={first.input_snapshot}
          onClose={() => setDetails(false)}
        />
      )}
    </div>
  );
}
