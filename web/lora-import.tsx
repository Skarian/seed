import React, { useRef, useState } from 'react';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Mode } from '../shared/contracts/common.js';
import type {
  LoraFamily,
  LoraGuidance,
  LoraPreview,
  LoraRoute,
  LoraVersionPreview,
} from '../shared/contracts/loras.js';
import { familyRoutes, loraFamilyLabels, loraWorkflowLabels } from '../shared/loras.js';
import { api, keys } from './api.js';
import { bytes } from './format.js';
import { Button, Field, Notice, Select, TextArea, TextInput, cx, toast } from './ui.js';

// Admin → LoRAs, the parts shared by import and edit: file mapping and guidance fields.

/** A settings section's title, what it is for, and an optional action. */
export function SectionHeading(props: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="text-lg font-semibold tracking-[-0.01em]">{props.title}</h2>
        {props.description && <p className="mt-0.5 text-sm text-muted">{props.description}</p>}
      </div>
      {props.action}
    </div>
  );
}
export const card = 'rounded-lg border border-line bg-surface';
export const link =
  'inline-flex items-center font-medium text-accent-ink hover:underline pointer-coarse:min-h-11';

/** The import runs in the background: Activity tracks it and the catalogue follows. */
export function submitted(client: QueryClient, message: string) {
  toast(message, { duration: 4500 });
  void client.invalidateQueries({ queryKey: keys.loras });
  void client.invalidateQueries({ queryKey: keys.activity });
  void client.invalidateQueries({ queryKey: keys.studio });
}

export type Mapping = Record<string, LoraRoute[]>;
type FileRow = { id: string | number; name: string; size_bytes?: number; supported?: boolean };
/** One file per workflow, but a file can serve both video workflows. A route taken by another
 *  file is disabled in the others. */
export function FileMappings(props: {
  family: LoraFamily;
  files: FileRow[];
  value: Mapping;
  onChange: (value: Mapping) => void;
}) {
  const { value } = props;
  const routes = familyRoutes(props.family);
  const choices = routes.length > 1 ? [...routes.map((route) => [route]), routes] : [routes];
  if (!props.files.length)
    return <p className="text-sm text-muted">No adapter files in this version.</p>;
  return (
    <div
      role="group"
      aria-label="File workflow mappings"
      className={cx(card, 'divide-y divide-line')}
    >
      <div
        aria-hidden="true"
        className="hidden grid-cols-[1fr_240px] gap-4 px-3 py-2 text-xs font-medium text-subtle sm:grid"
      >
        <span>File</span>
        <span>Workflow mapping</span>
      </div>
      {props.files.map((file) => (
        <div
          key={file.id}
          className="grid gap-2 px-3 py-2.5 sm:grid-cols-[1fr_240px] sm:items-center sm:gap-4"
        >
          <div className="min-w-0">
            <p className="truncate font-medium">{file.name}</p>
            <p className="text-xs text-subtle">
              {file.size_bytes !== undefined && bytes(file.size_bytes)}
              {file.supported === false && ' · Unsupported file type'}
            </p>
          </div>
          <Select
            aria-label={`Workflow mapping for ${file.name}`}
            disabled={file.supported === false}
            value={(value[file.id] ?? []).join()}
            onChange={(event) => {
              const choice = choices.find((item) => item.join() === event.target.value) ?? [];
              props.onChange({ ...value, [String(file.id)]: choice });
            }}
          >
            <option value="">Skip</option>
            {choices.map((choice) => (
              <option
                key={choice.join()}
                value={choice.join()}
                disabled={Object.entries(value).some(
                  ([id, used]) =>
                    id !== String(file.id) && used.some((route) => choice.includes(route)),
                )}
              >
                {choice[1]
                  ? 'Both video workflows'
                  : choice.map((route) => loraWorkflowLabels[route])}
              </option>
            ))}
          </Select>
        </div>
      ))}
    </div>
  );
}
export const mapped = (mapping: Mapping) =>
  Object.entries(mapping).flatMap(([id, routes]) => routes.map((route) => ({ id, route })));

/** Name, guidance for Chat, default strength (0–4 in steps of 0.1) and trigger words. */
export function GuidanceFields(props: {
  value: LoraGuidance;
  onChange: (value: LoraGuidance) => void;
}) {
  const { value, onChange } = props;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Name">
        <TextInput
          required
          maxLength={150}
          value={value.name}
          onChange={(event) => onChange({ ...value, name: event.target.value })}
        />
      </Field>
      <Field label="Default strength">
        <TextInput
          type="number"
          min={0}
          max={4}
          step={0.1}
          className="tabular-nums"
          value={value.default_scale}
          onChange={(event) => onChange({ ...value, default_scale: Number(event.target.value) })}
        />
      </Field>
      <div className="sm:col-span-2">
        <Field
          label="Description & usage guidance"
          hint="Chat uses this guidance to choose a LoRA and its strength."
        >
          <TextArea
            rows={3}
            maxLength={4000}
            placeholder="Describe what this LoRA does and when to use it."
            value={value.description}
            onChange={(event) => onChange({ ...value, description: event.target.value })}
          />
        </Field>
      </div>
      <div className="sm:col-span-2">
        <Field label="Trigger words">
          <TextInput
            placeholder="Comma-separated words"
            value={value.trigger_words.join(', ')}
            onChange={(event) =>
              onChange({
                ...value,
                trigger_words: event.target.value.split(',').map((word) => word.trimStart()),
              })
            }
          />
        </Field>
      </div>
    </div>
  );
}
export const guidance = (value: LoraGuidance): LoraGuidance => ({
  name: value.name,
  description: value.description,
  default_scale: value.default_scale,
  trigger_words: value.trigger_words.map((word) => word.trim()).filter(Boolean),
});

