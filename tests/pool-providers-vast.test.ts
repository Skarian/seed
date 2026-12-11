import { it, expect } from 'vitest';
import { captured, fixture, json, record, release, vastOffer } from './fake-providers.js';
import { fixtureOffer, rentalRecord } from './fake-pool.js';
it('preserves the Retry-After delay from an observed Vast HTML rate-limit response', () =>
  fixture(async (providers, _requests, respond) => {
    const limited = captured('vast-delete-rate-limited');
    respond(
      () =>
        new Response(limited.body, {
          status: limited.status,
          headers: { 'Retry-After': limited.retry_after ?? '' },
        }),
    );
    const w = rentalRecord({ resource: { id: 'fixture-rental', status: 'running' } });
    await expect(providers.vast.destroy(w)).rejects.toMatchObject({
      issue: { code: 'rate_limited' },
      retryAfterMs: 3000,
    });
  }));
it('retains separate Vast bandwidth prices, advertised speed and host quality without inventing missing prices', () =>
  fixture(async (providers, requests, respond) => {
    respond(() =>
      json({
        offers: [
          { ...vastOffer, inet_down: 7420, inet_down_cost: 0, inet_up_cost: 0.08, machine_id: 123 },
        ],
      }),
    );
    const [result] = await providers.vast.offers('video', release);
    expect(result!.offer).toMatchObject({
      download_mbps: 7420,
      download_per_gb: 0,
      upload_per_gb: 0.08,
      reliability: 0.999,
      verified: true,
      machine_id: '123',
    });
    expect(requests[0]!.body).toHaveProperty('order', [
      ['reliability2', 'desc'],
      ['inet_down', 'desc'],
      ['dph_total', 'asc'],
    ]);
    respond(() =>
      json({ offers: [{ ...vastOffer, inet_down: null, inet_down_cost: null, inet_up_cost: -1 }] }),
    );
    const missing = (await providers.vast.offers('video', release))[0]!.offer;
    expect(missing.download_per_gb).toBeUndefined();
    expect(missing.upload_per_gb).toBeUndefined();
    expect(missing.download_mbps).toBeUndefined();
  }));
it('accepts Vast Blackwell WS/Server aliases only with corroborating compute capability', () =>
  fixture(async (providers, _requests, respond) => {
    const catalog = captured('vast-video-catalog');
    respond(() => json(catalog.response, catalog.status));
    expect((await providers.vast.offers('video', release)).map((r) => r.offer.gpu)).toEqual([
      'RTX PRO 6000 WS',
      'RTX PRO 6000 S',
      'RTX PRO 6000 WS',
      'RTX PRO 6000 WS',
    ]);
    respond(() =>
      json({
        offers: [
          { ...vastOffer, id: 1, gpu_name: 'RTX PRO 6000 WS', compute_cap: 1200 },
          { ...vastOffer, id: 2, gpu_name: 'RTX PRO 6000 S', compute_cap: 1200 },
          { ...vastOffer, id: 3, gpu_name: 'RTX PRO 6000 WS', compute_cap: 890 },
          { ...vastOffer, id: 4, gpu_name: 'RTX 6000Ada', compute_cap: 890 },
        ],
      }),
    );
    expect((await providers.vast.offers('video', release)).map((r) => r.data.offer_id)).toEqual([
      1, 2,
    ]);
  }));
it.each([
  ['Downloading fs layer', 'downloading_container'],
  ['Verifying Checksum', 'verifying_container'],
  ['Retrying in 5 seconds', 'retrying_container'],
  ['Provider has not reported details', undefined],
])('bounds provider startup message %s to a category', (message, category) =>
  fixture(async (providers, _requests, respond) => {
    respond(() => json({ instances: { id: 17, actual_status: 'loading', status_msg: message } }));
    const found = await providers.vast.find(
      rentalRecord({ resource: { id: '17', status: 'loading' } }),
    );
    expect(found?.startup_stage).toBe(category);
    expect(JSON.stringify(found)).not.toContain(message);
  }),
);
it('does not treat malformed provider responses as evidence that a rental was terminated', () =>
  fixture(async (providers, _requests, respond) => {
    const offer = fixtureOffer({ worker_class: 'video', gpu: 'RTX PRO 6000 Blackwell' });
    const w = record({
      offer: { ...offer, disk_gb: 180, image: release.image },
      data: { offer_id: 1 },
    });
    w.resource = { id: '42', status: 'running' };
    respond(() => json({ unexpected: 'shape' }));
    await expect(providers.vast.find(w)).rejects.toThrow('Cannot verify');
    respond(() => json({ instances: [] }));
    await expect(providers.vast.find(w)).rejects.toThrow('Cannot verify');
    respond(() => json({ instances: null }));
    expect(await providers.vast.find(w)).toBeNull();
    respond(() => json({ error: 'not found' }, 404));
    expect(await providers.vast.find(w)).toBeNull();
  }));
