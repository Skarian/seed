import React, { Suspense, lazy, useState } from 'react';
import type { ChatDetails, ChatMessage, ChatRevision } from '../../shared/contracts/chat.js';
import { workflowIds } from '../../shared/studio.js';
import { RequestCard } from './chat-cards.js';
import { workflowNames } from './format.js';
import { useAsset } from './library-api.js';
import { content } from './media-files.js';
import { marks } from './organize.js';
import { MediaPreview } from './preview.js';
import { Disclosure, Notice, Spinner, useNow } from './ui.js';

// The conversation: messages in order, each request after the message it answers, and the
// assistant's reply as it streams.

const Markdown = lazy(() =>
  import('./markdown.js').then((module) => ({ default: module.Markdown })),
);
const Reply = ({ text, streaming = false }: { text: string; streaming?: boolean }) => (
  <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}>
    <Markdown text={text} streaming={streaming} />
  </Suspense>
);

export const mentionPattern = /\[([^\]]+)\]\(asset:([^)]+)\)/;
const command = `(?<!\\S)/(?:${workflowIds.join('|')})(?=\\s|$)`;
/** Every chip token, as one capture group for `split`. */
export const tokens = new RegExp(
  `(${command}|\\[[^\\]]+\\]\\(asset:[^)]+\\)|\\[removed reference\\])`,
);
export const commandName = (token: string) => {
  const id = workflowIds.find((item) => `/${item}` === token);
  return id && workflowNames[id];
};

type Card = Omit<React.ComponentProps<typeof RequestCard>, 'chat' | 'onReview'>;
type Entry = { key: string; message?: ChatMessage; card?: Card };
/** Each shown revision goes after the message it answers. One replaced in place shows only
 *  as its successor; one replaced later in the chat stays where it was. */
function timeline(chat: ChatDetails): Entry[] {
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
        const known = at === null || chat.messages.some((item) => item.id === at);
        place(known ? (at ?? null) : 'end', {
          key: `${card.id}:${revision.number}`,
          card: { group, card, revision },
        });
      });
    }
  return [
    ...(after.get(null) ?? []),
    ...chat.messages.flatMap((message) => [
      { key: message.id, message },
      ...(after.get(message.id) ?? []),
    ]),
    ...(after.get('end') ?? []),
  ];
}

/** A user's text with commands as badges and mentions as buttons that open their input. */
function UserText({ text, onOpen }: { text: string; onOpen: (asset: string) => void }) {
  let at = 0;
  return text.split(tokens).map((part) => {
    const key = (at += part.length);
    const [, label, asset] = mentionPattern.exec(part) ?? [];
    if (commandName(part))
      return (
        <span
          key={key}
          className="mr-1 rounded bg-accent-soft px-1.5 text-sm font-medium text-accent-ink"
        >
          {commandName(part)}
        </span>
      );
    if (!asset) return part;
    return (
      <button
        key={key}
        type="button"
        title="Preview input"
        onClick={() => onOpen(asset)}
        className="rounded bg-surface px-1.5 text-sm font-medium"
      >
        {label}
      </button>
    );
  });
}

const duration = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
const tools: Record<string, string> = {
  read_input: 'Inspect input',
  create_request: 'Create request',
  edit_request: 'Edit request',
};
const suffix = (state?: string) =>
  state === 'failed' ? ' · Rejected' : state === 'running' ? '…' : '';
