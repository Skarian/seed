import { expect, vi } from 'vitest';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { createProviders } from '../server/pool/providers.js';
import type { OfferResult } from '../server/worker/contracts.js';
import type { Provider } from '../shared/contracts/pool.js';
import { rentalRecord, requestUrl, tempStudio } from './fake-pool.js';

export const release = { image: 'example/worker@sha256:' + 'a'.repeat(64), disk_gb: 180 };
export const record = (result: OfferResult) =>
  rentalRecord({ id: 'recorded-worker', offer: result.offer, provider_data: result.data });
type Request = { url: string; method: string; body: unknown };
type Reply = (url: string, method: string, body: unknown) => Response;
/** Provider drivers over a recorded fetch whose replies each test chooses. */
export async function fixture(
  fn: (
    providers: ReturnType<typeof createProviders>,
    requests: Request[],
    respond: (reply: Reply) => void,
    quote: (provider: Provider) => Promise<ReturnType<typeof record>>,
  ) => Promise<void>,
) {
  const { root, paths } = tempStudio('provider-');
  writeFileSync(
    path.join(paths.config, 'credentials.json'),
    JSON.stringify({ runpodApiKey: 'fixture-key', vastApiKey: 'fixture-key' }),
  );
  const requests: Request[] = [];
  let response: Reply = () => {
    throw Error('Unexpected provider request');
  };
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const url = requestUrl(input),
      method = init?.method ?? 'GET',
      body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-key');
    return Promise.resolve(response(url, method, body));
  });
  const providers = createProviders(paths, fetcher);
  // Records a rental from the provider's one fixture offer.
  const quote = async (provider: Provider) => {
    response = () => (provider === 'vast' ? json({ offers: [vastOffer] }) : json({ gpus: [gpu] }));
    return record((await providers[provider].offers('video', release))[0]!);
  };
  try {
    const respond = (reply: Reply) => {
      response = reply;
    };
    await fn(providers, requests, respond, quote);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
export const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const Captured = Type.Object({
  status: Type.Number(),
  response: Type.Optional(Type.Unknown()),
  body: Type.Optional(Type.String()),
  retry_after: Type.Optional(Type.String()),
});
/** A synthetic provider exchange from tests/fixtures/provider-synthetic. */
export function captured(name: string) {
  const url = new URL(`./fixtures/provider-synthetic/${name}.json`, import.meta.url),
    value: unknown = JSON.parse(readFileSync(url, 'utf8'));
  if (!Value.Check(Captured, value)) throw Error(`Invalid provider fixture ${name}.`);
  return value;
}
export const gpu = {
  id: 'NVIDIA RTX PRO 6000 Blackwell Server Edition',
  memory: 96,
  secure: true,
  price: { secure: 2 },
  availability: 'HIGH',
};
export const vastOffer = {
  id: 17,
  num_gpus: 1,
  gpu_name: 'RTX PRO 6000 Blackwell',
  gpu_ram: 96000,
  cpu_ram: 128000,
  cuda_max_good: 13,
  disk_space: 500,
  direct_port_count: 8,
  reliability2: 0.999,
  verification: 'verified',
  dph_total: 1.5,
  storage_cost: 0.1,
  geolocation: 'fixture',
};
/** Synthetic SSH credentials for a provider create call. */
export const auth = { public_key: 'ssh-fixture', pairing_secret: 'fixture-secret' };
