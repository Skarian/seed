import React, { useMemo, useState } from 'react';
import type { PoolIssue, Provider, WorkerClass, WorkerOffer } from '../../shared/contracts/pool.js';
import { compareOffers, type OfferSort } from '../../shared/worker-offers.js';
import { useOffers } from './api.js';
import { plural, providerName, providers } from './format.js';
import { GpuTypeFilter, LaunchBar, OfferCard } from './offers.js';
import { useStore } from './store.js';
import { credentialIssue, useOpenCredentials } from './worker-card.js';
import { Button, Empty, Field, Notice, Select, Spinner, TextInput, cx, useNow } from './ui.js';

type Filters = { region: string; ceiling: string; sort: OfferSort; gpuTypes: string[] };
const defaults: Filters = { region: 'all', ceiling: '', sort: 'price', gpuTypes: [] };
const roles = {
  image: { label: 'Image worker', hint: 'Krea generation · Qwen editing' },
  video: { label: 'Video worker', hint: 'H3 videos · references and native audio' },
};

/** Filters per worker class and provider, kept while the tab is open. */
function useFilters(items: WorkerOffer[], role: WorkerClass, provider: Provider) {
  const [byView, setByView] = useState<Record<string, Filters>>({});
  const view = `${role}:${provider}`;
  const filters = byView[view] ?? defaults;
  const setFilter = (change: Partial<Filters>) =>
    setByView((current) => ({ ...current, [view]: { ...(current[view] ?? defaults), ...change } }));
  const result = useMemo(() => {
    const own = items.filter((offer) => offer.provider === provider);
    const filtered = own
      .filter(
        (offer) =>
          (!filters.gpuTypes.length || filters.gpuTypes.includes(offer.gpu)) &&
          (provider === 'runpod' || filters.region === 'all' || offer.region === filters.region) &&
          (!filters.ceiling || offer.hourly <= Number(filters.ceiling)),
      )
      .sort((a, b) => compareOffers(a, b, filters.sort));
    return { own, filtered, gpuTypes: [...new Set(own.map((offer) => offer.gpu))] };
  }, [items, provider, filters]);
  return { filters, setFilter, ...result };
}

