import { Type, type Static } from 'typebox';
import type {
  OfferResult,
  PinnedImage,
  ProviderDriver,
  RentalResource,
} from '../worker/contracts.js';
import type { WorkerClass } from '../../shared/contracts/pool.js';
import { maybe, Nullable } from '../../shared/contracts/common.js';
import { isRecord, matches } from '../core/storage.js';
import { PoolError, providerFailure } from '../worker/errors.js';
import {
  type ProviderApi,
  Loose,
  Numeric,
  Rejected,
  environment,
  fits,
  launched,
  matching,
  ownsAll,
  quote,
  requote,
  verifiedResource,
} from './provider-api.js';

/** A verified single-GPU host. `available` checks its memory, disk, ports and CUDA. */
const Offer = Type.Object({
  id: Type.Number(),
  num_gpus: Type.Literal(1),
  gpu_name: Type.String(),
  compute_cap: Loose,
  dph_total: Type.Number({ exclusiveMinimum: 0 }),
  reliability2: Numeric,
  verification: Type.Literal('verified'),
  gpu_ram: Numeric,
  cpu_ram: Numeric,
  cuda_max_good: Numeric,
  disk_space: Numeric,
  direct_port_count: Numeric,
  storage_cost: Loose,
  geolocation: Loose,
  cpu_cores_effective: Loose,
  gpu_max_power: Loose,
  inet_down: Loose,
  inet_down_cost: Loose,
  inet_up_cost: Loose,
  machine_id: maybe.of(Numeric),
});
type Offer = Static<typeof Offer>;
const Bundles = Type.Object({ offers: Type.Array(Type.Unknown()) });
const Port = Type.Object({ HostPort: Numeric });
const Instance = Type.Object({
  id: Type.Integer(),
  label: maybe.string,
  actual_status: maybe.string,
  cur_state: maybe.string,
  status_msg: maybe.string,
  machine_id: maybe.of(Numeric),
  image_uuid: maybe.string,
  image: maybe.string,
  dph_total: Loose,
  ports: maybe.of(Type.Object({ '22/tcp': maybe.of(Type.Array(Port)) })),
  public_ipaddr: maybe.string,
  ssh_host: maybe.string,
  ssh_port: maybe.of(Numeric),
});
type Instance = Static<typeof Instance>;
const Found = Nullable(Type.Object({ instances: Nullable(Instance) }));
/** One page of the account's instances. Only the ones Seed launched are read closely. */
const Page = Type.Object({ instances: Type.Array(Type.Unknown()), next_token: maybe.string });
const Created = Type.Object({ new_contract: Type.Integer() });
const Anything = Type.Unknown();
const Access = Type.Object({ success: Type.Optional(Type.Boolean()), msg: maybe.string });
const uncertain = {
  code: 'launch_uncertain',
  message:
    'Vast did not confirm the rental ID. Seed will reconcile this launch without repeating it.',
};
const unconfirmed = "Vast has not confirmed this worker's SSH access.";

