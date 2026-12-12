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
import { money, providerName, spend, workflowNames } from './format.js';
import { JobDetails, RelativeTime, canCancelJob } from './job-details.js';
import { OutputTile, ProgressText, requestJobState } from './jobs.js';
import { Dialog } from './overlays.js';
import { OutputPreview } from './preview.js';
import { useMode, useStore } from './store.js';
import { Button, Empty, Notice, cx, icons } from './ui.js';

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
  const entries = [
    ...groupJobs(jobs).map((group) => ({
      group,
      created: group[0]?.created_at ?? '',
      key: 'job-' + (group[0]?.submission_id || group[0]?.id),
    })),
    ...imports.map((job) => ({ job, created: job.created_at, key: 'import-' + job.id })),
    ...workers.map((worker) => ({
      worker,
      created: worker.created_at,
      key: 'worker-' + worker.id,
    })),
  ].sort((a, b) => b.created.localeCompare(a.created));
  const queries = [...Object.values(activity), pool];
  const loaded = queries.every((q) => q.data);
  const errors = queries.filter((q) => q.isError);
  return {
    entries,
    loaded,
    failed: errors.length > 0,
    retry: () => errors.forEach((q) => void q.refetch()),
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
  const { entries, loaded, failed, retry, finished } = useEntries(mode);
  const clear = useClearActivity();
  const cancel = useJobAction();
  return (
    <Dialog
      title="Activity"
      size="md"
      onClose={() => close(false)}
      headerAction={
        <Button
          size="sm"
          variant="ghost"
          className="-mt-1"
          title="Clear finished entries. Active work and saved media stay."
          disabled={!finished || clear.isPending || cancel.isPending}
          onClick={() => clear.mutate(mode)}
        >
          {clear.isPending ? 'Clearing…' : 'Clear activity'}
        </Button>
      }
    >
      <div className="sm:h-[min(65dvh,560px)] max-sm:h-full">
        {clear.error && (
          <Notice tone="danger">
            {clear.error.message || 'Could not clear activity. Try again.'}
          </Notice>
        )}
        {cancel.error && <Notice tone="danger">{cancel.error.message}</Notice>}
        {!loaded || !entries.length ? (
          <div className="grid h-full place-items-center">
            {failed ? (
              <Empty
                title="Couldn’t load activity"
                action={
                  <Button size="sm" onClick={retry}>
                    Retry
                  </Button>
                }
              />
            ) : (
              <Empty
                icon={icons.activity}
                title={loaded ? 'No activity yet' : 'Loading activity…'}
              />
            )}
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {entries.map((entry) => (
              <li key={entry.key}>
                {'worker' in entry ? (
                  <WorkerRow worker={entry.worker} />
                ) : 'job' in entry ? (
                  <ImportRow job={entry.job} />
                ) : (
                  <GenerationRow
                    group={entry.group}
                    cancelling={
                      cancel.isPending && entry.group.some((job) => job.id === cancel.variables.id)
                    }
                    onCancel={() =>
                      entry.group
                        .filter(canCancelJob)
                        .forEach((job) => cancel.mutate({ id: job.id, action: 'cancel' }))
                    }
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

function Row(props: {
  title: string;
  status: React.ReactNode;
  detail: string;
  created: string;
  onOpen: () => void;
  children?: React.ReactNode;
}) {
  return (
    <article className="relative -mx-2 grid">
      <button
        type="button"
        onClick={props.onOpen}
        className="grid min-w-0 w-full gap-1 rounded-md px-2 py-3 text-left hover:bg-hover"
      >
        <span className="flex min-w-0 items-baseline justify-between gap-2">
          <span className="truncate font-semibold">{props.title}</span>
          <span className="truncate shrink-0 max-w-[60%] text-sm text-muted">{props.status}</span>
        </span>
        <span className={cx('truncate text-sm text-muted', !!props.children && 'pr-28')}>
          {props.detail}
        </span>
        <span className="text-xs text-subtle">
          <RelativeTime iso={props.created} />
        </span>
      </button>
      {props.children}
    </article>
  );
}

function GenerationRow(props: { group: JobRecord[]; cancelling: boolean; onCancel: () => void }) {
  const { group } = props;
  const [detail, setDetail] = useState<string>();
  const [viewing, setViewing] = useState<string>();
  const [first] = group;
  if (!first) return null;
  const active = group.filter(jobActive);
  const saved = group.filter((job) => requestJobState(job) === 'completed');
  const issues = group.filter(jobNeedsAttention);
  const failed = issues.filter((job) => requestJobState(job) === 'failed').length;
  const lead = active.find((job) => job.progress) ?? active[0];
  const [preview] = saved;
  const selected = issues[0] ?? lead ?? first;
  const cancellable = group.some(canCancelJob);
  let status: React.ReactNode = first.state === 'completed' ? 'Missing' : 'Cancelled';
  if (failed) status = <span className="text-danger">{failed} failed</span>;
  else if (issues.length) status = <span className="text-warn">Needs attention</span>;
  else if (lead)
    status = lead.progress ? <ProgressText job={lead} /> : jobStateLabels[requestJobState(lead)];
  else if (preview) status = <span className="text-success">{saved.length} saved</span>;
  return (
    <>
      <Row
        title={workflowNames[first.request.workflow]}
        created={first.created_at}
        detail={first.request.prompt}
        onOpen={() => setDetail(selected.id)}
        status={status}
      >
        {(preview || cancellable) && (
          <div className="absolute bottom-1 right-2 flex items-center gap-2">
            {preview && (
              <OutputTile
                className="size-9"
                job={preview}
                onSelect={() => setViewing(preview.outputs[0])}
              />
            )}
            {cancellable && (
              <Button
                size="sm"
                variant="ghost"
                disabled={props.cancelling}
                onClick={props.onCancel}
              >
                Cancel
              </Button>
            )}
          </div>
        )}
      </Row>
      {detail && <JobDetails jobs={group} initial={detail} onClose={() => setDetail(undefined)} />}
      {viewing && (
        <OutputPreview jobs={group} initial={viewing} onClose={() => setViewing(undefined)} />
      )}
    </>
  );
}

const importLabels = { ready: 'Ready', failed: 'Failed' };
function ImportRow({ job }: { job: LoraImportActivity }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row
        title={[job.name, job.version].filter(Boolean).join(' ')}
        status={
          <span className={job.state === 'failed' ? 'text-danger' : 'text-success'}>
            {importLabels[job.state]}
          </span>
        }
        created={job.created_at}
        detail={'LoRA import · ' + (job.error || job.files.map((file) => file.name).join(', '))}
        onOpen={() => setOpen(true)}
      />
      {open && (
        <Dialog title={job.name} onClose={() => setOpen(false)}>
          <ul className="grid gap-2 text-sm">
            {job.files.map((file) => (
              <li className="flex justify-between gap-3" key={file.route + file.name}>
                <span className="wrap-anywhere">
                  {file.name} · {loraWorkflowLabels[file.route]}
                </span>
                <span className={file.state === 'failed' ? 'text-danger' : 'text-success'}>
                  {importLabels[file.state]}
                </span>
              </li>
            ))}
          </ul>
          {job.error && <Notice tone="danger">{job.error}</Notice>}
        </Dialog>
      )}
    </>
  );
}

function WorkerRow({ worker }: { worker: PoolWorker }) {
  const openWorkers = useStore((state) => state.openWorkers);
  const findAnother = useStore((state) => state.findAnother);
  const rejected = isRejectedLaunch(worker);
  const issue = worker.issue || worker.state === 'needs_attention';
  const ready = worker.state === 'ready' && 'text-success';
  const color = rejected ? 'text-danger' : issue ? 'text-warn' : ready || undefined;
  return (
    <Row
      title={workerClassLabels[worker.worker_class] + ' worker · ' + providerName(worker.provider)}
      created={worker.created_at}
      status={<span className={color}>{workerStatusLabel(worker)}</span>}
      detail={
        worker.issue?.message ||
        `${worker.gpu} · ${money(worker.hourly)}/hr · ${spend(worker.estimated_spend)} estimated spend`
      }
      onOpen={() =>
        rejected ? findAnother(worker.worker_class) : openWorkers(undefined, worker.id)
      }
    />
  );
}
