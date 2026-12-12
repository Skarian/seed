import React, { useState } from 'react';
import type { ChatCard, ChatDetails, ChatGroup, ChatRevision } from '../shared/contracts/chat.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobNeedsAttention, jobState, outputRatio } from '../shared/jobs.js';
import { errorText, useJobAction } from './api.js';
import { useChatActions } from './chat-api.js';
import { workflowNames } from './format.js';
import { RequestHeader } from './chat-request.js';
import { JobDetails } from './job-details.js';
import { BranchMenu, OutputTile, requestJobState } from './jobs.js';
import { fitRow } from './library-grid.js';
import { ContextMenu } from './overlays.js';
import { OutputPreview } from './preview.js';
import { Badge, Button, ChevronIcon, ErrorText, IconButton, cx, icons } from './ui.js';

// A request the assistant prepared, in the chat's timeline: its state, decision and outputs.

/** Runs one action at a time and keeps the last one's error. */
export function useRun() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = (task: () => unknown) => {
    setBusy(true);
    setError('');
    void Promise.resolve()
      .then(task)
      .catch((failure: unknown) => setError(errorText(failure)))
      .finally(() => setBusy(false));
  };
  return { busy, error, run };
}

export const isOpen = (group: ChatGroup) => group.state !== 'released' && group.state !== 'stopped';
/** A request's number in its chat: messages mention it as "Request 3". */
const requestNumber = (chat: ChatDetails, cardId: string) =>
  chat.groups.flatMap((group) => group.cards).findIndex((card) => card.id === cardId) + 1;
/** The token a message mentions a request with. */
export const requestToken = (chat: ChatDetails, cardId: string) =>
  `[Request ${requestNumber(chat, cardId)}](request:${cardId})`;

const statusLabels = {
  preparing: 'Preparing',
  revising: 'Revising',
  replaced: 'Replaced',
  denied: 'Denied',
  stopped: 'Stopped',
};
type State = keyof typeof statusLabels | 'refused';
/** Whether the assistant is changing this revision in the turn it is running. */
const revising = (chat: ChatDetails, revision: ChatRevision) =>
  chat.activity === 'thinking' && revision.run_id === chat.messages.at(-1)?.id;
/** Where a request stands before it has jobs. Jobs report their own state. */
export function requestStatus(
  chat: ChatDetails,
  group: ChatGroup,
  card: ChatCard,
  revision: ChatRevision,
): State | undefined {
  if (revision.job_ids.length) return undefined;
  if (revision.number !== card.revisions.at(-1)?.number) return 'replaced';
  if (revision.decision === 'denied') return 'denied';
  if (group.state === 'stopped') return 'stopped';
  if (revising(chat, revision)) return 'revising';
  if (!reviewable(group) || revision.decision === 'undecided') return undefined;
  return revision.start_error ? 'refused' : 'preparing';
}
/** A review whose requests can be decided: one the assistant may still be adding to too. */
const reviewable = (group: ChatGroup) => group.state === 'reviewing' || group.state === 'revising';
/** The requests in a review still waiting for a decision. */
const undecided = (chat: ChatDetails, group: ChatGroup) =>
  group.cards.filter((item) => {
    const revision = item.revisions.at(-1);
    return revision?.decision === 'undecided' && !revising(chat, revision);
  });

/** On the last request waiting in a review, approving them all, each starting in turn. */
function approveAll(
  chat: ChatDetails,
  group: ChatGroup,
  card: ChatCard,
  decide: ReturnType<typeof useChatActions>['decide'],
): Action[] {
  const waiting = undecided(chat, group);
  if (waiting.length < 2 || waiting.at(-1)?.id !== card.id) return [];
  const run = async () => {
    for (const item of waiting) {
      const latest = item.revisions.at(-1);
      if (latest) await decide(chat.id, item.id, latest.number, true);
    }
  };
  return [{ label: `Approve all ${waiting.length}`, run }];
}

