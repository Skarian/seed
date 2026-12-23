import { jobReason, jobActive } from '../../shared/jobs.js';
import { jobPhase } from '../../shared/generation-progress.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { Closed, optional } from '../../shared/contracts/common.js';
import { type InputReference } from '../../shared/contracts/generation.js';
import { inputLabels } from '../../shared/reference-labels.js';
import { defaultPreferences, resolutionFamily, sizeChoices } from '../../shared/resolution.js';
import { workflowIds, type WorkflowId } from '../../shared/studio.js';
import { DEFAULT_VIDEO_STEPS, VIDEO_STEPS } from '../../shared/video-settings.js';
import { isVideoWorkflow, loraRoute, MAX_EDIT_IMAGES } from '../../shared/workflows.js';
import { bundleRoot } from '../chat/prompts.js';
import { issuesOf } from '../chat/request-tools.js';
import { agentReference, saveAgentFile } from '../jobs/agent-files.js';
import { jobBlockers, type Jobs } from '../jobs/jobs.js';
import type { Job } from '../jobs/store.js';
import { mixedFrameLabels, VideoRequestError } from '../requests/video.js';
import { imageRequest } from '../requests/workflows.js';

const text = Type.String({ minLength: 1 });
const jobIds = Type.Array(text, { minItems: 1, maxItems: 100 });
const input = Type.Union([Closed({ path: text }), Closed({ job: text })]);
const clip = {
  role: Type.Enum(['first_frame', 'last_frame', 'reference']),
  range: Type.Optional(Closed({ start_seconds: Type.Number(), duration_seconds: Type.Number() })),
  include_audio: optional.boolean,
};
const base = {
  request_id: text,
  prompt: Type.String({ minLength: 1, maxLength: 5000, pattern: '\\S' }),
  save_to: Type.String({
    description: 'Absolute local output directory. Seed creates missing folders.',
  }),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
  seed: Type.Optional(Type.String({ pattern: '^(random|0|[1-9][0-9]{0,15})$' })),
  loras: Type.Optional(
    Type.Array(
      Closed({ id: text, scale: Type.Optional(Type.Number({ minimum: 0, maximum: 4 })) }),
      { maxItems: 3 },
    ),
  ),
};
const aspect = Type.Enum(['16:9', '9:16']);
const recommended = {
  description: 'The default is recommended. Change it only when the user asks.',
};
const sizeIds = (workflow: string) => sizeChoices(workflow).map((s) => s.id);
const sizes = (workflow: string) => Type.Optional(Type.Enum(sizeIds(workflow), recommended));
const guide = Closed({ workflow: Type.Enum(workflowIds) });
const generate_image = Closed({ ...base, aspect, size: sizes('image') });
const edit_image = Closed({
  ...base,
  size: sizes('edit'),
  source: input,
  references: Type.Optional(Type.Array(input, { maxItems: MAX_EDIT_IMAGES - 1 })),
});
const generate_video = Closed({
  ...base,
  prompt: Type.String({ maxLength: 12000 }),
  aspect,
  size: sizes('video'),
  duration_seconds: Type.Integer(),
  steps: Type.Optional(Type.Enum(VIDEO_STEPS, { ...recommended, default: DEFAULT_VIDEO_STEPS })),
  quality: Type.Optional(Type.Enum(['fast', 'full'], { ...recommended, default: 'fast' })),
  audio: Type.Optional(Type.Enum(['generated', 'silent'])),
  inputs: Type.Optional(
    Type.Array(Type.Union([Closed({ ...clip, path: text }), Closed({ ...clip, job: text })]), {
      maxItems: 12,
    }),
  ),
});
const status = Closed({ ids: Type.Optional(jobIds), wait: optional.boolean });
const selection = Closed({ ids: jobIds });
const descriptions: Record<string, string> = {
  guide: 'Read the official prompting guide, limits, available LoRAs and local GPU readiness.',
  generate_image: 'Generate images from text. Reuse request_id only to retry the same submission.',
  edit_image: 'Edit a source image with optional references. Source is <Picture 1>.',
  generate_video:
    'Generate video from text or labeled inputs. Supply range for audio and video clips.',
  status:
    'Check agent jobs or recent submissions. Set wait to hold until the state, waiting reason or failure changes. Report problems to the user. Do not try to fix Seed. Never present substitute media as Seed output.',
  cancel: 'Cancel agent jobs by ID.',
  retry: 'Retry failed or cancelled agent jobs with the same IDs and seeds.',
};
const generation = { generate_image, edit_image, generate_video };
const schemas = { guide, ...generation, status, cancel: selection, retry: selection };
const tools = Object.entries(schemas).map(([name, inputSchema]) => ({
  name,
  description: descriptions[name],
  inputSchema,
}));
function validate<T extends TSchema>(schema: T, args: unknown): Static<T> {
  if (Value.Check(schema, args)) return args;
  throw new VideoRequestError(
    Value.Errors(schema, args).map((e) => ({
      field:
        e.instancePath.slice(1).replaceAll('/', '.') ||
        ('requiredProperties' in e.params ? e.params.requiredProperties.join(', ') : 'request'),
      message: e.message,
      fix: 'Use the tool schema and guide for valid values.',
    })),
  );
}
const notifyUser = 'Tell the user about this problem. Do not operate or try to fix Seed.';
function unavailable(jobs: Jobs, workflow: WorkflowId) {
  const worker = jobs.pool.local?.get();
  if (!worker?.enabled) return 'The local GPU is disabled. ' + notifyUser;
  if (worker.paused) return 'The local GPU is paused. ' + notifyUser;
  if (worker.issue) return 'The local GPU needs attention. ' + notifyUser;
  if (!worker.workflows.includes(workflow))
    return 'This PC cannot run ' + workflow + '. ' + notifyUser;
  return null;
}
const catalog = (jobs: Jobs) =>
  jobs.loras.list('sfw').filter((l) => l.enabled && l.source_status === 'ready');
