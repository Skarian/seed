import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  isVideoSize,
  type GeneratePreferences,
  type GenerationRequest,
  type ResolutionSize,
} from '../shared/contracts/generation.js';
import { isResolutionSize, resolutionOptions } from '../shared/resolution.js';
import {
  VIDEO_DETAILS,
  VIDEO_DETAIL_LABELS,
  VIDEO_STEPS,
  videoDetail,
  videoSteps,
} from '../shared/video-settings.js';
import { isVideoWorkflow, loraRoute } from '../shared/workflows.js';
import { errorText, read } from './api.js';
import { LoraPicker } from './loras.js';
import { Field, Select, TextInput, cx } from './ui.js';

// The request settings shared by Generate and the Chat review dialog, and the one set of rules
// that decides whether a request can be sent.

export type Preferences = { preferences: GeneratePreferences; candidates: boolean };
export const preferencesKey = ['generate-preferences'];
/** Remembered sizes, and whether unreleased candidate sizes are offered. */
export const usePreferences = () =>
  useQuery({
    queryKey: preferencesKey,
    queryFn: read<Preferences>('/generate-preferences', ['preferences']),
  });

/** What is known of the request's inputs: their roles pick the LoRA route, and the source
 *  image's size sets the output size when editing. */
type FormInputs = ReadonlyArray<{ role: string; width?: number; height?: number }>;
type Context = { inputs?: FormInputs; reading?: boolean; candidates: boolean };

function resolution(request: GenerationRequest, { inputs, reading, candidates }: Context) {
  const { workflow, output } = request;
  const supported = isResolutionSize(workflow, output.size, candidates);
  if (reading) return { options: [], error: 'Reading source image…', supported };
  const source = inputs?.find((input) => input.role === 'source');
  const size =
    source?.width && source.height ? { width: source.width, height: source.height } : undefined;
  try {
    const options = resolutionOptions(workflow, output.aspect, output.size, size, candidates);
    return { options, error: '', supported };
  } catch (error) {
    return { options: [], error: errorText(error), supported };
  }
}

const maxSeed = 9007199254740991n;
const seedIssue = ({ seed, count }: GenerationRequest) =>
  seed === 'random' ||
  (/^(0|[1-9][0-9]{0,15})$/.test(seed) && BigInt(seed) + BigInt(count - 1) <= maxSeed)
    ? ''
    : `Use a whole number from 0 to ${maxSeed}, leaving room for all outputs.`;

/** Everything that blocks a request, in the order to fix it. `missing` is the prompt's
 *  missing-input message from usePromptLabels. Generate and Chat review both use this. */
export function requestIssues(request: GenerationRequest, context: Context & { missing: string }) {
  const { supported, error } = resolution(request, context);
  const duration = request.output.duration_seconds ?? 0;
  return [
    supported ? error : 'Choose a supported resolution.',
    context.missing,
    request.prompt.trim() ? '' : 'Enter a prompt.',
    seedIssue(request),
    request.count >= 1 && request.count <= 16 ? '' : 'Choose a quantity from 1 to 16.',
    !isVideoWorkflow(request.workflow) || (duration >= 5 && duration <= 15)
      ? ''
      : 'Choose a supported length between 5 and 15 seconds.',
  ].filter(Boolean);
}

type OutputChange = { size?: ResolutionSize; aspect?: '16:9' | '9:16'; duration_seconds?: number };
/** A change to the output settings that keeps each workflow's output shape. */
export function outputPatch(
  request: GenerationRequest,
  change: OutputChange,
): Partial<GenerationRequest> {
  if (request.workflow !== 'image-to-image') return { output: { ...request.output, ...change } };
  const size = change.size && !isVideoSize(change.size) ? change.size : request.output.size;
  return { output: { ...request.output, size } };
}

