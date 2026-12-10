import React, { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { GenerationRequest } from '../shared/contracts/generation.js';
import { workflowIds, type WorkflowId } from '../shared/studio.js';
import { isVideoWorkflow } from '../shared/workflows.js';
import { usePool, useStudio } from './api.js';
import type { ComposerHandle } from './composer.js';
import { workflowNames } from './format.js';
import { hasCapacity, useBranch, useResolution, useSubmission } from './generation.js';
import { InputsPanel, useInputs, usePromptLabels, type Inputs } from './input-panel.js';
import { Dialog } from './overlays.js';
import { PromptComposer } from './prompt-composer.js';
import { RequestForm, outputPatch, requestIssues, usePreferences } from './request-form.js';
import { Results, useFeedback } from './results.js';
import { useMode, useStore } from './store.js';
import { Button, Field, IconButton, Notice, TextArea, TextInput } from './ui.js';

const placeholders: Record<WorkflowId, string> = {
  'text-to-image': 'Describe your image…',
  'image-to-image': 'Describe what to change and what to keep…',
  'text-to-video': 'Describe the scene, movement and sound…',
  'reference-to-video': 'Describe the scene using your references…',
};
type Asset = { id: string; name: string };
const { changeDraft, replaceDraft } = useStore.getState();
const setEditPrompt = (prompt: string) => changeDraft('image-to-image', { prompt });
const setVideoPrompt = (prompt: string) => changeDraft('reference-to-video', { prompt });
const link = 'font-medium text-accent-ink hover:underline';

/** Both input workflows keep their inputs, and their prompt labels in step, all the time.
 *  Returns them with the current workflow's inputs and missing-label message, if it has any. */
function useInputSets(workflow: WorkflowId) {
  const edit = useInputs('image-to-image');
  const video = useInputs('reference-to-video');
  const drafts = useStore((state) => state.drafts);
  const missing = {
    'image-to-image': usePromptLabels(edit, drafts['image-to-image'].request.prompt, setEditPrompt),
    'reference-to-video': usePromptLabels(
      video,
      drafts['reference-to-video'].request.prompt,
      setVideoPrompt,
    ),
  };
  const sets = { 'image-to-image': edit, 'reference-to-video': video };
  const id =
    workflow === 'image-to-image' || workflow === 'reference-to-video' ? workflow : undefined;
  return {
    sets,
    inputs: id && sets[id],
    missing: id ? missing[id] : '',
    reading: id === 'image-to-image' && edit.busy,
  };
}

/** Edit image from any preview: replaces the editing draft, asking first if it has content. */
function useEditImage(inputs: Inputs, start: (asset: Asset) => Promise<void>, open: () => void) {
  const [replacing, setReplacing] = useState<Asset>();
  const onEdit = useEffectEvent((asset: Asset) => {
    open();
    const prompt = useStore.getState().drafts['image-to-image'].request.prompt;
    if (inputs.items.length || prompt.trim()) setReplacing(asset);
    else void start(asset);
  });
  useEffect(
    () =>
      useStore.subscribe(({ editing }) => {
        if (!editing) return;
        useStore.setState({ editing: null });
        onEdit(editing);
      }),
    [],
  );
  if (!replacing) return null;
  return (
    <Dialog
      title="Replace your editing draft?"
      description={`Your current editing instruction and images will be replaced with ${replacing.name}.`}
      role="alertdialog"
      sheet={false}
      size="sm"
      onClose={() => setReplacing(undefined)}
      footer={
        <>
          <Button onClick={() => setReplacing(undefined)}>Keep draft</Button>
          <Button
            variant="primary"
            onClick={() => {
              setReplacing(undefined);
              void start(replacing);
            }}
          >
            Replace draft
          </Button>
        </>
      }
    >
      {null}
    </Dialog>
  );
}

function WorkflowPicker(props: { value: WorkflowId; onChange: (workflow: WorkflowId) => void }) {
  return (
    <div
      role="group"
      aria-label="Workflow"
      className="grid w-full grid-cols-2 gap-1 rounded-lg bg-sunken p-1 ring-1 ring-line ring-inset sm:w-auto sm:grid-cols-4"
    >
      {workflowIds.map((id) => (
        <button
          key={id}
          type="button"
          aria-pressed={id === props.value}
          onClick={() => props.onChange(id)}
          className="h-8 rounded-md px-3 text-sm font-medium text-muted transition-colors hover:text-fg aria-pressed:bg-surface aria-pressed:text-fg aria-pressed:shadow-sm"
        >
          {workflowNames[id]}
        </button>
      ))}
    </div>
  );
}

function ResolutionNote({ resolution }: { resolution: ReturnType<typeof useResolution> }) {
  const { status, family } = resolution;
  return (
    <>
      Remembered for all {family} workflows.
      {status === 'saving' && ' Saving…'}
      {status === 'saved' && ' Saved.'}
      {status === 'error' && ' Selection not remembered. '}
      {status === 'error' && (
        <button type="button" className={link} onClick={resolution.retry}>
          Retry
        </button>
      )}
      {resolution.failed && ' Remembered resolution unavailable. '}
      {resolution.failed && (
        <button type="button" className={link} onClick={resolution.refetch}>
          Retry loading
        </button>
      )}
    </>
  );
}

/** The prompt, with input labels inserted at the caret, and the inputs of input workflows. */
function PromptArea(props: {
  workflow: WorkflowId;
  value: string;
  onChange: (prompt: string) => void;
  onReset: () => void;
  inputs?: Inputs;
}) {
  const composer = useRef<ComposerHandle>(null);
  const unsaved = useStore((state) => state.draftsUnsaved);
  return (
    <section
      aria-label={workflowNames[props.workflow]}
      className="grid content-start gap-4 lg:[grid-area:prompt]"
    >
      <div className="grid gap-1.5">
        <div className="flex items-center justify-between">
          <label htmlFor="prompt" className="text-sm font-medium">
            Prompt
          </label>
          <IconButton label="Reset form" size="sm" onClick={props.onReset}>
            <svg
              viewBox="0 0 20 20"
              className="size-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path d="M3.5 8.5a6.5 6.5 0 1 1 1 5M3.5 3.5v5h5" strokeLinecap="round" />
            </svg>
          </IconButton>
        </div>
        {props.inputs ? (
          <PromptComposer
            ref={composer}
            inputs={props.inputs}
            value={props.value}
            onChange={props.onChange}
            placeholder={placeholders[props.workflow]}
            className="min-h-40 rounded-md border border-line-strong bg-surface focus-visible:border-accent"
          />
        ) : (
          <TextArea
            id="prompt"
            rows={7}
            value={props.value}
            placeholder={placeholders[props.workflow]}
            onChange={(event) => props.onChange(event.target.value)}
            className="min-h-40 text-[15px]"
          />
        )}
      </div>
      {unsaved && <Notice>Draft could not be saved. Keep a copy before closing.</Notice>}
      {props.inputs && (
        <InputsPanel
          inputs={props.inputs}
          onInsert={(label) => composer.current?.insert(`${label} `)}
        />
      )}
    </section>
  );
}

/** Messages that block the request, upload progress and the Create button. */
function CreateArea(props: {
  request: GenerationRequest;
  notices: Array<string | false | undefined>;
  error?: string;
  uploading?: { name: string; progress?: number };
  busy: boolean;
  ready: boolean;
  onCreate: () => void;
}) {
  const { workflow, count } = props.request;
  const noun = isVideoWorkflow(workflow) ? 'video' : 'image';
  return (
    <div className="grid content-start gap-3 lg:[grid-area:create]">
      {props.notices.map((notice) => notice && <Notice key={notice}>{notice}</Notice>)}
      {props.error && <Notice tone="danger">{props.error}</Notice>}
      <div className="flex flex-wrap items-center gap-3">
        {props.uploading && (
          <p role="status" className="text-sm tabular-nums text-muted">
            {(props.uploading.progress ?? 0) >= 1
              ? `Checking ${props.uploading.name}…`
              : `Uploading ${props.uploading.name} · ${Math.round((props.uploading.progress ?? 0) * 100)}%`}
          </p>
        )}
        <Button
          variant="primary"
          size="lg"
          disabled={props.busy || !props.ready}
          title={props.ready ? undefined : 'Enter a prompt and complete the required inputs.'}
          onClick={props.onCreate}
          className="ml-auto min-w-44 max-sm:w-full"
        >
          {props.busy ? 'Submitting…' : `Create ${count > 1 ? `${count} ${noun}s` : noun} ↗`}
        </Button>
      </div>
    </div>
  );
}

/** Generate: build one request directly. It stays mounted while other pages show, so drafts,
 *  uploads, branch loading and completion toasts carry on in the background. */
export function Generate({ active }: { active: boolean }) {
  const mode = useMode();
  const [workflow, setWorkflow] = useState<WorkflowId>('text-to-image');
  const [view, setView] = useState(0);
  const scope = `${mode}:${workflow}`;
  const draft = useStore((state) => state.drafts[workflow]);
  const request: GenerationRequest = { ...draft.request, mode };
  const { sets, inputs, missing, reading } = useInputSets(workflow);
  const submission = useSubmission();
  const resolution = useResolution(active ? scope : '', draft, submission.pending(scope));
  const feedback = useFeedback(mode);
  const pool = usePool().data;
  const offline = useStudio().isError;
  const candidates = usePreferences().data?.candidates === true;
  const edited = (id = workflow) => submission.edited(`${mode}:${id}`);
  const edit = (patch: Partial<GenerationRequest>) => {
    edited();
    changeDraft(workflow, patch);
  };
  const problem = useBranch(active, mode, ({ draft: branch, items }) => {
    const id = branch.request.workflow;
    edited(id);
    replaceDraft(id, branch);
    if (id === 'image-to-image' || id === 'reference-to-video') sets[id].reset(items);
    setWorkflow(id);
    setView((count) => count + 1);
  });
  const replaceDialog = useEditImage(
    sets['image-to-image'],
    async (asset) => {
      edited('image-to-image');
      replaceDraft('image-to-image', resolution.fresh('image-to-image'));
      sets['image-to-image'].reset();
      await sets['image-to-image'].add([asset], false);
    },
    () => setWorkflow('image-to-image'),
  );
  const issues = requestIssues(request, { inputs: inputs?.items, reading, candidates, missing });
  const inputsReady = !inputs || (inputs.items.length > 0 && !inputs.busy && inputs.valid);
  async function create() {
    const jobs = await submission.submit(scope, { ...draft, request }, inputs);
    if (!jobs?.length) return;
    feedback.submitted(jobs, workflow, mode);
    if (!hasCapacity(pool, request))
      useStore.getState().openWorkers(isVideoWorkflow(workflow) ? 'video' : 'image');
  }
  const tracked = (actions: Inputs): Inputs => ({
    ...actions,
    add: (...args) => (edited(), actions.add(...args)),
    update: (...args) => (edited(), actions.update(...args)),
    remove: (...args) => (edited(), actions.remove(...args)),
  });
  const branchNotice = problem?.mode === mode && (problem.workflow ?? workflow) === workflow;
  return (
    <div
      hidden={!active}
      className="mx-auto w-full max-w-[1200px] px-4 pb-16 pt-6 sm:px-8 wide:pt-10"
    >
      <header className="mb-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 wide:mb-8">
        <h1 className="text-2xl font-semibold tracking-[-0.025em] max-wide:sr-only">Generate</h1>
        <WorkflowPicker value={workflow} onChange={setWorkflow} />
      </header>
      <div
        key={`${scope}:${active}:${view}`}
        onInput={resolution.touch}
        className="grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,1fr)_340px] lg:grid-rows-[auto_auto_1fr] lg:[grid-template-areas:'prompt_settings''create_settings''results_settings']"
      >
        <PromptArea
          workflow={workflow}
          value={request.prompt}
          onChange={(prompt) => edit({ prompt })}
          onReset={() => {
            edited();
            replaceDraft(workflow, resolution.fresh(workflow));
            inputs?.reset();
          }}
          inputs={inputs && tracked(inputs)}
        />
        <section
          aria-label="Settings"
          className="grid content-start gap-4 lg:[grid-area:settings] lg:border-l lg:border-line lg:pl-8"
        >
          <RequestForm
            request={request}
            onChange={edit}
            inputs={inputs?.items}
            reading={reading}
            resolution={{
              ready: resolution.ready,
              note: <ResolutionNote resolution={resolution} />,
              choose: (size) => {
                resolution.choose(size);
                edit(outputPatch(request, { size }));
              },
            }}
          />
          <Field label="Note">
            <TextInput
              maxLength={4000}
              placeholder="Optional note for the generated assets"
              value={request.note ?? ''}
              onChange={(event) => edit({ note: event.target.value })}
            />
          </Field>
        </section>
        <CreateArea
          request={request}
          notices={[
            offline && 'Seed is unavailable. Reconnecting…',
            missing,
            branchNotice && problem.message,
          ]}
          error={submission.error(scope)}
          uploading={inputs?.items.find((item) => item.upload === 'uploading')}
          busy={submission.busy}
          ready={resolution.ready && !issues.length && inputsReady}
          onCreate={() => void create()}
        />
        <div className="min-w-0 border-t border-line pt-6 lg:[grid-area:results]">
          <Results latest={feedback.latest(workflow)} all={feedback.jobs} workflow={workflow} />
        </div>
      </div>
      {replaceDialog}
    </div>
  );
}
