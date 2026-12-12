import React, { useState } from 'react';
import type { ChatCard, ChatDetails, ChatGroup, ChatRevision } from '../shared/contracts/chat.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobNeedsAttention, jobState } from '../shared/jobs.js';
import { errorText, useJobAction } from './api.js';
import { useChatActions } from './chat-api.js';
import { workflowNames } from './format.js';
import { RequestHeader, requestWidth } from './chat-request.js';
import { JobDetails } from './job-details.js';
import { OutputTile, branchJobs, requestJobState } from './jobs.js';
import { ContextMenu, Popover, PopoverClose } from './overlays.js';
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

type Presentation = {
  label: string | ((outcomes: string[]) => string);
  tone: React.ComponentProps<typeof Badge>['tone'];
  dimmed?: boolean;
};
const presentation = {
  review: { label: 'Review', tone: 'accent' },
  preparing: { label: 'Preparing', tone: 'accent' },
  revising: { label: 'Revising', tone: 'accent' },
  refused: { label: 'Couldn’t start', tone: 'danger' },
  replaced: { label: 'Replaced', tone: 'neutral', dimmed: true },
  denied: { label: 'Denied', tone: 'danger', dimmed: true },
  stopped: { label: 'Stopped', tone: 'neutral' },
  queued: { label: 'Queued', tone: 'neutral' },
  starting: { label: 'Starting', tone: 'accent' },
  running: { label: 'Generating', tone: 'accent' },
  saving: { label: 'Saving', tone: 'accent' },
  cancelling: { label: 'Cancelling', tone: 'warn' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
  blocked: { label: 'Needs action', tone: 'warn' },
  unknown: { label: 'Status unknown', tone: 'warn' },
  completed: { label: 'Done', tone: 'success' },
  mixed: {
    tone: 'warn',
    label: (outcomes: string[]) =>
      ['failed', 'missing']
        .flatMap((key) => {
          const count = outcomes.filter((value) => value === key).length;
          return count ? [count + ' ' + key] : [];
        })
        .join(', ') || 'Mixed results',
  },
} satisfies Record<string, Presentation>;
type State = keyof typeof presentation;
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
  if (!revision.start_error) return 'preparing';
  return 'refused';
}
/** A review whose requests can be decided: one the assistant may still be adding to too. */
const reviewable = (group: ChatGroup) => group.state === 'reviewing' || group.state === 'revising';
/** The requests in a review still waiting for a decision. */
const undecided = (chat: ChatDetails, group: ChatGroup) =>
  group.cards.filter((item) => {
    const revision = item.revisions.at(-1);
    return revision?.decision === 'undecided' && !revising(chat, revision);
  });

/** Another request from these outputs: in Chat or Generate, with the same or a new seed. */
function BranchChoices({ jobs }: { jobs: JobRecord[] }) {
  const [to, setTo] = useState<'chat' | 'generate'>();
  const choices = to
    ? [false, true].map(
        (fresh) => [fresh ? 'New seed' : 'Same seed', () => branchJobs(jobs, fresh, to)] as const,
      )
    : (['chat', 'generate'] as const).map(
        (place) =>
          [
            place === 'chat' ? 'Branch in chat' : 'Generate',
            // Choosing where keeps the popover open for the seed; choosing a seed closes it.
            (event: React.MouseEvent) => (event.preventDefault(), setTo(place)),
          ] as const,
      );
  return (
    <PopoverClose asChild>
      <div className="grid gap-1">
        {choices.map(([label, choose]) => (
          <Button key={label} variant="ghost" className="w-full justify-start" onClick={choose}>
            {label}
          </Button>
        ))}
      </div>
    </PopoverClose>
  );
}

