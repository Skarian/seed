import { it, expect } from 'vitest';
import {
  auth,
  captured,
  fixture,
  gpu,
  json,
  record,
  release,
  vastOffer,
} from './fake-providers.js';
import { rentalRecord } from './fake-pool.js';
it('excludes Volta even when the provider advertises enough VRAM and a CUDA 13 host', () =>
  fixture(async (providers, _requests, respond) => {
    respond(() => json({ gpus: [{ ...gpu, id: 'Tesla V100 SXM2 32GB', memory: 32 }] }));
    expect(await providers.runpod.offers('image', release)).toEqual([]);
    respond(() => json({ offers: [{ ...vastOffer, gpu_name: 'Tesla V100', gpu_ram: 32000 }] }));
    expect(await providers.vast.offers('image', release)).toEqual([]);
  }));
it('retains RunPod regional stock without restricting global placement or inventing capacity and network measurements', () =>
  fixture(async (providers, requests, respond) => {
    respond((url) =>
      url.includes('catalog')
        ? json({
            gpus: [
              {
                ...gpu,
                maxCount: { secure: 8 },
                dataCenters: [
                  { id: 'A', name: 'Region A', availability: 'LOW' },
                  { id: 'B', availability: 'NONE' },
                ],
              },
            ],
          })
        : json({ id: 'fixture', status: 'RUNNING' }),
    );
    const [result] = await providers.runpod.offers('image', release);
    expect(result!.offer).toMatchObject({
      cloud: 'secure',
      stock: 'HIGH',
      min_ram_gb: 48,
      locations: [{ id: 'A', name: 'Region A', stock: 'LOW' }],
    });
    expect(result!.offer.download_mbps).toBeUndefined();
    expect(result!.offer.download_per_gb).toBeUndefined();
    expect(result!.offer.ram_gb).toBeUndefined();
    await providers.runpod.create(record(result!), auth);
    const create = requests.find((r) => r.method === 'POST')!.body;
    expect(create).not.toHaveProperty('dataCenterIds');
    expect(create).not.toHaveProperty(['gpu', 'dataCenterIds']);
    expect(create).toHaveProperty(['gpu', 'minRamPerGpu'], 48);
  }));
it('offers RTX 5090 and RTX PRO 6000 for video, naming the profile that applies, and nothing else', () =>
  fixture(async (providers, requests, respond) => {
    const consumer = { ...gpu, id: 'NVIDIA GeForce RTX 5090', memory: 32 };
    respond(() =>
      json({
        gpus: [
          gpu,
          consumer,
          { ...gpu, id: 'NVIDIA GeForce RTX 4090', memory: 24 },
          { ...gpu, id: 'NVIDIA A100', memory: 96 },
        ],
      }),
    );
    const offers = await providers.runpod.offers('video', release);
    expect(offers.map((r) => [r.offer.gpu, r.offer.hardware_profile, r.offer.min_ram_gb])).toEqual([
      ['NVIDIA RTX PRO 6000 Blackwell Server Edition', 'RTX PRO 6000', 128],
      ['NVIDIA GeForce RTX 5090', 'RTX 5090', 64],
    ]);
    respond((_url, method) => json(method === 'POST' ? { id: 'pod' } : { gpus: [consumer] }));
    await providers.runpod.create(record(offers[1]!), auth);
    expect(requests.find((r) => r.method === 'POST')!.body).toHaveProperty(
      ['gpu', 'minRamPerGpu'],
      64,
    );
    respond(() =>
      json({
        offers: [
          { ...vastOffer, id: 1 },
          { ...vastOffer, id: 2, gpu_name: 'RTX 5090', gpu_ram: 32000, cpu_ram: 64000 },
          { ...vastOffer, id: 3, gpu_name: 'RTX 5090', gpu_ram: 32000, cpu_ram: 32000 },
          { ...vastOffer, id: 4, gpu_name: 'RTX 5080', gpu_ram: 16000 },
        ],
      }),
    );
    expect(
      (await providers.vast.offers('video', release)).map((r) => [
        r.data.offer_id,
        r.offer.hardware_profile,
      ]),
    ).toEqual([
      [1, 'RTX PRO 6000'],
      [2, 'RTX 5090'],
    ]);
    expect(requests.at(-1)!.body).toHaveProperty('gpu_ram', { gte: 32000 });
  }));
