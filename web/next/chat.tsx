import React, { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { ChatDetails } from '../../shared/contracts/chat.js';
import { jobActive } from '../../shared/jobs.js';
import { workflowIds, type WorkflowId } from '../../shared/studio.js';
import { ApiError } from './api.js';
import { remembered, useChat, useChatActions, useChatConfig } from './chat-api.js';
import { isOpen, message as errorText } from './chat-cards.js';
import { AttachedRequest, useBranchDraft, type Branch, type Feedback } from './chat-draft.js';
import { Attachments, useMentions } from './chat-inputs.js';
import { AssetPreview, Timeline, commandName, mentionPattern, tokens } from './chat-timeline.js';
import { Composer, type Choice, type ComposerHandle } from './composer.js';
import { workflowNames } from './format.js';
import { useInputs, type Inputs } from './input-panel.js';
import { Confirm } from './overlays.js';
import { ReviewDialog } from './review.js';
import { navigate, useSearch } from './router.js';
import { useMode } from './store.js';
import { Button, Notice, Spinner, toast } from './ui.js';

// Chat: talk through what to make; the assistant prepares requests and nothing runs until
// they are approved. The view is keyed by chat, so switching chats starts clean.

type Send = { state: 'compose' | 'uploading' | 'sending' | 'failed'; error?: string };
type SendEvent = { type: 'upload' | 'send' | 'sent' } | { type: 'fail'; error: string };
const states = { upload: 'uploading', send: 'sending', sent: 'compose' } as const;
const sendStep = (_: Send, event: SendEvent): Send =>
  event.type === 'fail' ? { state: 'failed', error: event.error } : { state: states[event.type] };
const workflowIn = (text: string) =>
  workflowIds.find((id) => new RegExp(`(?<!\\S)/${id}(?=\\s|$)`).test(text));
let unsaved = '';

/** Keeps the newest content in view unless the user scrolled up to read. */
function useFollow(signature: string) {
  const following = useRef(true);
  useEffect(() => {
    const track = () => {
      following.current = innerHeight + scrollY >= document.documentElement.scrollHeight - 80;
    };
    addEventListener('scroll', track, { passive: true });
    return () => removeEventListener('scroll', track);
  }, []);
  useLayoutEffect(() => {
    if (signature && following.current) scrollTo({ top: document.documentElement.scrollHeight });
  }, [signature]);
}

type Attached = { feedback?: Feedback; branch?: Branch };
/** Send: upload deferred files, create the chat on first send (or propose the branch draft,
 *  which creates it when needed), apply its settings, then post the message with its mentions,
 *  files and attached request. compose → uploading → sending → sent or failed. */
function useSend(chat: ChatDetails | undefined, inputs: Inputs, done: (id: string) => void) {
  const mode = useMode();
  const actions = useChatActions();
  const [send, dispatch] = useReducer(sendStep, { state: 'compose' });
  async function submit(
    text: string,
    settings: Pick<ChatDetails, 'workflow' | 'reasoning'>,
    attached: Attached,
    binding: (token: string) => { input_id?: string; channel?: 'audio' },
  ) {
    let { feedback } = attached;
    let created: ChatDetails | undefined;
    try {
      dispatch({ type: 'upload' });
      let message = text.trim();
      const references = inputs.items.length ? await inputs.commit() : [];
      for (const { id, asset_id } of references)
        message = message.replaceAll(`(asset:${id})`, `(asset:${asset_id})`);
      dispatch({ type: 'send' });
      const { branch } = attached;
      let current = chat;
      if (branch) {
        current = created = await actions.branch(
          branch.jobs.map((job) => job.id),
          branch.fresh,
        );
        const card = current.groups.find(isOpen)?.cards[0];
        const revision = card?.revisions.at(-1);
        if (card && revision) feedback = { card, revision };
      }
      current ??= created = await actions.create(mode);
      if (current.workflow !== settings.workflow || current.reasoning !== settings.reasoning)
        current = await actions.settings(current.id, settings);
      const found = [...message.matchAll(new RegExp(mentionPattern, 'g'))];
      const bindings = [
        ...new Map(
          found.map(([token, , id = '']) => [token, { token, asset_id: id, ...binding(token) }]),
        ).values(),
      ];
      await actions.send(current.id, {
        text: message,
        assets: [...new Set([...references, ...bindings].map((item) => item.asset_id))],
        mention_bindings: bindings,
        ...(feedback && {
          card_id: feedback.card.id,
          revision: feedback.revision.number,
          attach_request: true,
        }),
      });
      dispatch({ type: 'sent' });
      done(current.id);
    } catch (error) {
      dispatch({ type: 'fail', error: errorText(error) });
      if (!created) return;
      remembered.set(`draft.${created.id}`, text);
      toast.error(errorText(error));
      navigate(`/chat?chat=${encodeURIComponent(created.id)}`, { replace: true });
    }
  }
  return { ...send, busy: send.state === 'uploading' || send.state === 'sending', submit };
}

export function Chat({ chatId }: { chatId?: string }) {
  const mode = useMode();
  // A branch draft without a chat of its own starts a new one.
  const drafting = new URLSearchParams(useSearch()).has('fromJob');
  useEffect(() => {
    if (chatId) remembered.set(`selected.${mode}`, chatId);
    const saved = remembered.get(`selected.${mode}`);
    if (!chatId && saved && !drafting)
      navigate(`/chat?chat=${encodeURIComponent(saved)}`, { replace: true });
  }, [chatId, mode, drafting]);
  return <ChatView key={`${mode}:${chatId ?? ''}`} chatId={chatId} />;
}

/** Stop, asking first when jobs or a preparing request would be cancelled with the agent. */
function useStop(chat: ChatDetails | undefined) {
  const actions = useChatActions();
  const [asking, setAsking] = useState(false);
  const active = !!chat?.jobs.some(jobActive);
  if (!chat || (!active && chat.activity === 'idle')) return {};
  const stop = () => actions.stop(chat.id).then(() => undefined);
  return {
    onStop: () =>
      active || chat.activity !== 'thinking'
        ? setAsking(true)
        : void stop().catch((error: unknown) => toast.error(errorText(error))),
    dialog: asking && (
      <Confirm
        title="Stop this chat?"
        description="This will stop the agent and cancel all queued and running jobs in this chat. Completed media stays in Library."
        action="Stop chat and jobs"
        onClose={() => setAsking(false)}
        onConfirm={stop}
      />
    ),
  };
}

function Conversation(
  props: { chat?: ChatDetails; loading: boolean } & Omit<
    React.ComponentProps<typeof Timeline>,
    'chat'
  >,
) {
  const { chat } = props;
  if (props.loading) return <Spinner label="Loading chat" />;
  if (chat && (chat.messages.length || chat.groups.length || chat.activity === 'thinking'))
    return <Timeline {...props} chat={chat} />;
  return (
    <div className="grid min-h-[40dvh] place-content-center text-center">
      <h2 className="text-2xl font-semibold tracking-[-0.025em]">What shall we create today?</h2>
      <p className="mx-auto mt-2 max-w-md text-muted">
        Describe a film or a set of images. The assistant prepares each request, and nothing runs
        until you approve it.
      </p>
    </div>
  );
}

function ChatView({ chatId }: { chatId?: string }) {
  const mode = useMode();
  const query = useChat(chatId);
  const chat = chatId ? query.data : undefined;
  const [review, setReview] = useState<{ card: string; revision?: number }>();
  const [feedback, setFeedback] = useState<Feedback>();
  const draft = useBranchDraft(mode, chatId);
  const [preview, setPreview] = useState<{ ids: string[]; initial: string }>();
  const composer = useRef<ComposerHandle>(null);
  const stop = useStop(chat);
  const gone = query.error instanceof ApiError && query.error.status === 404;
  useEffect(() => {
    if (!gone) return;
    remembered.set(`selected.${mode}`, '');
    navigate('/chat', { replace: true });
  }, [gone, mode]);
  useFollow(
    JSON.stringify([chat?.version, chat?.partial?.length, chat?.jobs.map((job) => job.state)]),
  );
  const open = (ids: string[], initial: string) => setPreview({ ids, initial });
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-52px)] w-full max-w-[800px] flex-col px-4 wide:min-h-dvh sm:px-6">
      <h1 className="sr-only">{chat?.title ?? 'New chat'}</h1>
      <div aria-live="polite" className="flex-1 py-6 wide:pt-10">
        <Conversation
          chat={chat}
          loading={!!chatId && !chat}
          onReview={(card, revision) => setReview({ card, revision })}
          onOpen={open}
        />
      </div>
      <ComposerBar
        chat={chat}
        chatId={chatId}
        composer={composer}
        feedback={feedback}
        onFeedback={setFeedback}
        draft={draft}
        onReview={(card) => setReview({ card })}
        onOpen={open}
        onStop={stop.onStop}
      />
      {review && chat && (
        <ReviewDialog
          chat={chat}
          cardId={review.card}
          revision={review.revision}
          onClose={() => setReview(undefined)}
          onFeedback={(card, revision) => {
            if (draft.pending) draft.clear();
            setFeedback({ card, revision });
            composer.current?.focus();
          }}
        />
      )}
      {preview && <AssetPreview {...preview} onClose={() => setPreview(undefined)} />}
      {stop.dialog}
    </div>
  );
}

