import type { Provider } from '../shared/contracts/pool.js';
import type { WorkflowId } from '../shared/studio.js';

const currencies = new Map<number, Intl.NumberFormat>();
/** US dollars with two decimals, or up to four for sub-cent rates such as $0.0042/hr. */
export function money(value: number, decimals = value > 0 && value < 0.01 ? 4 : 2) {
  let format = currencies.get(decimals);
  if (!format) {
    format = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: decimals,
    });
    currencies.set(decimals, format);
  }
  return format.format(value);
}

/** Accumulated spend: tiny amounts read as "<$0.01" rather than fractions of a cent. */
export const spend = (value: number) => (value > 0 && value < 0.01 ? '<$0.01' : money(value, 2));

export function bytes(value: number) {
  if (!Number.isFinite(value) || value < 0) return 'Size unavailable';
  const unit = value ? Math.min(3, Math.max(0, Math.floor(Math.log(value) / Math.log(1024)))) : 0;
  const amount = (value / 1024 ** unit).toLocaleString('en-US', {
    maximumFractionDigits: unit ? 1 : 0,
  });
  return `${amount} ${['B', 'KB', 'MB', 'GB'][unit]}`;
}

/** Compact running time: "<1m", "42m", "3h 5m". */
export function elapsed(seconds: number) {
  if (seconds < 60) return '<1m';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export const dateTime = (iso: string) => new Date(iso).toLocaleString();

export const providers: ReadonlyArray<Provider> = ['vast', 'runpod'];
export const providerName = (provider: Provider) => (provider === 'runpod' ? 'RunPod' : 'Vast');

/** "1 worker", "3 workers". */
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export const workflowNames: Record<WorkflowId, string> = {
  'text-to-image': 'Text to image',
  'image-to-image': 'Image to image',
  'text-to-video': 'Text to video',
  'reference-to-video': 'Reference to video',
};

/** 32 hex characters. Unlike crypto.randomUUID, works when Seed is opened over plain HTTP. */
export const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
