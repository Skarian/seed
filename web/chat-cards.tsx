import React, { useState } from 'react';
import type { ChatCard, ChatDetails, ChatGroup, ChatRevision } from '../shared/contracts/chat.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobNeedsAttention, jobState } from '../shared/jobs.js';
import { errorText, useJobAction } from './api.js';
import { useChatActions } from './chat-api.js';
import { plural, workflowNames } from './format.js';
import { FirstInput, LoraChips } from './chat-request.js';
import { JobDetails } from './job-details.js';
import { OutputTile, branchJobs } from './jobs.js';
import { ContextMenu, Popover, PopoverClose } from './overlays.js';
import { OutputPreview } from './preview.js';
import { Button, ChevronIcon, ErrorText, IconButton, cx, icons } from './ui.js';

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

type Status = { label: string; error?: string; retry?: string };
/** Whether the assistant is changing this revision in the turn it is running. */
const revising = (chat: ChatDetails, revision: ChatRevision) =>
  chat.activity === 'thinking' && revision.run_id === chat.messages.at(-1)?.id;
/** Where a request stands before it has jobs. Jobs report their own state. */
export function requestStatus(
  chat: ChatDetails,
  group: ChatGroup,
  card: ChatCard,
  revision: ChatRevision,
): Status | undefined {
  if (revision.job_ids.length) return undefined;
  if (revision.number !== card.revisions.at(-1)?.number) return { label: 'Replaced' };
  if (revision.decision === 'denied') return { label: 'Denied' };
  if (group.state === 'stopped') return { label: 'Stopped' };
  if (revising(chat, revision)) return { label: 'Revising…' };
  if (!reviewable(group) || revision.decision === 'undecided') return undefined;
  if (!revision.start_error) return { label: 'Preparing…' };
  return { label: 'Couldn’t start', error: revision.start_error, retry: 'Retry start' };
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
): Action[] {
  const waiting = undecided(chat, group);
  if (waiting.length < 2 || waiting.at(-1)?.id !== card.id) return [];
  const run = async () => {
    for (const item of waiting) {
      const latest = item.revisions.at(-1);
      if (latest) await decide(chat.id, item.id, latest.number, true);
    }
  };
  return [{ label: `Approve all ${waiting.length}`, tone: 'primary', run }];
}

type Action = {
  label: string;
  run: () => unknown;
  tone?: 'primary' | 'danger-outline';
  /** Usable while another action on this card is still running. */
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
  { chat, group, card, revision, onReview, onStop }: Omit<CardProps, 'onOpen' | 'onMention'>,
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
      { label: 'Deny', run: () => decide(false), tone: 'danger-outline' },
      { label: 'Approve', run: () => decide(true), tone: 'primary' },
      ...approveAll(chat, group, card, actions.decide),
    );
  if (status?.label === 'Preparing…' && onStop)
    // Approve is still waiting for the start it asked for, and Stop is how to end that wait.
    list.push({ label: 'Stop', run: onStop, tone: 'danger-outline', anytime: true });
  if (status?.retry)
    list.push(
      { label: 'Edit request', run: () => onReview(card.id) },
      { label: status.retry, run: () => decide(true), tone: 'primary' },
    );
  if (running.length)
    list.push({
      label: 'Cancel',
      tone: 'danger-outline',
      run: () =>
        Promise.all(running.map((job) => cancel.mutateAsync({ id: job.id, action: 'cancel' }))),
    });
  if (jobs.length && !attention && jobs.every((job) => jobState(job) === 'failed'))
    list.push({ label: 'Retry', run: () => actions.retry(chat.id, card.id, revision.number) });
  if (attention) list.push({ label: 'Resolve issue', run: () => show(attention.id) });
  const branch =
    jobs.length > 0 && !running.length && !jobs.some(jobActive) && !jobs.every(jobNeedsAttention);
  return { list, status, pending, editable: pending || running.length > 0, branch };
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