type Action = {
  label: string;
  run: () => unknown;
  tone?: 'primary' | 'danger-outline';
  anytime?: boolean;
};
type CardProps = {
  chat: ChatDetails;
  group: ChatGroup;
  card: ChatCard;
  revision: ChatRevision;
  onReview: (card: string, revision?: number) => void;
  onMention: (card: string) => void;
  onOpen: (ids: string[], initial: string) => void;
  onStop?: () => void;
};
/** The buttons a request offers in its state. */
function useCardActions(
  { chat, group, card, revision, onStop }: Omit<CardProps, 'onOpen' | 'onMention'>,
  jobs: JobRecord[],
  show: (job: string) => void,
) {
  const actions = useChatActions();
  const cancel = useJobAction();
  const status = requestStatus(chat, group, card, revision);
  const decide = (approved: boolean) => actions.decide(chat.id, card.id, revision.number, approved);
  const running = jobs.filter((job) => jobActive(job) && jobState(job) !== 'cancelling');
  const attention = jobs.find((job) => ['unknown', 'blocked'].includes(requestJobState(job)));
  const list: Action[] = [];
  const pending = reviewable(group) && revision.decision === 'undecided' && !status;
  if (pending)
    list.push(
      ...approveAll(chat, group, card, actions.decide),
      { label: 'Deny', tone: 'danger-outline', run: () => decide(false) },
      { label: 'Approve', run: () => decide(true), tone: 'primary' },
    );
  if (status === 'preparing' && onStop)
    // Allow cancellation while approval is still awaiting a start.
    list.push({ label: 'Cancel', tone: 'danger-outline', run: onStop, anytime: true });
  if (status === 'refused') list.push({ label: 'Retry', run: () => decide(true), tone: 'primary' });
  if (running.length)
    list.push({
      label: 'Cancel',
      tone: 'danger-outline',
      run: () =>
        Promise.all(running.map((job) => cancel.mutateAsync({ id: job.id, action: 'cancel' }))),
    });
  const failed = jobs.filter((job) => requestJobState(job) === 'failed').length;
  const allFailed = failed > 0 && failed === jobs.length;
  if (allFailed)
    list.push({
      label: 'Retry',
      run: () => actions.retry(chat.id, card.id, revision.number),
      tone: 'primary',
    });
  if (attention)
    list.push({ label: 'Resolve issue', run: () => show(attention.id), tone: 'primary' });
  const branch = jobs.length > 0 && !jobs.some(jobActive) && !jobs.every(jobNeedsAttention);
  const editable = pending || running.length > 0 || status === 'refused';
  let failure = status === 'refused' ? 'Couldn’t start' : undefined;
  if (failed) failure = allFailed ? 'Failed' : `${failed} of ${jobs.length} failed`;
  return { list, status, pending, branch, editable, failure, failed };
}

/** The latest entry of a revised request steps through its revisions in place, and returns
 *  to the newest when another arrives. Earlier entries in the timeline stay as they were. */
function useShownRevision(card: ChatCard, revision: ChatRevision) {
  const latest = card.revisions.at(-1)?.number ?? revision.number;
  const [view, setView] = useState({ latest, number: latest });
  const total = card.revisions.length;
  const browsing = revision.number === latest && total > 1;
  const number = browsing && view.latest === latest ? view.number : revision.number;
  const shown = card.revisions.find((item) => item.number === number) ?? revision;
  const show = (next: number) => setView({ latest, number: next });
  const stepper = browsing ? (
    <Stepper
      label="Request revision history"
      noun="request revision"
      number={shown.number}
      total={total}
      onShow={show}
      className="text-subtle"
    />
  ) : (
    total > 1 && <span className="text-sm text-subtle">{`revision ${shown.number}/${total}`}</span>
  );
  return { shown, stepper };
}

/** Arrows to step through numbered revisions. */
export function Stepper(props: {
  noun: string;
  number: number;
  total: number;
  onShow: (number: number) => void;
  label?: string;
  className: string;
  children?: React.ReactNode;
}) {
  const { number, total } = props;
  const Box = props.label ? 'nav' : 'div';
  return (
    <Box aria-label={props.label} className={cx('flex items-center text-sm', props.className)}>
      <IconButton
        label={`Previous ${props.noun}`}
        size="sm"
        disabled={number <= 1}
        onClick={() => props.onShow(number - 1)}
      >
        <ChevronIcon className="rotate-90" />
      </IconButton>
      <span aria-live="polite" className="tabular-nums">{`${number}/${total}`}</span>
      <IconButton
        label={`Next ${props.noun}`}
        size="sm"
        disabled={number >= total}
        onClick={() => props.onShow(number + 1)}
      >
        <ChevronIcon className="-rotate-90" />
      </IconButton>
      {props.children}
    </Box>
  );
}