const guides = {
  'text-to-image': 'krea-2/prompting.md',
  'image-to-image': 'image-to-image.md',
  'text-to-video': 'minimax-h3/VIDEO_PROMPT_WRITING_GUIDE_base_en.md',
  'reference-to-video': 'minimax-h3/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md',
};
async function instructions(jobs: Jobs, workflow: WorkflowId) {
  const content = await readFile(path.join(bundleRoot(), guides[workflow]), 'utf8');
  const video = isVideoWorkflow(workflow),
    edit = workflow === 'image-to-image',
    error = unavailable(jobs, workflow);
  return {
    workflow,
    ready: !error,
    error,
    sizes: sizeIds(workflow),
    default_size: defaultPreferences[resolutionFamily(workflow)],
    aspects: edit ? ['source'] : aspect.enum,
    count: [1, 16],
    max_prompt_length: video ? 12000 : 5000,
    max_loras: 3,
    scale: [0, 4],
    seed: 'random or decimal string through 9007199254740991 including batch increments',
    max_file_mib: 512,
    ...(edit ? { max_images: MAX_EDIT_IMAGES } : {}),
    ...(video
      ? {
          duration_seconds: [5, 15],
          steps: VIDEO_STEPS,
          default_steps: DEFAULT_VIDEO_STEPS,
          quality: ['fast', 'full'],
          audio: ['generated', 'silent'],
        }
      : {}),
    ...(workflow === 'reference-to-video'
      ? {
          frame_labels: mixedFrameLabels,
          frames_only:
            'If every input is a first_frame or last_frame image, use the I2VA, FL2VA or L2VA format from the text-to-video guide instead.',
          limits:
            '12 total including soundtracks, 9 images, one first and one last frame, 3 video and 3 audio clips including soundtracks. Clips 2-15 seconds, total 15 seconds each for video and audio.',
        }
      : {}),
    loras: catalog(jobs)
      .filter(
        (l) =>
          l.route === loraRoute({ workflow }) ||
          (workflow === 'reference-to-video' && l.route === 'fl'),
      )
      .map(({ id, name, route, default_scale, trigger_words }) => ({
        id,
        name,
        route,
        default_scale,
        trigger_words: trigger_words ?? [],
      })),
    guide: edit ? content.split('\n# Seed application rules')[0] : content,
  };
}
function summary(list: Job[]) {
  return {
    jobs: list.map(({ id, seed }) => ({ id, seed })),
    labels: Object.fromEntries(inputLabels(list[0]?.request.references ?? [])),
  };
}
type Submission = Static<(typeof generation)[keyof typeof generation]>;
function settings(a: Submission) {
  const video = 'duration_seconds' in a,
    edit = 'source' in a;
  const inputs = edit
    ? [
        { ...a.source, role: 'source' as const },
        ...(a.references ?? []).map((r) => ({ ...r, role: 'reference' as const })),
      ]
    : video
      ? (a.inputs ?? [])
      : [];
  const workflow = edit
    ? 'image-to-image'
    : video
      ? inputs.length
        ? 'reference-to-video'
        : 'text-to-video'
      : 'text-to-image';
  const references: InputReference[] = [];
  const output = {
    aspect: edit ? 'source' : a.aspect,
    size: a.size ?? defaultPreferences[resolutionFamily(workflow)],
    ...(video ? { duration_seconds: a.duration_seconds } : {}),
  };
  const raw = {
    workflow,
    mode: 'sfw',
    target: 'local',
    prompt: a.prompt,
    output,
    seed: a.seed,
    count: a.count,
    ...(edit || video ? { references } : {}),
    ...(video
      ? {
          steps: a.steps ?? DEFAULT_VIDEO_STEPS,
          detail: a.quality === 'full' ? 'full' : 'standard',
          audio: { output: a.audio ?? 'generated' },
        }
      : {}),
  };
  return { workflow, inputs, edit, raw, references } as const;
}
async function submit(db: Database.Database, jobs: Jobs, a: Submission) {
  const key = 'mcp:' + createHash('sha256').update(a.request_id).digest('hex');
  const previous = db
    .prepare<[string], { id: string }>(
      'SELECT jobs.id FROM jobs JOIN submissions s ON s.id=jobs.submission_id WHERE s.idempotency_key=? ORDER BY submission_index',
    )
    .all(key);
  if (previous.length) return summary(jobs.agentJobs(previous.map((r) => r.id)));
  const { workflow, inputs, edit, raw, references } = settings(a);
  const imports: { id: string; file: string }[] = [];
  try {
    for (const [index, item] of inputs.entries()) {
      const id = edit ? (index ? 'references_' + index : 'source') : 'input_' + (index + 1);
      references.push(await agentReference(db, jobs, imports, item, id));
    }
    const route = loraRoute(raw);
    const available = a.loras?.length ? catalog(jobs) : [];
    const loras = a.loras?.map(({ id, scale }) => {
      const l = available.find((entry) => entry.route === route && entry.id === id);
      if (!l)
        throw new VideoRequestError([
          {
            field: 'loras',
            message: 'Unavailable LoRA for this route.',
            fix: 'Choose an ID from guide.',
          },
        ]);
      return { id, revision: l.revision, scale: scale ?? l.default_scale };
    });
    const request = imageRequest({ ...raw, loras });
    const error = unavailable(jobs, workflow);
    if (error || !jobs.pool.local?.supports(request))
      throw Error(error ?? 'This PC cannot run these settings. ' + notifyUser);
    const directory = await saveAgentFile(jobs.media.paths, a.save_to).catch(() => {
      throw new VideoRequestError([
        {
          field: 'save_to',
          message: 'Cannot save here.',
          fix: 'Choose a writable local directory outside Seed storage with hard link support.',
        },
      ]);
    });
    const staged = await jobs.prepareSubmission(request, key, undefined, { directory });
    const reason = unavailable(jobs, workflow);
    if (reason) throw Error(reason);
    return summary(db.transaction(staged.commit)().jobs);
  } catch (error) {
    for (const asset of imports) {
      db.prepare('DELETE FROM assets WHERE id=?').run(asset.id);
      await unlink(asset.file).catch(() => {});
    }
    throw error;
  }
}

