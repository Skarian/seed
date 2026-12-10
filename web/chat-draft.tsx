import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ChatCard, ChatRevision } from '../shared/contracts/chat.js';
import type { Mode } from '../shared/contracts/common.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { api } from './api.js';
import { workflowNames } from './format.js';
import { RequestDialog } from './chat-request.js';
import { navigate, useSearch } from './router.js';
import { IconButton, icons } from './ui.js';

// A request attached to the message being written: feedback on a prepared request, or a
// branch from finished outputs that is proposed, with the message, when it is sent.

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

/** The branch draft as it will be proposed: its request for as many outputs, and their seeds. */
function DraftDetails({ branch, onClose }: { branch: Branch; onClose: () => void }) {
  const [first] = branch.jobs;
  if (!first) return null;
  const inputs = first.input_snapshot ?? [];
  return (
    <RequestDialog
      caption="Draft · not sent"
      request={{ ...first.request, count: branch.jobs.length }}
      seed={branch.fresh ? 'Random' : branch.jobs.map((job) => job.seed).join(', ')}
      names={inputs}
      notes={Object.fromEntries(inputs.map((input) => [input.id, input.note]))}
      onClose={onClose}
    />
  );
}

/** The attached request's row above the composer: open it, or remove it. */
export function AttachedRequest(props: {
  feedback?: Feedback;
  branch?: Branch;
  error?: string;
  onReview: (card: string) => void;
  onRemove: () => void;
}) {
  const { feedback, branch } = props;
  const [details, setDetails] = useState(false);
  const request: GenerationRequest | undefined =
    feedback?.revision.request ?? branch?.jobs[0]?.request;
  if (!request && !props.error) return null;
  const name = request ? workflowNames[request.workflow] : '';
  const label = feedback
    ? `Feedback on ${name} · revision ${feedback.revision.number}`
    : `Draft · ${name} · ${branch?.fresh ? 'new seed' : 'same seed'} · not sent`;
  return (
    <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-sm">
      <span className="text-accent-ink">{icons.generate}</span>
      {props.error ? (
        <p role="alert" className="min-w-0 flex-1 text-danger">
          {props.error}
        </p>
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
      {details && branch && <DraftDetails branch={branch} onClose={() => setDetails(false)} />}
    </div>
  );
}