/** On the last request waiting in a review, approving them all, each starting in turn. */
function approveAll(
  chat: ChatDetails,
  group: ChatGroup,
  card: ChatCard,
  decide: ReturnType<typeof useChatActions>['decide'],
): Action {
  const waiting = undecided(chat, group);
  const targets = waiting.at(-1)?.id === card.id ? waiting : [card];
  const run = async () => {
    for (const item of targets) {
      const latest = item.revisions.at(-1);
      if (latest) await decide(chat.id, item.id, latest.number, true);
    }
  };
  const label = targets.length > 1 ? `Approve all ${targets.length}` : 'Approve';
  return { label, run, tone: 'primary' };
}

type Action = { label: string; run: () => unknown; tone?: 'primary'; anytime?: boolean };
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
  const attention = jobs.find(
    (job) => job.recovery_blocked || ['unknown', 'blocked'].includes(jobState(job)),
  );
  const list: Action[] = [];
  const pending = reviewable(group) && revision.decision === 'undecided' && !status;
  if (pending)
    list.push(
      { label: 'Deny', run: () => decide(false) },
      approveAll(chat, group, card, actions.decide),
    );
  if (status === 'preparing' && onStop)
    // Allow cancellation while approval is still awaiting a start.
    list.push({ label: 'Cancel', run: onStop, anytime: true });
  if (status === 'refused') list.push({ label: 'Retry', run: () => decide(true), tone: 'primary' });
  if (running.length)
    list.push({
      label: 'Cancel',
      run: () =>
        Promise.all(running.map((job) => cancel.mutateAsync({ id: job.id, action: 'cancel' }))),
    });
  if (jobs.length && !attention && jobs.every((job) => jobState(job) === 'failed'))
    list.push({
      label: 'Retry',
      run: () => actions.retry(chat.id, card.id, revision.number),
      tone: 'primary',
    });
  if (attention)
    list.push({ label: 'Resolve issue', run: () => show(attention.id), tone: 'primary' });
  const branch = jobs.length > 0 && !jobs.some(jobActive) && !jobs.every(jobNeedsAttention);
  const editable = pending || running.length > 0 || status === 'refused';
  return { list, status, pending, branch, editable };
}

/** The latest entry of a revised request steps through its revisions in place, and returns
 *  to the newest when another arrives. Earlier entries in the timeline stay as they were. */