const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const nonnegative = (value: unknown) => {
  const n = number(value);
  return n !== undefined && n >= 0 ? n : undefined;
};
function available(g: Offer, role: WorkerClass, disk: number) {
  const name = g.gpu_name;
  // Vast can omit the generation from a PRO 6000 name; its compute cap identifies Blackwell.
  const blackwell = !/^RTX PRO 6000(?: (?:WS|S))?$/i.test(name) || Number(g.compute_cap) === 1200;
  return (
    Number(g.reliability2) >= 0.99 &&
    Number(g.cuda_max_good) >= 13 &&
    Number(g.direct_port_count) >= 1 &&
    fits(role, name, Number(g.gpu_ram) / 1000, Number(g.cpu_ram) / 1000) &&
    Number(g.disk_space) >= disk &&
    (role !== 'video' || blackwell)
  );
}
function offer(g: Offer, role: WorkerClass, release: PinnedImage): OfferResult[] {
  const storage = ((number(g.storage_cost) ?? 0) * release.disk_gb) / 720;
  if (!available(g, role, release.disk_gb) || storage > g.dph_total) return [];
  const terms = {
    gpu: g.gpu_name,
    vram: Number(g.gpu_ram) / 1000,
    region: typeof g.geolocation === 'string' ? g.geolocation : 'Unknown region',
  };
  const reliability = Number(g.reliability2);
  return [
    {
      offer: {
        ...quote(role, release, { provider: 'vast', ...terms }, g.dph_total - storage, storage),
        cpu_cores: number(g.cpu_cores_effective),
        ram_gb: Number(g.cpu_ram) / 1000,
        power_watts: number(g.gpu_max_power),
        // Vast's CLI documents inet_down in Mb/s, rates in $/GB.
        download_mbps: nonnegative(g.inet_down),
        download_per_gb: nonnegative(g.inet_down_cost),
        upload_per_gb: nonnegative(g.inet_up_cost),
        reliability: reliability <= 1 ? reliability : undefined,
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
    hourly: number(p.dph_total),
    ...(host && port ? { ssh: { host, port, user: 'root' } } : {}),
  };
}

/** An instance Seed launched, read closely; one that does not match the schema is an error. */
function launchedInstance(p: unknown) {
  if (!matches(Instance, p)) throw Error('Vast returned an invalid instance.');
  return resource(p);
}
const labelled = (p: unknown, label: string) => isRecord(p) && p.label === label;

export function vastDriver(api: ProviderApi, configured: () => boolean): ProviderDriver {
  const instance = (id = '') => '/api/v0/instances/' + encodeURIComponent(id) + '/';
  /** The offers a search finds, or null for a reply without an offer list. */
  const bundles = async (body: object) => {
    const reply = await api('/api/v0/bundles/', Anything, { method: 'POST', body });
    return matches(Bundles, reply) ? matching(Offer, reply.offers) : null;
  };
  const list = async (key?: string) => {
    const result: unknown[] = [],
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
      if (!offers) throw Error('Cannot read the Vast GPU catalog.');
      return offers.flatMap((g) => offer(g, role, release));
    },
    async create(w, auth) {
      const offerId = w.provider_data.offer_id;
      await requote('vast', async () => {
        // A refresh without an offer list finds no offer, so the offer is unavailable.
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
        const g = current?.find((o) => o.id === offerId);
        const rentable = g && available(g, w.worker_class, w.offer.disk_gb) && g.gpu_name === w.gpu;
        return { available: !!rentable, raised: (g?.dph_total ?? 0) > w.hourly };
      });
      // Vast's args launch honors our startup and avoids a second provider sshd.
      // The official CLI sends parsed env objects, including port flag keys.
      // Account-wide SSH registration would modify unrelated existing rentals.
      const r = await api('/api/v0/asks/' + encodeURIComponent(String(offerId)) + '/', Anything, {
        method: 'PUT',
        body: {
          client_id: 'me',
          image: w.offer.image,
          disk: w.offer.disk_gb,
          label: `seed-${w.id}`,
          runtype: 'args',
          args: ['/opt/venv/bin/python', '-m', 'worker.entrypoint'],
          cancel_unavail: true,
          env: { ...environment(w, auth), '-p 22:22': '1' },
        },
      });
      if (matches(Rejected, r)) throw providerFailure(400, 'vast', r);
      if (!matches(Created, r))
        throw new PoolError({ ...uncertain, provider: 'vast', retryable: true }, false);
      return { id: String(r.new_contract), status: 'starting' };
    },
    async find(w) {
      if (w.resource) {
        // Vast also returns HTTP 200 with an explicit null after deletion.
        // Missing/malformed payloads must still fail verification.
        const invalid = 'Cannot verify this Vast instance.';
        const r = await api(instance(w.resource.id), Found, { invalid });
        return r?.instances ? verifiedResource(w, resource(r.instances)) : null;
      }
      const found = (await list()).filter((p) => labelled(p, `seed-${w.id}`));
      return launched(found, 'instance', launchedInstance);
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
      await api(instance(w.resource.id), Anything, { method: 'DELETE' });
    },
    async validateCredential(key, workers) {
      const instances = await list(key);
      ownsAll(workers, (id) => instances.some((p) => isRecord(p) && String(p.id) === id));
    },
  };
}