/** What the assistant did in a turn: its reasoning and the tools it called. */
function Transcript({ transcript }: { transcript: NonNullable<ChatMessage['transcript']> }) {
  const running = transcript.state === 'running';
  const now = useNow(1000, running);
  const end = running ? now : Date.parse(transcript.ended_at ?? transcript.started_at);
  const seconds = Math.max(0, Math.round((end - Date.parse(transcript.started_at)) / 1000));
  const verb = running
    ? 'Working…'
    : transcript.state === 'stopped'
      ? 'Stopped after'
      : 'Worked for';
  const lastTool = transcript.steps.map((step) => step.kind).lastIndexOf('tool');
  const steps = transcript.steps.filter((step, index) => step.kind !== 'text' || index < lastTool);
  return (
    <Disclosure
      summary={`${verb} ${duration(seconds)}`}
      open={running || transcript.state === 'failed' || undefined}
    >
      <ol className="grid gap-1.5 border-l border-line pl-3 text-sm text-muted">
        {steps.map((step) => (
          <li key={step.id} className="whitespace-pre-wrap">
            {step.kind === 'tool'
              ? `${tools[step.name ?? ''] ?? step.name ?? 'Tool'}${suffix(step.state)}`
              : step.text}
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

type Open = (assets: string[], initial: string) => void;
function Message({
  chat,
  message,
  onOpen,
}: {
  chat: ChatDetails;
  message: ChatMessage;
  onOpen: Open;
}) {
  const user = message.role === 'user';
  if (message.role === 'event')
    return /^Workflow( turned off\.$|: )/.test(message.text) ? null : (
      <p className="text-center text-sm text-subtle">{message.text}</p>
    );
  const files = message.assets.length > 0 && (
    <div className="flex flex-wrap justify-end gap-1.5">
      {message.assets.map((id) => {
        const kind = chat.asset_manifest.find((item) => item.id === id)?.kind ?? 'image';
        return (
          <button
            key={id}
            type="button"
            aria-label="Preview attachment"
            onClick={() => onOpen(message.assets, id)}
            className="grid size-16 place-items-center overflow-hidden rounded-md bg-sunken text-subtle"
          >
            {kind === 'image' ? (
              <img src={content(id)} alt="" className="size-full object-cover" />
            ) : (
              marks[kind === 'video' ? 'play' : 'audio']
            )}
          </button>
        );
      })}
    </div>
  );
  return (
    <div className={user ? 'ml-auto grid max-w-[85%] justify-items-end gap-2' : 'grid gap-2'}>
      {user && <span className="sr-only">You</span>}
      {message.transcript && <Transcript transcript={message.transcript} />}
      {!message.transcript && message.reasoning_text && (
        <Disclosure summary="Reasoning">
          <p className="whitespace-pre-wrap text-sm text-muted">{message.reasoning_text}</p>
        </Disclosure>
      )}
      {files}
      {user ? (
        <p className="whitespace-pre-wrap break-words rounded-lg rounded-br-sm bg-selected px-3.5 py-2.5">
          <UserText text={message.text} onOpen={(id) => onOpen([id], id)} />
        </p>
      ) : (
        message.text && <Reply text={message.text} />
      )}
      {message.transcript?.error && <Notice tone="danger">{message.transcript.error}</Notice>}
    </div>
  );
}

/** A chat file in the media preview, stepping through the files it was shown with. */
export function AssetPreview({
  ids,
  initial,
  onClose,
}: {
  ids: string[];
  initial: string;
  onClose: () => void;
}) {
  const [id, setId] = useState(initial);
  const asset = useAsset(id);
  const nav = { noun: 'file' as const, index: Math.max(0, ids.indexOf(id)), total: ids.length };
  return (
    <MediaPreview
      label="Conversation asset"
      media={asset.data && { ...asset.data, id, url: content(id) }}
      error={asset.error ? 'This file is no longer available.' : undefined}
      onRetry={() => void asset.refetch()}
      nav={{ ...nav, go: (index) => setId(ids[index] ?? id) }}
      onClose={onClose}
    />
  );
}

export function Timeline(props: {
  chat: ChatDetails;
  onReview: (card: string, revision?: number) => void;
  onOpen: Open;
}) {
  const { chat } = props;
  const last = chat.messages.at(-1)?.transcript;
  const streaming = chat.partial || chat.partial_reasoning || last?.state === 'running';
  return (
    <div className="grid gap-6">
      {timeline(chat).map(({ key, message, card }) =>
        message ? (
          <Message key={key} chat={chat} message={message} onOpen={props.onOpen} />
        ) : (
          card && <RequestCard key={key} chat={chat} {...card} onReview={props.onReview} />
        ),
      )}
      {chat.partial_reasoning && (
        <Disclosure summary="Thinking…" open>
          <p className="whitespace-pre-wrap text-sm text-muted">{chat.partial_reasoning}</p>
        </Disclosure>
      )}
      {chat.partial && <Reply text={chat.partial} streaming />}
      {chat.activity === 'thinking' && !streaming && (
        <p role="status" className="flex items-center gap-2 text-muted">
          <Spinner /> Thinking…
        </p>
      )}
      {chat.error && chat.error !== last?.error && <Notice tone="danger">{chat.error}</Notice>}
    </div>
  );
}