function useShownRevision(card: ChatCard, revision: ChatRevision) {
  const latest = card.revisions.at(-1)?.number ?? revision.number;
  const [view, setView] = useState({ latest, number: latest });
  const browsing = revision.number === latest && card.revisions.length > 1;
  const number = browsing && view.latest === latest ? view.number : revision.number;
  const shown = card.revisions.find((item) => item.number === number) ?? revision;
  const show = (next: number) => setView({ latest, number: next });
  return { shown, browsing, total: card.revisions.length, show };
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

/** "· revision 2/3" on earlier entries; arrows to step through them on the latest one. */
function Revisions({ revision, revisions }: { revision: ChatRevision; revisions: Shown }) {
  const { total } = revisions;
  if (revisions.browsing)
    return (
      <Stepper
        label="Request revision history"
        noun="request revision"
        number={revision.number}
        total={total}
        onShow={revisions.show}
        className="text-subtle"
      />
    );
  return total > 1 ? (
    <span className="text-sm text-subtle">{`revision ${revision.number}/${total}`}</span>
  ) : null;
}

function cardState(states: Set<string>, proposal: State): State {
  if (states.has('blocked') || (states.has('unknown') && states.size > 1)) return 'blocked';
  for (const key of ['cancelling', 'running', 'saving', 'starting', 'queued'] as const)
    if (states.has(key)) return key;
  if (states.size > 1 || states.has('missing')) return 'mixed';
  for (const key of ['completed', 'failed', 'unknown', 'cancelled'] as const)
    if (states.has(key)) return key;
  return proposal;
}
const outputColumns: Record<number, number> = { 1: 1, 2: 2, 3: 3, 4: 2, 5: 3, 6: 3, 9: 3 };
type Shown = ReturnType<typeof useShownRevision>;
export function RequestCard(props: CardProps) {
  const { chat, card, onOpen, onReview, onMention } = props;
  const revisions = useShownRevision(card, props.revision),
    revision = revisions.shown;
  const { busy, error, run } = useRun();
  const [preview, setPreview] = useState<string>();
  const [details, setDetails] = useState<string>();
  const jobs = chat.jobs
    .filter((job) => revision.job_ids.includes(job.id))
    .sort((a, b) => a.submission_index - b.submission_index);
  const { list, status, pending, branch, editable } = useCardActions(
    { ...props, revision },
    jobs,
    setDetails,
  );
  const gridTemplateColumns = `repeat(${outputColumns[jobs.length] ?? 4}, minmax(0, 1fr))`;
  const [unavailable, setUnavailable] = useState(new Set<string>());
  const outcomes = jobs.map((job) => {
    const key = requestJobState(job);
    return key === 'completed' && (!job.outputs[0] || unavailable.has(job.outputs[0]))
      ? 'missing'
      : key;
  });
  const states = new Set(outcomes);
  const state = cardState(states, status ?? (pending ? 'review' : 'preparing'));
  const chip: Presentation = presentation[state];
  return (
    <ContextMenu items={[{ label: 'Mention in chat', onSelect: () => onMention(card.id) }]}>
      <article
        aria-label={`${workflowNames[card.workflow]} request`}
        className={cx(
          requestWidth,
          'overflow-hidden rounded-lg border bg-surface',
          chip.dimmed && 'opacity-70',
          pending ? 'border-accent/40 shadow-float' : 'border-line',
        )}
      >
        <RequestHeader
          request={revision.request}
          onOpen={onOpen}
          cardLabel={jobs.length ? 'View job details' : 'Review request'}
          onReview={() => (jobs[0] ? setDetails(jobs[0].id) : onReview(card.id, revision.number))}
        >
          <Revisions revision={revision} revisions={revisions} />
          <Badge tone={chip.tone}>
            {typeof chip.label === 'function' ? chip.label(outcomes) : chip.label}
          </Badge>
        </RequestHeader>
        {(states.size > 1 || jobs.some((job) => job.state === 'completed' || jobActive(job))) && (
          <div className="grid gap-2 px-3 pb-3" style={{ gridTemplateColumns }}>
            {jobs.map((job) => (
              <OutputTile
                key={job.id}
                job={job}
                requestCard={state}
                onMissing={(asset) => setUnavailable((seen) => new Set(seen).add(asset))}
                onSelect={() =>
                  job.state === 'completed' && job.outputs[0]
                    ? setPreview(job.outputs[0])
                    : setDetails(job.id)
                }
              />
            ))}
          </div>
        )}
        <ErrorText className="px-4 pb-3">
          {error || (state === 'refused' && revision.start_error)}
        </ErrorText>
        {(list.length > 0 || editable || branch) && (
          <footer className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2">
            {editable && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onReview(card.id)}>
                {icons.edit}
                {state === 'refused' ? 'Edit request' : 'Edit'}
              </Button>
            )}
            {branch && (
              <Popover
                label="Edit request"
                align="start"
                trigger={
                  <Button size="sm" variant="ghost" disabled={chat.groups.some(isOpen)}>
                    {icons.edit} Edit request
                  </Button>
                }
              >
                <BranchChoices jobs={jobs} />
              </Popover>
            )}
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
          <OutputPreview
            jobs={jobs}
            initial={preview}
            onClose={() => setPreview(undefined)}
            onEdit={(id) =>
              branchJobs(
                jobs.filter((job) => job.outputs.includes(id)),
                false,
                'chat',
              )
            }
          />
        )}
        {details && (
          <JobDetails jobs={jobs} initial={details} onClose={() => setDetails(undefined)} />
        )}
      </article>
    </ContextMenu>
  );
}
