import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Mode } from '../shared/contracts/common.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { api } from './api.js';
import { workflowNames } from './format.js';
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
    <ul aria-label="LoRAs" className="flex flex-wrap gap-1.5 px-4 pb-3">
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

/** The branch draft's row above the composer: open it, or remove it. It opens as it will be
 *  proposed: its request for as many outputs, and their seeds. */
export function AttachedRequest(props: {
  branch?: Branch;
  error?: string;
  onOpen: Open;
  onRemove: () => void;
}) {
  const { branch } = props;
  const [details, setDetails] = useState(false);
  const first = branch?.jobs[0];
  const request = first?.request;
  if (!request && !props.error) return null;
  const output = first?.outputs[0];
  const name = request ? workflowNames[request.workflow] : '';
  const label = `Draft · ${name} · ${branch?.fresh ? 'new seed' : 'same seed'} · not sent`;
  return (
    <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-sm">
      {request?.references?.length ? (
        <FirstInput request={request} onOpen={props.onOpen} />
      ) : output ? (
        <img alt="" src={thumbnail(output)} className="size-9 rounded-md object-cover" />
      ) : (
        <span className="text-accent-ink">{icons.generate}</span>
      )}
      {props.error ? (
        <ErrorText className="min-w-0 flex-1">{props.error}</ErrorText>
      ) : (
        <button
          type="button"
          aria-label="View draft request"
          onClick={() => setDetails(true)}
          className="min-w-0 flex-1 truncate text-left hover:underline"
        >
          {label}
        </button>
      )}
      {request && <LoraChips request={request} />}
      <IconButton label="Remove draft request" size="sm" onClick={props.onRemove}>
        {icons.close}
      </IconButton>
      {details && branch && first && (
        <Dialog title={name} description="Draft · not sent" onClose={() => setDetails(false)}>
          <RequestSummary
            request={{ ...first.request, count: branch.jobs.length }}
            seed={branch.fresh ? 'Random' : branch.jobs.map((job) => job.seed).join(', ')}
            inputs={first.input_snapshot}
          />
        </Dialog>
      )}
    </div>
  );
}
