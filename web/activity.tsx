import React, { useState } from 'react';
import {
  emptyClearedActivity,
  finishedActivityJob,
  visibleActivityImport,
  visibleActivityJob,
  visibleActivityWorker,
} from '../shared/activity.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import type { LoraImportActivity } from '../shared/contracts/loras.js';
import type { PoolWorker } from '../shared/contracts/pool.js';
import { groupJobs, jobActive, jobNeedsAttention, jobStateLabels } from '../shared/jobs.js';
import { loraWorkflowLabels } from '../shared/loras.js';
import { workerClassLabels } from '../shared/pool.js';
import { isRejectedLaunch, workerStatusLabel } from '../shared/worker-outcome.js';
import type { Mode } from '../shared/contracts/common.js';
import { useActivity, useClearActivity, useJobAction, usePool } from './api.js';
import { dateTime, money, providerName, spend, workflowNames } from './format.js';
import { ChatLink, JobDetails } from './job-details.js';
import { OutputTile, ProgressText, requestJobState } from './jobs.js';
import { Dialog } from './overlays.js';
import { OutputPreview } from './preview.js';
import { useMode, useStore } from './store.js';
import { Button, Empty, ErrorText, Notice, cx, icons } from './ui.js';

const submission = (job: JobRecord) => job.submission_id || job.id;
type Entry =
  | { type: 'generation'; group: JobRecord[]; created: string; key: string }
  | { type: 'import'; job: LoraImportActivity; created: string; key: string }
  | { type: 'worker'; worker: PoolWorker; created: string; key: string };

/** Generations, LoRA imports and workers, newest first. Workers are global; the rest follow
 *  the current mode. Finished entries stay hidden after Clear until they change again. */
function useEntries(mode: Mode) {
  const activity = useActivity(mode);
  const pool = usePool();
  const cleared = activity.cleared.data ?? emptyClearedActivity();
  const jobs = (activity.jobs.data?.items ?? []).filter((job) => visibleActivityJob(job, cleared));
  const imports = (activity.imports.data?.items ?? []).filter((job) =>
    visibleActivityImport(job, cleared),
  );
  const workers = (pool.data?.workers ?? []).filter((worker) =>
    visibleActivityWorker(worker, cleared),
  );
  const groups = groupJobs(jobs);
  const entries: Entry[] = [
    ...groups.map((group) => ({
      type: 'generation' as const,
      group,
      created: group[0]?.created_at ?? '',
      key: `job-${group[0] ? submission(group[0]) : ''}`,
    })),
    ...imports.map((job) => ({
      type: 'import' as const,
      job,
      created: job.created_at,
      key: `import-${job.id}`,
    })),
    ...workers.map((worker) => ({
      type: 'worker' as const,
      worker,
      created: worker.created_at,
      key: `worker-${worker.id}`,
    })),
  ].sort((a, b) => b.created.localeCompare(a.created));
  const loaded = !!activity.jobs.data && !!activity.imports.data && !!activity.cleared.data;
  return {
    groups,
    entries,
    loaded,
    failed: activity.jobs.isError || activity.imports.isError || activity.cleared.isError,
    finished:
      loaded &&
      (jobs.some(finishedActivityJob) ||
        imports.length > 0 ||
        workers.some((worker) => worker.state === 'released')),
  };
}

