import React, { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  ChatCard,
  ChatDetails,
  ChatGroup,
  ChatRevision,
} from '../../shared/contracts/chat.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import { patchGeneration } from '../../shared/generation.js';
import { useChatActions } from './chat-api.js';
import { isOpen, message, requestStatus } from './chat-cards.js';
import { workflowNames } from './format.js';
import { referenceItems } from './generation.js';
import { InputPreview, Thumb } from './input-dialogs.js';
import { toReference, useInputs, usePromptLabels, type Inputs } from './input-panel.js';
import type { InputItem } from './inputs.js';
import { Dialog } from './overlays.js';
import { RequestForm, requestIssues, usePreferences } from './request-form.js';
import { Button, ChevronIcon, Field, IconButton, Notice, TextArea, TextInput } from './ui.js';

// Review a prepared request: change it, step through its revisions, approve or restore one.

const references = (items: InputItem[]) =>
  JSON.stringify(items.map((item) => toReference(item, item.asset_id ?? item.id)));
/** The request as the server takes it: no workflow, and a mode only where one may be set. */
function forServer(
  request: GenerationRequest,
  refs: GenerationRequest['references'],
  chat: ChatDetails,
) {
  const sent: Partial<GenerationRequest> = { ...request, ...(refs && { references: refs }) };
  if (refs && request.workflow === 'image-to-image')
    sent.references = refs.map(({ id, asset_id, kind, role }) => ({ id, asset_id, kind, role }));
  delete sent.workflow;
  if (chat.mode === 'sfw') delete sent.mode;
  return sent;
}

/** A revision's inputs, read once, as editable input items. */
function useRevisionInputs(card: ChatCard | undefined, revision: ChatRevision | undefined) {
  const workflow = card?.workflow;
  const used = workflow === 'image-to-image' || workflow === 'reference-to-video';
  const inputs = useInputs(workflow === 'image-to-image' ? workflow : 'reference-to-video', {
    defer: true,
  });
  const loaded = useQuery({
    queryKey: ['review-inputs', card?.id, revision?.number],
    queryFn: () => referenceItems(revision?.request.references),
    enabled: used,
    staleTime: Infinity,
    gcTime: 0,
  });
  const reset = useEffectEvent((items: InputItem[]) => inputs.reset(items));
  useEffect(() => {
    if (loaded.data) reset(loaded.data);
  }, [loaded.data]);
  const changed = !!loaded.data && references(inputs.items) !== references(loaded.data);
  return { inputs, used, changed };
}

/** The revision shown and the user's unsaved changes to it. */
function useDraft(chat: ChatDetails, cardId: string, initial?: number) {
  const card = chat.groups.flatMap((group) => group.cards).find((item) => item.id === cardId);
  const [number, setNumber] = useState(initial ?? card?.revisions.length ?? 1);
  const revision = card?.revisions.find((item) => item.number === number) ?? card?.revisions.at(-1);
  const { inputs, used, changed } = useRevisionInputs(card, revision);
  const [draft, setDraft] = useState<{ number: number; request: GenerationRequest }>();
  const request = (draft?.number === number && draft.request) || revision?.request;
  const edit = (patch: Partial<GenerationRequest>) => {
    if (!request) return;
    const next = patchGeneration(request, patch);
    if (patch.seed !== undefined || patch.count !== undefined) delete next.resolved_seeds;
    setDraft({ number, request: next });
  };
  const missing = usePromptLabels(inputs, request?.prompt ?? '', (prompt) => edit({ prompt }));
  const show = (next: number) => {
    setNumber(next);
    setDraft(undefined);
  };
  const dirty = (used && changed) || JSON.stringify(request) !== JSON.stringify(revision?.request);
  const body = async () =>
    request && forServer(request, used ? await inputs.commit() : undefined, chat);
  return {
    card,
    revision,
    request,
    inputs: used ? inputs : undefined,
    edit,
    missing,
    dirty,
    body,
    show,
  };
}

/** The request's inputs: open one to change its role or range, or insert its label. */
function InputList({ inputs, onInsert }: { inputs: Inputs; onInsert: (label: string) => void }) {
  const [preview, setPreview] = useState<string>();
  return (
    <ul aria-label="Inputs" className="flex flex-wrap gap-3">
      {inputs.items.map((item) => (
        <li key={item.id} className="grid justify-items-center gap-1">
          <button
            type="button"
            aria-label={`Preview ${item.name}`}
            onClick={() => setPreview(item.id)}
          >
            <Thumb item={item} className="size-16" />
          </button>
          <button
            type="button"
            title="Insert in prompt"
            onClick={() => onInsert(inputs.labels.get(item.id) ?? '')}
            className="font-mono text-xs text-muted hover:text-accent-ink"
          >
            {inputs.labels.get(item.id) ?? item.role.replace('_', ' ')}
          </button>
        </li>
      ))}
      {preview && (
        <InputPreview inputs={inputs} id={preview} onClose={() => setPreview(undefined)} />
      )}
    </ul>
  );
}

