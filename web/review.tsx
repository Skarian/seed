import React, { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  isOpen,
  type ChatCard,
  type ChatDetails,
  type ChatGroup,
  type ChatRevision,
} from '../shared/contracts/chat.js';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import { patchGeneration } from '../shared/generation.js';
import { useChatActions } from './chat-api.js';
import { requestStatus, useRun } from './chat-cards.js';
import type { ComposerHandle } from './composer.js';
import { workflowNames } from './format.js';
import { RequestSummary } from './jobs.js';
import { referenceItems } from './generation.js';
import {
  InputsPanel,
  toReference,
  useInputs,
  usePromptLabels,
  type Inputs,
} from './input-panel.js';
import type { InputItem } from './inputs.js';
import { MediaThumb, content } from './media-files.js';
import { Dialog } from './overlays.js';
import { PromptComposer } from './prompt-composer.js';
import { RequestForm, requestIssues, usePreferences } from './request-form.js';
import {
  Button,
  ChevronIcon,
  Field,
  IconButton,
  Notice,
  TextArea,
  TextInput,
  icons,
} from './ui.js';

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

/** Which revision shows, where the request stands, and what approving it is called. */
function standing(chat: ChatDetails, group: ChatGroup, card: ChatCard, revision: ChatRevision) {
  const total = card.revisions.length;
  const status = requestStatus(chat, group, card, revision);
  const approve =
    status === 'refused' ? 'Retry' : revision.decision === 'undecided' ? 'Approve' : '';
  const historical = revision.number !== total;
  // A change to a started request makes a new request.
  const editable = isOpen(group) && !historical && !revision.job_ids.length;
  return { total, historical, status, approve, editable };
}

type Props = {
  chat: ChatDetails;
  cardId: string;
  revision?: number;
  onClose: () => void;
  onMention: (card: string) => void;
};
export function ReviewDialog({ chat, cardId, onClose, onMention, ...props }: Props) {
  const actions = useChatActions();
  const candidates = usePreferences().data?.candidates === true;
  const draft = useDraft(chat, cardId, props.revision);
  const mentionAfterClose = useRef(false);
  const { busy, error, run } = useRun();
  const { card, revision, request, inputs } = draft;
  const group = chat.groups.find((item) => item.cards.some((entry) => entry.id === cardId));
  if (!group || !card || !revision || !request) return null;
  const { total, historical, status, approve, editable } = standing(chat, group, card, revision);
  const working = ['thinking', 'preparing'].includes(chat.activity);
  const issues = requestIssues(request, {
    inputs: inputs?.items,
    candidates,
    missing: draft.missing,
  });
  const send = async (restore: boolean) => {
    const body = (await draft.body()) ?? {};
    if (!restore || isOpen(group)) return actions.revise(chat.id, card.id, total, body);
    return actions.restore(chat.id, card.id, revision.number, body);
  };
  const footer = (
    <Footer
      editable={editable}
      historical={historical}
      dirty={draft.dirty}
      busy={busy || working}
      approve={approve}
      blocked={issues.length > 0}
      missingInput={!!draft.missing}
      onRestore={() => run(() => send(true).then(onClose))}
      onSave={() => run(() => send(false).then(() => draft.show(total + 1)))}
      onMention={() => {
        mentionAfterClose.current = true;
        onClose();
      }}
      onApprove={() =>
        run(async () => {
          const done = await actions.decide(chat.id, card.id, revision.number, true);
          const started = done.groups.flatMap((item) => item.cards).find((c) => c.id === card.id);
          if (!started?.revisions.at(-1)?.start_error) onClose();
        })
      }
    />
  );
  const notice =
    error || (!historical && ((status === 'refused' && revision.start_error) || issues[0]));
  return (
    <Dialog
      title={workflowNames[card.workflow]}
      afterClose={() => {
        if (mentionAfterClose.current) onMention(card.id);
      }}
      closeLabel="Close review"
      size="lg"
      onClose={onClose}
      footer={footer}
    >
      {total > 1 && (
        <div className="mb-4 flex items-center gap-1 text-sm text-muted">
          <IconButton
            label="Previous revision"
            size="sm"
            disabled={revision.number <= 1}
            onClick={() => draft.show(revision.number - 1)}
          >
            <ChevronIcon className="rotate-90" />
          </IconButton>
          <span aria-live="polite" className="tabular-nums">
            {revision.number}/{total}
          </span>
          <IconButton
            label="Next revision"
            size="sm"
            disabled={!historical}
            onClick={() => draft.show(revision.number + 1)}
          >
            <ChevronIcon className="-rotate-90" />
          </IconButton>
          {historical && <span className="ml-2">Earlier revision · read-only</span>}
        </div>
      )}
      {historical ? (
        <RequestSummary request={request} inputs={chat.asset_manifest} notes={revision.notes} />
      ) : (
        <EditForm chat={chat} request={request} inputs={inputs} busy={busy} onChange={draft.edit} />
      )}
      {notice && <ReviewNotice key={notice} tone={error ? 'danger' : 'warn'} text={notice} />}
    </Dialog>
  );
}

