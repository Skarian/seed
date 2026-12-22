import { registerMcp } from './mcp.js';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Health } from '../../shared/contracts/admin.js';
import { HttpAccess } from '../admin/access.js';
import { clientFailurePath, registerDiagnostics } from '../admin/diagnostics.js';
import { registerAdmin } from '../admin/routes.js';
import { chatCredential } from '../chat/credentials.js';
import { registerChats } from '../chat/routes.js';
import { Chats } from '../chat/service.js';
import { Mode } from '../../shared/contracts/common.js';
import { metadataSql, openDatabase } from '../core/db.js';
import { Diagnostics } from '../core/diagnostics.js';
import { fail } from '../core/http.js';
import { packageRoot } from '../core/runtime.js';
import { matches, isRecord, parseJson, prepareStorage, type StudioPaths } from '../core/storage.js';
import { Activity } from '../jobs/activity.js';
import { Jobs } from '../jobs/jobs.js';
import { registerJobs } from '../jobs/routes.js';
import { sweepMediaCaches } from '../library/cache.js';
import { registerLibrary } from '../library/routes.js';
import { LocalSetup, type LocalSetupService } from '../local/setup.js';
import { LocalWorker } from '../local/worker.js';
import { LoraImports } from '../loras/imports.js';
import { Loras } from '../loras/loras.js';
import { registerLoras } from '../loras/routes.js';
import { WorkerPool } from '../pool/pool.js';
import { createProviders } from '../pool/providers.js';
import { registerPool } from '../pool/routes.js';
import { PoolWorkerDriver } from '../pool/worker-driver.js';
import type { PoolDependencies } from '../worker/contracts.js';
import { upgradeConfig } from './config-upgrade.js';
import { acquireCoordinator } from './coordinator-lock.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    resource?: 'assets' | 'chats' | 'jobs' | 'collections';
  }
  interface FastifyRequest {
    mode: Mode;
  }
  interface FastifyInstance {
    /** Lets the entry point record failures that happen after the app is built. */
    seedDiagnostics: Diagnostics;
  }
}