export function RequestCard({ onMention, ...props }: CardProps) {
  const revisions = useShownRevision(props.card, props.revision);
  return (
    <ContextMenu
      items={[
        { label: 'Edit request', onSelect: () => props.onReview(props.card.id) },
        { label: 'Mention in chat', onSelect: () => onMention(props.card.id) },
      ]}
    >
      <CardBody {...props} revision={revisions.shown} revisions={revisions} />
    </ContextMenu>
  );
}

type Shown = ReturnType<typeof useShownRevision>;
type BodyProps = Omit<CardProps, 'onMention'> & { revisions: Shown };
/** The card itself. Extra props come from the long-press menu's trigger. */
function CardBody(props: BodyProps & Omit<React.ComponentProps<'article'>, keyof BodyProps>) {
  const { chat, group, card, revision, onReview, onOpen, onStop, revisions, className, ...rest } =
    props;
  const { busy, error, run } = useRun();
  const [preview, setPreview] = useState<string>();
  const [details, setDetails] = useState<string>();
  const jobs = chat.jobs
    .filter((job) => revision.job_ids.includes(job.id))
    .sort((a, b) => a.submission_index - b.submission_index);
  const { list, status, pending, editable, branch } = useCardActions(
    { chat, group, card, revision, onReview, onStop },
    jobs,
    setDetails,
  );
  const count = revision.request.references?.length;
  return (
    <article
      {...rest}
      aria-label={`${workflowNames[card.workflow]} request`}
      className={cx(
        className,
        'overflow-hidden rounded-lg border bg-surface',
        pending ? 'border-accent/40 shadow-float' : 'border-line',
      )}
    >
      <header className="flex items-center gap-2 px-4 pt-3">
        <FirstInput request={revision.request} onOpen={onOpen} />
        <button
          type="button"
          onClick={() => (jobs[0] ? setDetails(jobs[0].id) : onReview(card.id, revision.number))}
          aria-label={jobs.length ? 'View job details' : 'Review request'}
          className="font-medium hover:underline"
        >
          {workflowNames[card.workflow]}
        </button>
        <span className="flex-1 text-sm text-subtle">
          {`Request ${requestNumber(chat, card.id)}`}
          {card.based_on && ` · based on Request ${requestNumber(chat, card.based_on.card_id)}`}
          {' · '}
          {count ? plural(count, 'input') : plural(revision.request.count, 'output')}
        </span>
        <Revisions revision={revision} revisions={revisions} />
        {editable && (
          <IconButton label="Edit request" size="sm" onClick={() => onReview(card.id)}>
            {icons.edit}
          </IconButton>
        )}
      </header>
      <p className="line-clamp-3 whitespace-pre-wrap px-4 pb-3 pt-1 text-muted">
        {revision.request.prompt}
      </p>
      <LoraChips request={revision.request} />
      {jobs.length > 0 && (
        <div className="flex flex-wrap gap-2 px-4 pb-3">
          {jobs.map((job) => (
            <OutputTile
              key={job.id}
              job={job}
              className="size-24"
              onSelect={() =>
                job.state === 'completed' && job.outputs[0]
                  ? setPreview(job.outputs[0])
                  : setDetails(job.id)
              }
            />
          ))}
        </div>
      )}
      <ErrorText className="px-4 pb-3">{error || status?.error}</ErrorText>
      <footer className="flex min-h-11 flex-wrap items-center justify-end gap-2 border-t border-line bg-sunken/60 px-4 py-2">
        <span className="mr-auto text-sm font-medium text-muted">
          {status?.label ?? (pending && 'Nothing runs until you approve.')}
        </span>
        {list.map((action) => (
          <Button
            key={action.label}
            size="sm"
            variant={action.tone}
            disabled={busy && !action.anytime}
            onClick={() => run(action.run)}
          >
            {action.label}
          </Button>
        ))}
        {branch && (
          <Popover
            label="Edit request"
            align="end"
            trigger={
              <Button size="sm" variant="ghost" disabled={chat.groups.some(isOpen)}>
                {icons.plus} Edit request
              </Button>
            }
          >
            <BranchChoices jobs={jobs} />
          </Popover>
        )}
      </footer>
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
  );
}
