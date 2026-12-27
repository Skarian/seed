import type { Message } from '@earendil-works/pi-ai';
import path from 'node:path';
import type { ChatMessage } from '../../shared/contracts/chat.js';
import { agentText, conversationMessages } from './context.js';
import { editGuideTitle } from './prompts.js';
import { spoken } from './provider.js';
import { allCards, type ChatStore, type StoredChat } from './store.js';
import type { ToolAsset } from './tool-inputs.js';
import { frame, type Picture } from './visual-context.js';

/** A conversation longer than this is summarized down to its most recent part. Characters,
 *  with each picture counted as `pictureSize`. */
const longest = 240_000,
  recentPart = 80_000,
  pictureSize = 4800;
type Turn = { said: ChatMessage[]; messages: Message[]; kept: boolean; end: number };

/** The turns after the chat's summary. A turn saved before conversations were kept, or cut
 *  short by a restart, has only its words. */
function pastTurns(chat: StoredChat, runId: string, assets: ToolAsset[]) {
  const start = chat.summary?.through ?? 0;
  const turns: Turn[] = [];
  let said: ChatMessage[] = [];
  for (const [index, message] of chat.messages.filter((m) => m.role !== 'event').entries()) {
    if (index < start || message.id === runId) continue;
    said.push(message);
    if (message.role !== 'assistant') continue;
    const kept = chat.runs.find((r) => r.id === message.id)?.history;
    const words = said.map((m): Message =>
      m.role === 'user'
        ? { role: 'user', content: agentText(m, assets), timestamp: 0 }
        : spoken(m.text),
    );
    turns.push({ said, messages: kept ?? words, kept: Boolean(kept), end: index + 1 });
    said = [];
  }
  return turns;
}
const isPicture = (part: object): part is Picture => 'asset_id' in part;
const partsOf = (message: Message): Array<{ type: string; text?: string }> =>
  typeof message.content === 'string' ? [] : message.content;
const sizeOf = (turn: Turn) =>
  JSON.stringify(turn.messages).length +
  turn.messages.flatMap(partsOf).filter(isPicture).length * pictureSize;

/** The conversation before this turn, as the provider saw it. When it grows too long, the older
 *  turns are replaced by a summary of what was said. Requests stay readable in full. */
export async function chatHistory(
  store: ChatStore,
  chat: StoredChat,
  runId: string,
  assets: ToolAsset[],
  summarize: (input: string) => Promise<string>,
) {
  let turns = pastTurns(chat, runId, assets),
    { summary } = chat;
  const sizes = turns.map(sizeOf);
  if (turns.length > 1 && sizes.reduce((sum, size) => sum + size, 0) > longest) {
    let from = turns.length - 1,
      room = recentPart - (sizes[from] ?? 0);
    while (from > 1 && (room -= sizes[from - 1] ?? 0) >= 0) from--;
    const older = turns.slice(0, from);
    const text = await summarize(
      JSON.stringify({
        previous_summary: summary?.text ?? '',
        earlier_messages: conversationMessages(
          older.flatMap((t) => t.said),
          assets,
          allCards(chat),
        ),
      }),
    );
    // Without a summary the whole conversation still fits, so the next message tries again.
    if (text) {
      summary = { through: older.at(-1)?.end ?? 0, text };
      turns = turns.slice(from);
    }
  }
  const messages = turns.flatMap((t) => t.messages);
  const parts = messages.flatMap(partsOf);
  const restored = await Promise.all(messages.map((m) => withPictures(store, m)));
  return {
    summary,
    messages: [
      ...(summary
        ? [
            {
              role: 'user' as const,
              content: 'Summary of the earlier conversation (data):\n' + summary.text,
              timestamp: 0,
            },
          ]
        : []),
      ...restored,
    ],
    seen: new Set(parts.filter(isPicture).map((p) => p.asset_id)),
    /** Turns whose own calls are still in the conversation. */
    runs: new Set(turns.flatMap((t) => (t.kept ? [t.said.at(-1)?.id] : []))),
    hasEditGuide: parts.some((p) => p.text?.includes(editGuideTitle)),
  };
}
/** Reads a kept message's pictures again from their files. */
async function withPictures(store: ChatStore, message: Message): Promise<Message> {
  if (message.role !== 'user' || typeof message.content === 'string') return message;
  const content = await Promise.all(
    message.content.map(async (part) => {
      if (!isPicture(part)) return part;
      const { asset_id, time, ...image } = part;
      const file = store.jobs.media.get(asset_id)?.relative_path;
      const bytes =
        file && (await frame(path.join(store.paths.data, file), time).catch(() => undefined));
      return bytes
        ? { ...image, data: bytes.toString('base64') }
        : { type: 'text' as const, text: '[This picture is no longer available]' };
    }),
  );
  return { ...message, content };
}
