import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ChatDetails, ChatMessage } from '../shared/contracts/chat.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import type { LoraEntry } from '../shared/contracts/loras.js';
import { api, keys } from './api.js';
import { plural, workflowNames } from './format.js';
import { RequestSummary } from './jobs.js';
import { thumbnail } from './media-files.js';
import { marks } from './organize.js';
import { Dialog } from './overlays.js';

// A request as Chat shows it outside its card: the input and LoRA summary of a card header,
// and the read-only details of a sent, drafted or earlier request.

type Manifest = Array<{ id: string; name: string }>;
/** A request that has not run, in the shape the job summary reads. */
function requestJob(
  request: GenerationRequest,
  seed: string,
  names: Manifest,
  notes: Record<string, string> = {},
): JobRecord {
  const input_snapshot = (request.references ?? []).map((ref) => ({
    id: ref.asset_id,
    name: names.find((item) => item.id === ref.asset_id)?.name ?? 'Request input',
    kind: ref.kind,
    note: notes[ref.asset_id] ?? '',
    metadata: {},
  }));
  return {
    id: '',
    state: 'queued',
    submission_id: '',
    submission_index: 0,
    outputs: [],
    error: null,
    created_at: '',
    updated_at: '',
    request,
    seed,
    input_snapshot,
  };
}

/** A request's prompt, inputs and settings, read-only. */
export function RequestView(props: {
  request: GenerationRequest;
  seed?: string;
  names: Manifest;
  notes?: Record<string, string>;
}) {
  const { request, names, notes } = props;
  const seed = props.seed ?? request.seed;
  return <RequestSummary job={requestJob(request, seed, names, notes)} />;
}

export function RequestDialog(
  props: React.ComponentProps<typeof RequestView> & { caption: string; onClose: () => void },
) {
  return (
    <Dialog
      title={workflowNames[props.request.workflow]}
      description={props.caption}
      onClose={props.onClose}
    >
      <RequestView {...props} />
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
      {first.kind === 'image' ? (
        <img
          src={thumbnail(first.asset_id)}
          alt=""
          loading="lazy"
          className="size-full object-cover"
        />
      ) : (
        marks[first.kind === 'video' ? 'play' : 'audio']
      )}
    </button>
  );
}

/** The request's LoRAs by name and strength. */
export function LoraChips({ request }: { request: GenerationRequest }) {
  const picked = request.loras ?? [];
  const catalog = useQuery({
    queryKey: [...keys.loras, request.mode],
    queryFn: ({ signal }) =>
      api<{ items: LoraEntry[] }>(`/loras?mode=${request.mode}`, ['items'], { signal }),
    select: (data) => data.items,
    enabled: picked.length > 0,
  });
  if (!picked.length) return null;
  return (
    <ul aria-label="LoRAs" className="flex flex-wrap gap-1.5 px-4 pb-3">
      {picked.map((pick) => {
        const lora = catalog.data?.find((item) => item.id === pick.id);
        const name = [lora?.name ?? 'LoRA', lora?.version].filter(Boolean).join(' ');
        return (
          <li key={pick.id} className="rounded-full bg-sunken px-2 py-0.5 text-xs text-muted">
            {name} · {pick.scale}
          </li>
        );
      })}
    </ul>
  );
}

type Open = (ids: string[], initial: string) => void;
/** The request a message was sent with. */
export function SentRequest(props: {
  chat: ChatDetails;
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
          names={props.chat.asset_manifest}
          notes={notes}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
