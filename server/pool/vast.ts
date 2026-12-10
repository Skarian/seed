import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  type OfferResult,
  type ProviderDriver,
  type RentalResource,
  maybe,
} from '../worker/contracts.js';
import type { WorkerClass } from '../../shared/contracts/pool.js';
import { Nullable } from '../../shared/contracts/common.js';
import { PoolError, providerFailure } from '../worker/errors.js';
import * as shared from './provider-api.js';

const { matching } = shared;

/** A verified, reliable single-GPU on-demand host with direct ports and CUDA 13. */
const Offer = Type.Object({
  id: Type.Number(),
  num_gpus: Type.Literal(1),
  gpu_name: Type.String(),
  compute_cap: maybe.number,
  dph_total: Type.Number({ exclusiveMinimum: 0 }),
  reliability2: Type.Number({ minimum: 0.99 }),
  verification: Type.Literal('verified'),
  gpu_ram: Type.Number(),
  cpu_ram: Type.Number(),
  cuda_max_good: Type.Number({ minimum: 13 }),
  disk_space: Type.Number(),
  direct_port_count: Type.Number({ minimum: 1 }),
  storage_cost: maybe.number,
  geolocation: maybe.string,
  cpu_cores_effective: maybe.number,
  gpu_max_power: maybe.number,
  inet_down: maybe.number,
  inet_down_cost: maybe.number,
  inet_up_cost: maybe.number,
  machine_id: maybe.number,
});
type Offer = Static<typeof Offer>;
const Bundles = Type.Object({ offers: Type.Array(Type.Unknown()) });
const Instance = Type.Object({
  id: Type.Integer(),
  label: maybe.string,
  actual_status: maybe.string,
  cur_state: maybe.string,
  status_msg: maybe.string,
  machine_id: maybe.number,
  image_uuid: maybe.string,
  image: maybe.string,
  dph_total: maybe.number,
  ports: Type.Optional(
    Nullable(
      Type.Object({
        '22/tcp': Type.Optional(
          Nullable(
            Type.Array(Type.Object({ HostPort: Type.Union([Type.String(), Type.Number()]) })),
          ),
        ),
      }),
    ),
  ),
  public_ipaddr: maybe.string,
  ssh_host: maybe.string,
  ssh_port: maybe.number,
});
type Instance = Static<typeof Instance>;
const Page = Type.Object({ instances: Type.Array(Instance), next_token: maybe.string });
const Created = Type.Object({ new_contract: Type.Integer() });
const Access = Type.Object({ success: Type.Optional(Type.Boolean()), msg: maybe.string });
const unconfirmed = "Vast has not confirmed this worker's SSH access.";

const nonnegative = (value?: number | null) => (value != null && value >= 0 ? value : undefined);
function available(g: Offer, role: WorkerClass, disk: number) {
  const name = g.gpu_name;
  // Vast can omit the generation from a PRO 6000 name; its compute cap identifies Blackwell.
  const blackwell = !/^RTX PRO 6000(?: (?:WS|S))?$/i.test(name) || g.compute_cap === 1200;
  return (
    shared.fits(role, name, g.gpu_ram / 1000, g.cpu_ram / 1000) &&
    g.disk_space >= disk &&
    (role !== 'video' || blackwell)
  );
}
function offer(g: Offer, role: WorkerClass, release: shared.Release): OfferResult[] {
  const storage = ((g.storage_cost ?? 0) * release.disk_gb) / 720;
  if (!available(g, role, release.disk_gb) || storage > g.dph_total) return [];
  const terms = {
    gpu: g.gpu_name,
    vram: g.gpu_ram / 1000,
    region: g.geolocation ?? 'Unknown region',
  };
  return [
    {
      offer: {
        ...shared.quote(
          role,
          release,
          { provider: 'vast', ...terms },
          g.dph_total - storage,
          storage,
        ),
        cpu_cores: g.cpu_cores_effective ?? undefined,
        ram_gb: g.cpu_ram / 1000,
        power_watts: g.gpu_max_power ?? undefined,
        // Vast's CLI documents inet_down in Mb/s, rates in $/GB.
        download_mbps: nonnegative(g.inet_down),
        download_per_gb: nonnegative(g.inet_down_cost),
        upload_per_gb: nonnegative(g.inet_up_cost),
        reliability: g.reliability2 <= 1 ? g.reliability2 : undefined,
        verified: true,
        machine_id: g.machine_id == null ? undefined : String(g.machine_id),
      },
      data: { offer_id: g.id },
    },
  ];
}
function startupStage(message?: string | null): RentalResource['startup_stage'] {
  const text = message?.slice(0, 4096) ?? '';
  if (/retrying|retry in \d/i.test(text)) return 'retrying_container';
  if (/verifying checksum|extracting|unpacking/i.test(text)) return 'verifying_container';
  if (/downloading|pulling (?:fs layer|image|container)/i.test(text))
    return 'downloading_container';
  return undefined;
}
function resource(p: Instance): RentalResource {
  const direct = p.ports?.['22/tcp']?.[0]?.HostPort,
    host = direct ? p.public_ipaddr : p.ssh_host,
    port = Number(direct ?? p.ssh_port),
    status = p.actual_status ?? p.cur_state;
  return {
    id: String(p.id),
    status: status ?? 'unknown',
    startup_stage:
      startupStage(p.status_msg) ?? (!host && status === 'running' ? 'waiting_for_ssh' : undefined),
    host_id: p.machine_id != null ? String(p.machine_id) : undefined,
    image: p.image_uuid ?? p.image ?? undefined,
    hourly: p.dph_total ?? undefined,
    ...(host && port ? { ssh: { host, port, user: 'root' } } : {}),
  };
}

