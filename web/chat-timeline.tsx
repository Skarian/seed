import { displayMentions } from '../shared/chat-mentions.js';
import React, { useEffect, useRef, useState } from 'react';
import { type ChatDetails, type ChatMessage, type ChatRevision } from '../shared/contracts/chat.js';
import { workflowIds } from '../shared/studio.js';
import { RequestHeader, requestAttachments } from './chat-request.js';
import { hold, useChatActions } from './chat-api.js';
import { RequestCard, useRun } from './chat-cards.js';
import { Markdown } from './markdown.js';
import { Transcript } from './chat-transcript.js';
import { newId, workflowNames } from './format.js';
import { MediaThumb, thumbnail } from './media-files.js';
import { MediaPreview } from './preview.js';
import {
  Button,
  IconButton,
  icons,
  Badge,
  badgeClass,
  cx,
  Disclosure,
  Loading,
  Notice,
} from './ui.js';

// The conversation: messages in order, each request after the message it answers, and the
// assistant's reply as it streams.

export const workflowIn = (text: string) =>
  workflowIds.find((id) => new RegExp(`(?<!\\S)/${id}(?=\\s|$)`).test(text));
export const mentionPattern = /\[([^\]]+)\]\(asset:([^)]+)\)/;
const commandPattern = `(?<!\\S)/(?:${workflowIds.join('|')})(?=\\s|$)`;
/** Every chip token, as one capture group for `split`. */
export const tokens = new RegExp(
  `(${commandPattern}|\\[[^\\]]+\\]\\(asset:[^)]+\\)|\\[removed reference\\])`,
);
export const commandName = (token: string) => {
  const id = workflowIds.find((item) => `/${item}` === token);
  return id && workflowNames[id];
};

type Card = Pick<React.ComponentProps<typeof RequestCard>, 'group' | 'card' | 'revision'>;
type Entry = { key: string; message?: ChatMessage; card?: Card };
/** Each shown revision goes after the message it answers. One replaced in place shows only
 *  as its successor; one replaced later in the chat stays where it was. */
function timeline(chat: ChatDetails): Entry[] {
  const ids = new Set(chat.messages.map((message) => message.id));
  for (const message of chat.messages)
    for (const step of message.transcript?.steps ?? [])
      if (step.kind === 'user') ids.delete(step.id);
  const after = new Map<string | null, Entry[]>();
  const place = (at: string | null, entry: Entry) =>
    after.set(at, [...(after.get(at) ?? []), entry]);
  for (const group of chat.groups)
    for (const card of group.cards) {
      const shown = card.revisions.filter((item) => item.number >= (card.timeline_start ?? 1));
      const anchor = (item?: ChatRevision) =>
        item &&
        (item.after_message_id === undefined ? group.after_message_id : item.after_message_id);
      shown.forEach((revision, index) => {
        const at = anchor(revision);
        if (index < shown.length - 1 && anchor(shown[index + 1]) === at) return;
        const known = at === null || (at !== undefined && ids.has(at));
        place(known ? (at ?? null) : 'end', {
          key: `${card.id}:${revision.number}`,
          card: { group, card, revision },
        });
      });
    }
  return [
    ...(after.get(null) ?? []),
    ...chat.messages
      .filter((message) => ids.has(message.id))
      .flatMap((message) => [{ key: message.id, message }, ...(after.get(message.id) ?? [])]),
    ...(after.get('end') ?? []),
  ];
}

/** Render workflow badges and input mentions within the message text. */
function UserText(props: { text: string; onOpen: (asset: string) => void }) {
  let at = 0;
  return props.text.split(tokens).map((part) => {
    const key = (at += part.length);
    const [, label, asset] = mentionPattern.exec(part) ?? [];
    const command = commandName(part);
    if (command) return <Badge key={key}>{command}</Badge>;
    if (!asset) return part;
    return (
      <button
        key={key}
        type="button"
        title="Preview input"
        onClick={() => props.onOpen(asset)}
        className={badgeClass()}
      >
        {label}
      </button>
    );
  });
}

type Open = (assets: string[], initial: string) => void;
function Message(props: TimelineProps & { message: ChatMessage; queued?: boolean }) {
  const { chat, message, onOpen } = props;
  const user = message.role === 'user';
  if (message.role === 'event')
    return /^Workflow( turned off\.$|: )/.test(message.text) ? null : (
      <p className="text-center text-sm text-subtle">{message.text}</p>
    );
  const { requests, body } = requestAttachments(chat, user ? message.text : '', message.id);
  const files = message.assets.length > 0 && (
    <div className="flex flex-wrap justify-end gap-1.5">
      {message.assets.map((id) => (
        <button
          key={id}
          type="button"
          aria-label="Preview attachment"
          onClick={() => onOpen(message.assets, id)}
          className="grid size-16 place-items-center overflow-hidden rounded-md bg-sunken text-subtle"
        >
          <MediaThumb
            kind={chat.asset_manifest.find((item) => item.id === id)?.kind ?? 'image'}
            image={thumbnail(id)}
          />
        </button>
      ))}
    </div>
  );
  const fitContent = user && !requests.length && 'justify-items-end';
  return (
    <div className={cx('grid grid-cols-1 gap-2', user && 'ml-auto w-chat-lane', fitContent)}>
      {user && <span className="sr-only">You</span>}
      {message.transcript && (
        <Transcript
          transcript={message.transcript}
          renderUser={(id) => {
            const item = chat.messages.find((m) => m.id === id && m.role === 'user');
            return item && <Message key={id} {...props} message={item} />;
          }}
        />
      )}
      {!message.transcript && message.reasoning_text && (
        <Disclosure summary="Reasoning">
          <p className="whitespace-pre-wrap text-sm text-muted">{message.reasoning_text}</p>
        </Disclosure>
      )}
      {files}
      {user ? (
        <div
          className={cx(
            'grid min-w-0 grid-cols-1 rounded-lg rounded-br-sm',
            props.queued ? 'border border-dashed text-muted' : 'bg-selected',
            props.editing === message.id ? 'border-accent/60' : 'border-line-strong',
          )}
        >
          {requests.map((item) => (
            <RequestHeader
              key={item.token}
              {...item}
              onOpen={onOpen}
              onReview={() => props.onReview(item.id, item.revision)}
            />
          ))}
          {body && (
            <p className="whitespace-pre-wrap break-words px-3 py-2.5">
              <UserText text={displayMentions(body)} onOpen={(id) => onOpen([id], id)} />
            </p>
          )}
        </div>
      ) : (
        message.text && <Markdown text={message.text} />
      )}
    </div>
  );
}