/** The request the message carries: feedback wins over a branch draft, and a draft that is
 *  still loading holds the message back. */
function attachment(feedback: Feedback | undefined, draft: ReturnType<typeof useBranchDraft>) {
  const branch = feedback ? undefined : draft.branch;
  return {
    branch,
    attachedRequest: feedback?.revision.request ?? branch?.jobs[0]?.request,
    loading: !feedback && draft.pending && !branch,
  };
}

/** The slash commands: one per workflow, and reasoning on or off. */
const commandChoices = (reasoning: boolean, toggle: () => void): Choice[] => [
  ...workflowIds.map((id) => ({ id, token: `/${id}`, label: workflowNames[id], detail: `/${id}` })),
  {
    id: 'reasoning',
    label: `Reasoning · ${reasoning ? 'on' : 'off'}`,
    detail: '/reasoning',
    onChoose: toggle,
  },
];

type BarProps = {
  chat?: ChatDetails;
  chatId?: string;
  composer: React.RefObject<ComposerHandle | null>;
  feedback?: Feedback;
  onFeedback: (feedback?: Feedback) => void;
  draft: ReturnType<typeof useBranchDraft>;
  onReview: (card: string) => void;
  onOpen: (ids: string[], initial: string) => void;
  onStop?: () => void;
};
/** The message being written: its attached request and files, the text, and Send or Stop. */
function ComposerBar({ chat, chatId, composer, feedback, draft, ...props }: BarProps) {
  const configured = useChatConfig().data?.configured !== false;
  const actions = useChatActions();
  const inputs = useInputs('reference-to-video', { defer: true });
  const draftKey = `draft.${chatId ?? ''}`;
  const [text, setText] = useState(() => (chatId ? remembered.get(draftKey) : unsaved));
  const [local, setLocal] = useState({ workflow: null as WorkflowId | null, reasoning: true });
  const { branch, attachedRequest, loading } = attachment(feedback, draft);
  const mentions = useMentions(chat, inputs, text, props.onOpen, attachedRequest);
  const reasoning = chat?.reasoning ?? local.reasoning;
  const send = useSend(chat, inputs, (id) => {
    write('');
    props.onFeedback(undefined);
    inputs.reset();
    if (id !== chatId || draft.pending)
      navigate(`/chat?chat=${encodeURIComponent(id)}`, { replace: true });
    else composer.current?.focus();
  });
  const settings = (change: { workflow?: WorkflowId | null; reasoning?: boolean }) => {
    if (!chat) return setLocal((current) => ({ ...current, ...change }));
    actions.settings(chat.id, change).catch((error: unknown) => toast.error(errorText(error)));
  };
  function write(next: string) {
    if (chatId) remembered.set(draftKey, next);
    else unsaved = next;
    setText(next);
  }
  function edit(next: string) {
    if (workflowIn(next) !== workflowIn(text)) settings({ workflow: workflowIn(next) ?? null });
    write(next);
  }
  function submit() {
    const workflow =
      attachedRequest?.workflow ?? workflowIn(text) ?? chat?.workflow ?? local.workflow;
    if (send.busy || !configured || mentions.missing || loading) return;
    if (text.trim())
      void send.submit(text, { workflow, reasoning }, { feedback, branch }, mentions.binding);
    else settings({ workflow, reasoning });
  }
  const commands = commandChoices(reasoning, () => {
    settings({ reasoning: !reasoning });
    toast.success(reasoning ? 'Reasoning disabled' : 'Reasoning enabled');
  });
  const error = (mentions.missing && 'Remove or replace the missing input mentions.') || send.error;
  return (
    <div className="sticky bottom-0 z-10 bg-gradient-to-t from-canvas from-80% to-transparent pb-[max(16px,env(safe-area-inset-bottom))] pt-4">
      {!configured && (
        <Notice
          tone="neutral"
          role="status"
          action={
            <Button size="sm" onClick={() => navigate('/admin?section=credentials')}>
              Admin → Credentials
            </Button>
          }
        >
          Add your OpenRouter key in Admin → Credentials to use Chat.
        </Notice>
      )}
      <form
        aria-label="Message"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          if (!send.busy) void inputs.add(Array.from(event.dataTransfer.files));
        }}
        className="relative mt-2 rounded-lg border border-line-strong bg-surface shadow-float focus-within:border-accent/60"
      >
        <AttachedRequest
          feedback={feedback}
          branch={branch}
          error={draft.error}
          onReview={props.onReview}
          onRemove={() => (feedback ? props.onFeedback(undefined) : draft.clear())}
        />
        <Attachments
          inputs={inputs}
          disabled={send.busy}
          onRemove={(id) => edit(mentions.forget(id))}
        />
        <Composer
          ref={composer}
          value={text}
          onChange={edit}
          tokens={tokens}
          chip={(token) => {
            const command = commandName(token);
            return command ? { label: command } : mentions.chip(token);
          }}
          commands={commands}
          mentions={mentions.choices}
          onSubmit={submit}
          onFiles={(files) => !send.busy && void inputs.add(files)}
          placeholder="Describe what you want to create… use / for workflows and commands"
        />
        <div className="flex items-center gap-2 pb-2 pl-12 pr-2">
          <span role="status" className="min-w-0 flex-1 truncate text-sm text-danger">
            {send.state === 'uploading' ? (
              <span className="text-muted">Uploading…</span>
            ) : (
              error && `Couldn’t send. ${error}`
            )}
          </span>
          {props.onStop && (
            <Button variant="danger-outline" onClick={props.onStop}>
              Stop
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            disabled={
              send.busy ||
              chat?.activity === 'thinking' ||
              !configured ||
              !text.trim() ||
              mentions.missing
            }
          >
            {send.busy ? 'Sending…' : send.state === 'failed' ? 'Retry' : 'Send'}
          </Button>
        </div>
      </form>
    </div>
  );
}