function RevisionNav({
  number,
  total,
  onShow,
}: {
  number: number;
  total: number;
  onShow: (n: number) => void;
}) {
  return (
    <div className="mb-4 flex items-center gap-1 text-sm text-muted">
      <IconButton
        label="Previous revision"
        size="sm"
        disabled={number <= 1}
        onClick={() => onShow(number - 1)}
      >
        <ChevronIcon className="rotate-90" />
      </IconButton>
      <span className="tabular-nums">{`${number}/${total}`}</span>
      <IconButton
        label="Next revision"
        size="sm"
        disabled={number >= total}
        onClick={() => onShow(number + 1)}
      >
        <ChevronIcon className="-rotate-90" />
      </IconButton>
      {number < total && <span className="ml-2">Earlier revision · read-only</span>}
    </div>
  );
}

/** Which revision shows, where the request stands, and what approving it is called. */
function standing(chat: ChatDetails, group: ChatGroup, card: ChatCard, revision: ChatRevision) {
  const total = card.revisions.length;
  const status = requestStatus(chat, group, card, revision);
  const decidable = revision.decision === 'undecided' || !!status?.retry;
  const approve = decidable ? (status?.retry ?? 'Approve') : '';
  return { total, historical: revision.number !== total, status, approve };
}

type Props = {
  chat: ChatDetails;
  cardId: string;
  revision?: number;
  onClose: () => void;
  onFeedback: (card: ChatCard, revision: ChatRevision) => void;
};
export function ReviewDialog({ chat, cardId, onClose, onFeedback, ...props }: Props) {
  const actions = useChatActions();
  const candidates = usePreferences().data?.candidates === true;
  const draft = useDraft(chat, cardId, props.revision);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const { card, revision, request, inputs } = draft;
  const group = chat.groups.find((item) => item.cards.some((entry) => entry.id === cardId));
  if (!group || !card || !revision || !request) return null;
  const { total, historical, status, approve } = standing(chat, group, card, revision);
  const issues = requestIssues(request, {
    inputs: inputs?.items,
    candidates,
    missing: draft.missing,
  });
  const run = (task: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    task()
      .catch((failure: unknown) => setError(message(failure)))
      .finally(() => setBusy(false));
  };
  const send = async (restore: boolean) => {
    const body = (await draft.body()) ?? {};
    if (!restore || isOpen(group)) return actions.revise(chat.id, card.id, total, body);
    return actions.restore(chat.id, card.id, revision.number, body);
  };
  const footer = (
    <Footer
      editable={isOpen(group) && !historical}
      historical={historical}
      dirty={draft.dirty}
      busy={busy || ['thinking', 'preparing'].includes(chat.activity)}
      approve={approve}
      blocked={issues.length > 0}
      onRestore={() => run(() => send(true).then(onClose))}
      onSave={() => run(() => send(false).then(() => draft.show(total + 1)))}
      onFeedback={() => {
        onFeedback(card, revision);
        onClose();
      }}
      onApprove={() =>
        run(async () => {
          const done = await actions.decide(chat.id, card.id, revision.number, true);
          if (!done.groups.find((item) => item.id === group.id)?.submission_error) onClose();
        })
      }
    />
  );
  const insert = (label: string) => {
    const prompt = field.current;
    if (!prompt || !label) return;
    prompt.focus();
    prompt.setRangeText(`${label} `, prompt.selectionStart, prompt.selectionEnd, 'end');
    draft.edit({ prompt: prompt.value });
  };
  const notice = error || (!historical && (status?.error || issues[0]));
  return (
    <Dialog
      title={workflowNames[card.workflow]}
      closeLabel="Close review"
      size="lg"
      onClose={onClose}
      footer={footer}
    >
      {total > 1 && <RevisionNav number={revision.number} total={total} onShow={draft.show} />}
      <fieldset disabled={historical || busy} className="grid gap-5">
        <Field label="Prompt">
          <TextArea
            ref={field}
            rows={5}
            value={request.prompt}
            onChange={(event) => draft.edit({ prompt: event.target.value })}
          />
        </Field>
        {inputs && <InputList inputs={inputs} onInsert={insert} />}
        <RequestForm request={request} onChange={draft.edit} inputs={inputs?.items} />
        <Field label="Note">
          <TextInput
            maxLength={4000}
            placeholder="Optional note for the generated assets"
            value={request.note ?? ''}
            onChange={(event) => draft.edit({ note: event.target.value })}
          />
        </Field>
      </fieldset>
      {notice && (
        <div className="mt-4">
          <Notice tone={error ? 'danger' : 'warn'}>{notice}</Notice>
        </div>
      )}
    </Dialog>
  );
}

function Footer(props: {
  editable: boolean;
  historical: boolean;
  dirty: boolean;
  busy: boolean;
  /** The approve button's label, or empty when there is nothing to decide. */
  approve: string;
  blocked: boolean;
  onRestore: () => void;
  onSave: () => void;
  onFeedback: () => void;
  onApprove: () => void;
}) {
  if (!props.editable)
    return (
      <Button variant="primary" disabled={props.busy} onClick={props.onRestore}>
        {props.historical ? 'Restore revision' : 'Restore request'}
      </Button>
    );
  return (
    <>
      {props.dirty ? (
        <Button disabled={props.busy} onClick={props.onSave}>
          Save changes
        </Button>
      ) : (
        <Button title="Return to the composer with this request" onClick={props.onFeedback}>
          ↩ Provide feedback
        </Button>
      )}
      {props.approve && (
        <Button
          variant="primary"
          disabled={props.dirty || props.busy || props.blocked}
          onClick={props.onApprove}
        >
          {props.approve}
        </Button>
      )}
    </>
  );
}