it('replays observed RunPod startup, direct SSH readiness, and confirmed deletion', () =>
  fixture(async (providers, requests, respond) => {
    const resource = { id: 'fixture-rental', status: 'RUNNING' };
    expect(captured('runpod-created').response).toMatchObject(resource);
    const worker = rentalRecord({ provider: 'runpod', resource });
    const find = (name: string) => {
      const reply = captured(name);
      respond(() => json(reply.response, reply.status));
      return providers.runpod.find(worker);
    };
    const pending = await find('runpod-pending');
    expect(pending).toMatchObject(resource);
    expect(pending?.ssh).toBeUndefined();
    expect((await find('runpod-ready'))?.ssh).toEqual({
      host: '192.0.2.10',
      port: 18918,
      user: 'root',
    });
    expect(await find('runpod-deleted')).toBeNull();
    expect(requests).toHaveLength(3);
    expect(
      requests.every((r) => r.method === 'GET' && r.url.endsWith('/pods/fixture-rental')),
    ).toBe(true);
  }));
it('uses live RunPod capacity and quotes disposable disk separately from GPU compute', () =>
  fixture(async (providers, requests, respond) => {
    respond(() =>
      json({
        gpus: [
          gpu,
          { ...gpu, id: 'unavailable', availability: 'NONE' },
          { ...gpu, id: 'unpriced', price: {} },
        ],
      }),
    );
    const offers = await providers.runpod.offers('video', release);
    expect(offers).toHaveLength(1);
    expect(offers[0]!.offer).toMatchObject({
      compute_hourly: 2,
      storage_hourly: 0.025,
      hourly: 2.025,
    });
    expect(requests[0]!.url).toContain('count=1&minCudaVersion=13.0');
  }));
it('refreshes the rate before creation and refuses a price increase without sending a create request', () =>
  fixture(async (providers, requests, respond, quote) => {
    const w = await quote('runpod');
    respond(() => json({ gpus: [{ ...gpu, price: { secure: 3 } }] }));
    await expect(providers.runpod.create(w, auth)).rejects.toMatchObject({
      definitive: true,
      issue: { code: 'quote_changed' },
    });
    expect(requests.every((r) => r.method === 'GET')).toBe(true);
  }));
it.each(['vast', 'runpod'] as const)(
  'classifies an empty %s revalidation as unavailable without making a purchase',
  (provider) =>
    fixture(async (providers, requests, respond, quote) => {
      const w = await quote(provider);
      respond(() => json(provider === 'vast' ? { offers: [] } : { gpus: [] }));
      await expect(providers[provider].create(w, auth)).rejects.toMatchObject({
        definitive: true,
        issue: { code: 'capacity_unavailable' },
      });
      expect(requests.some((r) => r.method === 'PUT' || r.url.endsWith('/pods'))).toBe(false);
    }),
);
it.each(['vast', 'runpod'] as const)(
  'classifies a %s revalidation without an offer list as unavailable',
  (provider) =>
    fixture(async (providers, requests, respond, quote) => {
      const w = await quote(provider);
      respond(() => json({}));
      await expect(providers[provider].create(w, auth)).rejects.toMatchObject({
        definitive: true,
        issue: { code: 'capacity_unavailable' },
      });
      expect(requests.some((r) => r.method === 'PUT' || r.url.endsWith('/pods'))).toBe(false);
    }),
);
it('finds and verifies RunPod pods beside unrelated odd pods, reading a port sent as text', () =>
  fixture(async (providers, _requests, respond, quote) => {
    const w = await quote('runpod');
    const owned = {
      id: 'owned',
      name: 'seed-recorded-worker',
      status: 'RUNNING',
      machineId: 7,
      cost: 'unknown',
      ssh: { direct: { host: '192.0.2.10', port: '18918', username: 'root' } },
    };
    const unrelated = [{ id: 5, name: null, ssh: 'odd' }, null];
    respond(() => json({ pods: [...unrelated, owned] }));
    expect(await providers.runpod.find(w)).toEqual({
      id: 'owned',
      status: 'RUNNING',
      ssh: { host: '192.0.2.10', port: 18918, user: 'root' },
    });
    await expect(
      providers.runpod.validateCredential!('fixture-key', [
        { ...w, resource: { id: 'owned', status: 'RUNNING' } },
      ]),
    ).resolves.toBeUndefined();
    respond(() => json({ pods: [...unrelated, { ...owned, id: 5 }] }));
    await expect(providers.runpod.find(w)).rejects.toThrow('RunPod returned an invalid pod.');
  }));
it('offers RunPod GPUs whose memory arrives as text and ignores an odd data center list', () =>
  fixture(async (providers, _requests, respond) => {
    respond(() => json({ gpus: [{ ...gpu, memory: '96', dataCenters: { A: 'LOW' } }] }));
    const [result] = await providers.runpod.offers('video', release);
    expect(result?.offer).toMatchObject({ vram_gb: 96, stock: 'HIGH' });
    expect(result?.offer.locations).toBeUndefined();
  }));