type Option<T> = readonly [value: T, label: string, disabled?: boolean];
/** A labelled select whose options carry typed values. */
function Choice<T extends string | number>(props: {
  label: string;
  name?: string;
  hint?: React.ReactNode;
  value: T;
  options: ReadonlyArray<Option<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={props.className}>
      <Field label={props.label} hint={props.hint}>
        <Select
          aria-label={props.name}
          value={props.value}
          disabled={props.disabled}
          onChange={(event) => {
            const option = props.options.find(([value]) => String(value) === event.target.value);
            if (option) props.onChange(option[0]);
          }}
        >
          {props.options.map(([value, label, disabled]) => (
            <option key={value} value={value} disabled={disabled}>
              {label}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}
const numbers = (from: number, to: number, unit = '') =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, `${from + i}${unit}`] as const);
const stepNames: Record<number, string> = {
  10: ' — Fastest',
  20: ' — Balanced',
  30: ' — Most refinement',
};

function Orientation(props: { value: string; onChange: (aspect: '16:9' | '9:16') => void }) {
  return (
    <div role="group" aria-label="Orientation" className="col-span-2 grid gap-1.5">
      <span className="text-sm font-medium">Orientation</span>
      <div className="grid min-h-9 grid-cols-2 rounded-md bg-sunken p-0.5 ring-1 ring-line ring-inset">
        {(['16:9', '9:16'] as const).map((aspect) => (
          <button
            key={aspect}
            type="button"
            aria-pressed={props.value === aspect}
            onClick={() => props.onChange(aspect)}
            className="flex items-center justify-center gap-2 rounded-[5px] text-sm text-muted transition-colors hover:text-fg aria-pressed:bg-surface aria-pressed:font-medium aria-pressed:text-fg aria-pressed:shadow-sm"
          >
            <span
              aria-hidden="true"
              className={cx(
                'rounded-[2px] border-[1.5px] border-current',
                aspect === '16:9' ? 'h-2.5 w-4' : 'h-4 w-2.5',
              )}
            />
            {aspect === '16:9' ? 'Landscape' : 'Portrait'}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Random, or fixed from a starting seed that is kept when switching back and forth. */
function Seed(props: { request: GenerationRequest; onChange: (seed: string) => void }) {
  const { request, onChange } = props;
  const random = request.seed === 'random';
  const [last, setLast] = useState(random ? '0' : request.seed);
  const hint = random
    ? 'A different seed for each output.'
    : 'Seeds increase by 1 for each output.';
  return (
    <>
      <Choice
        label="Seed"
        className={random ? 'col-span-2' : undefined}
        name="Seed mode"
        hint={hint}
        value={random ? 'random' : 'fixed'}
        options={[
          ['random', 'Random'],
          ['fixed', 'Fixed'],
        ]}
        onChange={(value) => onChange(value === 'random' ? 'random' : last)}
      />
      {!random && (
        <Field label="Starting seed" error={seedIssue(request) || undefined}>
          <TextInput
            inputMode="numeric"
            maxLength={16}
            value={request.seed}
            onChange={(event) => {
              setLast(event.target.value);
              onChange(event.target.value);
            }}
          />
        </Field>
      )}
    </>
  );
}

function VideoFields(props: Pick<FormProps, 'request' | 'onChange'>) {
  const { request, onChange } = props;
  return (
    <>
      <Choice
        label="Length"
        value={request.output.duration_seconds ?? 5}
        options={numbers(5, 15, ' seconds')}
        onChange={(duration_seconds) => onChange(outputPatch(request, { duration_seconds }))}
      />
      <Choice
        label="Soundtrack"
        value={request.audio?.output ?? 'generated'}
        options={[
          ['generated', 'Generated'],
          ['silent', 'Silent'],
        ]}
        onChange={(output) => onChange({ audio: { output } })}
      />
      <Choice
        label="Steps"
        hint="More steps take longer; fewer can soften detail, motion and audio."
        value={videoSteps(request)}
        options={VIDEO_STEPS.map((steps) => [steps, `${steps}${stepNames[steps] ?? ''}`] as const)}
        onChange={(steps) => onChange({ steps })}
      />
      <Choice
        label="Detail"
        hint="Fast is quicker. Full takes a little longer for the finest detail."
        value={videoDetail(request)}
        options={VIDEO_DETAILS.map((detail) => [detail, VIDEO_DETAIL_LABELS[detail]] as const)}
        onChange={(detail) => onChange({ detail })}
      />
    </>
  );
}

type FormProps = {
  request: GenerationRequest;
  onChange: (patch: Partial<GenerationRequest>) => void;
  inputs?: FormInputs;
  reading?: boolean;
  resolution?: { ready: boolean; choose: (size: ResolutionSize) => void; note: React.ReactNode };
};
/** Sizes as output dimensions. It waits on a placeholder while the size is not ready. */
function Resolution(props: FormProps) {
  const { request } = props;
  const candidates = usePreferences().data?.candidates === true;
  const sizes = resolution(request, { ...props, candidates });
  const ready = props.resolution?.ready ?? true;
  const placeholder = sizes.error || (ready ? '' : 'Choose a resolution');
  const size = request.output.size;
  return (
    <Choice<ResolutionSize | ''>
      label="Resolution"
      className="col-span-2"
      hint={
        <>
          {request.workflow === 'image-to-image' && 'Output follows your source image’s shape. '}
          {props.resolution?.note}
        </>
      }
      value={placeholder ? '' : size}
      disabled={!!sizes.error || (ready && sizes.supported && sizes.options.length < 2)}
      options={[
        ...(placeholder ? [['', placeholder, true] as const] : []),
        ...(!placeholder && !sizes.supported
          ? [[size, 'Unsupported saved resolution', true] as const]
          : []),
        ...sizes.options.map((option) => [option.size, option.label] as const),
      ]}
      onChange={(value) => value && pickSize(props, value)}
    />
  );
}
/** A picked size. Generate remembers it through `resolution`; Chat review, which passes none,
 *  only changes its own request. */
export function pickSize(
  props: Pick<FormProps, 'request' | 'onChange' | 'resolution'>,
  size: ResolutionSize,
) {
  if (props.resolution) props.resolution.choose(size);
  else props.onChange(outputPatch(props.request, { size }));
}

/** The settings of one request, in the same order and layout in Generate and Chat review.
 *  `resolution` lets Generate hold the size until it is remembered, and save the user's pick. */
export function RequestForm(props: FormProps) {
  const { request, onChange, inputs } = props;
  const editing = request.workflow === 'image-to-image';
  const references = inputs?.map(({ role }) => ({ role }));
  const route = !editing && loraRoute({ workflow: request.workflow, references });
  return (
    <div className="grid grid-cols-2 items-start gap-x-3 gap-y-4">
      {!editing && (
        <Orientation
          value={request.output.aspect}
          onChange={(aspect) => onChange(outputPatch(request, { aspect }))}
        />
      )}
      <Resolution {...props} />
      <Choice
        label="Quantity"
        value={request.count}
        options={numbers(1, 16)}
        onChange={(count) => onChange({ count })}
      />
      <Choice
        label="Run on"
        value={request.target ?? 'auto'}
        options={[
          ['auto', 'Auto'],
          ['local', 'This PC'],
          ['cloud', 'Cloud'],
        ]}
        onChange={(target) => onChange({ target })}
      />
      {isVideoWorkflow(request.workflow) && <VideoFields request={request} onChange={onChange} />}
      <Seed request={request} onChange={(seed) => onChange({ seed })} />
      {route && (
        <LoraPicker
          mode={request.mode}
          route={route}
          value={request.loras ?? []}
          onChange={(loras) => onChange({ loras })}
        />
      )}
    </div>
  );
}
