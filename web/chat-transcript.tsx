import React, { Suspense, lazy, useState } from 'react';
import type { TurnStep, TurnTranscript } from '../shared/contracts/chat.js';
import { ChevronIcon, Notice, cx, useNow } from './ui.js';

// What the assistant did in a turn: its reasoning and the tools it called, with their input
// and result to read or copy.

const Markdown = lazy(() =>
  import('./markdown.js').then((module) => ({ default: module.Markdown })),
);
export const Reply = ({ text, streaming = false }: { text: string; streaming?: boolean }) => (
  <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}>
    <Markdown text={text} streaming={streaming} />
  </Suspense>
);

const tools: Record<string, string> = {
  read_input: 'Inspect input',
  create_request: 'Create request',
  edit_request: 'Edit request',
  prepare_image: 'Image request',
  animate_image: 'Video request',
  prepare_video: 'Video request',
};
const operations: Record<string, string> = {
  create: 'Create request',
  revise: 'Update request',
  inspect: 'Read request',
};
function toolName(step: TurnStep) {
  const input: unknown = step.input;
  const list: unknown =
    input && typeof input === 'object' && 'operations' in input ? input.operations : undefined;
  const first: unknown = Array.isArray(list) ? list[0] : undefined;
  const operation =
    first && typeof first === 'object' && 'operation' in first ? String(first.operation) : '';
  return operations[operation] ?? tools[step.name ?? ''] ?? step.name ?? 'Tool call';
}
/** The first sentence of a rejected tool's text result. */
function rejection(result: unknown) {
  const parts: unknown =
    result && typeof result === 'object' && 'content' in result ? result.content : undefined;
  const text = (Array.isArray(parts) ? parts : [])
    .map((part: unknown) =>
      part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
        ? part.text
        : '',
    )
    .join(' ')
    .trim();
  return text && (/^.*?[.!?](?:\s|$)/.exec(text)?.[0] ?? text.split('\n')[0] ?? '').slice(0, 180);
}

const dots = {
  running: 'animate-pulse bg-accent',
  succeeded: 'bg-success',
  failed: 'bg-danger',
  stopped: 'bg-subtle',
};
const Dot = ({ state }: { state?: TurnStep['state'] }) => (
  <span
    aria-hidden="true"
    className={cx('size-1.5 shrink-0 rounded-full', dots[state ?? 'stopped'])}
  />
);

function Payload({ label, value }: { label: string; value: unknown }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const write = () =>
    navigator.clipboard.writeText(text ?? '').then(
      () => {
        setCopy('copied');
        setTimeout(() => setCopy('idle'), 1500);
      },
      () => setCopy('failed'),
    );
  return (
    <section className="grid gap-1">
      <header className="flex items-center justify-between text-xs text-subtle">
        <span>{label}</span>
        <button type="button" onClick={() => void write()} className="hover:text-fg">
          {copy === 'copied' ? 'Copied' : `Copy ${label.toLowerCase()}`}
        </button>
      </header>
      <pre
        tabIndex={0}
        className="max-h-60 overflow-auto rounded-md bg-sunken p-2 font-mono text-xs text-fg"
      >
        {text ?? 'Waiting for result…'}
      </pre>
      {copy === 'failed' && (
        <p role="alert" className="text-xs text-danger">
          Could not copy.
        </p>
      )}
    </section>
  );
}

function Tool({ step }: { step: TurnStep }) {
  const failure = step.state === 'failed' ? rejection(step.result) : '';
  return (
    <details className="group/tool">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-0.5 hover:text-fg [&::-webkit-details-marker]:hidden">
        <Dot state={step.state} />
        <span>{toolName(step)}</span>
        {step.state === 'failed' && <span className="text-danger">Rejected</span>}
      </summary>
      {failure && <p className="ml-3.5 text-danger">{failure}</p>}
      <div className="ml-3.5 mt-1.5 grid gap-2">
        <Payload label="Input" value={step.input} />
        <Payload label="Result" value={step.result} />
      </div>
    </details>
  );
}

function ToolGroup({ steps }: { steps: TurnStep[] }) {
  if (steps.length === 1) return steps[0] ? <Tool step={steps[0]} /> : null;
  return (
    <details open className="group/tools">
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        Request tools <span className="text-subtle">{steps.length} calls</span>
      </summary>
      <div className="ml-1 mt-1 grid gap-1">
        {steps.map((step) => (
          <Tool key={step.id} step={step} />
        ))}
      </div>
    </details>
  );
}

/** The shown steps: reasoning, and runs of tool calls. Text after the last tool is the reply. */
function grouped(steps: TurnStep[]) {
  const last = steps.map((step) => step.kind).lastIndexOf('tool');
  const groups: Array<TurnStep | TurnStep[]> = [];
  for (const step of steps.filter((item, index) => item.kind !== 'text' || index < last)) {
    const previous = groups.at(-1);
    if (step.kind !== 'tool') groups.push(step);
    else if (Array.isArray(previous)) previous.push(step);
    else groups.push([step]);
  }
  return groups;
}
const titles = { running: 'Working…', stopped: 'Stopped after', completed: 'Worked for' };
const duration = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
/** Open while reasoning streams, after a failure, or when the last tool was rejected; a
 *  choice the user makes holds until that changes. */
export function Transcript({ transcript }: { transcript: TurnTranscript }) {
  const running = transcript.state === 'running';
  const now = useNow(1000, running);
  const end = running ? now : Date.parse(transcript.ended_at ?? transcript.started_at);
  const seconds = Math.max(0, Math.floor((end - Date.parse(transcript.started_at)) / 1000));
  const toolSteps = transcript.steps.filter((step) => step.kind === 'tool');
  const lastTool = toolSteps.at(-1);
  const live = running && transcript.steps.at(-1)?.kind !== 'text';
  const auto = live || transcript.state === 'failed' || (!running && lastTool?.state === 'failed');
  const situation = `${live}:${transcript.state}`;
  const [choice, setChoice] = useState<{ situation: string; open: boolean }>();
  const open = choice?.situation === situation ? choice.open : auto;
  const title = transcript.state === 'failed' ? titles.completed : titles[transcript.state];
  return (
    <section className="grid gap-2 text-sm text-muted">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setChoice({ situation, open: !open })}
        className="flex w-fit items-center gap-1.5 font-medium hover:text-fg"
      >
        {running && <Dot state="running" />}
        {title} <span className="tabular-nums">{duration(seconds)}</span>
        <ChevronIcon className={open ? '' : '-rotate-90'} />
      </button>
      {running && !open && lastTool?.state === 'running' && (
        <p className="text-subtle">{toolName(lastTool)}…</p>
      )}
      <div hidden={!open} className="grid gap-2 border-l border-line pl-3">
        {grouped(transcript.steps).map((group) =>
          Array.isArray(group) ? (
            <ToolGroup key={group[0]?.id} steps={group} />
          ) : (
            <div key={group.id} className="text-muted">
              <Reply text={group.text ?? ''} streaming={running} />
            </div>
          ),
        )}
        {transcript.error && <Notice tone="danger">{transcript.error}</Notice>}
      </div>
    </section>
  );
}
