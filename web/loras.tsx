import React, { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Mode } from '../shared/contracts/common.js';
import type { GenerationRequest, LoraSelection } from '../shared/contracts/generation.js';
import type { LoraEntry as Lora, LoraRoute } from '../shared/contracts/loras.js';
import { loraFor, loraWorker } from '../shared/loras.js';
import { keys, read, usePool } from './api.js';
import { navigate } from './router.js';
import { useStore } from './store.js';
import { Checkbox, Disclosure, TextInput, cx } from './ui.js';

// The LoRA picker of the request form.

/** The LoRAs offered in a mode; the studio poll refreshes them when their revision changes. */
const useLoras = (mode: Mode, enabled = true) =>
  useQuery({
    queryKey: [...keys.loras, mode],
    queryFn: read<{ items: Lora[] }>(`/loras?mode=${mode}`, ['items']),
    select: (data) => data.items,
    enabled,
  });
export function useLoraNames({ mode, loras: picks = [] }: GenerationRequest) {
  const entries = useLoras(mode, picks.length > 0).data;
  return picks.map((pick) => {
    const entry = entries?.find((lora) => lora.id === pick.id);
    const name = entry ? [entry.name, entry.version].filter(Boolean).join(' ') : 'LoRA';
    return { name, scale: pick.scale };
  });
}

const link =
  'inline-flex items-center font-medium text-accent-ink hover:underline pointer-coarse:min-h-11';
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
            onClick={() => openWorkers(loraWorker(lora.route))}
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

/** Up to three LoRAs for the request's route. A choice made for one video workflow follows
 *  the inputs to the other. Ones that do not fit, or whose revision changed, are dropped. */
export function LoraPicker(props: {
  mode: Mode;
  route: LoraRoute;
  value: LoraSelection[];
  onChange: (loras: LoraSelection[]) => void;
}) {
  const { route, value, onChange } = props;
  const loras = useLoras(props.mode);
  const offered = loras.data?.filter((lora) => lora.route === route);
  const kept =
    loras.data &&
    value.flatMap((pick) => {
      const lora = loraFor(pick, loras.data, route);
      if (!lora) return [];
      return lora.id === pick.id ? pick : { ...pick, id: lora.id, revision: lora.revision };
    });
  const changed =
    !!kept && (kept.length !== value.length || kept.some((pick, index) => pick !== value[index]));
  useEffect(() => {
    if (changed && kept) onChange(kept);
  }, [changed, kept, onChange]);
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