/** A chat file in the media preview, stepping through the files it was shown with. */
export function AssetPreview(props: { ids: string[]; initial: string; onClose: () => void }) {
  const { ids } = props;
  const [id, setId] = useState(props.initial);
  const nav = { noun: 'file' as const, index: Math.max(0, ids.indexOf(id)), total: ids.length };
  return (
    <MediaPreview
      label="Conversation asset"
      assetId={id}
      nav={{ ...nav, go: (index) => setId(ids[index] ?? id) }}
      onClose={props.onClose}
    />
  );
}

type TimelineProps = {
  editing?: string;
  onEdit: (message?: ChatMessage & { token: string }) => void;
  chat: ChatDetails;
  onReview: (card: string, revision?: number) => void;
  onMention: (card: string) => void;
  onOpen: Open;
};

/** Mount history in small groups as the reader approaches. Keep visited groups mounted so
 * disclosure state, keyboard focus and open media dialogs survive scrolling. */
function HistoryGroup({
  entries,
  latest,
  ...props
}: TimelineProps & { entries: Entry[]; latest: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [visited, setVisited] = useState(latest);
  if (latest && !visited) setVisited(true);
  useEffect(() => {
    if (visited || !root.current) return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setVisited(true);
      },
      { rootMargin: '100% 0px' },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [visited]);
  return (
    <div
      ref={root}
      className="grid gap-6"
      style={{
        contentVisibility: 'auto',
        containIntrinsicBlockSize: 'auto ' + entries.length * 300 + 'px',
        minHeight: latest || visited ? undefined : entries.length * 300,
      }}
    >
      {(latest || visited) &&
        entries.map(({ key, message, card }) =>
          message ? (
            <Message key={key} {...props} message={message} />
          ) : (
            card && <RequestCard key={key} {...props} {...card} />
          ),
        )}
    </div>
  );
}

export function Timeline(props: TimelineProps) {
  const { chat } = props;
  const actions = useChatActions();
  const { run, busy, error } = useRun();
  const entries = timeline(chat);
  const last = chat.messages.at(-1)?.transcript;
  const thinking = chat.activity === 'thinking';
  const streaming = chat.partial || chat.partial_reasoning || last?.state === 'running';
  return (
    <div className="grid gap-6 wrap-anywhere">
      {Array.from({ length: Math.ceil(entries.length / 12) }, (_, index) => (
        <HistoryGroup
          key={entries[index * 12]?.key}
          {...props}
          entries={entries.slice(index * 12, (index + 1) * 12)}
          latest={(index + 1) * 12 >= entries.length}
        />
      ))}
      {chat.partial_reasoning && (
        <Disclosure summary="Thinking…" open>
          <p className="whitespace-pre-wrap text-sm text-muted">{chat.partial_reasoning}</p>
        </Disclosure>
      )}
      {chat.partial && <Markdown text={chat.partial} streaming />}
      {thinking && !streaming && <Loading>Thinking…</Loading>}
      {!!chat.queued?.length && (
        <div className="grid gap-2">
          {chat.queued.map((message, index, queue) => (
            <div
              key={message.id}
              role="group"
              aria-label={`Queued message ${index + 1} of ${queue.length}, not sent`}
              className="group/queued grid gap-1"
            >
              <Message {...props} message={message} queued />
              {props.editing === message.id ? (
                <div className="flex items-center justify-end gap-2 text-sm text-muted">
                  <span>Editing</span>
                  <Button size="sm" variant="ghost" onClick={() => props.onEdit()}>
                    Cancel
                  </Button>
                </div>
              ) : (
                <div className="flex justify-end opacity-0 pointer-coarse:opacity-100 group-hover/queued:opacity-100 group-focus-within/queued:opacity-100 [&_svg]:size-[18px] [&_svg]:shrink-0">
                  <IconButton
                    label="Edit"
                    size="sm"
                    disabled={busy || !!props.editing}
                    onClick={() =>
                      run(async () => {
                        const token = newId();
                        if ((await hold(chat.id, { id: message.id, token })).held)
                          props.onEdit({ ...message, token });
                      })
                    }
                  >
                    {icons.edit}
                  </IconButton>
                  <IconButton
                    label="Remove"
                    size="sm"
                    disabled={busy}
                    onClick={() => run(() => actions.removePending(chat.id, message.id))}
                  >
                    {icons.close}
                  </IconButton>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {chat.error && chat.error !== last?.error && <Notice tone="danger">{chat.error}</Notice>}
    </div>
  );
}
