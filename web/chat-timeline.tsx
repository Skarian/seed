import React, { useState } from 'react';
import {
  requestMentionPattern,
  type ChatDetails,
  type ChatMessage,
  type ChatRevision,
} from '../shared/contracts/chat.js';
import { workflowIds } from '../shared/studio.js';
import { RequestCard } from './chat-cards.js';
import { Reply, Transcript } from './chat-transcript.js';
import { ApiError } from './api.js';
import { workflowNames } from './format.js';
import { useAsset } from './library-api.js';
import { MediaThumb, content, thumbnail } from './media-files.js';
import { MediaPreview } from './preview.js';
import { Badge, badgeClass, Disclosure, Loading, Notice } from './ui.js';

// The conversation: messages in order, each request after the message it answers, and the
// assistant's reply as it streams.

export const mentionPattern = /\[([^\]]+)\]\(asset:([^)]+)\)/;
const commandPattern = `(?<!\\S)/(?:${workflowIds.join('|')})(?=\\s|$)`;
/** Every chip token, as one capture group for `split`. */
export const tokens = new RegExp(
  `(${commandPattern}|\\[[^\\]]+\\]\\((?:asset|request):[^)]+\\)|\\[removed reference\\])`,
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

export function requestChip(chat: ChatDetails | undefined, id: string) {
  const card = chat?.groups.flatMap((group) => group.cards).find((item) => item.id === id);
  const revision = card?.revisions.at(-1);
  const asset =
    revision?.request.references?.[0]?.asset_id ??
    chat?.jobs.find((job) => revision?.job_ids.includes(job.id) && job.outputs.length)?.outputs[0];
  return {
    label: card ? workflowNames[card.workflow] : 'Request',
    image: asset && thumbnail(asset),
  };
}

/** A user's text with commands as badges, and mentions as buttons that open their input or
 *  request. */
function UserText(props: {
  chat: ChatDetails;
  text: string;
  onOpen: (asset: string) => void;
  onReview: (card: string) => void;
}) {
  let at = 0;
  return props.text.split(tokens).map((part) => {
    const key = (at += part.length);
    const [, label, asset] = mentionPattern.exec(part) ?? [];
    const [, , card] = requestMentionPattern.exec(part) ?? [];
    const command = commandName(part);
    if (command)
      return (
        <Badge key={key} tone="accent">
          {command}
        </Badge>
      );
    const id = card || asset;
    if (!id) return part;
    const request = card && requestChip(props.chat, card);
    return (
      <button
        key={key}
        type="button"
        title={card ? 'Review request' : 'Preview input'}
        onClick={() => (card ? props.onReview(card) : props.onOpen(id))}
        className={badgeClass()}
      >
        {request && request.image && (
          <img alt="" src={request.image} className="size-4 rounded-full object-cover" />
        )}
        {request ? request.label : label}
      </button>
    );
  });
}

type Open = (assets: string[], initial: string) => void;
function Message(props: {
  chat: ChatDetails;
  message: ChatMessage;
  onOpen: Open;
  onReview: (card: string) => void;
}) {
  const { chat, message, onOpen } = props;
  const user = message.role === 'user';
  if (message.role === 'event')
    return /^Workflow( turned off\.$|: )/.test(message.text) ? null : (
      <p className="text-center text-sm text-subtle">{message.text}</p>
    );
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
          <UserText
            chat={chat}
            text={message.text}
            onOpen={(id) => onOpen([id], id)}
            onReview={props.onReview}
          />
        </p>
      ) : (
        message.text && <Reply text={message.text} />
      )}
    </div>
  );
}

/** A chat file in the media preview, stepping through the files it was shown with. */
export function AssetPreview(props: { ids: string[]; initial: string; onClose: () => void }) {
  const { ids } = props;
  const [id, setId] = useState(props.initial);
  const asset = useAsset(id);
  const gone = asset.error instanceof ApiError && asset.error.status === 404;
  const nav = { noun: 'file' as const, index: Math.max(0, ids.indexOf(id)), total: ids.length };
  return (
    <MediaPreview
      label="Conversation asset"
      media={asset.data && { ...asset.data, id, url: content(id) }}
      error={
        gone
          ? 'This file is no longer available.'
          : asset.error
            ? 'Could not load this file. Please try again.'
            : undefined
      }
      onRetry={gone ? undefined : () => void asset.refetch()}
      nav={{ ...nav, go: (index) => setId(ids[index] ?? id) }}
      onClose={props.onClose}
    />
  );
}

export function Timeline(props: {
  chat: ChatDetails;
  onReview: (card: string, revision?: number) => void;
  onMention: (card: string) => void;
  onOpen: Open;
  onStop?: () => void;
}) {
  const { chat } = props;
  const last = chat.messages.at(-1)?.transcript;
  const streaming = chat.partial || chat.partial_reasoning || last?.state === 'running';
  return (
    <div className="grid gap-6 wrap-anywhere">
      {timeline(chat).map(({ key, message, card }) =>
        message ? (
          <Message
            key={key}
            chat={chat}
            message={message}
            onOpen={props.onOpen}
            onReview={props.onReview}
          />
        ) : (
          card && <RequestCard key={key} {...props} {...card} />
        ),
      )}
      {chat.partial_reasoning && (
        <Disclosure summary="Thinking…" open>
          <p className="whitespace-pre-wrap text-sm text-muted">{chat.partial_reasoning}</p>
        </Disclosure>
      )}
      {chat.partial && <Reply text={chat.partial} streaming />}
      {chat.activity === 'thinking' && !streaming && <Loading>Thinking…</Loading>}
      {chat.error && chat.error !== last?.error && <Notice tone="danger">{chat.error}</Notice>}
    </div>
  );
}
