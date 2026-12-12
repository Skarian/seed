import { useEffect, useState } from 'react';
import type { Mode } from '../shared/contracts/common.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import { jobActive, jobNeedsAttention, jobState } from '../shared/jobs.js';
import type { WorkflowId } from '../shared/studio.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { useJobs } from './api.js';
import { plural } from './format.js';
import { JobDetails } from './job-details.js';
import { OutputTile } from './jobs.js';
import { MediaPreview } from './preview.js';
import { useAsset } from './library-api.js';
import { content } from './media-files.js';
import { navigate } from './router.js';
import { useStore } from './store.js';
import { Button, Empty, Spinner, cx, icons, toast } from './ui.js';

// The latest generation on Generate: progress, saved outputs and completion toasts.

type Submission = { ids: string[]; workflow: WorkflowId; mode: Mode };
const media = (workflow: WorkflowId, count: number) =>
  plural(count, isVideoWorkflow(workflow) ? 'video' : 'image');
const saved = (job: JobRecord) => job.state === 'completed' && job.outputs.length > 0;

/** Toasts shown for generations: they belong to the mode they were made in. */
const shown = new Set<string>();
const notified = new Map<string, string>();
useStore.subscribe((state, previous) => {
  if (state.alternate === previous.alternate) return;
  shown.forEach((id) => toast.dismiss(id));
  shown.clear();
});
function notify(records: JobRecord[], workflow: WorkflowId, id: string) {
  const done = records.filter(saved).length;
  const failed = records.filter(jobNeedsAttention).length;
  const options = { id, duration: 5000 };
  shown.add(id);
  if (done === records.length) toast.success(`${media(workflow, done)} saved to Library`, options);
  else if (done)
    toast(
      `${done} of ${records.length} saved to Library${failed ? ` · ${failed} need attention` : ''}`,
      options,
    );
  else if (failed)
    toast.error('Generation needs attention. Check the request for details.', options);
  else toast('Generation cancelled', options);
}

/** Follows only submissions made in this page session, so loading history never replays a
 *  toast. Each finished state toasts once, in the mode the request was made in; Generate stays
 *  mounted, so these appear on every page. */
export function useFeedback(mode: Mode) {
  const jobs = useJobs().data;
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  useEffect(() => {
    for (const { ids, workflow, mode: made } of submissions) {
      const records = (jobs ?? []).filter((job) => ids.includes(job.id));
      if (records.length < ids.length || records.some(jobActive)) continue;
      const id = `generation-${ids[0]}`;
      const signature = records.map((job) => `${jobState(job)}:${job.outputs.length}`).join();
      if (notified.get(id) === signature) continue;
      notified.set(id, signature);
      if (made === mode) notify(records, workflow, id);
    }
  }, [jobs, submissions, mode]);
  return {
    jobs: jobs ?? [],
    submitted: (records: JobRecord[], workflow: WorkflowId, made: Mode) => {
      const ids = records.map((job) => job.id);
      setSubmissions((list) => [...list, { ids, workflow, mode: made }]);
      const id = `generation-${ids[0]}`;
      shown.add(id);
      toast.success(`Request submitted · ${media(workflow, ids.length)}`, { id, duration: 3500 });
    },
    latest: (workflow: WorkflowId) => {
      const latest = submissions
        .filter((item) => item.workflow === workflow && item.mode === mode)
        .at(-1);
      return latest ? latest.ids.flatMap((id) => jobs?.find((job) => job.id === id) ?? []) : [];
    },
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
  if (done) return `${media(workflow, done)} saved to Library`;
  return jobs.some(jobNeedsAttention) ? 'Generation needs attention' : 'Generation cancelled';
}

const shapes = { '16:9': 'aspect-video', '9:16': 'aspect-[9/16]', source: 'aspect-square' };
/** The latest submission for this workflow and mode, one tile per output. */
export function Results(props: { latest: JobRecord[]; all: JobRecord[]; workflow: WorkflowId }) {
  const { latest, workflow } = props;
  const [preview, setPreview] = useState<string>();
  const [details, setDetails] = useState<string>();
  const video = isVideoWorkflow(workflow);
  if (!latest.length)
    return (
      <Empty icon={icons.generate} title="Nothing created yet">
        Your next {video ? 'videos' : 'images'} appear here as they finish. Every one is also saved
        to your Library.
      </Empty>
    );
  const active = latest.some(jobActive);
  const issue = latest.find(jobNeedsAttention) ?? latest.find(jobActive);
  const selected = props.all.find((job) => job.id === details);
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
      {selected && (
        <JobDetails
          initial={selected.id}
          jobs={props.all.filter((job) => job.submission_id === selected.submission_id)}
          onClose={() => setDetails(undefined)}
        />
      )}
    </section>
  );
}

/** The saved outputs of one submission in order, with Previous and Next output. */
export function OutputPreview(props: {
  onClose: () => void;
  jobs: JobRecord[];
  initial?: string;
  chatName?: string;
}) {
  const slots = [...props.jobs]
    .filter((job) => job.outputs.length || job.state !== 'completed')
    .sort((a, b) => a.submission_index - b.submission_index)
    .flatMap((job) =>
      (job.outputs.length ? job.outputs : [undefined]).map((id) => ({
        key: id ?? job.id,
        id,
        job,
        kind: job.request.workflow.endsWith('video') ? 'video' : 'image',
        status: job.state,
        percent: id ? undefined : job.progress?.percent,
      })),
    );
  const [selected, setSelected] = useState(() =>
    Math.max(
      0,
      slots.findIndex((slot) => slot.id === props.initial),
    ),
  );
  const index = Math.min(selected, Math.max(0, slots.length - 1));
  const slot = slots[index];
  const id = slot?.id;
  const asset = useAsset(id);
  const gone = !id || (asset.error && 'status' in asset.error && asset.error.status === 404);
  return (
    <MediaPreview
      label={asset.data?.kind === 'image' ? 'Saved image' : 'Saved media'}
      media={id && asset.data ? { ...asset.data, id, url: content(id) } : undefined}
      error={
        slot && !id
          ? `Output ${index + 1} · ${slot.status}${slot.percent === undefined ? '' : ' · ' + slot.percent + '%'}`
          : gone
            ? 'This output is no longer available.'
            : asset.error
              ? 'Could not load this output. Please try again.'
              : undefined
      }
      // A deleted output cannot come back, so only a failed read offers Retry.
      onRetry={gone ? undefined : () => void asset.refetch()}
      nav={{
        noun: 'output',
        index,
        slots,
        total: slots.length,
        go: setSelected,
      }}
      onClose={props.onClose}
      job={slot?.job}
      chatName={props.chatName}
    />
  );
}
