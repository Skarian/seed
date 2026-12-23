import type { Asset, Shape } from '../types.ts';
import { loadAsset } from '../study.ts';
import { ambient } from '../light.ts';
import { direct } from './director.ts';
import type { Clips, Cue, Director, Order, Tune } from './director.ts';

export type Request =
  | { kind: 'load'; base: string }
  | { kind: 'build'; shape: Shape; cue: Cue; tune: Tune }
  | { kind: 'order'; order: Order }
  | { kind: 'frame'; seconds: number }
  | { kind: 'capture' }
  | { kind: 'shade'; vertices: Float32Array; size: number };
export type Reply =
  | { kind: 'ready'; settings: Shape }
  | { kind: 'frame'; vertices: Float32Array | null; status: ReturnType<Director['status']> }
  | { kind: 'pose'; pose: Cue['pose'] }
  | { kind: 'shade'; colors: Float32Array }
  | { kind: 'failed'; reason: string };

let assets: Promise<[Asset, Clips]>, director: Director | undefined;

async function answer(request: Request): Promise<Reply | null> {
  if (request.kind === 'load') {
    const clips = fetch(new URL('./character/motion.json', request.base)).then(
      (response): Promise<Clips> => {
        if (!response.ok) throw Error('Unable to load motion data.');
        return response.json();
      },
    );
    assets = Promise.all([loadAsset(request.base), clips]);
    await assets;
    return null;
  }
  const [asset, clips] = await assets;
  if (request.kind === 'build') {
    director = direct(asset, request.shape, clips, request.cue, request.tune);
    return { kind: 'ready', settings: director.live.settings };
  }
  if (request.kind === 'shade') {
    const { vertices, size } = request;
    return { kind: 'shade', colors: ambient(vertices, asset.arrays.triangles, size) };
  }
  if (!director) return null;
  if (request.kind === 'order') {
    director.order(request.order);
    return null;
  }
  if (request.kind === 'capture') return { kind: 'pose', pose: director.live.capture() };
  const moved = director.advance(request.seconds);
  return {
    kind: 'frame',
    vertices: moved ? director.live.vertices.slice() : null,
    status: director.status(),
  };
}
// Answer strictly in order. A build must finish before the frames after it.
let queue = Promise.resolve();
self.addEventListener('message', ({ data }: MessageEvent<Request>) => {
  queue = queue.then(async () => {
    try {
      const reply = await answer(data);
      if (!reply) return;
      const moved = reply.kind === 'frame' && reply.vertices;
      self.postMessage(reply, { transfer: moved ? [moved.buffer] : [] });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'The simulation stopped.';
      self.postMessage({ kind: 'failed', reason } satisfies Reply, {});
    }
  });
});
