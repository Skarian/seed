import type { ClientFailure } from '../shared/contracts/admin.js';
import { failureAsset, failureClasses } from '../shared/client-failure.js';

const routes: ReadonlyArray<string> = ['generate', 'chat', 'library', 'admin'];
const isRoute = (value: string | undefined): value is ClientFailure['route'] =>
  routes.includes(value ?? '');
const isClass = (value: string): value is ClientFailure['error_class'] =>
  (failureClasses as ReadonlyArray<string>).includes(value);

/** Privacy: only the page, the built-in error class and first-party asset coordinates leave. */
export function clientFailure(
  error: unknown,
  kind: ClientFailure['kind'],
  page: Pick<Location, 'origin' | 'pathname'>,
  buildUrl?: string,
) {
  const path = page.pathname;
  const route = path === '/' || path === '' ? 'generate' : path.split('/')[1];
  const evidence: ClientFailure = {
    kind,
    route: isRoute(route) ? route : 'unknown',
    error_class: error instanceof Error && isClass(error.name) ? error.name : 'Unknown',
  };
  const asset = (raw: string) => {
    try {
      const url = new URL(raw, page.origin);
      const name = url.pathname.slice('/assets/'.length);
      return url.origin === page.origin &&
        !url.search &&
        !url.hash &&
        url.pathname.startsWith('/assets/') &&
        failureAsset(name)
        ? name
        : undefined;
    } catch {
      return undefined;
    }
  };
  const build = buildUrl && asset(buildUrl);
  if (build) evidence.build = build;
  const frame = firstFrame(error, asset);
  if (frame) evidence.frame = frame;
  return evidence;
}

/** Never the message or raw stack. Drop the exact native header first, since a message can
 *  contain lines that look like frames; an unfamiliar stack format yields no coordinates. */
function firstFrame(error: unknown, asset: (raw: string) => string | undefined) {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const header = error.name + (error.message ? ': ' + error.message : '') + '\n';
  if (!error.stack.startsWith(header)) return undefined;
  const frames = error.stack.slice(header.length, header.length + 16000);
  for (const text of frames.split('\n').slice(0, 15)) {
    if (!/^\s*at\s/.test(text)) continue;
    const match = /(https?:\/\/[^\s()]+?):(\d+):(\d+)\)?$/.exec(text);
    const name = match?.[1] && asset(match[1]);
    const line = Number(match?.[2]);
    const column = Number(match?.[3]);
    if (name && line > 0 && column > 0 && line <= 10_000_000 && column <= 10_000_000)
      return { asset: name, line, column };
  }
  return undefined;
}
