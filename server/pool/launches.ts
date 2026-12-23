import { SeedError } from '../../shared/client-failure.js';
import editModels from '../../worker/models-edit.json' with { type: 'json' };
import { hardwareProfile } from '../../shared/hardware.js';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { packageRoot } from '../core/runtime.js';
import { matches, parseJson } from '../core/storage.js';
import type { Loras } from '../loras/loras.js';
import type { Diagnostics } from '../core/diagnostics.js';
import type { LoraSourceManifest } from '../../shared/loras.js';
import {
  WorkerOffer,
  type LaunchRequest,
  type OffersResponse,
  type WorkerClass,
} from '../../shared/contracts/pool.js';
import {
  ModelSource,
  PinnedImage,
  type PoolDependencies,
  type Release,
  type RentalRecord,
} from '../worker/contracts.js';
import { PoolError, poolError, poolIssue } from '../worker/errors.js';

const Releases = Type.Record(Type.String(), Type.Unknown());
const Manifest = Type.Array(ModelSource);
/** A quote as `offers()` saved it: the offer and the provider's data to rent it. */
const QuotedOffer = Type.Object({
  offer: WorkerOffer,
  data: Type.Record(Type.String(), Type.Unknown()),
});

/** The pinned worker release for a role, with disk room for the enabled adapters. */
function workerRelease(role: WorkerClass, loras: Loras): Release {
  const root = path.join(packageRoot, 'worker');
  let entry: unknown;
  try {
    const file = readFileSync(path.join(root, 'releases.json'), 'utf8');
    entry = parseJson(file, Releases, 'Invalid releases.')[role];
  } catch {
    throw poolError(
      'release_unavailable',
      'Worker images have not been published. Build and publish the image and video releases before renting a GPU.',
      false,
    );
  }
  if (!matches(PinnedImage, entry))
    throw poolError(
      'release_unavailable',
      'Worker images must have a published, pinned release before renting a GPU.',
      false,
    );
  const extraBytes = [
    ...new Map(loras.manifestSources(role).map((s) => [s.sha256, s.size_bytes])).values(),
  ].reduce((a, b) => a + b, 0);
  const models = readFileSync(path.join(root, `models-${role}.json`), 'utf8');
  return {
    image: entry.image,
    disk_gb: entry.disk_gb + Math.ceil((extraBytes * 1.2) / 1e9),
    manifest: parseJson(models, Manifest, 'The worker model manifest is invalid.'),
  };
}

function canEdit({ worker_class, gpu, ram_gb, min_ram_gb }: WorkerOffer) {
  const required = hardwareProfile(gpu)?.ram_gb ?? Infinity;
  return worker_class === 'image' && (ram_gb ?? min_ram_gb ?? 0) >= required;
}

function offerModels(release: Release, offer: WorkerOffer): Release['manifest'] {
  return canEdit(offer) ? [...release.manifest, ...editModels] : release.manifest;
}

