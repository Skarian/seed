import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  CardRepeatBody,
  ChatCard,
  ChatMessageBody,
  ChatSettings,
  ChatView,
} from '../../shared/contracts/chat.js';
import { revising } from '../../shared/contracts/chat.js';
import type { Mode } from '../../shared/contracts/common.js';
import type { StudioPaths } from '../core/storage.js';
import { SeedError } from '../../shared/client-failure.js';
import { errorMessage } from '../core/http.js';
import { cancelIntent } from '../core/db.js';
import { seeds } from '../requests/workflows.js';
import type { Jobs } from '../jobs/jobs.js';
import { chatCredential } from './credentials.js';
import {
  addCard,
  allCards,
  assetIds,
  ChatStore,
  endRunning,
  latest,
  review,
  settle,
  now,
  openGroup,
  type ChatUpdate,
  type StoredChat,
} from './store.js';
import { ChatTurns } from './turn.js';

const terminal = ['completed', 'failed', 'cancelled'];

const startFailed = 'Could not start this request. Check the inputs and retry.';
const waitForTurn = 'Wait for the current turn or request preparation to finish, then send again.';
/** Chats: their messages, agent turns and the review of the requests the agent prepares. */
export class Chats {
  private store: ChatStore;
  private db: Database.Database;
  private paths: StudioPaths;
  private jobs: Jobs;
  private preparing = new Map<string, Promise<void>>();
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
  private generating(jobs: ReturnType<ChatStore['chatJobs']>) {
    return jobs.some(
      (job) =>
        ![...terminal, 'needs_attention', 'blocked'].includes(job.state) &&
        !job.recovery_blocked &&
        !cancelIntent(this.db, job.id),
    );
  }
  private working(id: string) {
    return this.turns.running(id) || this.preparing.has(id);
  }
  private checkVersion(chat: ChatView, version: number) {
    if (chat.version !== version)
      throw new SeedError('Chat changed in another tab. Refresh and send again.');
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
    const jobs = this.store.chatJobs(chat);
    this.store.collectOutputs(chat, jobs);
    const { runs, ...view } = chat;
    return {
      ...view,
      activity: this.activity(chat.id, jobs),
      asset_manifest: this.store.contextAssets(
        chat,
        chat.queued?.flatMap((m) => m.assets),
      ),
      jobs: jobs.map((job) => this.jobs.publicJob(job)),
      accounting: [...runs.flatMap((run) => run.accounting), ...(chat.title_accounting ?? [])],
    };
  }
  private activity(id: string, jobs: ReturnType<ChatStore['chatJobs']>): ChatView['activity'] {
    return this.turns.running(id)
      ? 'thinking'
      : this.preparing.has(id)
        ? 'preparing'
        : this.generating(jobs)
          ? 'generating'
          : 'idle';
  }
  list(mode: Mode) {
    return this.store
      .all(mode)
      .map((chat) => ({ chat, jobs: this.store.chatJobs(chat) }))
      .map(({ chat: c, jobs }) => ({
        id: c.id,
        title: c.title,
        last_reply_id: c.messages.filter((m) => m.role === 'assistant').at(-1)?.id ?? '',
        activity: this.activity(c.id, jobs),
        error:
          c.error ??
          c.groups
            .flatMap((g) => (g.state === 'reviewing' ? g.cards.map(latest) : []))
            .find((r) => r.start_error)?.start_error ??
          jobs.find((j) => j.state === 'failed')?.error,
        status: jobs.some((j) => j.state === 'failed')
          ? 'Failed'
          : jobs.length && jobs.every((j) => terminal.includes(j.state))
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
      version: 0,
      epoch: 0,
      reasoning: false,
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
    // The route schema bounds the title length.
    if (values.title !== undefined) {
      if (!values.title.trim()) throw new SeedError('Choose a title of 1–120 characters.');
      chat.title = values.title.trim();
      chat.title_manual = true;
    }
    if (values.reasoning !== undefined) chat.reasoning = values.reasoning;
    return this.commit(chat);
  }
  async delete(id: string) {
    this.store.get(id);
    this.turns.abortTitle(id);
    // Both the turn and an approved submission read the chat again before they finish.
    while (this.working(id)) {
      this.stop(id);
      await Promise.all([this.turns.settled(id), this.preparing.get(id)]);
    }
    this.queue.clear(this.store.get(id));
    this.db.prepare('DELETE FROM chats WHERE id=?').run(id);
  }
  stop(id: string) {
    const chat = this.store.get(id);
    if (chat.activity !== 'thinking') return this.details(chat);
    chat.epoch++;
    chat.activity = 'idle';
    endRunning(chat, 'stopped', 'stopped');
    const group = openGroup(chat);
    if (group) review(group);
    this.turns.abort(id);
    return this.commit(chat);
  }
  get queue() {
    return this.turns.queue;
  }
  removePending(id: string, message: string) {
    this.queue.change(this.store.get(id), message);
    return this.view(id);
  }
  send(id: string, input?: ChatMessageBody) {
    const chat = this.store.get(id);
    if (input?.edit) {
      const updated = this.queue.change(chat, input.edit.id, input);
      return { ...this.view(id), updated };
    }
    if (input) this.checkVersion(chat, input.version);
    else if (this.turns.running(id) || !chat.queued?.length) return this.details(chat);
    const key = chatCredential(this.paths);
    if (!key) throw new SeedError('Add your OpenRouter key in Admin → Credentials.');
    this.store.collectOutputs(chat);
    if (input) {
      (chat.queued ??= []).push(this.queue.message(chat, input));
      if (this.turns.running(id)) return this.commit(chat);
    }

    if (!this.turns.start(chat, key)) return this.commit(chat);
    return this.view(id);
  }
  revise(id: string, cardId: string, number: number, raw: object) {
    const chat = this.store.get(id);
    if (this.working(id)) throw new SeedError('Wait for the request to finish preparing.');
    const group = openGroup(chat),
      card = group?.cards.find((c) => c.id === cardId);
    if (!group || !card || latest(card).number !== number || latest(card).job_ids.length)
      throw new SeedError('Request changed or already started.');
    this.store.amend(
      chat,
      card,
      this.store.request(chat, card.workflow, raw, latest(card).request),
    );
    return this.commit(chat);
  }
  /** Approval starts a request immediately. The review closes once all are denied or started. */
  async decide(id: string, cardId: string, number: number, decision: 'approved' | 'denied') {
    const chat = this.store.get(id);
    if (decision === 'approved' && this.preparing.has(id))
      throw new SeedError('Wait for the approved request to start.');
    const group = openGroup(chat),
      card = group?.cards.find((c) => c.id === cardId);
    if (
      !group ||
      !['reviewing', 'revising'].includes(group.state) ||
      !card ||
      latest(card).number !== number
    )
      throw new SeedError('Review the current completed proposal.');
    const revision = latest(card);
    if (revision.job_ids.length) throw new SeedError('This request already started.');
    if (revising(chat, card, revision)) throw new SeedError('Wait for the assistant to finish.');
    if (decision === 'approved' && !revision.approved_snapshot) {
      revision.notes = this.store.notes(chat, revision.request);
      revision.request.resolved_seeds = seeds(revision.request);
      revision.approved_snapshot = true;
    }
    delete revision.start_error;
    revision.decision = decision;
    const prepare = decision === 'approved';
    if (prepare && chat.activity === 'idle') chat.activity = 'preparing';
    if (!prepare) {
      if (revision.approved_snapshot && chat.activity === 'preparing') chat.activity = 'idle';
      settle(group);
    }
    // Persist the decision before any async work.
    chat.version++;
    this.store.save(chat);
    if (prepare) {
      const task = this.release(id, group.id, card.id);
      this.preparing.set(id, task);
      try {
        await task;
      } finally {
        this.preparing.delete(id);
      }
    }
    return this.view(id);
  }
  /** Starts one approved request's jobs. The chat is read again before they commit, since the
   *  agent may save other changes while media is prepared. */
  private async release(id: string, groupId: string, cardId: string) {
    const find = (chat: StoredChat) => {
      const group = chat.groups.find((g) => g.id === groupId);
      return { group, card: group?.cards.find((c) => c.id === cardId) };
    };
    try {
      await this.jobs.serialize(async () => {
        const chat = this.store.get(id),
          { group, card } = find(chat);
        if (!group || !card || openGroup(chat) !== group) return;
        const revision = latest(card);
        if (revision.decision !== 'approved' || revision.job_ids.length) return;
        if (revision.request.mode !== chat.mode) throw new SeedError('Request unavailable.');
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
        this.db.transaction(() => {
          // Recheck approval after asynchronous media preparation.
          const final = this.store.get(id),
            found = find(final),
            current = found.card && latest(found.card);
          if (
            !found.group ||
            openGroup(final) !== found.group ||
            current?.number !== revision.number ||
            current.decision !== 'approved'
          )
            throw new SeedError('Review was stopped or changed.');
          current.job_ids = submission.commit().jobs.map((j) => j.id);
          if (final.activity === 'preparing') final.activity = 'idle';
          settle(found.group);
          // A new version, so a read taken while preparing cannot replace the accepted jobs.
          final.version++;
          this.store.save(final);
        })();
      });
    } catch (error) {
      const chat = this.store.get(id),
        { group, card } = find(chat),
        revision = card && latest(card);
      // A revision the agent replaced meanwhile keeps no error: the new one is undecided.
      if (
        openGroup(chat) === group &&
        revision?.decision === 'approved' &&
        !revision.job_ids.length
      ) {
        revision.start_error = errorMessage(error, startFailed);
        if (chat.activity === 'preparing') chat.activity = 'idle';
        chat.version++;
        this.store.save(chat);
      }
    }
  }
  private propose(chat: StoredChat, card: Omit<ChatCard, 'id'>) {
    addCard(chat, 'reviewing', card);
    return this.commit(chat);
  }
  branch(jobIds: string[], fresh: boolean, draft = false) {
    if (!jobIds.length || jobIds.length > 16 || new Set(jobIds).size !== jobIds.length)
      throw new SeedError('Choose one request to branch.');
    const originals = jobIds.map((id) => {
      const job = this.jobs.open(id);
      if (!job) throw new SeedError('Job no longer available.');
      return job;
    });
    const [original] = originals;
    if (!original || originals.some((j) => j.submission_id !== original.submission_id))
      throw new SeedError('Choose outputs from one request.');
    return this.db.transaction(() => {
      const chat = original.source?.chat_id
        ? this.store.get(original.source.chat_id)
        : this.store.get(this.create(original.request.mode).id);
      if (this.working(chat.id)) throw new SeedError(waitForTurn);
      const request = {
        ...original.request,
        seed: fresh ? 'random' : original.seed,
        resolved_seeds:
          fresh || originals.length !== original.request.count
            ? undefined
            : originals.map((j) => j.seed),
      };
      if (chat.mode !== request.mode) throw new SeedError('Request unavailable.');
      this.store.assertAssets(chat, assetIds(request));
      chat.assets = [...new Set([...chat.assets, ...assetIds(request)])];
      return this.propose(chat, {
        workflow: request.workflow,
        ...(draft ? { timeline_start: 2 } : {}),
        revisions: [{ ...this.store.revision(chat, request, 1), source_job_id: original.id }],
      });
    })();
  }
  private pastRevision(id: string, cardId: string, number: number) {
    const chat = this.store.get(id);
    if (this.working(id)) throw new SeedError(waitForTurn);
    const card = allCards(chat).find((c) => c.id === cardId),
      revision = card?.revisions.find((r) => r.number === number);
    if (!card || !revision) throw new SeedError('Revision not found.');
    return { chat, card, revision };
  }
  repeat(id: string, cardId: string, body: CardRepeatBody) {
    const { fresh, failed_only: failedOnly, job_id: jobId } = body;
    const { chat, card, revision } = this.pastRevision(id, cardId, body.revision);
    const originals = revision.job_ids
      .flatMap((job) => this.jobs.get(job) ?? [])
      .filter((j) => (!failedOnly || j.state === 'failed') && (!jobId || j.id === jobId));
    if (jobId && !originals.length) throw new SeedError('Output not found in this request.');
    if (failedOnly && !originals.length)
      throw new SeedError('No definitively failed jobs to retry.');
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
    this.queue.clear();
    await this.turns.stopTitles();
    for (const id of this.turns.active()) this.stop(id);
    await this.turns.settled();
  }
}
