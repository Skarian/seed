import { displayMentions } from '../shared/chat-mentions.js';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatDetails, ChatMessage } from '../shared/contracts/chat.js';
import { workflowIds } from '../shared/studio.js';
import { ApiError, errorText } from './api.js';
import {
  hold,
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
import { ReviewDialog } from './review.js';
import { navigate, useSearch } from './router.js';
import { useMode, useStore } from './store.js';
import { Button, IconButton, Notice, Spinner, icons, toast } from './ui.js';

// Chat: talk through what to make; the assistant prepares requests and nothing runs until
// they are approved. The view is keyed by chat, so switching chats starts clean.

let unsaved = '';
let focusedDraft: string | undefined;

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
  return <ChatView key={`${mode}:${chatId ?? ''}`} chatId={chatId} query={query} />;
}

type TimelineProps = React.ComponentProps<typeof Timeline>;
function isWelcome(id?: string, chat?: ChatDetails) {
  if (!chat) return !id;
  return !chat.messages.length && !chat.groups.length && !chat.partial && chat.activity === 'idle';
}

function ChatView({ chatId, query }: { chatId?: string; query: ReturnType<typeof useChat> }) {
  const mode = useMode();
  const connection = useConnection(query);
  const chat = chatId ? query.data : undefined;
  const [review, setReview] = useState<{ card: string; revision?: number }>();
  const draft = useBranchDraft(mode, chatId, chat);
  const [editing, setEditing] = useState<ChatMessage & { token: string }>();
  useEffect(() => {
    if (!editing || !chatId) return undefined;
    const timer = setInterval(() => void hold(chatId, editing).catch(() => {}), 45_000);
    return () => {
      clearInterval(timer);
      void hold(chatId, editing, 'unhold').catch(() => {});
    };
  }, [editing, chatId]);
  const draftInputs = useInputs('reference-to-video', { defer: true });
  const editInputs = useInputs('reference-to-video', { defer: true });
  const edit: TimelineProps['onEdit'] = (message) => {
    editInputs.reset();
    setEditing(message);
    if (!message) return;
    const files = chat?.asset_manifest.filter(
      (item) =>
        message.assets.includes(item.id) &&
        !message.mention_bindings?.some((binding) => binding.asset_id === item.id),
    );
    if (files?.length) void editInputs.add(files, false);
  };
  const [preview, setPreview] = useState<{ ids: string[]; initial: string }>();
  const composer = useRef<ComposerHandle>(null);
  const inputs = editing ? editInputs : draftInputs;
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
  const gone = query.error instanceof ApiError && query.error.status === 404;
  useEffect(() => {
    if (!gone) return;
    remembered.set(`selected.${mode}`, '');
    navigate('/chat', { replace: true });
  }, [gone, mode]);
  const history = useRef<HTMLDivElement>(null);
  const follow = useFollow(
    history,
    JSON.stringify(chat && [chat.version, chat.partial?.length, chat.jobs.map((job) => job.state)]),
  );
  const handlers: Pick<TimelineProps, 'onOpen' | 'onReview'> = {
    onOpen: (ids, initial) => setPreview({ ids, initial }),
    onReview: (card, revision) => setReview({ card, revision }),
  };
  const welcome = isWelcome(chatId, chat);
  const mention = (card: string) =>
    chat && composer.current?.insert(`${requestToken(chat, card)} `);
  return (
    <div className="mx-auto flex flex-1 w-full max-w-[800px] flex-col justify-center px-4 sm:px-6">
      <h2 className="sr-only">{chat?.title ?? 'New chat'}</h2>
      <div
        ref={history}
        aria-live="polite"
        aria-label="Chat history"
        tabIndex={0}
        className={
          welcome
            ? 'flex flex-1 flex-col items-center justify-center gap-5 pt-4 wide:flex-none pb-2 text-center outline-none [@media(max-height:500px)]:gap-2 [@media(max-height:500px)]:pb-0'
            : 'flex-1 py-6 outline-none'
        }
      >
        {welcome ? (
          <>
            <span
              aria-hidden="true"
              className="text-[48px] leading-none text-accent-ink sm:text-[54px] [@media(max-height:500px)]:text-[32px]"
            >
              ✧
            </span>
            <h2 className="max-w-[350px] font-[Georgia,'Times_New_Roman',serif] text-[30px] font-normal leading-[1.2] tracking-[-0.8px] sm:max-w-none sm:text-[clamp(30px,3.5vw,42px)] [@media(max-height:500px)]:text-[26px]">
              What shall we create today?
            </h2>
          </>
        ) : chat ? (
          <Timeline
            chat={chat}
            editing={editing?.id}
            onEdit={edit}
            {...handlers}
            onMention={mention}
          />
        ) : (
          <Spinner label="Loading chat" />
        )}
      </div>
      <ComposerBar
        key={editing?.id ?? chat?.id}
        editing={editing}
        onCancel={() => edit()}
        inputs={inputs}
        chat={chat}
        chatId={chatId}
        composer={composer}
        draft={editing ? { ...draft, pending: false, branch: undefined } : draft}
        {...handlers}
        onSent={follow}
        connection={connection}
      />
      {review && chat && (
        <ReviewDialog
          chat={chat}
          cardId={review.card}
          revision={review.revision}
          onClose={() => setReview(undefined)}
          onMention={mention}
        />
      )}
      {preview && <AssetPreview {...preview} onClose={() => setPreview(undefined)} />}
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

type BarProps = Pick<TimelineProps, 'onOpen' | 'onReview'> & {
  inputs: ReturnType<typeof useInputs>;
  editing?: ChatMessage & { token: string };
  onCancel: () => void;
  chat?: ChatDetails;
  chatId?: string;
  composer: React.RefObject<ComposerHandle | null>;
  draft: ReturnType<typeof useBranchDraft>;
  onSent: () => void;
  connection: { state: Connection; reconnect: () => void };
};
/** The message being written: its attached request and files, the text, and Send or Stop. */
function ComposerBar(props: BarProps) {
  const { chat, chatId, composer, draft, connection, inputs, editing } = props;
  const configured = useChatConfig().data?.configured !== false;
  const actions = useChatActions();
  const draftKey = `draft.${chatId ?? ''}`;
  const [raw, setText] = useState(
    () => editing?.text ?? (chatId ? (chat ? remembered.get(draftKey) : '') : unsaved),
  );
  const [local, setLocal] = useState({ reasoning: false });
  const latest = useRef(raw);
  const text = displayMentions(raw);
  const { body, requests } = requestAttachments(chat, text);
  const [initialLength] = useState(body.length);
  useLayoutEffect(() => {
    if (editing || (chatId && focusedDraft === chatId)) {
      focusedDraft = undefined;
      composer.current?.focus(initialLength);
    }
  }, [editing, composer, chatId, initialLength]);
  const prefix = requests.map((item) => item.token + ' ').join('');
  const mentions = useMentions(chat, inputs, text, props.onOpen, requests, draft.branch);
  const reasoning = chat?.reasoning ?? local.reasoning;
  const send = useSend(
    chat,
    inputs,
    (id, failed) => {
      if (editing) return props.onCancel();
      if (failed) write([raw, latest.current].filter(Boolean).join('\n\n'));
      else {
        inputs.reset();
        props.onSent();
      }
      if (!id) return;
      if (!chatId) {
        if (document.activeElement?.id === 'chat-message') focusedDraft = id;
        remembered.set(`draft.${id}`, latest.current);
        unsaved = '';
      }
      if (id !== chatId || draft.pending)
        navigate(`/chat?chat=${encodeURIComponent(id)}`, { replace: true });
    },
    connection.reconnect,
    prefix + body,
    editing,
  );
  useLayoutEffect(() => {
    if (editing && !send.busy && !chat?.queued?.some((item) => item.id === editing.id)) {
      remembered.set(draftKey, text);
      props.onCancel();
    }
  }, [editing, chat, send.busy, draftKey, text, props]);
  const settings = (change: { reasoning: boolean }) => {
    if (!chat) return setLocal(change);
    actions.settings(chat.id, change).catch((error: unknown) => toast.error(errorText(error)));
  };
  function write(next: string) {
    latest.current = next;
    setText(next);
    if (editing) return;
    if (chatId) remembered.set(draftKey, next);
    else unsaved = next;
  }
  const busy = send.busy || send.stopping || inputs.busy || (draft.pending && !draft.branch);
  const ready =
    !busy && connection.state === 'online' && configured && send.hasContent && !mentions.missing;
  function submit() {
    if (!ready) return;
    if (!editing) {
      write('');
      composer.current?.focus(0);
    }
    void send.submit(reasoning, draft.branch, mentions.binding);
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
          placeholder="Ask anything. @ media, / workflows"
        />
        <Actions connection={connection} send={send} error={error} ready={ready}>
          <Button
            variant="ghost"
            className="font-normal! text-fg! pointer-coarse:-my-1"
            aria-pressed={reasoning}
            title="Let the assistant reason before it replies"
            onClick={() => settings({ reasoning: !reasoning })}
          >
            Reasoning <span className="text-muted">{reasoning ? 'On' : 'Off'}</span>
          </Button>
        </Actions>
      </form>
    </div>
  );
}

/** Where the message stands, and Stop, Reconnect or Send. */
function Actions(props: {
  connection: BarProps['connection'];
  send: ReturnType<typeof useSend>;
  error?: string;
  ready: boolean;
  children: React.ReactNode;
}) {
  const { connection, send } = props;
  const { stopping, stop, label } = send;
  const glyph = { Update: icons.check, Resume: icons.play, Steer: icons.steer, Send: icons.send };
  const circle =
    'size-9! rounded-full! transition-transform! enabled:hover:scale-105 border-transparent bg-clip-padding pointer-coarse:-m-1 pointer-coarse:border-4 [&_svg]:size-5';
  const lost = connection.state === 'reconnecting' ? '⟳ Reconnecting…' : '● Can’t reach Seed';
  const progress = send.state === 'uploading' ? 'Uploading…' : 'Sending…';
  const note = connection.state !== 'online' ? lost : send.busy && progress;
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
      {(stop || stopping) && !send.busy ? (
        <IconButton
          label={stopping ? 'Stopping…' : 'Stop'}
          disabled={stopping}
          className={circle}
          variant="danger"
          onClick={() => void stop?.()}
        >
          {stopping ? <Spinner /> : icons.stop}
        </IconButton>
      ) : connection.state === 'offline' ? (
        <Button onClick={connection.reconnect}>Reconnect</Button>
      ) : (
        <IconButton
          label={send.busy ? progress : label}
          type="submit"
          variant="primary"
          disabled={!props.ready}
          className={circle + ' disabled:bg-fg/12! disabled:text-muted!'}
        >
          {send.busy ? <Spinner /> : glyph[label]}
        </IconButton>
      )}
    </div>
  );
}