/** Look up a Civitai model, then pick a version, map its files and describe it. */
export function ImportPanel(props: { mode: Mode; url?: string; onDone: () => void }) {
  const [url, setUrl] = useState(props.url ?? '');
  const latest = useRef<AbortController>(undefined);
  const lookup = useMutation({
    mutationFn: (target: string) => {
      latest.current?.abort();
      const controller = (latest.current = new AbortController());
      return api<LoraPreview>('/admin/loras/inspect', ['name', 'versions'], {
        body: { url: target },
        signal: controller.signal,
      });
    },
  });
  const lookupError = lookup.error?.name === 'AbortError' ? undefined : lookup.error?.message;
  return (
    <section aria-label="Import LoRA" className={cx(card, 'mb-6 grid gap-5 p-4 sm:p-5')}>
      <div>
        <h3 className="font-semibold">Add from Civitai</h3>
        <p className="mt-0.5 text-sm text-muted">
          New workers download enabled LoRAs directly from Civitai when they start.
        </p>
      </div>
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          lookup.mutate(url.trim());
        }}
      >
        <div className="min-w-0 flex-1">
          <Field label="Civitai URL">
            <TextInput
              type="url"
              required
              maxLength={2048}
              placeholder="https://civitai.com/models/…"
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                latest.current?.abort();
                lookup.reset();
              }}
            />
          </Field>
        </div>
        <Button type="submit" disabled={lookup.isPending || !url.trim()}>
          {lookup.isPending ? 'Looking up…' : 'Look up'}
        </Button>
      </form>
      {lookupError && <Notice tone="danger">{lookupError}</Notice>}
      {lookup.data && (
        <VersionForm
          key={lookup.submittedAt}
          preview={lookup.data}
          mode={props.mode}
          onDone={props.onDone}
        />
      )}
    </section>
  );
}

/** Choosing a version clears the mapping and takes its trigger words. */
function VersionForm(props: { preview: LoraPreview; mode: Mode; onDone: () => void }) {
  const { preview } = props;
  const client = useQueryClient();
  const [version, setVersion] = useState(preview.versions[0]);
  const [mapping, setMapping] = useState<Mapping>({});
  const [details, setDetails] = useState<LoraGuidance>({
    name: preview.name,
    description: '',
    default_scale: 1,
    trigger_words: version?.trigger_words ?? [],
  });
  const add = useMutation({
    mutationFn: (id: number) =>
      api<object>('/admin/loras/import', [], {
        body: {
          ...guidance(details),
          mode: props.mode,
          version_id: id,
          files: mapped(mapping).map(({ id: file, route }) => ({ file_id: Number(file), route })),
        },
      }),
    onSuccess: () => {
      submitted(client, 'LoRA import started');
      props.onDone();
    },
  });
  const choose = (next: LoraVersionPreview | undefined) => {
    setVersion(next);
    setMapping({});
    setDetails({ ...details, trigger_words: next?.trigger_words ?? [] });
  };
  const routes = mapped(mapping).map((item) => item.route);
  const ready =
    routes.length > 0 && new Set(routes).size === routes.length && !!details.name.trim();
  return (
    <form
      className="grid gap-5 border-t border-line pt-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (version) add.mutate(version.id);
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2 sm:items-end">
        <Field label="Version">
          <Select
            value={version?.id ?? ''}
            disabled={add.isPending}
            onChange={(event) =>
              choose(preview.versions.find((item) => item.id === Number(event.target.value)))
            }
          >
            {preview.versions.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {item.base_model}
              </option>
            ))}
          </Select>
        </Field>
        {version?.family && (
          <p className="pb-2 text-sm text-muted">
            Model family{' '}
            <strong className="ml-1 font-semibold text-fg">
              {loraFamilyLabels[version.family]}
            </strong>
          </p>
        )}
      </div>
      {version?.family ? (
        <fieldset disabled={add.isPending} className="grid gap-5">
          <FileMappings
            family={version.family}
            files={version.files}
            value={mapping}
            onChange={setMapping}
          />
          <GuidanceFields value={details} onChange={setDetails} />
          {add.error && <Notice tone="danger">{add.error.message}</Notice>}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={!ready}>
              {add.isPending ? 'Submitting…' : 'Apply'}
            </Button>
          </div>
        </fieldset>
      ) : (
        <Notice tone="danger">
          {version?.base_model ?? 'This model'} is not supported. Choose a Krea 2, MiniMax H3 Image
          or MiniMax H3 LoRA.
        </Notice>
      )}
    </form>
  );
}