export function AddWorkers() {
  const role = useStore((state) => state.workers.workerClass);
  const setWorkers = useStore((state) => state.setWorkers);
  const selection = useStore((state) => state.selection);
  const offers = useOffers(role);
  const [provider, setProvider] = useState<Provider>('vast');
  const items = offers.data?.items ?? [];
  const view = useFilters(items, role, provider);
  const issues = offers.data?.issues ?? [];
  const shown = issues.filter((issue) => !issue.provider || issue.provider === provider);
  const searching = offers.isFetching;
  const selected = items.filter((offer) => selection[offer.id]);
  const now = useNow(5000);
  return (
    <div className="grid gap-5">
      <div role="group" aria-label="Worker type" className="grid grid-cols-2 gap-2">
        {(['image', 'video'] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={role === value}
            onClick={() => setWorkers({ workerClass: value })}
            className="grid gap-0.5 rounded-lg border border-line bg-surface px-4 py-3 text-left transition-colors hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-soft"
          >
            <span className="font-semibold">{roles[value].label}</span>
            <span className="text-sm text-muted">{roles[value].hint}</span>
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between gap-3">
        <div role="group" aria-label="GPU provider" className="flex rounded-md bg-sunken p-1">
          {providers.map((value) => (
            <ProviderButton
              key={value}
              provider={value}
              current={provider === value}
              onClick={() => setProvider(value)}
              selected={selected
                .filter((offer) => offer.provider === value)
                .reduce((sum, offer) => sum + (selection[offer.id] ?? 0), 0)}
              status={providerStatus(value, items, issues, searching)}
            />
          ))}
        </div>
        <Button disabled={searching} onClick={() => void offers.refetch()}>
          {searching ? 'Searching…' : 'Refresh'}
        </Button>
      </div>
      <OfferFilters provider={provider} view={view} searching={searching} />
      {offers.error && (
        <Notice
          action={
            <Button size="sm" onClick={() => void offers.refetch()}>
              Retry search
            </Button>
          }
        >
          {offers.error.message || 'Could not search for workers.'}
        </Notice>
      )}
      {shown.map((issue) => (
        <IssueNotice key={`${issue.provider ?? ''}:${issue.code}:${issue.message}`} issue={issue} />
      ))}
      {searching && !items.length ? (
        <p role="status" className="flex items-center justify-center gap-2 py-10 text-muted">
          <Spinner /> Searching available GPUs…
        </p>
      ) : view.filtered.length ? (
        <div className="grid gap-2.5">
          {view.filtered.map((offer) => (
            <OfferCard key={offer.id} offer={offer} now={now} />
          ))}
        </div>
      ) : (
        <NoOffers
          provider={provider}
          attention={!view.own.length && shown.length > 0}
          filtered={view.filters.gpuTypes.length > 0}
          onClear={() => view.setFilter({ gpuTypes: [] })}
        />
      )}
      <p className="text-sm text-subtle">
        Every new worker prepares all enabled compatible LoRAs. Availability is checked again when
        you start. Workers remain rented until you quit them. Startup, idle time and transfers may
        add to the total. Estimated spend begins when resources are allocated.
      </p>
      <LaunchBar selected={selected} searching={searching} now={now} />
    </div>
  );
}

function providerStatus(
  provider: Provider,
  items: WorkerOffer[],
  issues: PoolIssue[],
  searching: boolean,
) {
  if (searching) return 'Searching…';
  if (issues.some((issue) => issue.provider === provider)) return 'Needs attention';
  const count = items.filter((offer) => offer.provider === provider).length;
  return plural(count, provider === 'vast' ? 'host' : 'GPU type');
}
function ProviderButton(props: {
  provider: Provider;
  current: boolean;
  selected: number;
  status: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={providerName(props.provider)}
      aria-pressed={props.current}
      onClick={props.onClick}
      className="grid min-w-24 rounded-[6px] px-3 py-1.5 text-left transition-colors hover:text-fg aria-pressed:bg-surface aria-pressed:shadow-[0_1px_2px_rgb(0_0_0/0.08)] aria-pressed:ring-1 aria-pressed:ring-line"
    >
      <span className="font-medium">{providerName(props.provider)}</span>
      <span className="text-xs text-muted">
        {props.selected ? `${props.selected} selected · ` : ''}
        {props.status}
      </span>
    </button>
  );
}

function IssueNotice({ issue }: { issue: PoolIssue }) {
  const openCredentials = useOpenCredentials();
  const name = issue.provider && providerName(issue.provider);
  const prefix =
    name && !issue.message.toLowerCase().includes(name.toLowerCase()) ? `${name}: ` : '';
  return (
    <Notice
      role="status"
      action={
        credentialIssue(issue.code) && (
          <Button size="sm" onClick={openCredentials}>
            Open Credentials
          </Button>
        )
      }
    >
      {prefix}
      {issue.message}
    </Notice>
  );
}

function NoOffers(props: {
  provider: Provider;
  attention: boolean;
  filtered: boolean;
  onClear: () => void;
}) {
  // Each provider suggests its own remedies, never the other provider.
  const hint = props.attention
    ? 'Resolve the provider messages above, then refresh availability.'
    : props.filtered
      ? 'Choose other GPU types, clear the GPU filter or adjust the other filters.'
      : props.provider === 'vast'
        ? 'Try another region, raise the rate limit or refresh availability.'
        : 'Raise the rate limit or refresh availability.';
  return (
    <div className="rounded-lg border border-dashed border-line-strong">
      <Empty
        title={props.attention ? 'Availability needs attention' : 'No matching GPUs'}
        action={
          !props.attention &&
          props.filtered && <Button onClick={props.onClear}>Clear GPU filter</Button>
        }
      >
        {hint}
      </Empty>
    </div>
  );
}

function OfferFilters(props: {
  provider: Provider;
  view: ReturnType<typeof useFilters>;
  searching: boolean;
}) {
  const { filters, setFilter, own } = props.view;
  const vast = props.provider === 'vast';
  return (
    <div className={cx('grid gap-3 sm:grid-cols-2', vast ? 'md:grid-cols-4' : 'md:grid-cols-3')}>
      <GpuTypeFilter
        options={props.view.gpuTypes}
        value={filters.gpuTypes}
        searching={props.searching}
        onChange={(gpuTypes) => setFilter({ gpuTypes })}
      />
      {vast && (
        <Field label="Region">
          <Select
            value={filters.region}
            onChange={(event) => setFilter({ region: event.target.value })}
          >
            <option value="all">All regions</option>
            {[...new Set(own.map((offer) => offer.region))].sort().map((region) => (
              <option key={region}>{region}</option>
            ))}
          </Select>
        </Field>
      )}
      <Field label="Maximum hourly rate">
        <TextInput
          type="number"
          min="0"
          step="0.1"
          inputMode="decimal"
          placeholder="No limit"
          value={filters.ceiling}
          onChange={(event) => setFilter({ ceiling: event.target.value })}
        />
      </Field>
      <Field label="Sort by">
        <Select
          value={filters.sort}
          onChange={(event) => {
            const sort = sorts.find((option) => option === event.target.value);
            if (sort) setFilter({ sort });
          }}
        >
          <option value="price">Lowest hourly rate</option>
          {vast ? (
            <>
              <option value="download_cost">Lowest download cost</option>
              <option value="download_speed">Fastest download</option>
              <option value="reliability">Highest reliability</option>
            </>
          ) : (
            <option value="availability">Highest availability</option>
          )}
        </Select>
      </Field>
    </div>
  );
}
const sorts: OfferSort[] = [
  'price',
  'download_cost',
  'download_speed',
  'reliability',
  'availability',
];