export function ActivityDialog() {
  const mode = useMode();
  const close = useStore((state) => state.setActivityOpen);
  const { groups, entries, loaded, failed, finished } = useEntries(mode);
  const clear = useClearActivity();
  const cancel = useJobAction();
  const [detail, setDetail] = useState<{ group: string; job: string } | null>(null);
  const [viewing, setViewing] = useState<{ group: string; output?: string }>();
  const open = groups.find((group) => group.some((job) => submission(job) === detail?.group));
  const shown = groups.find((group) => group.some((job) => submission(job) === viewing?.group));
  return (
    <Dialog
      title="Activity"
      description="Generations, workers and LoRA imports."
      size="md"
      onClose={() => close(false)}
    >
      <div className="mb-3 flex items-center gap-3">
        <p role="status" className="flex-1 text-sm text-muted">
          {clear.isSuccess && 'Finished activity cleared.'}
        </p>
        <Button
          size="sm"
          title="Clear finished entries. Active work and saved media stay."
          disabled={!finished || clear.isPending || cancel.isPending}
          onClick={() => clear.mutate(mode)}
        >
          {clear.isPending ? 'Clearing…' : 'Clear activity'}
        </Button>
      </div>
      <div className="grid gap-2">
        {clear.error && (
          <Notice tone="danger">
            {clear.error.message || 'Could not clear activity. Try again.'}
          </Notice>
        )}
        {cancel.error && <Notice tone="danger">{cancel.error.message}</Notice>}
        {failed && <Notice tone="danger">Could not load Activity. Retrying…</Notice>}
      </div>
      {entries.length ? (
        <ul className="divide-y divide-line">
          {entries.map((entry) => (
            <li key={entry.key} className="py-4">
              {entry.type === 'worker' ? (
                <WorkerRow worker={entry.worker} />
              ) : entry.type === 'import' ? (
                <ImportRow job={entry.job} />
              ) : (
                <GenerationRow
                  group={entry.group}
                  cancelling={
                    cancel.isPending && entry.group.some((job) => job.id === cancel.variables.id)
                  }
                  onDetails={(job) => setDetail({ group: submission(job), job: job.id })}
                  onView={(job) => setViewing({ group: submission(job), output: job.outputs[0] })}
                  onCancel={() =>
                    entry.group
                      .filter((job) => jobActive(job) || job.state === 'blocked')
                      .forEach((job) => cancel.mutate({ id: job.id, action: 'cancel' }))
                  }
                />
              )}
            </li>
          ))}
        </ul>
      ) : (
        !failed && (
          <Empty icon={icons.activity} title={loaded ? 'No activity yet.' : 'Loading activity…'} />
        )
      )}
      {open && detail && (
        <JobDetails jobs={open} initial={detail.job} onClose={() => setDetail(null)} />
      )}
      {shown && (
        <OutputPreview
          jobs={shown}
          initial={viewing?.output}
          onClose={() => setViewing(undefined)}
        />
      )}
    </Dialog>
  );
}

function Row(props: {
  title: React.ReactNode;
  status: React.ReactNode;
  color?: string;
  children: React.ReactNode;
}) {
  return (
    <article className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="min-w-0 truncate font-semibold">{props.title}</h3>
        <span className={cx('max-w-[65%] text-right text-sm', props.color ?? 'text-muted')}>
          {props.status}
        </span>
      </div>
      {props.children}
    </article>
  );
}

