import type { GenerationProgress } from './contracts/jobs.js';
import type { EnginePhase } from './contracts/pool.js';

/**
 * What the user sees while one output runs. Engines report many technical steps;
 * Seed shows Starting engine, Loading models, Generating (with percent when available), and
 * Finishing (decoding and saving). Only the phase and a number cross from the
 * engine. Prompt text and media never do.
 */
type GenerationPhase = GenerationProgress['phase'];

const engineNames: Record<string, EnginePhase['phase']> = {
  loading: 'loading',
  generating: 'generating',
  finishing: 'finishing',
  // Engine releases before protocol 3 used these names.
  editing: 'generating',
  saving: 'finishing',
};

/** Accepts an untrusted engine report and keeps only a known phase and a bounded integer percent. */
export function enginePhase(raw: unknown): EnginePhase | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as { phase?: unknown; percent?: unknown };
  const phase = typeof value.phase === 'string' ? engineNames[value.phase] : undefined;
  if (!phase) return undefined;
  const percent =
    phase === 'generating' && typeof value.percent === 'number' && Number.isFinite(value.percent)
      ? Math.max(0, Math.min(100, Math.floor(value.percent)))
      : undefined;
  return percent === undefined ? { phase } : { phase, percent };
}

/** Keeps the phase start time while the phase is unchanged, so elapsed time counts the whole phase. */
export function nextProgress(
  previous: GenerationProgress | undefined,
  phase: GenerationPhase,
  percent: number | undefined,
  now: Date,
): GenerationProgress {
  const since = previous?.phase === phase ? previous.since : now.toISOString();
  if (phase === 'generating')
    return {
      phase,
      since,
      percent: Math.max(previous?.phase === phase ? (previous.percent ?? 0) : 0, percent ?? 0),
    };
  return percent === undefined ? { phase, since } : { phase, percent, since };
}

type Sample = { percent: number; time: number; pace: number; floor: number };

// Only client observations share a clock. The server's phase start cannot establish a pace.
export function nextSample(previous: Sample | undefined, percent: number, time: number): Sample {
  if (!previous) return { percent, time, pace: 0, floor: percent };
  const elapsed = time - previous.time;
  const pace = elapsed > 0 ? Math.max(0, percent - previous.percent) / elapsed : 0;
  const floor = projectedPercent(previous.percent, previous.pace, elapsed, previous.floor);
  return { percent, time, pace, floor };
}

// Extrapolate at the last measured pace for at most one active polling interval.
export function projectedPercent(percent: number, pace: number, elapsed: number, floor: number) {
  const start = Math.max(floor, percent);
  const end = Math.max(start, Math.min(99, percent + pace * 500));
  return start + (end - start) * Math.min(1, Math.max(0, elapsed / 500));
}

function elapsedSeconds(progress: GenerationProgress, now: number) {
  const started = Date.parse(progress.since);
  return Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : 0;
}

function formatElapsed(seconds: number) {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60),
    rest = seconds % 60;
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
}

/** Phase name plus its detail: a percent while generating, otherwise elapsed time once it passes a second. */
export function progressParts(progress: GenerationProgress, workflow: string, now = Date.now()) {
  if (progress.phase === 'generating')
    return {
      name: workflow === 'image-to-image' ? 'Editing' : 'Generating',
      detail: `${progress.percent ?? 0}%`,
    };
  const name = progress.preparing_loras
    ? 'Preparing LoRAs'
    : { starting: 'Starting engine', loading: 'Loading models', finishing: 'Finishing' }[
        progress.phase
      ];
  const seconds = elapsedSeconds(progress, now);
  return { name, detail: seconds > 0 ? formatElapsed(seconds) : '' };
}

/** Short text for rows, for example "Generating · 42%" or "Loading models · 18 s". */
export function progressLabel(progress: GenerationProgress, workflow: string, now = Date.now()) {
  const { name, detail } = progressParts(progress, workflow, now);
  return detail ? `${name} · ${detail}` : name + '…';
}

/** Worker cards show the same words without a timer. */
export function workerPhaseLabel(phase: EnginePhase | undefined) {
  if (!phase) return undefined;
  if (phase.phase === 'generating') return `Generating · ${phase.percent ?? 0}%`;
  return phase.phase === 'loading' ? 'Loading models' : 'Finishing';
}
