import { SeedError } from '../../shared/client-failure.js';
import { randomUUID } from 'node:crypto';
import {
  requestMentionPattern,
  type ChatMessage,
  type ChatMessageBody,
  type QueueEdit,
} from '../../shared/contracts/chat.js';
import { bindChatMentions, mentionedRequests, requestScope } from './context.js';
import { now, type ChatStore, type StoredChat } from './store.js';

// Messages persist with the chat. A live editor holds its place only while it renews the lease.
export class ChatQueue {
  private holds = new Map<string, { token: string; timer: NodeJS.Timeout; resume?: () => void }>();
  private store: ChatStore;
  constructor(store: ChatStore) {
    this.store = store;
  }
  message(chat: StoredChat, input: ChatMessageBody): ChatMessage {
    if (!input.text.trim() || input.text.length > 16000)
      throw new SeedError('Write a message of 1–16000 characters.');
    this.store.assertAssets(chat, input.assets);
    const requests = mentionedRequests(chat, input.text);
    const [only] = requests;
    const mentionBindings = bindChatMentions(
      input.text,
      input.mention_bindings,
      this.store.contextAssets(chat, input.assets),
      only && requests.length === 1 ? requestScope(only) : undefined,
    );
    this.store.assertAssets(
      chat,
      mentionBindings.map((b) => b.asset_id),
    );
    return {
      id: randomUUID(),
      role: 'user',
      text: input.text,
      workflow: input.workflow,
      mention_bindings: mentionBindings,
      assets: input.assets,
      created_at: now(),
    };
  }

  ready(chat: StoredChat, resume?: () => void) {
    const batch: ChatMessage[] = [];
    for (const message of chat.queued ?? []) {
      const hold = this.holds.get(message.id);
      if (hold) {
        // Only an attempted turn start can schedule delivery. Stop never tries to start.
        if (!batch.length && resume) hold.resume = resume;
        break;
      }
      // Commands and card mentions select tools at turn start, when resume is supplied.
      const startsTurn = message.workflow || requestMentionPattern.test(message.text);
      if (startsTurn && (!resume || batch.length)) break;
      batch.push(message);
    }
    return batch;
  }
  hold(chat: string, edit: QueueEdit) {
    if (!this.store.get(chat).queued?.some((m) => m.id === edit.id)) return { held: false };
    const existing = this.holds.get(edit.id);
    if (existing && existing.token !== edit.token) throw new SeedError('Already being edited.');
    if (existing) existing.timer.refresh();
    else {
      const timer = setTimeout(() => this.release(edit.id), 180_000).unref();
      this.holds.set(edit.id, { token: edit.token, timer });
    }
    return { held: true };
  }
  unhold(chat: string, edit: QueueEdit) {
    if (
      this.holds.get(edit.id)?.token === edit.token &&
      this.store.get(chat).queued?.some((m) => m.id === edit.id)
    )
      this.release(edit.id);
    return { held: false };
  }
  private release(id: string) {
    const hold = this.holds.get(id);
    if (!hold) return;
    clearTimeout(hold.timer);
    this.holds.delete(id);
    hold.resume?.();
  }
  change(chat: StoredChat, id: string, input?: ChatMessageBody) {
    const index = chat.queued?.findIndex((m) => m.id === id) ?? -1;
    if (!chat.queued || index < 0) return false;
    if (input) {
      // A lapsed hold still saves unless another editor took the message.
      const token = this.holds.get(id)?.token ?? input.edit?.token;
      if (!input.edit || token !== input.edit.token) return false;
      // A new ID invalidates any sampling that began just before the hold.
      chat.queued[index] = this.message(chat, input);
    } else chat.queued.splice(index, 1);
    chat.version++;
    this.store.save(chat);
    this.release(id);
    return true;
  }
  clear(chat?: StoredChat) {
    for (const [id, hold] of this.holds) {
      if (chat && !chat.queued?.some((m) => m.id === id)) continue;
      clearTimeout(hold.timer);
      this.holds.delete(id);
    }
  }
}
