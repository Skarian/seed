import React, { useMemo, useState } from 'react';
import type { PoolIssue, Provider, WorkerClass, WorkerOffer } from '../shared/contracts/pool.js';
import { compareOffers, type OfferSort } from '../shared/worker-offers.js';
import { useOffers } from './api.js';
import { plural, providerName, providers } from './format.js';
import { GpuTypeFilter, LaunchBar, OfferCard } from './offers.js';
import { useStore } from './store.js';
import { credentialIssue, CredentialsButton } from './worker-card.js';
import { Button, Empty, Field, Loading, Notice, Select, TextInput, cx, useNow } from './ui.js';

type Filters = { region: string; ceiling: string; sort: OfferSort; gpuTypes: string[] };
const defaults: Filters = { region: 'all', ceiling: '', sort: 'price', gpuTypes: [] };
const roles = {
  image: {
    label: 'Image worker',
    hint: 'Krea generation · H3 editing on RTX 5090 or RTX PRO 6000',
  },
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
  const issues = offers.error ? [] : (offers.data?.issues ?? []);
  const shown = issues.filter((issue) => !issue.provider || issue.provider === provider);
  const unavailable = shown.find((issue) => issue.code === 'availability_unavailable');
  const searching = offers.isFetching;
  const selected = items.filter((offer) => selection[offer.id]);
  const now = useNow(5000);
  return (
    <div className="grid gap-3">
      <div role="group" aria-label="Worker type" className="grid grid-cols-2 gap-2">
        {(['image', 'video'] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={role === value}
            onClick={() => setWorkers({ workerClass: value })}
            className="grid gap-0.5 rounded-lg border border-line bg-surface px-3 py-2 text-left transition-colors hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-soft"
          >
            <span className="font-semibold">{roles[value].label}</span>
            <span className="text-sm text-muted">{roles[value].hint}</span>
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between gap-3">
        <div role="group" aria-label="GPU provider" className="flex rounded-md bg-sunken p-1">
          {providers.map((value) => {
            const own = items.filter((item) => item.provider === value);
            const count = own.reduce((sum, item) => sum + (selection[item.id] ?? 0), 0);
            const problem = issues.some((issue) => issue.provider === value);
            const status =
              !problem &&
              !offers.error &&
              !searching &&
              plural(own.length, value === 'vast' ? 'host' : 'GPU type');
            return (
              <button
                key={value}
                type="button"
                aria-label={providerName(value)}
                aria-description={problem ? 'Needs attention' : undefined}
                aria-pressed={provider === value}
                onClick={() => setProvider(value)}
                className="grid min-w-24 content-center rounded-[6px] px-3 py-1.5 text-left transition-colors hover:text-fg aria-pressed:bg-surface dark:aria-pressed:bg-line-strong aria-pressed:shadow-sm aria-pressed:ring-1 aria-pressed:ring-line"
              >
                <span className="flex items-center gap-2 font-medium">
                  {providerName(value)}
                  {problem && <span className="size-1.5 rounded-full bg-warn" />}
                </span>
                <span className="text-xs text-muted">
                  {[count > 0 && count + ' selected', status].filter(Boolean).join(' · ') || '—'}
                </span>
              </button>
            );
          })}
        </div>
        <Button disabled={searching} onClick={() => void offers.refetch()}>
          {searching ? 'Searching…' : 'Refresh'}
        </Button>
      </div>
      <OfferFilters provider={provider} view={view} searching={searching} />
      {(offers.error || unavailable) && (
        <Notice tone="danger" onRetry={() => void offers.refetch()}>
          {unavailable?.provider
            ? "Couldn't reach " + providerName(unavailable.provider)
            : "Couldn't search for GPUs"}
        </Notice>
      )}
      {shown
        .filter((issue) => issue.code !== 'availability_unavailable')
        .map((issue) => (
          <IssueNotice
            key={`${issue.provider ?? ''}:${issue.code}:${issue.message}`}
            issue={issue}
          />
        ))}
      {searching && !items.length ? (
        <Loading className="justify-center py-10">Searching available GPUs…</Loading>
      ) : view.filtered.length ? (
        <div className="grid gap-2.5">
          {view.filtered.map((offer) => (
            <OfferCard key={offer.id} offer={offer} now={now} />
          ))}
        </div>
      ) : (
        !offers.error &&
        (view.own.length > 0 || !shown.length) && (
          <NoOffers
            provider={provider}
            filtered={view.filters.gpuTypes.length > 0}
            onClear={() => view.setFilter({ gpuTypes: [] })}
          />
        )
      )}

      <LaunchBar selected={selected} searching={searching} now={now} />
    </div>
  );
}

function IssueNotice({ issue }: { issue: PoolIssue }) {
  const name = issue.provider && providerName(issue.provider);
  const prefix =
    name && !issue.message.toLowerCase().includes(name.toLowerCase()) ? `${name}: ` : '';
  return (
    <Notice
      tone={issue.action || credentialIssue(issue.code) ? 'warn' : 'danger'}
      role="status"
      action={<CredentialsButton size="sm" code={issue.code} />}
    >
      {prefix}
      {issue.message}
    </Notice>
  );
}

function NoOffers(props: { provider: Provider; filtered: boolean; onClear: () => void }) {
  // Each provider suggests its own remedies, never the other provider.
  const hint = props.filtered
    ? 'Choose other GPU types, clear the GPU filter or adjust the other filters.'
    : props.provider === 'vast'
      ? 'Try another region, raise the rate limit or refresh availability.'
      : 'Raise the rate limit or refresh availability.';
  return (
    <div className="rounded-lg border border-dashed border-line-strong">
      <Empty
        title="No matching GPUs"
        action={props.filtered && <Button onClick={props.onClear}>Clear GPU filter</Button>}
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
    <div
      className={cx(
        'grid grid-cols-2 gap-3 [&>*]:min-w-0',
        vast ? 'md:grid-cols-4' : 'md:grid-cols-3 max-md:[&>:last-child]:col-span-2',
      )}
    >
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
            const sort = sorts[props.provider].find((option) => option === event.target.value);
            if (sort) setFilter({ sort });
          }}
        >
          {sorts[props.provider].map((sort) => (
            <option key={sort} value={sort}>
              {sortLabels[sort]}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}
const sortLabels: Record<OfferSort, string> = {
  price: 'Lowest hourly rate',
  download_cost: 'Lowest download cost',
  download_speed: 'Fastest download',
  reliability: 'Highest reliability',
  availability: 'Highest availability',
};
const sorts: Record<Provider, OfferSort[]> = {
  vast: ['price', 'download_cost', 'download_speed', 'reliability'],
  runpod: ['price', 'availability'],
};
