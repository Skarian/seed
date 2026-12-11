import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  CardRepeatBody,
  ChatCard,
  ChatRevision,
  ChatMessageBody,
  ChatSettings,
  ChatView,
} from '../../shared/contracts/chat.js';
import type { Mode } from '../../shared/contracts/common.js';
import type { StudioPaths } from '../core/storage.js';
import { errorMessage } from '../core/http.js';
import { cancelIntent } from '../core/db.js';
import { seeds } from '../requests/workflows.js';
import type { Jobs } from '../jobs/jobs.js';
import { chatCredential } from './credentials.js';
import {
  allCards,
  assetIds,
  ChatStore,
  endRunning,
  latest,
  moveGroup,
  now,
  openGroup,
  type ChatUpdate,
  type StoredChat,
} from './store.js';
import { ChatTurns } from './turn.js';

const terminal = ['completed', 'failed', 'cancelled'];

/** Chats: their messages, agent turns and the review of the requests the agent prepares. */
export class Chats {
  private store: ChatStore;
  private db: Database.Database;
  private paths: StudioPaths;
  private jobs: Jobs;
  private preparing = new Set<string>();
  private turns: ChatTurns;
  constructor(db: Database.Database, paths: StudioPaths, jobs: Jobs, transport?: typeof fetch) {
    this.store = new ChatStore(db, paths, jobs);
    this.db = db;
    this.paths = paths;
    this.jobs = jobs;
    this.store.recover();
    this.turns = new ChatTurns(this.store, transport);
  }
  subscribe(id: string, listener: (update: ChatUpdate) => void) {
    return this.store.subscribe(id, listener);
  }
  private activeJobs(chat: ChatView) {
    return this.store.chatJobs(chat).filter((job) => !terminal.includes(job.state));
  }
  private generating(chat: ChatView) {
    return this.activeJobs(chat).some(
      (job) =>
        !['needs_attention', 'blocked'].includes(job.state) &&
        !job.recovery_blocked &&
        !cancelIntent(this.db, job.id),
    );
  }
  private working(id: string) {
    return this.turns.running(id) || this.preparing.has(id);
  }
  private busy(chat: ChatView) {
    return this.working(chat.id) || this.generating(chat);
  }
  private checkVersion(chat: ChatView, version: number) {
    if (chat.version !== version)
      throw Error('Chat changed in another tab. Refresh and send again.');
  }
  private commit(chat: StoredChat) {
    chat.version++;
    this.store.save(chat);
    return this.view(chat.id);
  }
  view(id: string) {
    return this.details(this.store.get(id));
  }
  /** A chat as routes return it: its activity now, its attached files, jobs and cost. */
  private details(chat: StoredChat) {
    const { runs, ...view } = chat;
    view.activity = this.turns.running(chat.id)
      ? 'thinking'
      : this.preparing.has(chat.id)
        ? 'preparing'
        : this.generating(chat)
          ? 'generating'
          : 'idle';
    this.store.collectOutputs(chat);
    return {
      ...view,
      asset_manifest: this.store.contextAssets(chat),
      jobs: this.store.chatJobs(chat).map((job) => this.jobs.publicJob(job)),
      accounting: [...runs.flatMap((run) => run.accounting), ...(chat.title_accounting ?? [])],
    };
  }
  list(mode: Mode) {
    return this.store
      .all(mode)
      .map((chat) => this.details(chat))
      .map((c) => ({
        id: c.id,
        title: c.title,
        last_reply_id: c.messages.filter((m) => m.role === 'assistant').at(-1)?.id ?? '',
        activity: c.activity,
        error:
          c.error ??
          c.groups.find((g) => g.state === 'reviewing' && g.submission_error)?.submission_error ??
          c.jobs.find((j) => j.state === 'failed')?.error,
        status: c.jobs.some((j) => j.state === 'failed')
          ? 'Failed'
          : c.jobs.length && c.jobs.every((j) => terminal.includes(j.state))
            ? 'Completed'
            : '',
        updated_at: c.updated_at,
      }))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }
  create(mode: Mode) {
    const id = randomUUID();
    this.store.save({
      id,
      mode,
      title: 'New chat',
      workflow: null,
      version: 0,
      epoch: 0,
      reasoning: true,
      messages: [],
      groups: [],
      assets: [],
      runs: [],
      activity: 'idle',
      error: null,
      created_at: now(),
      updated_at: now(),
    });
    return this.view(id);
  }
  settings(id: string, version: number, values: Omit<ChatSettings, 'version'>) {
    const chat = this.store.get(id);
    this.checkVersion(chat, version);
    if (this.busy(chat)) throw Error('Stop this chat before changing its settings.');
    // The route schema bounds the title length and the workflow choices.
    if (values.title !== undefined) {
      if (!values.title.trim()) throw Error('Choose a title of 1–120 characters.');
      chat.title = values.title.trim();
      chat.title_manual = true;
    }
    if (values.workflow !== undefined) chat.workflow = values.workflow;
    if (values.reasoning !== undefined) chat.reasoning = values.reasoning;
    return this.commit(chat);
  }
  delete(id: string) {
    const chat = this.store.get(id);
    if (this.busy(chat)) throw Error('Stop generation before deleting this chat, then try again.');
    if (this.activeJobs(chat).length)
      throw Error(
        'Remote cancellation or output saving is still pending. Check the worker status and try deletion after it settles.',
      );
    this.turns.abortTitle(id);
    this.db.prepare('DELETE FROM chats WHERE id=?').run(id);
  }
  stop(id: string) {
    this.turns.abortTitle(id);
    const chat = this.store.get(id);
    chat.epoch++;
    chat.version++;
    chat.activity = 'idle';
    endRunning(chat, 'stopped', 'stopped');
    for (const group of chat.groups) if (group.state !== 'released') moveGroup(group, 'stopped');
    this.db.transaction(() => {
      this.jobs.stopJobs(this.store.jobIds(chat));
      this.store.save(chat);
    })();
    this.turns.abort(id);
    return this.view(id);
  }
  send(id: string, input: ChatMessageBody) {
    const chat = this.store.get(id);
    this.checkVersion(chat, input.version);
    if (this.busy(chat)) throw Error('This chat is busy. Stop it before sending another message.');
    if (!input.text.trim() || input.text.length > 16000)
      throw Error('Write a message of 1–16000 characters.');
    const key = chatCredential(this.paths);
    if (!key) throw Error('Add your OpenRouter key in Admin → Credentials.');
    this.store.collectOutputs(chat);
    this.store.assertAssets(chat, input.assets);
    for (const asset of input.assets) if (!chat.assets.includes(asset)) chat.assets.push(asset);
    const target = input.card_id
      ? openGroup(chat)?.cards.find((c) => c.id === input.card_id)
      : undefined;
    if (input.card_id && (!target || latest(target).number !== input.revision))
      throw Error('This card changed or already started. Refresh it.');
    if (target && target.workflow !== chat.workflow)
      throw Error('Switch to this card’s workflow before sending feedback.');
    if (input.attach_request && !target) throw Error('Choose the request to attach.');
    this.turns.start(chat, input, key, target);
    return this.view(id);
  }
  revise(id: string, cardId: string, number: number, raw: object) {
    const chat = this.store.get(id);
    if (this.working(id)) throw Error('Wait for the request to finish preparing.');
    const group = openGroup(chat),
      card = group?.cards.find((c) => c.id === cardId);
    if (!group || !card || latest(card).number !== number)
      throw Error('Request changed or already started.');
    this.store.amend(
      chat,
      card,
      this.store.request(chat, card.workflow, raw, latest(card).request),
    );
    delete group.submission_error;
    return this.commit(chat);
  }
  async decide(id: string, cardId: string, number: number, decision: 'approved' | 'denied') {
    const chat = this.store.get(id);
    if (this.working(id)) throw Error('Wait for this chat to finish.');
    const group = openGroup(chat),
      card = group?.cards.find((c) => c.id === cardId);
    if (!group || group.state !== 'reviewing' || !card || latest(card).number !== number)
      throw Error('Review the current completed proposal.');
    const revision = latest(card);
    if (decision === 'approved' && !revision.approved_snapshot) {
      revision.notes = this.store.notes(chat, revision.request);
      revision.request.resolved_seeds = seeds(revision.request);
      revision.approved_snapshot = true;
    }
    if (revision.decision !== decision) delete group.submission_error;
    revision.decision = decision;
    const settled = group.cards.every((c) => latest(c).decision !== 'undecided'),
      prepare = settled && group.cards.some((c) => latest(c).decision === 'approved');
    if (settled) {
      delete group.submission_error;
      chat.activity = prepare ? 'preparing' : 'idle';
      if (!prepare) moveGroup(group, 'released');
    }
    // Persist the handoff together with the final decision, before any async work.
    chat.version++;
    this.store.save(chat);
    if (prepare) await this.release(id, group.id, chat.epoch);
    return this.view(id);
  }
  private async release(id: string, groupId: string, epoch: number) {
    this.preparing.add(id);
    try {
      await this.jobs.serialize(async () => {
        const chat = this.store.get(id),
          group = chat.groups.find((g) => g.id === groupId);
        if (chat.epoch !== epoch || group?.state !== 'reviewing') return;
        const staged: Array<[ChatRevision, Awaited<ReturnType<Jobs['prepareSubmission']>>]> = [];
        for (const card of group.cards.filter((c) => latest(c).decision === 'approved')) {
          const revision = latest(card);
          this.store.assertAssets(chat, assetIds(revision.request));
          const submission = await this.jobs.prepareSubmission(
            revision.request,
            `${group.id}-${card.id}-${revision.number}`,
            {
              chat_id: id,
              card_id: card.id,
              revision: revision.number,
              ...(revision.source_job_id ? { job_id: revision.source_job_id } : {}),
            },
          );
          staged.push([revision, submission]);
        }
        // Recheck approval after asynchronous media preparation.
        const final = this.store.get(id);
        if (final.epoch !== chat.epoch || final.version !== chat.version)
          throw Error('Review was stopped or changed.');
        this.db.transaction(() => {
          for (const [revision, submission] of staged)
            revision.job_ids = submission.commit().jobs.map((j) => j.id);
          moveGroup(group, 'released');
          chat.activity = 'idle';
          delete group.submission_error;
          // A new version, so a read taken while preparing cannot replace the accepted jobs.
          chat.version++;
          this.store.save(chat);
        })();
      });
    } catch (error) {
      const chat = this.store.get(id),
        group = chat.groups.find((g) => g.id === groupId);
      if (chat.epoch === epoch && group?.state === 'reviewing') {
        group.submission_error = errorMessage(error);
        chat.activity = 'idle';
        chat.version++;
        this.store.save(chat);
      }
    } finally {
      // Keep the guard until stopped preparation drains; its finally must not clear a newer attempt.
      this.preparing.delete(id);
    }
  }
  /** Opens a review group holding one new card. */
  private propose(chat: StoredChat, card: Omit<ChatCard, 'id'>) {
    chat.groups.push({
      id: randomUUID(),
      after_message_id: chat.messages.at(-1)?.id ?? null,
      workflow: card.workflow,
      state: 'reviewing',
      cards: [{ id: randomUUID(), ...card }],
    });
    return this.commit(chat);
  }
  branch(jobIds: string[], fresh: boolean, draft = false) {
    if (!jobIds.length || jobIds.length > 16 || new Set(jobIds).size !== jobIds.length)
      throw Error('Choose one request to branch.');
    const originals = jobIds.map((id) => {
      const job = this.jobs.open(id);
      if (!job) throw Error('Job no longer available.');
      return job;
    });
    const [original] = originals;
    if (!original || originals.some((j) => j.submission_id !== original.submission_id))
      throw Error('Choose outputs from one request.');
    return this.db.transaction(() => {
      const chat = original.source?.chat_id
        ? this.store.get(original.source.chat_id)
        : this.store.get(this.create(original.request.mode).id);
      if (this.working(chat.id) || openGroup(chat))
        throw Error('Resolve or stop current proposals in the original chat first.');
      const request = {
        ...original.request,
        count: originals.length,
        seed: fresh ? 'random' : original.seed,
        resolved_seeds: fresh ? undefined : originals.map((j) => j.seed),
      };
      chat.assets = [...new Set([...chat.assets, ...assetIds(request)])];
      chat.workflow = request.workflow;
      return this.propose(chat, {
        workflow: request.workflow,
        ...(draft ? { timeline_start: 2 } : {}),
        revisions: [{ ...this.store.revision(chat, request, 1), source_job_id: original.id }],
      });
    })();
  }
  private pastRevision(id: string, cardId: string, number: number) {
    const chat = this.store.get(id);
    if (this.working(id) || openGroup(chat))
      throw Error('Resolve or stop current proposals first.');
    const card = allCards(chat).find((c) => c.id === cardId),
      revision = card?.revisions.find((r) => r.number === number);
    if (!card || !revision) throw Error('Revision not found.');
    return { chat, card, revision };
  }
  repeat(id: string, cardId: string, body: CardRepeatBody) {
    const { fresh, failed_only: failedOnly, job_id: jobId } = body;
    const { chat, card, revision } = this.pastRevision(id, cardId, body.revision);
    const originals = revision.job_ids
      .flatMap((job) => this.jobs.get(job) ?? [])
      .filter((j) => (!failedOnly || j.state === 'failed') && (!jobId || j.id === jobId));
    if (jobId && !originals.length) throw Error('Output not found in this request.');
    if (failedOnly && !originals.length) throw Error('No definitively failed jobs to retry.');
    const [first] = originals;
    const request = {
      ...revision.request,
      count: originals.length || revision.request.count,
      seed: fresh ? 'random' : jobId && first ? first.seed : revision.request.seed,
      resolved_seeds: !fresh && originals.length ? originals.map((j) => j.seed) : undefined,
    };
    return this.propose(chat, {
      workflow: card.workflow,
      revisions: [this.store.revision(chat, request, 1)],
    });
  }
  restore(id: string, cardId: string, number: number, raw: object) {
    const { chat, card, revision } = this.pastRevision(id, cardId, number);
    const request = this.store.request(chat, card.workflow, raw, revision.request);
    const next = latest(card).number + 1;
    return this.propose(chat, {
      timeline_start: next,
      workflow: card.workflow,
      revisions: [...card.revisions, this.store.revision(chat, request, next)],
    });
  }
  async close() {
    await this.turns.stopTitles();
    for (const id of this.turns.active()) this.stop(id);
    await this.turns.settled();
  }
}
