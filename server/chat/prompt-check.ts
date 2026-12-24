import { requestMentionPattern } from '../../shared/contracts/chat.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import { imageRequest } from '../requests/workflows.js';
import { chatMentions } from '../../shared/chat-mentions.js';
import { inputLabels } from '../../shared/reference-labels.js';
import { checkSystem, restoreSystem } from './prompts.js';
import { createChatAgent, finalText, type ReportUsage } from './provider.js';
import type { ChatStore, StoredChat } from './store.js';

const label = /<[^>]+>|\[\[[^\]]+\]\]/g;
/** Compared by stem, so "stirs" still counts as "stirring". */
const stems = (text: string) =>
  (
    text
      .toLowerCase()
      .replace(label, ' ')
      .match(/[a-z0-9]{3,}/g) ?? []
  )
    .filter(
      (w) => !/^(the|and|with|his|her|its|their|from|into|over|both|for|are|has|have)$/.test(w),
    )
    .map((w) => w.slice(0, 5));
/** A thing the user says is not there, which the prompt asked for (and a new one drops). */
export function absentThing(said: string, before: string, after = '') {
  const [, thing] =
    /\b(?:there(?:'s|’s| is| are|s) no|(?:can'?t|can’t|don'?t|don’t) see (?:the|a|any|his|her|their)?|where(?:'s|’s|s| is| are| did) (?:the|his|her|their)?|missing (?:the|a|his|her|their)?)\s*((?:\w+\s?){1,3})/i.exec(
      said,
    ) ?? [];
  const had = new Set(stems(before)),
    has = new Set(stems(after));
  return thing?.match(/\w+/g)?.find((word) => stems(word).some((s) => had.has(s) && !has.has(s)));
}

/** Corrects a drafted prompt before it is saved. Returns the draft when the check fails. */
export type PromptCheck = (
  chat: StoredChat,
  request: GenerationRequest,
  before: string | undefined,
  signal?: AbortSignal,
) => Promise<string>;
const marks = /<(?:Picture|Video|Audio|Subject) \d+>|\[Shot \d+\]|<d>.*?<\/d>|"[^"\n]+"/g;
const marksOf = (text: string) => (text.match(marks) ?? []).sort().join('\n');
const plain = (text: string) =>
  chatMentions(text)
    .reduce((t, m) => t.replaceAll(m.token, m.label), text)
    .replace(new RegExp(requestMentionPattern, 'g'), '')
    .trim();

