import { useEffect, useState } from 'react';
import type { Mode } from '../shared/contracts/common.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobNeedsAttention, jobState } from '../shared/jobs.js';
import type { WorkflowId } from '../shared/studio.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { useJobs } from './api.js';
import { plural } from './format.js';
import { JobDetails } from './job-details.js';
import { OutputTile, requestJobState } from './jobs.js';
import { OutputPreview } from './preview.js';
import { navigate } from './router.js';
import { useStore } from './store.js';
import { Button, Empty, Spinner, cx, icons, toast } from './ui.js';

// The latest generation on Generate: progress, saved outputs and completion toasts.

type Submission = { ids: string[]; workflow: WorkflowId; mode: Mode };
const media = (workflow: WorkflowId, count: number) =>
  plural(count, isVideoWorkflow(workflow) ? 'video' : 'image');
const saved = (job: JobRecord) => job.state === 'completed' && job.outputs.length > 0;

/** Toasts shown for generations: they belong to the mode they were made in. */
const notified = new Map<string, string>();
useStore.subscribe((state, previous) => {
  if (state.alternate === previous.alternate) return;
  notified.forEach((_, id) => toast.dismiss(id));
});
export function jobIssues(records: JobRecord[]) {
  const issues = records.filter(jobNeedsAttention);
  const failed = issues.filter((job) => requestJobState(job) === 'failed');
  return {
    first: failed[0] ?? issues[0],
    failed: failed.length,
    waiting: issues.length - failed.length,
  };
}
function notify(
  records: JobRecord[],
  workflow: WorkflowId,
  id: string,
  view: (id: string) => void,
) {
  const { first, failed, waiting } = jobIssues(records);
  const done = records.filter(saved).length;
  if (first) {
    const count = failed || waiting;
    const subject =
      count === 1 ? (isVideoWorkflow(workflow) ? 'Video' : 'Image') : media(workflow, count);
    const message = failed ? 'failed' : count === 1 ? 'needs attention' : 'need attention';
    const summary = [
      done && `${done} of ${records.length} saved`,
      failed && `${failed} failed`,
      waiting && `${waiting} need${waiting === 1 ? 's' : ''} attention`,
    ].filter(Boolean);
    const text = summary.length > 1 ? summary.join(' · ') : subject + ' ' + message;
    return notifyIssue(id, text, () => view(first.id), !failed);
  }
  if (done) toast.success(media(workflow, done) + ' saved to Library', { id, duration: 5000 });
  else toast('Generation cancelled', { id });
}

/** Follows only submissions made in this page session, so loading history never replays a
 *  toast. Each finished state toasts once, in the mode the request was made in; Generate stays
 *  mounted, so these appear on every page. */
export function useFeedback(mode: Mode, visibleWorkflow: WorkflowId, active: boolean) {
  const [details, setDetails] = useState<string>();
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const latest = submissions
    .filter((item) => item.workflow === visibleWorkflow && item.mode === mode)
    .at(-1);
  const { data: jobs = [] } = useJobs(active ? (latest?.ids ?? []) : []);
  const selected = jobs.find((job) => job.id === details && job.request.mode === mode);
  useEffect(() => {
    for (const { ids, workflow, mode: made } of submissions) {
      const records = jobs.filter((job) => ids.includes(job.id));
      if (records.length < ids.length || records.some(jobActive)) continue;
      const id = `generation-${ids[0]}`;
      const signature = records.map(jobState).join();
      if (notified.get(id) === signature) continue;
      notified.set(id, signature);
      if (made !== mode) continue;
      if (
        (active && latest?.ids === ids) ||
        useStore.getState().activityOpen ||
        (selected && ids.includes(selected.id))
      )
        toast.dismiss(id);
      else notify(records, workflow, id, setDetails);
    }
  }, [jobs, submissions, mode, active, latest, selected]);
  return {
    setDetails,
    dialog: selected && (
      <JobDetails
        initial={selected.id}
        jobs={jobs.filter((job) => job.submission_id === selected.submission_id)}
        onClose={() => setDetails(undefined)}
      />
    ),
    submitted: (records: JobRecord[], workflow: WorkflowId, made: Mode) => {
      const ids = records.map((job) => job.id);
      setSubmissions((list) => [...list, { ids, workflow, mode: made }]);
      const id = `generation-${ids[0]}`;
      notified.set(id, '');
      toast(`Request submitted · ${media(workflow, ids.length)}`, { id, duration: 3500 });
    },
    latest: latest?.ids.flatMap((id) => jobs.find((job) => job.id === id) ?? []) ?? [],
  };
}

