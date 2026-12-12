import React, { useEffect, useRef, useState } from 'react';
import { type ChatDetails } from '../shared/contracts/chat.js';
import { jobActive } from '../shared/jobs.js';
import { workflowIds } from '../shared/studio.js';
import { ApiError, errorText } from './api.js';
import {
  remembered,
  useChat,
  useChatActions,
  useChatConfig,
  useConnection,
  type Connection,
} from './chat-api.js';
import { requestToken } from './chat-cards.js';
import {
  RequestHeader,
  BranchAttachment,
  requestAttachments,
  useBranchDraft,
} from './chat-request.js';
import { Attachments, useMentions } from './chat-inputs.js';
import { useFollow, useSend } from './chat-send.js';
import { AssetPreview, Timeline, commandName, tokens } from './chat-timeline.js';
import { Composer, type Choice, type ComposerHandle } from './composer.js';
import { workflowNames } from './format.js';
import { useInputs } from './input-panel.js';
import { Confirm } from './overlays.js';
import { ReviewDialog } from './review.js';
import { navigate, useSearch } from './router.js';
import { useMode, useStore } from './store.js';
import { Button, Notice, Spinner, toast } from './ui.js';

// Chat: talk through what to make; the assistant prepares requests and nothing runs until
// they are approved. The view is keyed by chat, so switching chats starts clean.

const workflowIn = (text: string) =>
  workflowIds.find((id) => new RegExp(`(?<!\\S)/${id}(?=\\s|$)`).test(text));
let unsaved = '';

export function Chat({ chatId }: { chatId?: string }) {
  const mode = useMode();
  const query = useChat(chatId);
  const owner = query.data?.mode;
  const wrongMode = owner !== undefined && owner !== mode;
  // A branch draft without a chat of its own starts a new one.
  const drafting = new URLSearchParams(useSearch()).has('fromJob');
  useEffect(() => {
    if (chatId && owner === mode) remembered.set(`selected.${mode}`, chatId);
    const saved = remembered.get(`selected.${mode}`);
    if (wrongMode) {
      if (saved === chatId) remembered.set(`selected.${mode}`, '');
      navigate('/chat', { replace: true });
    } else if (!chatId && saved && !drafting)
      navigate(`/chat?chat=${encodeURIComponent(saved)}`, { replace: true });
  }, [chatId, mode, drafting, owner, wrongMode]);
  if (wrongMode) return null;
  if (chatId && query.isPending) return <Spinner label="Loading chat" />;
  return <ChatView key={`${mode}:${chatId ?? ''}`} chatId={chatId} query={query} />;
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

type TimelineProps = React.ComponentProps<typeof Timeline>;
function Conversation(
  props: Omit<TimelineProps, 'chat'> & { chat?: ChatDetails; loading: boolean },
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

function ChatView({ chatId, query }: { chatId?: string; query: ReturnType<typeof useChat> }) {
  const mode = useMode();
  const connection = useConnection(query);
  const chat = chatId ? query.data : undefined;
  const [review, setReview] = useState<{ card: string; revision?: number }>();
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
  const mention = (card: string) =>
    chat && composer.current?.insert(`${requestToken(chat, card)} `);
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
          onMention={mention}
          onOpen={open}
          onStop={stop.onStop}
        />
      </div>
      <ComposerBar
        chat={chat}
        chatId={chatId}
        composer={composer}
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
          onMention={mention}
        />
      )}
      {preview && (
        <AssetPreview chatName={chat?.title} {...preview} onClose={() => setPreview(undefined)} />
      )}
      {stop.dialog}
    </div>
  );
}

/** The slash commands: one per workflow, naming it for one message. */
const commands: Choice[] = workflowIds.map((id) => ({
  id,
  token: `/${id}`,
  label: workflowNames[id],
  detail: `/${id}`,
}));