it('creates independent single-GPU pods and reconciles only the unique recorded launch name', () =>
  fixture(async (providers, requests, respond) => {
    respond((url, method) =>
      url.includes('catalog')
        ? json({ gpus: [gpu] })
        : method === 'POST'
          ? json({ id: 'owned', status: 'RUNNING', image: release.image })
          : json({
              pods: [
                { id: 'unrelated', name: 'other' },
                {
                  id: 'owned',
                  name: 'seed-recorded-worker',
                  status: 'RUNNING',
                  image: release.image,
                },
              ],
            }),
    );
    const w = record((await providers.runpod.offers('video', release))[0]!);
    await providers.runpod.create(w, auth);
    const create = requests.find((r) => r.method === 'POST')!;
    expect(create.body).toHaveProperty(['gpu', 'count'], 1);
    expect(create.body).toMatchObject({ env: { SEED_WORKER_CLASS: 'video', SEED_START_SSH: '1' } });
    expect(create.body).not.toHaveProperty('volume');
    expect((await providers.runpod.find(w))?.id).toBe('owned');
  }));
it.each([401, 402, 403, 429, 503])(
  'maps provider HTTP %s without exposing provider response bodies or credentials',
  (status) =>
    fixture(async (providers, _requests, respond) => {
      respond(() => json({ secret: 'must never escape' }, status));
      const error = await providers.runpod.offers('image', release).then(
        () => Error('Expected failure'),
        (failure: unknown) => failure,
      );
      expect(String(error)).not.toContain('must never escape');
      expect(String(error)).not.toContain('fixture-key');
      expect(error).toMatchObject({ issue: { provider: 'runpod' } });
    }),
);
it.each(['vast', 'runpod'] as const)(
  'treats %s offer-refresh failure before purchasing as definitively unallocated',
  (provider) =>
    fixture(async (providers, requests, respond, quote) => {
      const w = await quote(provider);
      respond(() => {
        throw Error('fixture connection lost');
      });
      await expect(providers[provider].create(w, auth)).rejects.toMatchObject({
        definitive: true,
        issue: { code: 'provider_unavailable' },
      });
      expect(
        requests.some(
          (r) => r.method === 'PUT' || (r.method === 'POST' && r.url.endsWith('/pods')),
        ),
      ).toBe(false);
    }),
);
it.each(['vast', 'runpod'] as const)(
  'preserves %s rental mutation uncertainty instead of declaring zero cost',
  (provider) =>
    fixture(async (providers, _requests, respond, quote) => {
      const w = await quote(provider);
      respond((url) =>
        url.includes('catalog')
          ? json({ gpus: [gpu] })
          : url.includes('/bundles/')
            ? json({ offers: [vastOffer] })
            : json({}, 503),
      );
      await expect(providers[provider].create(w, auth)).rejects.toMatchObject({
        definitive: false,
      });
    }),
);
it.each(['vast', 'runpod'] as const)(
  'does not follow a mismatched %s resource ID into another rental',
  (provider) =>
    fixture(async (providers, _requests, respond, quote) => {
      const w = await quote(provider);
      w.resource = { id: '42', status: 'running' };
      respond(() => (provider === 'vast' ? json({ instances: { id: 99 } }) : json({ id: '99' })));
      await expect(providers[provider].find(w)).rejects.toThrow('different resource');
    }),
);
it.each(['vast', 'runpod'] as const)(
  'requires the replacement %s credential to retain access to every active rental',
  (provider) =>
    fixture(async (providers, _requests, respond, quote) => {
      const w = await quote(provider);
      w.resource = { id: '42', status: 'running' };
      respond(() =>
        provider === 'vast'
          ? json({ instances: [{ id: 42 }, { id: 100 }] })
          : json({ pods: [{ id: '42' }, { id: '100' }] }),
      );
      await expect(
        providers[provider].validateCredential!('fixture-key', [w]),
      ).resolves.toBeUndefined();
      respond(() =>
        provider === 'vast' ? json({ instances: [{ id: 100 }] }) : json({ pods: [{ id: '100' }] }),
      );
      await expect(providers[provider].validateCredential!('fixture-key', [w])).rejects.toThrow(
        'cannot verify',
      );
      delete w.resource;
      await expect(providers[provider].validateCredential!('fixture-key', [w])).rejects.toThrow(
        'uncertain rental',
      );
    }),
);