function status(jobs: JobRecord[], workflow: WorkflowId) {
  const done = jobs.filter(saved).length;
  const active = jobs.filter(jobActive).length;
  const queued = jobs.filter((job) => jobState(job) === 'queued').length;
  if (active)
    return [
      active > queued && `${media(workflow, active - queued)} in progress`,
      queued && `${queued} queued · waiting for a worker`,
      done && `${done} saved`,
    ]
      .filter(Boolean)
      .join(' · ');
  const { first, failed } = jobIssues(jobs);
  if (first)
    return failed ? (
      <span className="text-danger">Failed</span>
    ) : (
      <span className="text-warn">Needs attention</span>
    );
  if (done) return `${media(workflow, done)} saved to Library`;
  return jobs.some((job) => job.state === 'completed') ? 'Output deleted' : 'Generation cancelled';
}

const shapes = { '16:9': 'aspect-video', '9:16': 'aspect-[9/16]', source: 'aspect-square' };
/** The latest submission for this workflow and mode, one tile per output. */
export function Results(props: {
  latest: JobRecord[];
  setDetails: (id: string) => void;
  workflow: WorkflowId;
}) {
  const { latest, workflow, setDetails } = props;
  const [preview, setPreview] = useState<string>();
  const video = isVideoWorkflow(workflow);
  if (!latest.length)
    return (
      <Empty icon={icons.generate} title="Nothing created yet">
        Your next {video ? 'videos' : 'images'} appear here as they finish. Every one is also saved
        to your Library.
      </Empty>
    );
  const active = latest.some(jobActive);
  const issue = jobIssues(latest).first ?? latest.find(jobActive);
  const aspect = latest[0]?.request.output.aspect ?? '16:9';
  return (
    <section aria-label="Latest generation" className="grid gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="sr-only">Latest generation</h2>
        <p role="status" className="flex min-w-0 flex-1 items-center gap-2 font-medium">
          {active && <Spinner />}
          {status(latest, workflow)}
        </p>
        {issue && (
          <Button size="sm" onClick={() => setDetails(issue.id)}>
            {latest.some(jobNeedsAttention) ? 'View issue' : 'View progress'}
          </Button>
        )}
        {latest.some(saved) && (
          <Button size="sm" variant="ghost" onClick={() => navigate('/library')}>
            Library ↗
          </Button>
        )}
      </div>
      <div
        className={cx(
          'grid gap-3',
          aspect === '9:16'
            ? 'grid-cols-[repeat(auto-fill,minmax(140px,1fr))]'
            : 'grid-cols-2 sm:grid-cols-[repeat(auto-fill,minmax(220px,1fr))]',
        )}
      >
        {latest.map((job, index) => (
          <OutputTile
            key={job.id}
            job={job}
            label={saved(job) ? `Open ${video ? 'video' : 'image'} ${index + 1}` : undefined}
            className={cx('w-full rounded-lg', shapes[job.request.output.aspect])}
            onSelect={() => (saved(job) ? setPreview(job.outputs[0]) : setDetails(job.id))}
          />
        ))}
      </div>
      {preview && (
        <OutputPreview jobs={latest} initial={preview} onClose={() => setPreview(undefined)} />
      )}
    </section>
  );
}
export function notifyIssue(id: string, message: string, view: () => void, attention = false) {
  const report = attention ? toast : toast.error;
  const open = () => {
    toast.dismiss(id);
    view();
  };
  report(
    <span className="flex items-center gap-4">
      <span>{message}</span>
      <Button size="sm" onClick={open}>
        View
      </Button>
    </span>,
    {
      id,
      duration: 6000,
      icon: attention ? (
        <span className="rounded-full bg-warn-soft p-1 text-warn">{icons.info}</span>
      ) : undefined,
    },
  );
}
