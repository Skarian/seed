import React, { useRef } from 'react';
import type { LaunchRequest, WorkerOffer } from '../shared/contracts/pool.js';
import { modelDownloadCost } from '../shared/worker-offers.js';
import { ApiError, useLaunch } from './api.js';
import { money, newId, plural, providerName } from './format.js';
import { Popover } from './overlays.js';
import { useStore } from './store.js';
import { Button, Checkbox, ChevronIcon, Disclosure, ErrorText, Select, cx } from './ui.js';
import { credentialIssue } from './worker-card.js';

/** A type that sells out while chosen stays listed, so the filter never silently broadens. */
export function GpuTypeFilter(props: {
  options: string[];
  value: string[];
  searching: boolean;
  onChange: (value: string[]) => void;
}) {
  const { options, value } = props;
  const choices = [...new Set([...options, ...value])].sort((a, b) =>
    a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }),
  );
  const summary =
    value.length === 0
      ? 'All GPU types'
      : value.length === 1
        ? value[0]
        : `${value.length} GPU types selected`;
  return (
    <div className="grid min-w-0 gap-1.5">
      <span className="text-sm font-medium">GPU type</span>
      <Popover
        label="GPU type"
        align="start"
        trigger={
          <button
            type="button"
            aria-label={`GPU type: ${summary}`}
            className="flex h-9 min-w-0 items-center justify-between gap-2 rounded-md border border-line-strong bg-surface px-3 text-left hover:border-subtle"
          >
            <span className="truncate">{summary}</span>
            <ChevronIcon className="text-subtle" />
          </button>
        }
      >
        <div className="mb-2 flex items-center justify-between gap-2 text-muted">
          <span>Choose one or more</span>
          <Button
            size="sm"
            variant="ghost"
            disabled={!value.length}
            onClick={() => props.onChange([])}
          >
            Clear GPU filter
          </Button>
        </div>
        <div className="grid max-h-64 gap-2 overflow-y-auto">
          {choices.map((gpu) => (
            <Checkbox
              key={gpu}
              checked={value.includes(gpu)}
              onCheckedChange={(checked) =>
                props.onChange(checked ? [...value, gpu] : value.filter((name) => name !== gpu))
              }
              label={
                <>
                  {gpu}
                  {!props.searching && !options.includes(gpu) && (
                    <span className="ml-1.5 text-subtle">Currently unavailable</span>
                  )}
                </>
              }
            />
          ))}
          {!choices.length && (
            <p className="text-subtle">
              {props.searching ? 'Searching GPU types…' : 'No GPU types available.'}
            </p>
          )}
        </div>
      </Popover>
    </div>
  );
}

const stockLabels = { HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };
const network = (mbps?: number) =>
  mbps === undefined
    ? undefined
    : mbps >= 1000
      ? `${(mbps / 1000).toFixed(1)} Gbit/s`
      : `${Math.round(mbps)} Mbit/s`;
const perGb = (rate?: number) => (rate === undefined ? undefined : `${money(rate, 4)}/GB`);
export function OfferCard({ offer, now }: { offer: WorkerOffer; now: number }) {
  const quantity = useStore((state) => state.selection[offer.id] ?? 0);
  const select = useStore((state) => state.select);
  const meta = [
    offer.region !== 'Unknown region' && offer.region,
    offer.reliability !== undefined &&
      `${Number((offer.reliability * 100).toFixed(2))}% reliability`,
    !offer.available
      ? 'Unavailable'
      : offer.stock
        ? stockLabels[offer.stock] + ' availability'
        : 'Available now',
  ]
    .filter(Boolean)
    .join(' · ');
  const stale = Date.parse(offer.expires_at) <= now;
  return (
    <article
      className={cx(
        'grid gap-1.5 rounded-lg border bg-surface px-3 py-2.5 transition-colors',
        quantity ? 'border-accent bg-accent-soft/40' : 'border-line',
      )}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <Checkbox
            checked={quantity > 0}
            disabled={!offer.available || stale}
            onCheckedChange={(checked) => select(offer.id, checked ? 1 : 0)}
            label={
              <span className="flex flex-wrap items-baseline gap-x-2 font-semibold">
                {offer.gpu}
                <span className="text-sm font-normal text-muted">
                  {Number(offer.vram_gb.toFixed(1))} GB VRAM
                </span>
              </span>
            }
          />
          <p className="pl-[26px] text-sm text-muted">{meta}</p>
        </div>
        <strong className="flex items-center whitespace-nowrap font-semibold tabular-nums pointer-coarse:min-h-11">
          {money(offer.hourly)}/hr
        </strong>
      </div>
      <div className="flex flex-wrap items-start justify-between gap-3 pl-[26px]">
        <MachineDetails offer={offer} />
        <span className="ml-auto text-sm text-muted">
          {stale ? (
            'Quote expired'
          ) : quantity > 0 && offer.max_quantity > 1 ? (
            <Select
              aria-label={`Quantity for ${offer.gpu} on ${providerName(offer.provider)}`}
              value={quantity}
              onChange={(event) => select(offer.id, Number(event.target.value))}
              className="w-20"
            >
              {Array.from({ length: Math.min(offer.max_quantity, 16) }, (_, index) => (
                <option key={index + 1}>{index + 1}</option>
              ))}
            </Select>
          ) : null}
        </span>
      </div>
    </article>
  );
}