export function RequestCard(props: CardProps) {
  const { chat, card, onOpen, onReview, onMention } = props;
  const { shown: revision, stepper } = useShownRevision(card, props.revision);
  const { busy, error, run } = useRun();
  const [preview, setPreview] = useState<string>();
  const [details, setDetails] = useState<string>();
  const [width, setWidth] = useState(0);
  const measure = React.useCallback((node: HTMLDivElement | null) => {
    if (!node) return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // Wrap before labels lose their padding. The last row cannot outgrow a fuller row.
  const { jobs, rows } = React.useMemo(() => {
    const outputs = chat.jobs
      .filter((job) => revision.job_ids.includes(job.id))
      .sort((a, b) => a.submission_index - b.submission_index);
    const outputRows: { tiles: JobRecord[]; height: number }[] = [];
    let sum = 0,
      minimum = 88;
    for (const job of outputs) {
      const ratio = outputRatio(job);
      const row = outputRows.at(-1);
      const fit = fitRow(width, 8, (row?.tiles.length ?? 0) + 1, sum + ratio);
      if (row && fit >= Math.max(minimum, 72 / ratio)) {
        row.tiles.push(job);
        row.height = fit;
        minimum = Math.max(minimum, 72 / ratio);
        sum += ratio;
      } else {
        minimum = Math.max(88, 72 / ratio);
        sum = ratio;
        outputRows.push({ tiles: [job], height: width / ratio });
      }
    }
    const last = outputRows.at(-1);
    if (last) last.height = Math.min(last.height, outputRows.at(-2)?.height ?? 288);
    return { jobs: outputs, rows: outputRows };
  }, [chat.jobs, revision.job_ids, width]);
  const { list, status, pending, branch, editable, failure, failed } = useCardActions(
    { ...props, revision },
    jobs,
    setDetails,
  );

  return (
    <ContextMenu items={[{ label: 'Provide feedback', onSelect: () => onMention(card.id) }]}>
      <article
        aria-label={`${workflowNames[card.workflow]} request`}
        className={cx(
          'w-chat-lane max-sm:w-full overflow-hidden rounded-lg border border-line bg-surface',
          (status === 'denied' || status === 'replaced') && 'opacity-70',
          pending && 'shadow-float',
        )}
      >
        <RequestHeader
          request={revision.request}
          onOpen={onOpen}
          cardLabel={jobs.length ? 'View job details' : 'Review request'}
          onReview={() => (jobs[0] ? setDetails(jobs[0].id) : onReview(card.id, revision.number))}
        >
          {stepper}
          {pending && <Badge tone="warn">Needs approval</Badge>}
          {failure && <Badge tone="danger">{failure}</Badge>}
        </RequestHeader>
        {status && status !== 'refused' && (
          <p role="status" className="px-4 pb-3 text-sm text-muted">
            {statusLabels[status]}
          </p>
        )}
        {failed < jobs.length && (
          <div ref={measure} className="flex flex-col gap-2 px-3 pb-3">
            {width > 0 &&
              rows.map(({ tiles, height }) => (
                <div className="flex gap-2" key={tiles[0]?.id}>
                  {tiles.map((job) => (
                    <OutputTile
                      key={job.id}
                      job={job}
                      rowHeight={Math.min(height, 288)}
                      onSelect={() =>
                        job.state === 'completed' && job.outputs[0]
                          ? setPreview(job.outputs[0])
                          : setDetails(job.id)
                      }
                    />
                  ))}
                </div>
              ))}
          </div>
        )}
        <ErrorText className="px-4 pb-3">
          {error || (status === 'refused' && revision.start_error)}
        </ErrorText>
        {(list.length > 0 || branch) && (
          <footer className="flex flex-wrap items-center gap-1 border-t border-line px-2 py-2 sm:gap-2 sm:px-3">
            {editable && (
              <IconButton
                label={status === 'refused' ? 'Edit request' : 'Edit'}
                className="min-h-11 min-w-11"
                disabled={busy}
                onClick={() => onReview(card.id)}
              >
                {icons.note}
              </IconButton>
            )}
            {branch && <BranchMenu align="start" jobs={jobs} disabled={chat.groups.some(isOpen)} />}
            {list.map(({ label, run: perform, tone, anytime }, index) => (
              <Button
                key={label}
                className={index === 0 ? 'ml-auto' : undefined}
                size="sm"
                variant={tone}
                disabled={busy && !anytime}
                onClick={() => run(perform)}
              >
                {label}
              </Button>
            ))}
          </footer>
        )}

        {preview && (
          <OutputPreview jobs={jobs} initial={preview} onClose={() => setPreview(undefined)} />
        )}
        {details && (
          <JobDetails jobs={jobs} initial={details} onClose={() => setDetails(undefined)} />
        )}
      </article>
    </ContextMenu>
  );
}
