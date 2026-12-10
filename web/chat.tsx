import React, { useEffect, useRef, useState } from 'react';
import type { ChatDetails } from '../shared/contracts/chat.js';
import { jobActive } from '../shared/jobs.js';
import { workflowIds, type WorkflowId } from '../shared/studio.js';
import { ApiError } from './api.js';
import {
  remembered,
  useChat,
  useChatActions,
  useChatConfig,
  useConnection,
  type Connection,
} from './chat-api.js';
import { message as errorText } from './chat-cards.js';
import { AttachedRequest, useBranchDraft, type Feedback } from './chat-draft.js';
import { Attachments, useMentions } from './chat-inputs.js';
import { useFollow, useSend } from './chat-send.js';
import { AssetPreview, Timeline, commandName, tokens } from './chat-timeline.js';
import { Composer, type Choice, type ComposerHandle } from './composer.js';
import { workflowNames } from './format.js';
import { useInputs } from './input-panel.js';
import { Confirm } from './overlays.js';
import { ReviewDialog } from './review.js';
import { navigate, useSearch } from './router.js';
import { useMode } from './store.js';
import { Button, Notice, Spinner, toast } from './ui.js';

// Chat: talk through what to make; the assistant prepares requests and nothing runs until
// they are approved. The view is keyed by chat, so switching chats starts clean.

const workflowIn = (text: string) =>
  workflowIds.find((id) => new RegExp(`(?<!\\S)/${id}(?=\\s|$)`).test(text));
let unsaved = '';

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
  const connection = useConnection(query);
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
  const history = useRef<HTMLDivElement>(null);
  const follow = useFollow(
    history,
    JSON.stringify([chat?.version, chat?.partial?.length, chat?.jobs.map((job) => job.state)]),
  );
  const open = (ids: string[], initial: string) => setPreview({ ids, initial });
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-52px)] w-full max-w-[800px] flex-col px-4 wide:min-h-dvh sm:px-6">
      <h1 className="sr-only">{chat?.title ?? 'New chat'}</h1>
      <div
        ref={history}
        aria-live="polite"
        aria-label="Chat history"
        tabIndex={0}
        className="flex-1 py-6 outline-none wide:pt-10"
      >
        <Conversation
          chat={chat}
          loading={!!chatId && !chat}
          onReview={(card, revision) => setReview({ card, revision })}
          onOpen={open}
          onStop={stop.onStop}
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
        onSent={follow}
        connection={connection}
      />
      {review && chat && (
        <ReviewDialog
          chat={chat}
          cardId={review.card}
          revision={review.revision}
          onClose={() => setReview(undefined)}
          onStop={stop.onStop}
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
  onSent: () => void;
  connection: { state: Connection; reconnect: () => void };
};
/** The message being written: its attached request and files, the text, and Send or Stop. */
function ComposerBar({ chat, chatId, composer, feedback, draft, connection, ...props }: BarProps) {
  const configured = useChatConfig().data?.configured !== false;
  const actions = useChatActions();
  const inputs = useInputs('reference-to-video', { defer: true });
  const draftKey = `draft.${chatId ?? ''}`;
  const [text, setText] = useState(() => (chatId ? remembered.get(draftKey) : unsaved));
  const [local, setLocal] = useState({ workflow: null as WorkflowId | null, reasoning: true });
  const { branch, attachedRequest, loading } = attachment(feedback, draft);
  const mentions = useMentions(chat, inputs, text, props.onOpen, attachedRequest);
  const reasoning = chat?.reasoning ?? local.reasoning;
  const send = useSend(
    chat,
    inputs,
    (id) => {
      write('');
      props.onFeedback(undefined);
      inputs.reset();
      props.onSent();
      if (id !== chatId || draft.pending)
        navigate(`/chat?chat=${encodeURIComponent(id)}`, { replace: true });
      else composer.current?.focus();
    },
    connection.reconnect,
  );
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
  // A busy chat, a loading attachment or a lost connection holds the message back.
  const held =
    send.busy ||
    (!!chat && chat.activity !== 'idle') ||
    inputs.busy ||
    loading ||
    connection.state !== 'online';
  function submit() {
    const workflow =
      attachedRequest?.workflow ?? workflowIn(text) ?? chat?.workflow ?? local.workflow;
    if (held || !configured || mentions.missing) return;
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
          id="chat-message"
          label="Chat message"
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
        <Actions
          connection={connection}
          send={send}
          error={error}
          ready={!held && configured && !!text.trim() && !mentions.missing}
          onStop={props.onStop}
        />
      </form>
    </div>
  );
}

/** Where the message stands, and Stop, Reconnect or Send. */
function Actions(props: {
  connection: BarProps['connection'];
  send: { state: string; busy: boolean };
  error?: string;
  ready: boolean;
  onStop?: () => void;
}) {
  const { connection, send } = props;
  return (
    <div className="flex items-center gap-2 pb-2 pl-12 pr-2">
      <span role="status" className="min-w-0 flex-1 truncate text-sm text-danger">
        {connection.state !== 'online' ? (
          <span className="text-muted">
            {connection.state === 'reconnecting' ? '⟳ Reconnecting…' : '● Can’t reach Seed'}
          </span>
        ) : send.state === 'uploading' ? (
          <span className="text-muted">Uploading…</span>
        ) : (
          props.error && `Couldn’t send. ${props.error}`
        )}
      </span>
      {props.onStop && (
        <Button variant="danger-outline" onClick={props.onStop}>
          Stop
        </Button>
      )}
      {connection.state === 'offline' ? (
        <Button onClick={connection.reconnect}>Reconnect</Button>
      ) : (
        <Button type="submit" variant="primary" disabled={!props.ready}>
          {send.busy ? 'Sending…' : send.state === 'failed' ? 'Retry' : 'Send'}
        </Button>
      )}
    </div>
  );
}