function MachineDetails({ offer }: { offer: WorkerOffer }) {
  const cost = modelDownloadCost(offer);
  const rows: Array<[string, string | undefined]> = [
    ['Video settings', offer.hardware_profile],
    [
      'RAM',
      offer.ram_gb !== undefined
        ? Math.round(offer.ram_gb) + ' GB'
        : offer.min_ram_gb !== undefined
          ? offer.min_ram_gb + ' GB minimum'
          : undefined,
    ],
    ['Cloud', offer.cloud && (offer.cloud === 'secure' ? 'Secure' : 'Community')],
    ['Host', offer.verified ? 'Verified' : undefined],
    ['Model download', cost === undefined ? undefined : money(cost) + ' estimated'],
    [
      'Base models',
      offer.model_download_bytes === undefined
        ? undefined
        : (offer.model_download_bytes / 1e9).toFixed(1) + ' GB',
    ],
    ['Download speed', network(offer.download_mbps)],
    ['Disk', `${offer.disk_gb} GB · ${money(offer.storage_hourly)}/hr`],
    ['CPU', offer.cpu_cores === undefined ? undefined : `${offer.cpu_cores} cores`],
    ['Power limit', offer.power_watts === undefined ? undefined : `${offer.power_watts} W`],
    ['Download fee', offer.provider === 'vast' ? perGb(offer.download_per_gb) : undefined],
    ['Upload fee', offer.provider === 'vast' ? perGb(offer.upload_per_gb) : undefined],
    ['Machine ID', offer.machine_id],
  ];
  return (
    <Disclosure summary="Machine details" className="min-w-0 flex-1">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] [overflow-wrap:anywhere] gap-x-3 gap-y-1 text-sm">
        {rows.map(([label, value]) =>
          value === undefined ? null : (
            <React.Fragment key={label}>
              <dt className="text-muted">{label}</dt>
              <dd className="tabular-nums">{value}</dd>
            </React.Fragment>
          ),
        )}
      </dl>

      {!!offer.locations?.length && (
        <ul aria-label="Regional availability" className="mt-2 grid gap-0.5 text-sm">
          {offer.locations.map((location) => (
            <li key={location.id} className="flex justify-between gap-3">
              {location.name} <span className="text-muted">{stockLabels[location.stock]}</span>
            </li>
          ))}
        </ul>
      )}
    </Disclosure>
  );
}

/** One random key per distinct request, reused when that request is retried. */
function useLaunchKeys() {
  const keys = useRef(new Map<string, string>());
  return {
    key(request: LaunchRequest) {
      const identity = JSON.stringify(request);
      let key = keys.current.get(identity);
      if (!key) {
        key = newId();
        keys.current.set(identity, key);
      }
      return key;
    },
    forget: (request: LaunchRequest) => keys.current.delete(JSON.stringify(request)),
  };
}

export function LaunchBar(props: { selected: WorkerOffer[]; searching: boolean; now: number }) {
  const { selected, searching, now } = props;
  const selection = useStore((state) => state.selection);
  const setWorkers = useStore((state) => state.setWorkers);
  const launch = useLaunch();
  const keys = useLaunchKeys();
  const openCredentials = useStore((state) => state.openCredentials);
  const quantity = (offer: WorkerOffer) => selection[offer.id] ?? 0;
  const count = selected.reduce((sum, offer) => sum + quantity(offer), 0);
  const rate = selected.reduce((sum, offer) => sum + offer.hourly * quantity(offer), 0);
  const expired = selected.some((offer) => Date.parse(offer.expires_at) <= now);
  function start() {
    if (launch.isPending) return;
    // max_hourly is a ceiling: the server refuses the launch if prices rose since the quote.
    const request: LaunchRequest = {
      selections: selected.map((offer) => ({ offer_id: offer.id, quantity: quantity(offer) })),
      max_hourly: Number(rate.toFixed(8)),
    };
    launch.mutate(
      { request, key: keys.key(request) },
      {
        onSuccess: () => {
          keys.forget(request);
          useStore.setState({ selection: {} });
          setWorkers({ tab: 'workers' });
        },
      },
    );
  }
  return (
    <div className="sticky -bottom-5 -mx-5 -mb-5 grid gap-2 border-t border-line bg-surface/95 px-5 py-3 backdrop-blur">
      <div className="flex flex-wrap items-center gap-3">
        <span className="mr-auto text-sm tabular-nums text-muted">
          {count ? (
            <strong className="font-medium text-fg">
              {plural(count, 'worker')} · {money(rate)}/hr
            </strong>
          ) : (
            'Select a GPU to start'
          )}
        </span>
        <Button
          variant="primary"
          disabled={!count || expired || launch.isPending || searching}
          onClick={start}
        >
          {launch.isPending ? 'Starting…' : 'Start'}
        </Button>
      </div>
      <ErrorText>
        {expired && 'These quotes expired. Refresh availability before starting.'}
      </ErrorText>
      {launch.error && (
        <p role="alert" className="text-sm text-danger">
          {launch.error.message}{' '}
          {launch.error instanceof ApiError && credentialIssue(launch.error.code) && (
            <button type="button" className="font-medium underline" onClick={openCredentials}>
              Open Credentials
            </button>
          )}
        </p>
      )}
    </div>
  );
}
