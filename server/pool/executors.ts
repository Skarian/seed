import { SeedError } from '../../shared/client-failure.js';
import type { RentalRecord, WorkerDriver, WorkerProbe } from '../worker/contracts.js';
import type { LocalWorkerRecord } from '../local/record.js';
import type { LocalRuntime } from '../local/runtime.js';
import { WorkerTransport } from '../worker/transport.js';

export type ExecutionWorker = RentalRecord | LocalWorkerRecord;
export const localExecutor = (worker: ExecutionWorker): worker is LocalWorkerRecord =>
  'executor' in worker && worker.executor === 'local';
type JobMethods = 'probe' | 'upload' | 'submit' | 'receipt' | 'cancel' | 'download' | 'acknowledge';
export function bindExecutor<W>(driver: Pick<WorkerDriver<W>, JobMethods>, worker: W) {
  const probe = driver.probe?.bind(driver);
  return {
    probe: probe ? () => probe(worker) : undefined,
    upload: (job: string, file: string, name: string) => driver.upload(worker, job, file, name),
    submit: (body: Record<string, unknown>, options?: { beforePost?: () => void }) =>
      driver.submit(worker, body, options),
    receipt: (job: string) => driver.receipt(worker, job),
    cancel: (job: string) => driver.cancel(worker, job),
    download: (job: string, output: Parameters<WorkerDriver['download']>[2], target: string) =>
      driver.download(worker, job, output, target),
    acknowledge: (job: string, digest: string) => driver.acknowledge(worker, job, digest),
  };
}
export class LocalTransport extends WorkerTransport<LocalWorkerRecord> {
  private runtime: Pick<LocalRuntime, 'connection'>;
  constructor(runtime: Pick<LocalRuntime, 'connection'>) {
    super();
    this.runtime = runtime;
  }
  /** The runtime's connection. A sleeping or failed runtime rejects. */
  protected connection() {
    try {
      return Promise.resolve(this.runtime.connection());
    } catch (error) {
      return Promise.reject(error);
    }
  }
  async probe(): Promise<WorkerProbe> {
    const connection = await this.connection(),
      status = await connection.status({ fresh: true });
    if (status?.worker_class !== 'all')
      throw new SeedError('The local engine identity could not be verified.');
    return this.probed(status);
  }
}
