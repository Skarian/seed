import { Type, type Static } from 'typebox';
import {
  type OfferResult,
  type ProviderDriver,
  type RentalResource,
  maybe,
} from '../worker/contracts.js';
import type { WorkerClass } from '../../shared/contracts/pool.js';
import { Nullable } from '../../shared/contracts/common.js';
import * as shared from './provider-api.js';

const { matching } = shared;
const Stock = Type.Enum(['HIGH', 'MEDIUM', 'LOW']);
/** A GPU type RunPod has in stock on secure cloud at a price; other entries are not offered. */
const Gpu = Type.Object({
  id: Type.String(),
  memory: maybe.number,
  memoryInGb: maybe.number,
  secure: Type.Literal(true),
  availability: Stock,
  price: Type.Object({ secure: Type.Number({ exclusiveMinimum: 0 }) }),
  dataCenters: Type.Optional(Nullable(Type.Array(Type.Unknown()))),
});
type Gpu = Static<typeof Gpu>;
const DataCenter = Type.Object({ id: Type.String(), name: maybe.string, availability: Stock });
const Catalog = Type.Object({ gpus: Type.Array(Type.Unknown()) });
const Direct = Type.Object({ host: maybe.string, port: maybe.number, username: maybe.string });
const Pod = Type.Object({
  id: Type.String(),
  name: maybe.string,
  status: maybe.string,
  createdAt: maybe.string,
  machineId: maybe.string,
  image: maybe.string,
  cost: maybe.number,
  ssh: Type.Optional(Nullable(Type.Object({ direct: Type.Optional(Nullable(Direct)) }))),
});
type Pod = Static<typeof Pod>;
const Pods = Type.Object({ pods: Type.Array(Pod) });
const invalidPod = 'RunPod returned an invalid pod.';
const catalogRoute =
  'catalog/gpus?include=AVAILABILITY&product=POD&cloud=SECURE&count=1&minCudaVersion=13.0';

const memory = (g: Gpu) => g.memory ?? g.memoryInGb ?? 0;
function offer(g: Gpu, role: WorkerClass, release: shared.Release): OfferResult {
  // Disposable container disk, documented at $0.10/GB/month (720h).
  // https://docs.runpod.io/pods/pricing, checked 2026-09-22.
  const storage = (release.disk_gb * 0.1) / 720;
  const terms = { gpu: g.id, vram: memory(g), region: 'Automatic placement', max: 16 };
  return {
    offer: {
      ...shared.quote(role, release, { provider: 'runpod', ...terms }, g.price.secure, storage),
      cloud: 'secure',
      stock: g.availability,
      min_ram_gb: shared.requiredRam(role, g.id),
      locations: g.dataCenters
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
    host_id: p.machineId ?? undefined,
    image: p.image ?? undefined,
    hourly: p.cost ?? undefined,
    ...(ssh?.host && ssh.port && ssh.username === 'root'
      ? { ssh: { host: ssh.host, port: ssh.port, user: 'root' } }
      : {}),
  };
}

export function runpodDriver(api: shared.ProviderApi, configured: () => boolean): ProviderDriver {
  const pod = (id = '') => 'pods/' + encodeURIComponent(id);
  const gpus = async (role: WorkerClass) => {
    const catalog = await api(catalogRoute, Catalog, {
      invalid: 'Cannot read the RunPod GPU catalog.',
    });
    return matching(Gpu, catalog.gpus).filter((g) => shared.fits(role, g.id, memory(g)));
  };
  const pods = async (key?: string) =>
    (await api('pods', Pods, { key, invalid: 'Cannot verify RunPod rentals.' })).pods;
  return {
    configured,
    async offers(role, release) {
      return (await gpus(role)).map((g) => offer(g, role, release));
    },
    async create(w, auth) {
      await shared.requote('runpod', async () => {
        const g = (await gpus(w.worker_class)).find((gpu) => gpu.id === w.provider_data.gpu_id);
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
          minRamPerGpu: shared.requiredRam(w.worker_class, w.gpu),
        },
        ports: ['22/tcp'],
        env: shared.environment(w, auth),
      };
      return resource(await api('pods', Pod, { method: 'POST', body, invalid: invalidPod }));
    },
    async find(w) {
      if (w.resource) {
        const p = await api(pod(w.resource.id), Nullable(Pod), { invalid: invalidPod });
        return p && shared.verifiedResource(w, resource(p));
      }
      const found = (await pods()).filter((p) => p.name === `seed-${w.id}`);
      return shared.launched(found, 'pod', resource);
    },
    async destroy(w) {
      if (!w.resource) throw Error('Cannot terminate an unidentified pod.');
      const route = pod(w.resource.id);
      try {
        await api(route, Type.Unknown(), { method: 'DELETE' });
      } catch (error) {
        if ((await api(route, Type.Unknown())) === null) return;
        throw error;
      }
    },
    async validateCredential(key, workers) {
      const listed = await pods(key);
      shared.ownsAll(workers, (id) => listed.some((p) => p.id === id));
    },
  };
}