function GenerationRow(props: {
  group: JobRecord[];
  cancelling: boolean;
  onDetails: (job: JobRecord) => void;
  onView: (job: JobRecord) => void;
  onCancel: () => void;
}) {
  const { group } = props;
  const [first] = group;
  if (!first) return null;
  const active = group.filter(jobActive);
  const saved = group.filter((job) => job.state === 'completed');
  const issues = group.filter(jobNeedsAttention);
  const failed = issues.filter((job) => requestJobState(job) === 'failed').length;
  const lead = active.find((job) => job.progress) ?? active[0];
  const waiting = issues.length - failed;
  return (
    <Row
      title={workflowNames[first.request.workflow]}
      status={
        <span className="flex flex-wrap justify-end [&>span+span]:before:mx-1 [&>span+span]:before:text-muted [&>span+span]:before:content-['·']">
          {active.length > 1 && <span>{active.length} in progress</span>}
          {lead?.progress ? (
            <span>
              <ProgressText job={lead} />
            </span>
          ) : (
            lead && active.length === 1 && <span>{jobStateLabels[requestJobState(lead)]}</span>
          )}
          {saved.length > 0 && <span className="text-success">{saved.length} saved</span>}
          {failed > 0 && <span className="text-danger">{failed} failed</span>}
          {waiting > 0 && (
            <span className="text-warn">Needs attention{waiting > 1 && ` (${waiting})`}</span>
          )}
          {!active.length && !saved.length && !issues.length && 'Cancelled'}
        </span>
      }
    >
      <p className="line-clamp-2 text-sm">{first.request.prompt}</p>
      <p className="text-xs text-subtle">
        {dateTime(first.created_at)}
        <ChatLink chat={first.source?.chat_id} />
      </p>
      {saved.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-2">
          {saved.map((job) => (
            <OutputTile key={job.id} job={job} onSelect={() => props.onView(job)} />
          ))}
        </div>
      )}
      <div className="mt-1 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => props.onDetails(issues[0] ?? active[0] ?? first)}>
          {issues.length ? 'Resolve issue' : 'View details'}
        </Button>
        {group.some((job) => jobActive(job) || job.state === 'blocked') && (
          <Button
            size="sm"
            variant="danger-outline"
            disabled={props.cancelling}
            onClick={props.onCancel}
          >
            Cancel request
          </Button>
        )}
      </div>
    </Row>
  );
}

const importLabels = { ready: 'Ready', failed: 'Failed' };
function ImportRow({ job }: { job: LoraImportActivity }) {
  return (
    <Row
      title={
        <>
          {job.name} {job.version && <span className="font-normal text-muted">{job.version}</span>}
        </>
      }
      status={importLabels[job.state]}
      color={job.state === 'failed' ? 'text-danger' : 'text-success'}
    >
      <p className="text-xs text-subtle">LoRA import · {dateTime(job.created_at)}</p>
      <ul className="grid gap-1 text-sm">
        {job.files.map((file) => (
          <li key={`${file.route}:${file.name}`} className="flex justify-between gap-3">
            <span className="min-w-0 truncate">
              {file.name} <span className="text-muted">· {loraWorkflowLabels[file.route]}</span>
            </span>
            {job.files.length > 1 && (
              <span className={file.state === 'failed' ? 'text-danger' : 'text-success'}>
                {importLabels[file.state]}
              </span>
            )}
          </li>
        ))}
      </ul>
      <ErrorText>{job.error}</ErrorText>
    </Row>
  );
}

function WorkerRow({ worker }: { worker: PoolWorker }) {
  const openWorkers = useStore((state) => state.openWorkers);
  const findAnother = useStore((state) => state.findAnother);
  const rejected = isRejectedLaunch(worker);
  return (
    <Row
      title={`${workerClassLabels[worker.worker_class]} worker · ${providerName(worker.provider)}`}
      status={workerStatusLabel(worker)}
      color={
        rejected
          ? 'text-danger'
          : worker.issue || worker.state === 'needs_attention'
            ? 'text-warn'
            : undefined
      }
    >
      <p className="text-sm">{worker.gpu}</p>
      <p className="text-xs tabular-nums text-subtle">
        {dateTime(worker.created_at)} ·{' '}
        {rejected
          ? 'No rental was created'
          : `${money(worker.hourly)}/hr · ${spend(worker.estimated_spend)} estimated spend`}
      </p>
      {worker.issue && (
        <p role="alert" className={rejected ? 'text-sm text-danger' : 'text-sm text-warn'}>
          {worker.issue.message}
        </p>
      )}
      <div className="mt-1">
        <Button
          size="sm"
          onClick={() =>
            rejected ? findAnother(worker.worker_class) : openWorkers(undefined, worker.id)
          }
        >
          {rejected ? 'Find another GPU' : worker.issue ? 'Resolve worker issue' : 'View worker'}
        </Button>
      </div>
    </Row>
  );
}
