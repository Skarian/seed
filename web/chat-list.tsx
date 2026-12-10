import React, { useEffect, useState } from 'react';
import type { ChatSummary } from '../shared/contracts/chat.js';
import { markRead, remembered, useChatActions, useChats, useReadReplies } from './chat-api.js';
import { Confirm, ContextMenu } from './overlays.js';
import { useRoute } from './router.js';
import { useMode } from './store.js';
import { Field, IconButton, TextInput, cx, icons } from './ui.js';

// The sidebar's chats: open, rename or delete one, start a new one, and see which have news.

/** A reply counts as read once seen in an open, visible chat. A chat first seen counts as
 *  read, so existing chats never all light up. */
function useUnread(items: ChatSummary[], open?: string) {
  const read = useReadReplies();
  useEffect(() => {
    const visible = document.visibilityState === 'visible';
    const seen = items.filter((item) => !(item.id in read) || (item.id === open && visible));
    const changes = seen.filter((item) => read[item.id] !== item.last_reply_id);
    if (changes.length)
      markRead(Object.fromEntries(changes.map((item) => [item.id, item.last_reply_id])));
  }, [items, open, read]);
  return (item: ChatSummary) => read[item.id] !== undefined && read[item.id] !== item.last_reply_id;
}

function Rename({ chat, onClose }: { chat: ChatSummary; onClose: () => void }) {
  const actions = useChatActions();
  const [title, setTitle] = useState(chat.title);
  return (
    <Confirm
      title="Rename chat"
      action="Save"
      tone="primary"
      disabled={!title.trim()}
      onClose={onClose}
      onConfirm={() => actions.settings(chat.id, { title: title.trim() }).then(() => undefined)}
    >
      <Field label="Chat title">
        <TextInput
          autoFocus
          maxLength={120}
          value={title}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setTitle(event.target.value)}
        />
      </Field>
    </Confirm>
  );
}

export function ChatList({ go }: { go: (path: string) => void }) {
  const mode = useMode();
  const route = useRoute();
  const chats = useChats(mode);
  const actions = useChatActions();
  const items = chats.data ?? [];
  const open = route.page === 'chat' ? route.chatId : undefined;
  const unread = useUnread(items, open);
  const [renaming, setRenaming] = useState<ChatSummary>();
  const [deleting, setDeleting] = useState<ChatSummary>();
  const start = () => {
    remembered.set(`selected.${mode}`, '');
    go('/chat');
    requestAnimationFrame(() => document.getElementById('chat-message')?.focus());
  };
  return (
    <section aria-labelledby="chats-heading" className="mt-6 flex min-h-0 flex-1 flex-col px-2">
      <div className="flex h-8 items-center justify-between pl-2.5">
        <h2 id="chats-heading" className="text-xs font-medium text-subtle">
          Chats
        </h2>
        <IconButton label="New chat" size="sm" onClick={start}>
          {icons.plus}
        </IconButton>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {!items.length && (
          <li className="px-2.5 py-1.5 text-sm text-subtle">Your chats will appear here.</li>
        )}
        {items.map((item) => {
          const working = item.activity !== 'idle';
          const news = !working && unread(item);
          return (
            <li key={item.id}>
              <ContextMenu
                items={[
                  { label: 'Rename', onSelect: () => setRenaming(item) },
                  { label: 'Delete', danger: true, onSelect: () => setDeleting(item) },
                ]}
              >
                <button
                  type="button"
                  aria-label={[
                    `Open chat: ${item.title}`,
                    item.error && 'Needs attention',
                    working ? 'Working' : news && 'Unread',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  aria-current={item.id === open ? 'page' : undefined}
                  onClick={() => go(`/chat?chat=${encodeURIComponent(item.id)}`)}
                  className={cx(
                    'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors hover:bg-hover',
                    item.id === open ? 'bg-selected text-fg' : 'text-muted hover:text-fg',
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{item.title}</span>
                    {item.error && <span className="block text-xs text-warn">Needs attention</span>}
                  </span>
                  {(working || news) && (
                    <span
                      aria-hidden="true"
                      className={cx(
                        'size-2 rounded-full',
                        working ? 'animate-pulse bg-accent' : 'bg-accent-ink',
                      )}
                    />
                  )}
                </button>
              </ContextMenu>
            </li>
          );
        })}
      </ul>
      {renaming && <Rename chat={renaming} onClose={() => setRenaming(undefined)} />}
      {deleting && (
        <Confirm
          title="Delete chat?"
          description="Uploaded and generated media stays in Library. Stop active generation before deleting a chat."
          action="Delete chat"
          onClose={() => setDeleting(undefined)}
          onConfirm={async () => {
            await actions.remove(deleting.id);
            if (remembered.get(`selected.${mode}`) === deleting.id)
              remembered.set(`selected.${mode}`, '');
            if (open === deleting.id) go('/chat');
          }}
        />
      )}
    </section>
  );
}
