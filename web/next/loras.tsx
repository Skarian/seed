import React, { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ChatMode } from '../../shared/chat.js';
import type { LoraSelection } from '../../shared/generation.js';
import type { LoraRoute } from '../../shared/loras.js';
import { api, keys, usePool } from './api.js';
import { navigate } from './router.js';
import { useStore } from './store.js';
import { Checkbox, Disclosure, TextInput, cx } from './ui.js';

// The LoRA picker of the request form.

/** `GET /loras`: the LoRAs offered in a mode. Not declared in shared/. */
type Lora = LoraSelection & {
  name: string;
  version?: string;
  description?: string;
  source_url?: string;
  route: LoraRoute;
  compatibility: 'untested' | 'verified';
  source_status: 'ready' | 'needs_source';
  default_scale: number;
  trigger_words?: string[];
};

const link = 'font-medium text-accent-ink hover:underline';
const AdminLink = ({ children }: { children: string }) => (
  <button type="button" className={link} onClick={() => navigate('/admin?section=loras')}>
    {children}
  </button>
);
function LoraOption(props: {
  lora: Lora;
  selected?: LoraSelection;
  full: boolean;
  onChange: (pick?: LoraSelection) => void;
}) {
  const { lora, selected, onChange } = props;
  const pool = usePool().data;
  const openWorkers = useStore((state) => state.openWorkers);
  const installed = [...(pool?.workers ?? []), ...(pool?.local ? [pool.local] : [])].some(
    (worker) =>
      !worker.quit_mode &&
      worker.state !== 'released' &&
      worker.installed_loras.some((item) => item.id === lora.id && item.revision === lora.revision),
  );
  const needsSource = lora.source_status === 'needs_source';
  const strength = (event: React.ChangeEvent<HTMLInputElement>) => {
    if (selected) onChange({ ...selected, scale: Number(event.target.value) });
  };
  const scale = { min: 0, max: 4, step: 0.1, value: selected?.scale, onChange: strength };
  return (
    <li
      className={cx(
        'grid gap-2 rounded-md border p-3',
        selected ? 'border-accent/40 bg-accent-soft/50' : 'border-line',
      )}
    >
      <Checkbox
        checked={!!selected}
        disabled={!selected && (props.full || needsSource)}
        onCheckedChange={(on) =>
          onChange(
            on ? { id: lora.id, revision: lora.revision, scale: lora.default_scale } : undefined,
          )
        }
        label={
          <span className="font-medium">
            {lora.name}
            {lora.version && <span className="ml-1.5 font-normal text-subtle">{lora.version}</span>}
          </span>
        }
      />
      {lora.description && <p className="text-sm text-muted">{lora.description}</p>}
      {needsSource && (
        <p className="text-sm text-warn">
          Reimport from Civitai before starting a worker. <AdminLink>Open LoRAs ↗</AdminLink>
        </p>
      )}
      {selected && !needsSource && !installed && (
        <p className="text-sm text-muted">
          Needs a newly prepared worker.{' '}
          <button
            type="button"
            className={link}
            onClick={() => openWorkers(lora.route === 'image' ? 'image' : 'video')}
          >
            Open workers ↗
          </button>
        </p>
      )}
      {selected && (
        <div className="grid grid-cols-[72px_1fr] items-center gap-x-3 gap-y-1">
          <TextInput
            type="number"
            aria-label={`Strength for ${lora.name}`}
            className="h-8 tabular-nums"
            {...scale}
          />
          <input
            type="range"
            aria-label={`Strength slider for ${lora.name}`}
            className="accent-accent"
            {...scale}
          />
          <span className="col-span-2 text-xs text-subtle">
            Strength 0–4 · Default {lora.default_scale}
          </span>
        </div>
      )}
      <Disclosure summary="Details">
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted">
          {lora.compatibility === 'verified' ? 'Runtime verified' : 'Not yet tested on a worker'}
          {lora.source_url && (
            <a href={lora.source_url} target="_blank" rel="noopener noreferrer" className={link}>
              Source ↗
            </a>
          )}
          {!!lora.trigger_words?.length && <span>Triggers: {lora.trigger_words.join(', ')}</span>}
          <AdminLink>Manage in Admin ↗</AdminLink>
        </p>
      </Disclosure>
    </li>
  );
}

/** Up to three LoRAs for the request's route. Choices that no longer fit the route, or whose
 *  revision changed, are dropped without asking. */
export function LoraPicker(props: {
  mode: ChatMode;
  route: LoraRoute;
  value: LoraSelection[];
  onChange: (loras: LoraSelection[]) => void;
}) {
  const { route, value, onChange } = props;
  const loras = useQuery({
    queryKey: [...keys.loras, props.mode],
    queryFn: ({ signal }) =>
      api<{ items: Lora[] }>(`/loras?mode=${props.mode}`, ['items'], { signal }),
    select: (data) => data.items,
  });
  const offered = loras.data?.filter((lora) => lora.route === route);
  const kept =
    offered &&
    value.filter((pick) =>
      offered.some((lora) => lora.id === pick.id && lora.revision === pick.revision),
    );
  const dropped = !!kept && kept.length !== value.length;
  useEffect(() => {
    if (dropped && kept) onChange(kept);
  }, [dropped, kept, onChange]);
  const note = 'text-sm text-subtle';
  return (
    <fieldset className="col-span-2 grid gap-2">
      <legend className="mb-1.5 text-sm font-medium">
        LoRAs{value.length ? ` (${value.length})` : ''}
      </legend>
      {loras.isError ? (
        <p role="alert" className="text-sm text-danger">
          Could not load LoRAs.{' '}
          <button type="button" className={link} onClick={() => void loras.refetch()}>
            Retry
          </button>
        </p>
      ) : !offered ? (
        <p role="status" className={note}>
          Loading LoRAs…
        </p>
      ) : !offered.length ? (
        <p className={note}>
          No LoRAs available for this workflow. <AdminLink>Import LoRAs ↗</AdminLink>
        </p>
      ) : (
        <ul className="grid gap-2">
          {offered.map((lora) => (
            <LoraOption
              key={lora.id}
              lora={lora}
              selected={value.find((pick) => pick.id === lora.id)}
              full={value.length >= 3}
              onChange={(pick) =>
                onChange([...value.filter((item) => item.id !== lora.id), ...(pick ? [pick] : [])])
              }
            />
          ))}
        </ul>
      )}
    </fieldset>
  );
}