/** The current revision's request, to change. */
function EditForm(props: {
  chat: ChatDetails;
  request: GenerationRequest;
  inputs?: Inputs;
  busy: boolean;
  onChange: (patch: Partial<GenerationRequest>) => void;
}) {
  const { chat, request, inputs, busy, onChange } = props;
  const composer = useRef<ComposerHandle>(null);
  return (
    <fieldset disabled={busy} className="grid gap-5">
      {inputs ? (
        <div className="grid gap-1.5">
          <span className="text-sm font-medium">Prompt</span>
          <PromptComposer
            ref={composer}
            inputs={inputs}
            value={request.prompt}
            onChange={(prompt) => onChange({ prompt })}
            disabled={busy}
            className="min-h-28 rounded-md border border-line-strong bg-surface"
          />
        </div>
      ) : (
        <Field label="Prompt">
          <TextArea
            rows={5}
            value={request.prompt}
            onChange={(event) => onChange({ prompt: event.target.value })}
          />
        </Field>
      )}
      {inputs && (
        <div className="grid gap-1">
          <InputsPanel
            inputs={inputs}
            onInsert={(label) => composer.current?.insert(`${label} `)}
          />
          <ChatFiles chat={chat} inputs={inputs} />
        </div>
      )}
      <RequestForm request={request} onChange={onChange} inputs={inputs?.items} />
      <Field label="Note">
        <TextInput
          maxLength={4000}
          placeholder="Optional note for the generated assets"
          value={request.note ?? ''}
          onChange={(event) => onChange({ note: event.target.value })}
        />
      </Field>
    </fieldset>
  );
}

/** A problem scrolls into view and takes focus, so it is not missed below the fold. Keyed by
 *  its text, so each new one does. */
function ReviewNotice({ text, tone }: { text: string; tone: 'danger' | 'warn' }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest' });
    box.current?.focus();
  }, []);
  return (
    <div ref={box} tabIndex={-1} className="mt-4 outline-none">
      <Notice tone={tone}>{text}</Notice>
    </div>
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
  /** The prompt names an input that is gone: saving it would only be refused. */
  missingInput: boolean;
  onRestore: () => void;
  onSave: () => void;
  onMention: () => void;
  onApprove: () => void;
}) {
  const mention = !props.dirty && (
    <Button title="Provide feedback on this request in your next message" onClick={props.onMention}>
      Provide feedback
    </Button>
  );
  if (!props.editable)
    return (
      <>
        {mention}
        <Button
          variant="primary"
          disabled={props.busy || props.missingInput}
          onClick={props.onRestore}
        >
          {props.historical ? 'Restore revision' : 'Restore request'}
        </Button>
      </>
    );
  return (
    <>
      {props.dirty ? (
        <Button disabled={props.busy || props.missingInput} onClick={props.onSave}>
          Save changes
        </Button>
      ) : (
        mention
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

/** Adds a file already in the chat as an input of the request under review. */
function ChatFiles({ chat, inputs }: { chat: ChatDetails; inputs: Inputs }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const files = chat.asset_manifest.filter(
    (file) => !inputs.editing || (file.kind ?? 'image') === 'image',
  );
  const shown = files.filter((file) =>
    file.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="justify-self-start"
        disabled={inputs.busy}
        onClick={() => setOpen(true)}
      >
        {icons.plus} Add from this chat
      </Button>
      {open && (
        <Dialog title="Add input" onClose={() => setOpen(false)}>
          <TextInput
            aria-label="Search files in this chat"
            placeholder="Search files in this chat"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {shown.length ? (
            <ul className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4">
              {shown.map((file) => (
                <li key={file.id}>
                  <button
                    type="button"
                    aria-label={`Add ${file.name}`}
                    onClick={() => {
                      setOpen(false);
                      void inputs.add([{ id: file.id, name: file.name }]);
                    }}
                    className="grid w-full gap-1 text-left text-xs text-muted hover:text-fg"
                  >
                    <span className="grid aspect-square place-items-center overflow-hidden rounded-md bg-sunken">
                      <MediaThumb kind={file.kind ?? 'image'} image={content(file.id)} />
                    </span>
                    <span className="truncate">{file.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-muted">
              {files.length
                ? 'No matching files.'
                : 'No other files in this chat. Attach a file in the composer first.'}
            </p>
          )}
        </Dialog>
      )}
    </>
  );
}