/** The parts of a prompt a rewrite no longer has. */
function missingParts(before: string, after: string) {
  const kept = new Set(stems(after));
  return before
    .replace(label, ' ')
    .split(/[,.;:\n]+|\s(?=(?:with|while|and|on|in|wearing|holding)\s)/)
    .map((part) => part.trim())
    .flatMap((part) => {
      const gone = (part.replace(/[^\w\s-]/g, '').match(/[\w-]+/g) ?? []).filter((word) =>
        stems(word).some((stem) => !kept.has(stem)),
      );
      return gone.length ? [`${gone.join(' ')} (from "${part}")`] : [];
    });
}
/** Sentences that say what is not there. A model tends to draw it. */
const absences = (text: string) =>
  text
    .split(/(?<=[.!?])\s+/)
    .filter(
      (s) => !s.includes('<d>') && /\b(no|not|without|never|nobody|nothing)\b|n['’]t\b/i.test(s),
    );
const camera = /\b(shot|angle|view|close-up|eye level|lens|camera)\b/i;
function checkInput(
  store: ChatStore,
  chat: StoredChat,
  runId: string,
  request: GenerationRequest,
  before?: string,
) {
  const said = chat.messages.filter((m) => m.id !== runId && m.role !== 'event');
  const last = said.map((m) => m.role).lastIndexOf('assistant');
  const notes = said.slice(last + 1).map((m) => plain(m.text));
  // A change is judged against its own version. Earlier messages can belong to other versions.
  const chosen = said.slice(last + 1).some((m) => requestMentionPattern.test(m.text));
  const earlier = chosen ? [] : said.slice(Math.max(0, before ? last : last - 3), last + 1);
  const labels = inputLabels(request.references ?? []);
  const jobs = request.references?.length ? store.chatJobs(chat) : [];
  const inputs = (request.references ?? []).map((ref) => {
    const made = jobs.find((job) => job.outputs.includes(ref.asset_id))?.request.prompt;
    return `${labels.get(ref.id) ?? ref.role} (${ref.role} ${ref.kind}): ${made ? 'made from this prompt: ' + made : 'uploaded by the user. The assistant saw it and you cannot, so trust what the draft says about it'}`;
  });
  const chosenLoras = store
    .eligibleLoras(request.mode, request.workflow)
    .filter((l) => request.loras?.some((selection) => selection.id === l.id));
  const loras = chosenLoras.map(
    (l) => `${l.name}, trigger words: ${(l.trigger_words ?? []).join(', ') || 'none'}`,
  );
  const missing = before ? missingParts(before, request.prompt) : [];
  const absent = before && absentThing(notes.join('\n'), before);
  const input = [
    earlier.length &&
      'EARLIER IN THE CHAT, for context only:\n' +
        earlier.map((m) => `${m.role}: ${plain(m.text).slice(0, 600)}`).join('\n'),
    before ? 'CURRENT PROMPT:\n' + before : 'CURRENT PROMPT: none, this is a new request.',
    inputs.length && 'INPUTS:\n' + inputs.join('\n'),
    loras.length && 'LORAS IN USE:\n' + loras.join('\n'),
    "THE USER'S NOTES, in order:\n" + notes.map((note, i) => `${i + 1}. ${note}`).join('\n'),
    absent &&
      `The user is saying that "${absent}" is missing from the finished result. They want it. It must be in the corrected prompt.`,
    missing.length && 'WORDS THE DRAFT NO LONGER HAS:\n' + missing.join('\n'),
    'DRAFT:\n' + request.prompt,
  ];
  return { notes, absent, input, chosenLoras };
}
export function promptCheck(
  store: ChatStore,
  options: { apiKey: string; fetch?: typeof fetch; onAccounting: ReportUsage },
  runId: string,
): PromptCheck {
  // Request tools run sequentially. Bound the total extra wait even for a long batch.
  let remaining = 90_000;

  return async (chat, request, before, signal) => {
    const { notes, absent, input, chosenLoras } = checkInput(store, chat, runId, request, before);
    /** One focused pass over the prompt. Input labels, shots, spoken lines and quoted text are
     * exact; a pass that loses one, or fails, is not used. */
    const pass = async (system: () => string, text: string, prompt: string) => {
      if (signal?.aborted || remaining <= 0) return undefined;
      const start = performance.now();
      const deadline = AbortSignal.timeout(Math.min(30_000, remaining));
      const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        const systemPrompt = system();
        const agent = createChatAgent({ ...options, systemPrompt });
        const abort = () => agent.abort();
        stop.addEventListener('abort', abort, { once: true });
        try {
          await agent.prompt(text);
        } finally {
          stop.removeEventListener('abort', abort);
        }
        if (stop.aborted) return undefined;
        const reply = finalText(agent, 'The prompt check did not complete.');
        const at = reply.lastIndexOf('PROMPT:');
        const fixed = at < 0 ? '' : reply.slice(at + 7).replace(/^[\s*`]+|[\s`]+$/g, '');
        return fixed.length > prompt.length / 3 &&
          marksOf(fixed) === marksOf(prompt) &&
          !(before && absentThing(notes.join('\n'), before, fixed))
          ? fixed
          : undefined;
      } catch {
        return undefined;
      } finally {
        remaining -= Math.ceil(performance.now() - start);
      }
    };
    const corrected = await pass(
      () => checkSystem(store.paths, request.workflow),
      input.filter(Boolean).join('\n\n'),
      request.prompt,
    );
    const checked = corrected ?? request.prompt;
    // Details that are gone although the note does not mention them, unless the camera changed.
    const lost = before ? missingParts(before, checked) : [];
    const named = new Set(stems(notes.join(' ')));
    const gone =
      absent || lost.some((part) => camera.test(part))
        ? []
        : lost.filter((part) => !stems(part).some((stem) => named.has(stem)));
    const negative = absences(checked);
    const prompt =
      corrected && (gone.length || negative.length)
        ? ((await pass(
            () => restoreSystem(store.paths),
            [
              'OLD PROMPT:\n' + (before ?? 'none'),
              "THE USER'S NOTES:\n" + notes.join('\n'),
              'NEW PROMPT:\n' + checked,
              'GONE:\n' + (gone.join('\n') || 'nothing'),
              'ABSENT:\n' + (negative.join('\n') || 'nothing'),
            ].join('\n\n'),
            checked,
          )) ?? checked)
        : checked;
    // A LoRA does nothing without its trigger words.
    const triggers = chosenLoras
      .flatMap((l) => (l.trigger_words ?? []).slice(0, 1))
      .filter((word) => !prompt.toLowerCase().includes(word.toLowerCase()));
    const final =
      triggers.length && request.workflow === 'text-to-image'
        ? triggers.join(', ') + ', ' + prompt
        : prompt;
    try {
      return imageRequest({ ...request, prompt: final }).prompt;
    } catch {
      return request.prompt;
    }
  };
}
