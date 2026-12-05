import type { ImageRequest, PoolSnapshot, WorkerClass } from '../api.js';
import { kindOf, isVideoKind } from '../api.js';
import { loraRoute, usesKlein } from '../../../shared/workflows.js';
import { canRun, gpuNeed, localCanRun } from '../../../shared/pool.js';

export type StyleEntry = {
  id: string;
  revision: string;
  name: string;
  route: string;
  source_status?: 'ready' | 'needs_source';
  default_scale?: number;
  description?: string;
  trigger_words?: string[];
};
export type Readiness = {
  tone: 'ok' | 'warn' | 'bad';
  label: string;
  /** Where the draft would run: Seed PC, a cloud GPU, or whichever of the two is free first. */
  where: 'local' | 'cloud' | 'either';
  needs?: WorkerClass;
  blocked?: boolean;
  billing?: boolean;
};

export const classOf = (r: ImageRequest): WorkerClass => (isVideoKind(kindOf[r.workflow]) ? 'video' : 'image');

/**
 * Where a draft would run right now, and what it still needs. Seed PC and cloud GPUs are matched by the server's own
 * rules (`localCanRun` and `canRun`), and a new cloud GPU is offered only when cloud GPUs can make the draft.
 * `styles` is null until the style list loads: a styled draft waits for it rather than guessing.
 */
export function readiness(r: ImageRequest, snapshot: PoolSnapshot | null, styles: StyleEntry[] | null): Readiness {
  const cls = classOf(r),
    target = r.target ?? 'auto',
    loras = r.loras ?? [],
    need = gpuNeed(r, loras);
  if (loras.length && !styles)
    return { tone: 'warn', where: target === 'cloud' ? 'cloud' : 'local', label: 'Checking styles…', blocked: true };
  // Why a style can't run anywhere: the exact style and revision the draft saved must be listed, ready, on its route.
  const route = loras.length ? routeOf(r) : null;
  const styleProblem = loras
    .map(l => {
      const s = styles!.find(x => x.id === l.id && x.route === route);
      if (!s) return "a style this draft uses isn't available now · choose another in Edit";
      if (s.revision !== l.revision) return `style “${s.name}” was updated · choose the current one in Edit`;
      return s.source_status === 'ready' ? '' : `style “${s.name}” needs its source · Settings › Styles`;
    })
    .find(Boolean);
  const local = snapshot?.local;
  const localFits = !!local?.enabled && localCanRun(local, r, loras, () => !styleProblem);
  // Why Seed PC, which could make this, can't take it now.
  const held = !localFits
    ? ''
    : local!.issue
      ? 'Seed PC needs attention · open GPUs to see why'
      : local!.paused
        ? 'Seed PC is paused · resume it in GPUs'
        : '';
  const cloudCan = !snapshot?.cloud_workflows || snapshot.cloud_workflows.includes(need.capability);
  const running = (w: { state: string }) => ['ready', 'generating', 'saving'].includes(w.state);
  // Cloud GPUs that could take this draft once free, leaving styles aside; then those that have its styles too.
  const fit = (snapshot?.workers ?? []).filter(
    w => (running(w) || ['starting', 'preparing'].includes(w.state)) && canRun(w, gpuNeed(r), 'wait'),
  );
  const withStyles = fit.filter(w => canRun(w, need, 'wait'));
  if (target !== 'cloud' && localFits && !held) {
    const cloud = target === 'auto' ? withStyles.find(running) : undefined;
    return cloud
      ? {
          tone: 'ok',
          where: 'either',
          label: `Seed PC or the running ${cls} GPU (${'$' + cloud.hourly.toFixed(2)}/h), whichever is free first`,
          billing: true,
        }
      : { tone: 'ok', where: 'local', label: 'Ready on Seed PC · no rental fee' };
  }
  // A paused Seed PC or one that needs attention is named when no cloud GPU can stand in for it.
  if (target === 'local' || (target === 'auto' && held && !cloudCan)) {
    const why =
      styleProblem ??
      (usesKlein(r)
        ? "FLUX 3 Image Klein isn't installed · GPUs › Seed PC › Add Klein"
        : cls === 'video'
          ? 'video needs a cloud GPU'
          : 'this kind needs a cloud GPU');
    const label = !local?.enabled
      ? 'Seed PC is off · turn it on in GPUs, or run on Cloud'
      : held || `Can't run on Seed PC: ${why}`;
    return { tone: 'bad', where: 'local', label, blocked: true };
  }
  if (styleProblem)
    return {
      tone: 'bad',
      where: 'cloud',
      label: styleProblem[0]!.toUpperCase() + styleProblem.slice(1),
      blocked: true,
    };
  // Never offer to rent a GPU that could not take the draft.
  if (!cloudCan)
    return {
      tone: 'bad',
      where: 'cloud',
      label: !usesKlein(r)
        ? "Cloud GPUs can't make this kind yet"
        : localFits
          ? "Cloud GPUs here can't run FLUX 3 Image Klein · choose Runs on: Seed PC"
          : 'No GPU here can run FLUX 3 Image Klein · install it on Seed PC: GPUs › Seed PC › Add Klein',
      blocked: true,
    };
  const noun = cls === 'video' ? 'video GPU' : 'image GPU';
  if (withStyles.length)
    return {
      tone: 'ok',
      where: 'cloud',
      label: `${noun[0]!.toUpperCase() + noun.slice(1)} ${running(withStyles[0]!) ? 'ready' : 'starting'}`,
      billing: true,
    };
  if (fit.length)
    return {
      tone: 'warn',
      where: 'cloud',
      label: `Needs a new ${noun}: the running one doesn't have this style`,
      needs: cls,
    };
  return { tone: 'warn', where: 'cloud', label: `Needs ${cls === 'video' ? 'a video' : 'an image'} GPU`, needs: cls };
}

export function styleName(styles: StyleEntry[], id: string) {
  return styles.find(s => s.id === id)?.name ?? 'Style';
}
/** The style route for a request; edits take no styles, so they have none. */
export const routeOf = (r: ImageRequest) => (r.workflow === 'image-to-image' ? null : loraRoute(r));