it('uses only the worker public key and container startup on Vast, without changing account SSH keys', () =>
  fixture(async (providers, requests, respond) => {
    respond((url, method, body) =>
      url.includes('/bundles/')
        ? // Vast's returned id is the ask contract ID. Searching with id instead
          // finds no offer even while the contract remains available.
          json({ offers: typeof body === 'object' && body && 'id' in body ? [] : [vastOffer] })
        : method === 'PUT' && url.includes('/asks/17/')
          ? json({ success: true, new_contract: 42 })
          : json({ unexpected: 'request' }, 400),
    );
    const w = record((await providers.vast.offers('video', release))[0]!);
    expect(
      (
        await providers.vast.create(w, {
          public_key: 'ssh-ed25519 fixture',
          pairing_secret: 'fixture-secret',
        })
      ).id,
    ).toBe('42');
    const create = requests.find((r) => r.method === 'PUT')!;
    expect(requests.filter((r) => r.url.includes('/bundles/')).at(-1)?.body).toMatchObject({
      ask_contract_id: { eq: 17 },
    });
    expect(create.body).toMatchObject({
      runtype: 'args',
      args: ['/opt/venv/bin/python', '-m', 'worker.entrypoint'],
      env: {
        PUBLIC_KEY: 'ssh-ed25519 fixture',
        SEED_SSH_PUBLIC_KEY: 'ssh-ed25519 fixture',
        '-p 22:22': '1',
        SEED_START_SSH: '1',
      },
    });
    expect(create.body).not.toHaveProperty('onstart');
    expect(requests.some((r) => r.url.includes('/ssh'))).toBe(false);
  }));
it('rejects Vast responses that do not satisfy the advertised host constraints', () =>
  fixture(async (providers, _requests, respond) => {
    respond(() =>
      json({
        offers: [
          vastOffer,
          { ...vastOffer, id: 18, cpu_ram: 32000 },
          { ...vastOffer, id: 19, cuda_max_good: 12.8 },
          { ...vastOffer, id: 20, disk_space: 100 },
          { ...vastOffer, id: 21, gpu_ram: 24000 },
        ],
      }),
    );
    expect(await providers.vast.offers('video', release)).toHaveLength(1);
  }));
it('registers the existing SSH key only on the owned Vast instance', () =>
  fixture(async (providers, requests, respond, quote) => {
    const w = await quote('vast');
    w.resource = { id: '42', status: 'running' };
    respond(() => json({ success: true }));
    await providers.vast.prepareAccess!(w, 'ssh-ed25519 fixture');
    expect(requests.at(-1)).toMatchObject({
      url: 'https://console.vast.ai/api/v0/instances/42/ssh/',
      method: 'POST',
      body: { ssh_key: 'ssh-ed25519 fixture' },
    });
    respond(() => json({ success: false, msg: 'SSH key already associated with instance.' }));
    await expect(providers.vast.prepareAccess!(w, 'ssh-ed25519 fixture')).resolves.toBeUndefined();
    respond(() => json({ success: false }));
    await expect(providers.vast.prepareAccess!(w, 'ssh-ed25519 fixture')).rejects.toThrow(
      'not confirmed',
    );
  }));
it('follows Vast after_token pagination and never mistakes a repeated page for complete ownership', () =>
  fixture(async (providers, requests, respond, quote) => {
    const w = await quote('vast');
    respond((url) =>
      url.includes('after_token=page-2')
        ? json({
            instances: [
              {
                id: 42,
                label: 'seed-recorded-worker',
                actual_status: 'running',
              },
            ],
            next_token: null,
          })
        : json({
            instances: [{ id: 99, label: 'unrelated' }],
            next_token: 'page-2',
          }),
    );
    expect((await providers.vast.find(w))?.id).toBe('42');
    expect(requests.some((r) => r.url.endsWith('?after_token=page-2'))).toBe(true);
    respond(() => json({ instances: [], next_token: 'same' }));
    await expect(providers.vast.find(w)).rejects.toThrow('Cannot finish verifying');
  }));
it('finds and verifies Vast rentals beside unrelated odd instances, reading ports sent as text', () =>
  fixture(async (providers, _requests, respond, quote) => {
    const w = await quote('vast');
    const owned = {
      id: 42,
      label: 'seed-recorded-worker',
      actual_status: 'running',
      machine_id: '7',
      public_ipaddr: '192.0.2.10',
      ports: { '22/tcp': [{ HostPort: '2222' }] },
    };
    const unrelated = [{ id: 'other', label: 9, ssh_port: { odd: true } }, 'not an instance'];
    respond(() => json({ instances: [...unrelated, owned], next_token: null }));
    expect(await providers.vast.find(w)).toMatchObject({
      id: '42',
      host_id: '7',
      ssh: { host: '192.0.2.10', port: 2222, user: 'root' },
    });
    await expect(
      providers.vast.validateCredential!('fixture-key', [
        { ...w, resource: { id: '42', status: 'running' } },
      ]),
    ).resolves.toBeUndefined();
    respond(() => json({ instances: [...unrelated, { ...owned, id: 'not a number' }] }));
    await expect(providers.vast.find(w)).rejects.toThrow('Vast returned an invalid instance.');
    w.resource = { id: '42', status: 'running' };
    respond(() =>
      json({ instances: { id: 42, actual_status: 'running', ssh_host: 'h', ssh_port: '2200' } }),
    );
    expect((await providers.vast.find(w))?.ssh).toEqual({ host: 'h', port: 2200, user: 'root' });
  }));
it('offers Vast hosts whose numbers arrive as text and ignores odd optional fields', () =>
  fixture(async (providers, _requests, respond) => {
    const odd = {
      ...vastOffer,
      gpu_ram: '96000',
      cpu_ram: '128000',
      reliability2: '0.999',
      cuda_max_good: '13.0',
      direct_port_count: '8',
      cpu_cores_effective: 'many',
      gpu_max_power: { watts: 600 },
      geolocation: 5,
      machine_id: '123',
    };
    respond(() => json({ offers: [odd] }));
    const [result] = await providers.vast.offers('video', release);
    expect(result?.offer).toMatchObject({
      vram_gb: 96,
      ram_gb: 128,
      reliability: 0.999,
      region: 'Unknown region',
      machine_id: '123',
    });
    expect(result?.offer.cpu_cores).toBeUndefined();
    expect(result?.offer.power_watts).toBeUndefined();
  }));