export function vastDriver(api: shared.ProviderApi, configured: () => boolean): ProviderDriver {
  const instance = (id = '') => '/api/v0/instances/' + encodeURIComponent(id) + '/';
  const bundles = async (body: object) => {
    const invalid = 'Cannot read the Vast GPU catalog.';
    return matching(
      Offer,
      (await api('/api/v0/bundles/', Bundles, { method: 'POST', body, invalid })).offers,
    );
  };
  const list = async (key?: string) => {
    const result: Instance[] = [],
      seen = new Set<string>();
    let token: string | null | undefined;
    do {
      const route =
        '/api/v1/instances/' + (token ? '?after_token=' + encodeURIComponent(token) : '');
      const page = await api(route, Page, { key, invalid: 'Cannot verify Vast rentals.' });
      result.push(...page.instances);
      token = page.next_token;
      if (result.length > 10000 || (token && seen.has(token)))
        throw Error('Cannot finish verifying Vast rentals.');
      if (token) seen.add(token);
    } while (token);
    return result;
  };
  return {
    configured,
    async offers(role, release) {
      const offers = await bundles({
        verified: { eq: true },
        external: { eq: false },
        rentable: { eq: true },
        rented: { eq: false },
        num_gpus: { eq: 1 },
        gpu_ram: { gte: 32 * 1000 },
        cpu_ram: { gte: (role === 'image' ? 48 : 128) * 1000 },
        cuda_max_good: { gte: 13 },
        direct_port_count: { gte: 1 },
        disk_space: { gte: release.disk_gb },
        reliability2: { gte: 0.99 },
        type: 'on-demand',
        allocated_storage: release.disk_gb,
        order: [
          ['reliability2', 'desc'],
          ['inet_down', 'desc'],
          ['dph_total', 'asc'],
        ],
        limit: 50,
      });
      return offers.flatMap((g) => offer(g, role, release));
    },
    async create(w, auth) {
      const offerId = w.provider_data.offer_id;
      await shared.requote('vast', async () => {
        const current = await bundles({
          // The listing's id is an ask contract ID; the search's id filter
          // addresses a different identifier and can hide an available offer.
          ask_contract_id: { eq: offerId },
          rentable: { eq: true },
          rented: { eq: false },
          type: 'on-demand',
          allocated_storage: w.offer.disk_gb,
          limit: 1,
        });
        const g = current.find((o) => o.id === offerId);
        const rentable = g && available(g, w.worker_class, w.offer.disk_gb) && g.gpu_name === w.gpu;
        return { available: !!rentable, raised: (g?.dph_total ?? 0) > w.hourly };
      });
      // Vast's args launch honors our startup and avoids a second provider sshd.
      // The official CLI sends parsed env objects, including port flag keys.
      // Account-wide SSH registration would modify unrelated existing rentals.
      const r = await api(
        '/api/v0/asks/' + encodeURIComponent(String(offerId)) + '/',
        Type.Unknown(),
        {
          method: 'PUT',
          body: {
            client_id: 'me',
            image: w.offer.image,
            disk: w.offer.disk_gb,
            label: `seed-${w.id}`,
            runtype: 'args',
            args: ['/opt/venv/bin/python', '-m', 'worker.entrypoint'],
            cancel_unavail: true,
            env: { ...shared.environment(w, auth), '-p 22:22': '1' },
          },
        },
      );
      if (Value.Check(shared.Rejected, r)) throw providerFailure(400, 'vast', r);
      if (!Value.Check(Created, r))
        throw new PoolError(
          {
            code: 'launch_uncertain',
            message:
              'Vast did not confirm the rental ID. Seed will reconcile this launch without repeating it.',
            provider: 'vast',
            retryable: true,
          },
          false,
        );
      return { id: String(r.new_contract), status: 'starting' };
    },
    async find(w) {
      if (w.resource) {
        // Vast also returns HTTP 200 with an explicit null after deletion.
        // Missing/malformed payloads must still fail verification.
        const r = await api(
          instance(w.resource.id),
          Nullable(Type.Object({ instances: Nullable(Instance) })),
          {
            invalid: 'Cannot verify this Vast instance.',
          },
        );
        return r?.instances ? shared.verifiedResource(w, resource(r.instances)) : null;
      }
      return shared.launched(
        (await list()).filter((p) => p.label === `seed-${w.id}`),
        'instance',
        resource,
      );
    },
    async prepareAccess(w, publicKey) {
      if (!w.resource) throw Error('Cannot prepare access to an unidentified instance.');
      // Vast can replace authorized_keys during container startup. Register
      // this rental's existing key with the instance, never the account.
      const r = await api(instance(w.resource.id) + 'ssh/', Access, {
        method: 'POST',
        body: { ssh_key: publicKey },
        invalid: unconfirmed,
      });
      if (r.success !== true && r.msg !== 'SSH key already associated with instance.')
        throw Error(unconfirmed);
    },
    async destroy(w) {
      if (!w.resource) throw Error('Cannot terminate an unidentified instance.');
      await api(instance(w.resource.id), Type.Unknown(), { method: 'DELETE' });
    },
    async validateCredential(key, workers) {
      const instances = await list(key);
      shared.ownsAll(workers, (id) => instances.some((p) => String(p.id) === id));
    },
  };
}