const providerName = { vast: 'Vast', runpod: 'RunPod' } as const;
const consoles = {
  vast: 'https://cloud.vast.ai/instances/',
  runpod: 'https://console.runpod.io/pods',
};
/** Searches provider offers, saves the quotes, and turns approved quotes into rentals. */
export class Launches {
  private db: Database.Database;
  private loras: Loras;
  private dependencies: PoolDependencies;
  private now: () => number;
  private diagnostics?: Diagnostics;
  constructor(
    db: Database.Database,
    loras: Loras,
    dependencies: PoolDependencies,
    now: () => number,
    diagnostics?: Diagnostics,
  ) {
    this.db = db;
    this.loras = loras;
    this.dependencies = dependencies;
    this.now = now;
    this.diagnostics = diagnostics;
  }
  private date() {
    return new Date(this.now()).toISOString();
  }
  release(role: WorkerClass) {
    return this.dependencies.releases?.[role] ?? workerRelease(role, this.loras);
  }
  private async search(provider: 'vast' | 'runpod', role: WorkerClass, release: Release) {
    const driver = this.dependencies.providers[provider];
    if (!driver.configured())
      throw poolError(
        'missing_credentials',
        `Add your ${providerName[provider]} key in Admin to see available GPUs.`,
        false,
        { provider },
      );
    try {
      return await driver.offers(role, release);
    } catch (error) {
      this.diagnostics?.error('offers', error, { provider });
      if (error instanceof PoolError) throw error;
      throw poolError(
        'availability_unavailable',
        `${providerName[provider]} availability could not be loaded. Results from other providers remain available.`,
        true,
        { provider, action: 'Refresh offers' },
      );
    }
  }
  async offers(role: WorkerClass): Promise<OffersResponse> {
    let release;
    try {
      release = this.release(role);
    } catch (error) {
      return { items: [], issues: [poolIssue(error)], searched_at: this.date() };
    }
    const replies = await Promise.allSettled(
      (['vast', 'runpod'] as const).map((provider) => this.search(provider, role, release)),
    );
    const items: OffersResponse['items'] = [],
      issues: OffersResponse['issues'] = [];
    for (const reply of replies) {
      if (reply.status === 'rejected') issues.push(poolIssue(reply.reason));
      else
        for (const result of reply.value) {
          result.offer.model_download_bytes = offerModels(release, result.offer).reduce(
            (sum, file) => sum + file.size,
            0,
          );
          this.db
            .prepare('INSERT OR REPLACE INTO pool_offers VALUES (?,?)')
            .run(result.offer.id, JSON.stringify(result));
          items.push(result.offer);
        }
    }
    return { items: items.sort((a, b) => a.hourly - b.hourly), issues, searched_at: this.date() };
  }
  /** A saved quote that has not expired. */
  private quote(id: string) {
    const row = this.db
      .prepare<[string], { snapshot_json: string }>(
        'SELECT snapshot_json FROM pool_offers WHERE id=?',
      )
      .get(id);
    if (!row) throw new SeedError('Refresh available GPUs before starting workers.');
    const quoted = parseJson(row.snapshot_json, QuotedOffer, 'Refresh available GPUs.');
    if (!quoted.offer.available || Date.parse(quoted.offer.expires_at) <= this.now())
      throw new SeedError('This quote expired. Refresh available GPUs.');
    return quoted;
  }
  /** Saves the rentals for an approved launch once per key. Returns false for a repeat. */
  async launch(input: LaunchRequest, key: string, save: (w: RentalRecord) => void) {
    if (!/^[\w-]{16,128}$/.test(key)) throw new SeedError('A launch key is required.');
    const launched = () =>
      this.db
        .prepare<[string], { body_json: string }>(
          'SELECT body_json FROM pool_launches WHERE idempotency_key=?',
        )
        .get(key);
    const body = JSON.stringify(input),
      prior = launched();
    if (prior) {
      if (prior.body_json !== body)
        throw new SeedError('This launch key belongs to another selection.');
      return false;
    }
    let total = 0,
      count = 0;
    const records: RentalRecord[] = [],
      seen = new Set<string>(),
      launch = { id: randomUUID(), key, at: this.date() };
    for (const selection of input.selections) {
      if (seen.has(selection.offer_id)) throw new SeedError('Choose each offer only once.');
      seen.add(selection.offer_id);
      const quoted = this.quote(selection.offer_id),
        { offer } = quoted;
      if (selection.quantity > offer.max_quantity)
        throw new SeedError('Choose an available quantity.');
      count += selection.quantity;
      if (count > 16) throw new SeedError('Start at most 16 workers at a time.');
      total += selection.quantity * offer.hourly;
      const release = this.release(offer.worker_class);
      if (release.image !== offer.image || release.disk_gb > offer.disk_gb)
        throw new SeedError('Worker release or adapter storage changed. Refresh available GPUs.');
      await this.dependencies.worker.preflight(offer.worker_class);
      const sources = this.loras
        .manifestSources(offer.worker_class)
        .filter((s) => s.route !== 'edit' || canEdit(offer));
      records.push(...rentalRecords(quoted, selection.quantity, release, sources, launch));
    }
    if (total > input.max_hourly + 0.000001)
      throw new SeedError('The hourly quote exceeds the approved amount. Refresh available GPUs.');
    this.db.transaction(() => {
      const duplicate = launched();
      if (duplicate) {
        if (duplicate.body_json !== body) throw new SeedError('Launch key conflict.');
        return;
      }
      this.db
        .prepare('INSERT INTO pool_launches VALUES (?,?,?,?)')
        .run(launch.id, key, body, JSON.stringify(records.map((w) => w.id)));
      records.forEach(save);
    })();
    return true;
  }
}

/** The rentals one selection launches, each with the release and adapters frozen now. */
function rentalRecords(
  { offer, data }: { offer: WorkerOffer; data: Record<string, unknown> },
  quantity: number,
  release: Release,
  sources: LoraSourceManifest[],
  launch: { id: string; key: string; at: string },
): RentalRecord[] {
  const manifest = structuredClone(offerModels(release, offer));
  for (const s of sources) {
    const existing = manifest.find((m) => m.path === s.path);
    if (existing) existing.routes = [...new Set([...(existing.routes ?? []), s.route])];
    else
      manifest.push({
        path: s.path,
        url: s.url,
        sha256: s.sha256,
        size: s.size_bytes,
        routes: [s.route],
      });
  }
  const requested = sources.map((s) => ({
    id: s.id,
    name: s.name,
    revision: s.revision,
    route: s.route,
    filename: path.posix.basename(s.path),
    sha256: s.sha256,
  }));
  return Array.from({ length: quantity }, () => ({
    id: randomUUID(),
    launch_id: launch.id,
    provider: offer.provider,
    worker_class: offer.worker_class,
    gpu: offer.gpu,
    vram_gb: offer.vram_gb,
    region: offer.region,
    state: 'starting',
    hourly: offer.hourly,
    compute_hourly: offer.compute_hourly,
    storage_hourly: offer.storage_hourly,
    created_at: launch.at,
    console_url: consoles[offer.provider],
    installed_loras: [],
    requested_loras: requested,
    offer,
    provider_data: data,
    manifest,
    submit_key: launch.key,
    preparation_revision: 0,
  }));
}