// The web app's client routes. A reload or deep link to any of them opens the app.
const pages = ['/', '/index.html', '/library', '/chat', '/chat/:id', '/admin'];
/** `styleNonce` admits the <style> elements the page's dialogs add to lock scrolling. */
const contentSecurityPolicy = (styleNonce?: string) =>
  `default-src 'self'; script-src 'self'; style-src 'self'${styleNonce ? ` 'nonce-${styleNonce}'` : ''}; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;

/** Why `request` must be refused: a loopback bind alone does not stop DNS rebinding or hostile sites. */
function untrusted(access: HttpAccess, request: FastifyRequest): [string, string] | undefined {
  const origin = access.originFor(request.headers.host);
  if (!origin)
    return ['untrusted_host', 'Open Seed using its local address or configured remote URL.'];
  if (request.routeOptions.url === '/mcp') {
    if (
      origin !== access.snapshot().localUrl ||
      !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) ||
      Object.keys(request.headers).some((k) => /^(cf-|x-forwarded-|forwarded$|cdn-loop$)/.test(k))
    )
      return ['local_only', 'MCP requires a direct local connection.'];
    if (request.headers.origin === undefined && !request.headers['sec-fetch-site'])
      return undefined;
  }
  const site = request.headers['sec-fetch-site'];
  const read = ['GET', 'HEAD'].includes(request.method);
  // Identity-provider redirects retain cross-site metadata on the return navigation.
  // Allow only the HTML entry pages; API/media reads and all writes remain isolated.
  const pageNavigation =
    read &&
    /^\/(?:index\.html|library|chat(?:\/[\w-]+)?|admin)?$/.test(request.url.split('?')[0] ?? '') &&
    request.headers['sec-fetch-mode'] === 'navigate' &&
    request.headers['sec-fetch-dest'] === 'document';
  if (
    (site && site !== 'same-origin' && site !== 'none' && !pageNavigation) ||
    (request.headers.origin && request.headers.origin !== origin)
  )
    return ['untrusted_origin', 'Cross-site access is not allowed.'];
  if (!read && request.headers.origin !== origin)
    return ['origin_required', 'A same-origin request is required.'];
  return undefined;
}

/** Serves the built web app, giving every page a fresh style nonce for the scroll lock. */
async function serveWebApp(app: FastifyInstance, webRoot: string) {
  if (!existsSync(path.join(webRoot, 'index.html'))) return;
  await app.register(fastifyStatic, {
    root: webRoot,
    dotfiles: 'deny',
    index: false,
    preCompressed: true,
    cacheControl: false,
    setHeaders(response, file) {
      response.header(
        'Cache-Control',
        path.relative(webRoot, file).startsWith('assets' + path.sep)
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
      );
    },
  });
  // The placeholder is the csp-nonce meta tag in web/index.html.
  for (const page of pages)
    app.get(page, async (_request, reply) => {
      const nonce = randomBytes(16).toString('base64');
      const html = await readFile(path.join(webRoot, 'index.html'), 'utf8');
      return reply
        .header('Content-Security-Policy', contentSecurityPolicy(nonce))
        .header('Cache-Control', 'no-cache')
        .type('text/html; charset=utf-8')
        .send(html.replace('content="seed-csp-nonce"', `content="${nonce}"`));
    });
}

function registerScope(app: FastifyInstance, db: ReturnType<typeof openDatabase>, jobs: Jobs) {
  app.decorateRequest('mode', 'sfw');
  const owner = {
    assets: db.prepare<[string], { mode: string }>(
      `SELECT COALESCE(json_extract(${metadataSql()},'$.mode'),'sfw') mode FROM assets WHERE id=?`,
    ),
    collections: db.prepare<[string], { mode: string }>('SELECT mode FROM collections WHERE id=?'),
    chats: db.prepare<[string], { mode: string }>('SELECT mode FROM chats WHERE id=?'),
  };
  app.addHook('preValidation', (request, reply, done) => {
    const { query, body, headers } = request;
    const requested = isRecord(query) ? query.mode : undefined;
    const supplied = isRecord(body) ? body.mode : undefined;
    const mode = headers['x-seed-mode'] ?? requested ?? supplied ?? 'sfw';
    if (
      !matches(Mode, mode) ||
      (requested !== undefined && requested !== mode) ||
      (supplied !== undefined && supplied !== mode)
    ) {
      void fail(reply, 400, 'invalid_request', 'Check the request mode.');
      return;
    }
    request.mode = mode;
    done();
  });
  app.addHook('preValidation', (request, reply, done) => {
    const { params, mode } = request;
    const { resource } = request.routeOptions.config;
    if (!resource || !isRecord(params)) return done();
    const id = params.id ?? params['*'];
    if (typeof id !== 'string') return done();
    const stored = resource === 'jobs' ? jobs.get(id)?.request.mode : owner[resource].get(id)?.mode;
    if (
      (stored !== undefined && stored !== mode) ||
      (params['*'] !== undefined && stored === undefined) ||
      (typeof params.collectionId === 'string' &&
        owner.collections.get(params.collectionId)?.mode !== mode)
    )
      void fail(reply, 404, 'not_found', 'Not found.');
    else done();
  });
}
export async function createApp(options: {
  paths: StudioPaths;
  port: number;
  webRoot?: string;
  host?: string;
  poolDependencies?: PoolDependencies;
  providerFetch?: typeof fetch;
  chatFetch?: typeof fetch;
  localSetup?: LocalSetupService;
  localRuntime?: LocalWorker['runtime'];
}) {
  const { paths } = options;
  const access = new HttpAccess(paths, options.host ?? '127.0.0.1', options.port);
  prepareStorage(paths);
  const releaseCoordinator = acquireCoordinator(paths);
  let db: ReturnType<typeof openDatabase>;
  try {
    upgradeConfig(paths);
    db = openDatabase(paths.data);
  } catch (error) {
    releaseCoordinator();
    throw error;
  }
  const diagnostics = new Diagnostics(db, paths, options.poolDependencies?.now);
  const record = (operation: string, data?: object, level?: 'warn' | 'error') =>
    diagnostics.event({ category: 'server', operation, data, level });
  try {
    const dependencies = options.poolDependencies ?? {
      providers: createProviders(paths, options.providerFetch, diagnostics),
      worker: new PoolWorkerDriver(paths, diagnostics),
    };
    const pool = new WorkerPool(db, new Loras(paths), dependencies, diagnostics);
    const localSetup = options.localSetup ?? new LocalSetup(paths);
    if (!options.poolDependencies || options.localRuntime)
      pool.local = new LocalWorker(db, paths, { diagnostics, runtime: options.localRuntime });
    const jobs = new Jobs(db, paths, pool);
    const imports = new LoraImports(paths, jobs.loras, options.providerFetch);
    const activity = new Activity(paths);
    const chats = new Chats(db, paths, jobs, options.chatFetch);
    const sweepCaches = () =>
      sweepMediaCaches(db, paths, jobs, (failure) =>
        record('media.cache_cleanup', failure, 'warn'),
      );
    await jobs.serialize(sweepCaches);
    // pluginTimeout also bounds preClose, which waits for the local engine to exit.
    const app = Fastify({
      logger: false,
      pluginTimeout: 150_000,
      genReqId: () => randomUUID(),
      bodyLimit: 16 * 1024,
      trustProxy: false,
      ajv: { customOptions: { removeAdditional: false } },
    });
    app.decorate('seedDiagnostics', diagnostics);
    const instanceId = randomUUID();

    // A hook that sends a reply ends the request without calling done.
    app.addHook('onRequest', (request, reply, done) => {
      const refusal = untrusted(access, request);
      if (refusal) void fail(reply, 403, ...refusal);
      else done();
    });
    app.addHook('onSend', (request, reply, payload, done) => {
      if (reply.statusCode >= 400 && request.routeOptions.url !== clientFailurePath) {
        let detail: unknown;
        try {
          const body = typeof payload === 'string' ? parseJson(payload) : undefined;
          if (isRecord(body)) detail = body.error;
        } catch {
          /* Not a JSON error body. */
        }
        const { method, routeOptions, id } = request,
          status = reply.statusCode;
        diagnostics.event({
          category: 'server',
          operation: 'http.response',
          level: status >= 500 ? 'error' : 'warn',
          request_id: id,
          data: { method, path: routeOptions.url, status, error: detail },
        });
      }
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      if (!reply.hasHeader('Content-Security-Policy'))
        reply.header('Content-Security-Policy', contentSecurityPolicy());
      // API responses are private and live; only routes that set their own policy (image previews) differ.
      if (request.url.startsWith('/api/') && !reply.hasHeader('Cache-Control'))
        reply.header('Cache-Control', 'no-store');
      done(null, payload);
    });
    app.setErrorHandler((error, request, reply) => {
      diagnostics.error('http.exception', error, { request_id: request.id });
      const statusCode = isRecord(error) ? error.statusCode : undefined;
      return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
        ? fail(reply, statusCode, 'invalid_request', 'Check the request and try again.')
        : fail(reply, 500, 'internal_error', 'seed could not complete this request.');
    });
    registerScope(app, db, jobs);
    registerMcp(app, db, jobs);
    registerLibrary(app, db, paths, jobs.media, jobs, sweepCaches, (code) =>
      record('media.delete_cleanup', { code }, 'warn'),
    );
    registerDiagnostics(app, diagnostics);
    registerJobs(app, db, paths, jobs, { activity, imports, pool });
    registerLoras(app, jobs.loras, imports);
    registerPool(app, pool, localSetup, diagnostics);
    registerAdmin(app, paths, {
      access,
      fetcher: options.providerFetch,
      changeCredential: (field, next, commit) => pool.withCredentialChange(field, next, commit),
    });
    registerChats(app, chats, () => Boolean(chatCredential(paths)));
    app.get('/api/v1/health', (): Health => ({
      application: 'seed',
      version: '0.1.0',
      instance_id: instanceId,
    }));
    app.addHook('onReady', (done) => {
      record('started', { instance_id: instanceId });
      pool.start();
      jobs.start();
      done();
    });
    app.addHook('preClose', async () => {
      // Every shutdown stage runs even if another fails. Diagnostics never throw.
      const attempt = (stage: string, close: () => Promise<unknown>) =>
        close().catch(() => record('close.incomplete', { stage }));
      await Promise.all([
        attempt('local', () => pool.local?.close() ?? Promise.resolve()),
        attempt('background_0', () => localSetup.close()),
        attempt('background_1', () => imports.close()),
        attempt('background_2', () => chats.close()),
      ]);
      await attempt('cloud', () => pool.close({ skipLocal: true }));
      await attempt('jobs', () => jobs.close());
    });
    app.addHook('onClose', async () => {
      await jobs.media.close();
      record('stopped');
      db.close();
      releaseCoordinator();
    });

    await serveWebApp(app, options.webRoot ?? path.join(packageRoot, 'web'));
    app.setNotFoundHandler((_request, reply) =>
      fail(reply, 404, 'not_found', 'This page or operation is not available.'),
    );
    return app;
  } catch (error) {
    diagnostics.error('server.initialize', error);
    db.close();
    releaseCoordinator();
    throw error;
  }
}