function snapshot(jobs: Jobs, ids?: string[]) {
  return jobs.agentJobs(ids).map((record) => {
    const { id, seed, state, progress, agent } = record;
    const job = jobs.publicJob(record);
    const reason = jobReason(job);
    const phase = progress && jobPhase(progress).toLowerCase();
    let error = state === 'failed' ? reason : null;
    if (state === 'completed' && !agent?.file) error = 'Could not save the output to save_to.';
    return {
      id,
      seed,
      state,
      phase: progress?.preparing_loras ? 'preparing' : (phase ?? null),
      preparing_loras: progress?.preparing_loras,
      percent: progress?.percent ?? null,
      waiting_reason: jobActive(record) ? reason : undefined,
      attempts: job.attempts,
      failure: job.failure && { code: job.failure.code },
      error,
      outputs: agent?.file ? [agent.file] : [],
      advice: error || Object.values(jobBlockers).includes(reason ?? '') ? notifyUser : undefined,
    };
  });
}
async function call(
  db: Database.Database,
  jobs: Jobs,
  name: string,
  args: unknown,
  signal: AbortSignal,
) {
  switch (name) {
    case 'guide':
      return instructions(jobs, validate(guide, args).workflow);
    case 'status': {
      const q = validate(status, args);
      let result = snapshot(jobs, q.ids);
      const changes = () =>
        JSON.stringify(result, ['id', 'state', 'waiting_reason', 'failure', 'code', 'error']);
      const before = changes(),
        end = Date.now() + 55000;
      while (q.wait && result.some(jobActive) && Date.now() < end && !signal.aborted) {
        await delay(500);
        result = snapshot(jobs, q.ids);
        if (changes() !== before) break;
      }
      return { jobs: result };
    }
    case 'retry':
    case 'cancel': {
      const ids = [...new Set(validate(selection, args).ids)];
      const selected = jobs.agentJobs(ids).map((j) => j.id);
      if (name === 'retry') {
        db.transaction(() => {
          for (const id of selected) jobs.retry(id);
        })();
        const skipped = ids
          .filter((id) => !selected.includes(id))
          .map((id) => ({ id, reason: 'Agent job not found.' }));
        return { jobs: snapshot(jobs, selected), skipped };
      }
      jobs.stopJobs(selected);
      void jobs.tick();
      return { jobs: snapshot(jobs, selected) };
    }
    case 'generate_image':
    case 'edit_image':
    case 'generate_video':
      return jobs.serialize(() => submit(db, jobs, validate(generation[name], args)));
    default:
      throw Error('Unknown tool.');
  }
}
export function registerMcp(app: FastifyInstance, db: Database.Database, jobs: Jobs) {
  app.get('/mcp', (_req, reply) => reply.code(405).header('Allow', 'POST').send());
  app.post('/mcp', { bodyLimit: 256 * 1024 }, async (req, reply) => {
    const server = new Server({ name: 'seed', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      try {
        const data = await call(db, jobs, params.name, params.arguments ?? {}, signal);
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      } catch (error) {
        const errors = issuesOf(error).map(({ field, message, fix }) => ({
          field: field
            .replace(/^output\./, '')
            .replace(/^references/, params.name === 'edit_image' ? 'references' : 'inputs')
            .replace(/^detail$/, 'quality'),
          message,
          fix: fix ?? 'Check the workflow guide and correct this field.',
        }));
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ errors }) }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    reply.hijack();
    reply.raw.once('close', () => void server.close());
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
}