type BarProps = {
  chat?: ChatDetails;
  chatId?: string;
  composer: React.RefObject<ComposerHandle | null>;
  draft: ReturnType<typeof useBranchDraft>;
  onReview: (card: string) => void;
  onOpen: (ids: string[], initial: string) => void;
  onStop?: () => void;
  onSent: () => void;
  connection: { state: Connection; reconnect: () => void };
};
/** The message being written: its attached request and files, the text, and Send or Stop. */
function ComposerBar({ chat, chatId, composer, draft, connection, ...props }: BarProps) {
  const configured = useChatConfig().data?.configured !== false;
  const actions = useChatActions();
  const inputs = useInputs('reference-to-video', { defer: true });
  const attachment = useStore((state) => state.attachment);
  useEffect(() => {
    if (
      inputs.busy ||
      !attachment ||
      attachment.chatId !== chatId ||
      useStore.getState().attachment !== attachment
    )
      return;
    useStore.setState({ attachment: null });
    void inputs.add([attachment.source]);
    composer.current?.focus();
  }, [attachment, chatId, inputs, composer]);
  const draftKey = `draft.${chatId ?? ''}`;
  const [text, setText] = useState(() => (chatId ? remembered.get(draftKey) : unsaved));
  const [local, setLocal] = useState({ reasoning: true });
  const { body, requests } = requestAttachments(chat, text);
  const prefix = requests.map((item) => item.token + ' ').join('');
  const mentions = useMentions(chat, inputs, text, props.onOpen, requests, draft.branch);
  const reasoning = chat?.reasoning ?? local.reasoning;
  const send = useSend(
    chat,
    inputs,
    (id) => {
      write('');
      inputs.reset();
      props.onSent();
      if (id !== chatId || draft.pending)
        navigate(`/chat?chat=${encodeURIComponent(id)}`, { replace: true });
      else composer.current?.focus();
    },
    connection.reconnect,
  );
  const settings = (change: { reasoning: boolean }) => {
    if (!chat) return setLocal(change);
    actions.settings(chat.id, change).catch((error: unknown) => toast.error(errorText(error)));
  };
  function write(next: string) {
    if (chatId) remembered.set(draftKey, next);
    else unsaved = next;
    setText(next);
  }
  // A thinking chat, a loading attachment or draft, or a lost connection holds the message back.
  const held =
    send.busy ||
    (!!chat && chat.activity !== 'idle' && chat.activity !== 'generating') ||
    inputs.busy ||
    (draft.pending && !draft.branch) ||
    connection.state !== 'online';
  function submit() {
    // A slash command names this message's workflow; otherwise the agent chooses.
    const workflow = workflowIn(text);
    if (held || !configured || mentions.missing || !text.trim()) return;
    void send.submit(prefix + body, { workflow, reasoning }, draft.branch, mentions.binding);
  }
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
        {requests.map((item) => (
          <RequestHeader
            key={item.token}
            {...item}
            onOpen={props.onOpen}
            onReview={() => props.onReview(item.id)}
            onRemove={() => write(prefix.replace(item.token + ' ', '') + body)}
          />
        ))}
        <BranchAttachment {...draft} onOpen={props.onOpen} />
        <Attachments
          inputs={inputs}
          disabled={send.busy}
          onRemove={(id) => write(mentions.forget(id))}
        />
        <Composer
          ref={composer}
          id="chat-message"
          label="Chat message"
          value={body}
          onChange={(next) => write(prefix + next)}
          tokens={tokens}
          chip={(token) => {
            const command = commandName(token);
            return command ? { label: command } : mentions.chip(token);
          }}
          commands={commands}
          mentions={mentions.choices}
          onSubmit={submit}
          onFiles={(files) => !send.busy && void inputs.add(files)}
          placeholder="Describe what you want to create… use / to name a workflow"
        />
        <Actions
          connection={connection}
          send={send}
          error={error}
          ready={!held && configured && !!text.trim() && !mentions.missing}
          onStop={props.onStop}
        >
          <Button
            variant="ghost"
            aria-pressed={reasoning}
            title="Let the assistant reason before it replies"
            onClick={() => settings({ reasoning: !reasoning })}
          >
            {`Reasoning ${reasoning ? 'on' : 'off'}`}
          </Button>
        </Actions>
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
  /** Message settings, shown before Stop and Send. */
  children: React.ReactNode;
}) {
  const { connection, send } = props;
  const lost = connection.state === 'reconnecting' ? '⟳ Reconnecting…' : '● Can’t reach Seed';
  const note =
    connection.state !== 'online' ? lost : send.state === 'uploading' ? 'Uploading…' : '';
  return (
    <div className="flex items-center gap-2 pb-2 pl-12 pr-2">
      <span role="status" className="min-w-0 flex-1 truncate text-sm text-danger">
        {note ? (
          <span className="text-muted">{note}</span>
        ) : (
          props.error && `Couldn’t send. ${props.error}`
        )}
      </span>
      {props.children}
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
