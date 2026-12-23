import { SeedError } from '../../shared/client-failure.js';
import { Type, type Static } from 'typebox';
import type {
  OfferResult,
  PinnedImage,
  ProviderDriver,
  RentalResource,
} from '../worker/contracts.js';
import { Stock, type WorkerClass } from '../../shared/contracts/pool.js';
import { maybe, Nullable } from '../../shared/contracts/common.js';
import { isRecord, matches } from '../core/storage.js';
import {
  type ProviderApi,
  Loose,
  Numeric,
  environment,
  fits,
  launched,
  matching,
  ownsAll,
  quote,
  requiredRam,
  requote,
  verifiedResource,
} from './provider-api.js';

/** A GPU type RunPod has in stock on secure cloud at a price; other entries are not offered. */
const Gpu = Type.Object({
  id: Type.String(),
  memory: maybe.of(Numeric),
  memoryInGb: maybe.of(Numeric),
  secure: Type.Literal(true),
  availability: Stock,
  price: Type.Object({ secure: Type.Number({ exclusiveMinimum: 0 }) }),
  dataCenters: Loose,
});
type Gpu = Static<typeof Gpu>;
const DataCenter = Type.Object({ id: Type.String(), name: maybe.string, availability: Stock });
const List = Type.Array(Type.Unknown());
const Catalog = Type.Object({ gpus: List });
const Direct = Type.Object({ host: maybe.string, port: maybe.of(Numeric), username: maybe.string });
const Pod = Type.Object({
  id: Type.String(),
  name: maybe.string,
  status: maybe.string,
  createdAt: maybe.string,
  machineId: Loose,
  image: maybe.string,
  cost: Loose,
  ssh: maybe.of(Type.Object({ direct: maybe.of(Direct) })),
});
type Pod = Static<typeof Pod>;
/** The account's pods. Only the ones Seed launched are read closely. */
const Pods = Type.Object({ pods: List });
const Anything = Type.Unknown();
const invalidPod = 'RunPod returned an invalid pod.';
const catalogRoute =
  'catalog/gpus?include=AVAILABILITY&product=POD&cloud=SECURE&count=1&minCudaVersion=13.0';

const memory = (g: Gpu) => Number(g.memory ?? g.memoryInGb ?? 0);
function offer(g: Gpu, role: WorkerClass, release: PinnedImage): OfferResult {
  // Disposable container disk, documented at $0.10/GB/month (720h).
  // https://docs.runpod.io/pods/pricing, checked 2026-09-22.
  const storage = (release.disk_gb * 0.1) / 720;
  const terms = { gpu: g.id, vram: memory(g), region: 'Automatic placement', max: 16 };
  return {
    offer: {
      ...quote(role, release, { provider: 'runpod', ...terms }, g.price.secure, storage),
      cloud: 'secure',
      stock: g.availability,
      min_ram_gb: requiredRam(role, g.id),
      locations: matches(List, g.dataCenters)
        ? matching(DataCenter, g.dataCenters).map((d) => ({
            id: d.id,
            name: d.name ?? d.id,
            stock: d.availability,
          }))
        : undefined,
    },
    data: { gpu_id: g.id },
  };
}
function resource(p: Pod): RentalResource {
  const ssh = p.ssh?.direct;
  return {
    id: p.id,
    status: p.status ?? 'unknown',
    ...(!ssh?.host && p.status === 'RUNNING' ? { startup_stage: 'waiting_for_ssh' as const } : {}),
    created_at: p.createdAt ?? undefined,
    host_id: typeof p.machineId === 'string' ? p.machineId : undefined,
    image: p.image ?? undefined,
    hourly: typeof p.cost === 'number' ? p.cost : undefined,
    ...(ssh?.host && ssh.port && ssh.username === 'root'
      ? { ssh: { host: ssh.host, port: Number(ssh.port), user: 'root' } }
      : {}),
  };
}
/** A pod Seed launched, read closely; one that does not match the schema is an error. */
function launchedPod(p: unknown) {
  if (!matches(Pod, p)) throw new SeedError(invalidPod);
  return resource(p);
}

export function runpodDriver(api: ProviderApi, configured: () => boolean): ProviderDriver {
  const pod = (id = '') => 'pods/' + encodeURIComponent(id);
  /** The GPUs that fit `role`, or null for a reply without a GPU list. */
  const gpus = async (role: WorkerClass) => {
    const catalog = await api(catalogRoute, Anything);
    if (!matches(Catalog, catalog)) return null;
    return matching(Gpu, catalog.gpus).filter((g) => fits(role, g.id, memory(g)));
  };
  const pods = async (key?: string) =>
    (await api('pods', Pods, { key, invalid: 'Cannot verify RunPod rentals.' })).pods;
  return {
    configured,
    async offers(role, release) {
      const found = await gpus(role);
      if (!found) throw new SeedError('Cannot read the RunPod GPU catalog.');
      return found.map((g) => offer(g, role, release));
    },
    async create(w, auth) {
      await requote('runpod', async () => {
        // A refresh without a GPU list finds no GPU, so the capacity is unavailable.
        const g = (await gpus(w.worker_class))?.find((gpu) => gpu.id === w.provider_data.gpu_id);
        return { available: !!g, raised: (g?.price.secure ?? 0) > w.compute_hourly };
      });
      const body = {
        name: `seed-${w.id}`,
        image: w.offer.image,
        cloud: 'SECURE',
        disk: w.offer.disk_gb,
        gpu: {
          id: w.provider_data.gpu_id,
          count: 1,
          minCudaVersion: '13.0',
          minRamPerGpu: requiredRam(w.worker_class, w.gpu),
        },
        ports: ['22/tcp'],
        env: environment(w, auth),
      };
      return resource(await api('pods', Pod, { method: 'POST', body, invalid: invalidPod }));
    },
    async find(w) {
      if (w.resource) {
        const p = await api(pod(w.resource.id), Nullable(Pod), { invalid: invalidPod });
        return p && verifiedResource(w, resource(p));
      }
      const name = `seed-${w.id}`;
      const found = (await pods()).filter((p) => isRecord(p) && p.name === name);
      return launched(found, 'pod', launchedPod);
    },
    async destroy(w) {
      if (!w.resource) throw new SeedError('Cannot terminate an unidentified pod.');
      const route = pod(w.resource.id);
      try {
        await api(route, Anything, { method: 'DELETE' });
      } catch (error) {
        if ((await api(route, Anything)) === null) return;
        throw error;
      }
    },
    async validateCredential(key, workers) {
      const listed = await pods(key);
      ownsAll(workers, (id) => listed.some((p) => isRecord(p) && p.id === id));
    },
  };
}
