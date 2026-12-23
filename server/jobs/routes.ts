import { isRecord } from '../core/storage.js';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { visibleActivityImport, visibleActivityJob } from '../../shared/activity.js';
import { jobNeedsAttention } from '../../shared/jobs.js';
import { EmptyBody, ModeBody, type IdParams } from '../../shared/contracts/common.js';
import * as api from '../../shared/contracts/jobs.js';
import { SeedError } from '../../shared/client-failure.js';
import { conflict, fail } from '../core/http.js';
import type { StudioPaths } from '../core/storage.js';
import type { LoraImports } from '../loras/imports.js';
import type { WorkerPool } from '../pool/pool.js';
import type { Activity } from './activity.js';
import type { Jobs } from './jobs.js';
import type { Job } from './store.js';
import { registerGeneratePreferences } from './preferences.js';

const busy = ['uploading', 'submitting', 'running', 'copying', 'cancel_requested'];
const config = { resource: 'jobs' } as const;
const emptyBody = { config, schema: { body: EmptyBody } };
type Id = { Params: IdParams };
const key = (headers: Partial<Record<string, string | string[]>>) =>
  String(headers['idempotency-key'] ?? '');

export function registerJobs(
  app: FastifyInstance,
  db: Database.Database,
  paths: StudioPaths,
  jobs: Jobs,
  services: { activity: Activity; imports: LoraImports; pool: WorkerPool },
) {
  const { activity, imports, pool } = services;
  registerGeneratePreferences(app, paths);

  app.get(
    '/api/v1/studio',
    { schema: { response: { 200: api.StudioSnapshot } } },
    ({ mode }): api.StudioSnapshot => {
      const cleared = activity.snapshot(mode);
      const importJobs = imports.list(mode).filter((job) => visibleActivityImport(job, cleared));
      const all = jobs.all().filter((j) => j.request.mode === mode),
        activityJobs = all.filter((job) => visibleActivityJob(job, cleared));
      return {
        loras_revision: jobs.loras.revision(),
        pool: pool.snapshot().summary,
        activity: {
          waiting: activityJobs.filter((j) => j.state === 'queued').length,
          active: activityJobs.filter((j) => busy.includes(j.state) && !j.recovery_blocked).length,
          needs_attention:
            importJobs.filter((j) => j.state === 'failed').length +
            activityJobs.filter((j) => jobNeedsAttention(j)).length,
        },
        outputs: { pending: all.filter((j) => j.state === 'copying').length },
      };
    },
  );
  app.get('/api/v1/activity/cleared', ({ mode }) => activity.snapshot(mode));
  app.post<{ Body: ModeBody }>(
    '/api/v1/activity/clear',
    { schema: { body: ModeBody } },
    (request, reply) => {
      try {
        return activity.clear(request.body.mode, jobs, imports, pool);
      } catch {
        const message = 'Could not clear activity. Try again.';
        return fail(reply, 503, 'activity_clear_failed', message, true);
      }
    },
  );

  app.post('/api/v1/jobs', (request, reply) =>
    conflict(reply, 'submission_failed', async () => {
      const result = await jobs.serialize(() => jobs.submit(request.body, key(request.headers)));
      return reply.code(202).send(result);
    }),
  );
  app.get<{ Querystring: api.JobsQuery }>(
    '/api/v1/jobs',
    { schema: { querystring: api.JobsQuery } },
    (request): api.JobsPage => {
      const { cursor, mode } = request.query;
      const show = (items: Job[]) => items.map((j) => jobs.publicJob(j));
      if (mode) {
        const own = jobs.all().filter((j) => j.request.mode === mode);
        return { items: show(own.reverse()), next_cursor: null };
      }
      const { items, next_cursor } = jobs.page(50, cursor, request.mode);
      return { items: show(items), next_cursor };
    },
  );
  app.get<Id>('/api/v1/jobs/:id', { config }, (request, reply) =>
    conflict(reply, 'job_damaged', () => {
      const job = jobs.open(request.params.id);
      return job ? jobs.publicJob(job) : fail(reply, 404, 'not_found', 'Job not found.');
    }),
  );
  app.get<Id>(
    '/api/v1/jobs/:id/status',
    { config, schema: { response: { 200: api.JobStatus } } },
    (request, reply) =>
      conflict(reply, 'job_damaged', () => {
        const job = jobs.open(request.params.id);
        if (!job) return fail(reply, 404, 'not_found', 'Job not found.');
        // Explicit allowlist for diagnostics. Never expose prompts, graphs, image
        // URLs, reference filenames or freeform errors through this endpoint.
        return {
          id: job.id,
          state: job.state,
          workflow: job.request.workflow,
          created_at: job.created_at,
          updated_at: job.updated_at,
          output_count: job.outputs.length,
          has_error: Boolean(job.error),
          executor: job.worker?.executor ?? null,
          execution_id: job.worker?.execution_id ?? null,
          selected_lora_count: job.worker?.loras.length ?? 0,
        } satisfies api.JobStatus;
      }),
  );
  app.post<Id>('/api/v1/jobs/:id/recover', emptyBody, (request, reply) =>
    conflict(reply, 'recovery_failed', () => reply.code(202).send(jobs.recover(request.params.id))),
  );
  app.post<Id & { Body: api.RepeatBody }>(
    '/api/v1/jobs/:id/repeat',
    { config, schema: { body: api.RepeatBody } },
    (request, reply) =>
      conflict(reply, 'repeat_failed', () =>
        jobs.serialize(async (): Promise<api.Submission> => {
          const original = jobs.open(request.params.id);
          if (
            !original ||
            !isRecord(request.body.request) ||
            request.body.request.mode !== request.mode
          )
            throw new SeedError('Job not found.');
          const staged = await jobs.prepareSubmission(request.body.request, key(request.headers), {
            ...original.source,
            job_id: original.id,
          });
          return db.transaction(staged.commit)();
        }),
      ),
  );
  app.post<Id>('/api/v1/jobs/:id/cancel', { config }, (request, reply) => {
    const id = request.params.id;
    jobs.stopJobs([id]);
    return conflict(reply, 'cancel_failed', () => jobs.serialize(() => jobs.cancel(id)));
  });
  app.post<Id>('/api/v1/jobs/:id/continue', emptyBody, (request, reply) =>
    conflict(reply, 'recovery_failed', () =>
      jobs.serialize(() => jobs.continueRequest(request.params.id)),
    ),
  );
  app.post<Id>('/api/v1/jobs/:id/retry-save', emptyBody, (request, reply) =>
    conflict(reply, 'recovery_failed', () =>
      jobs.serialize(() => jobs.retrySave(request.params.id)),
    ),
  );
}
