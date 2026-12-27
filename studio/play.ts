import * as T from 'three';
import type { App, Asset, Pose, Shape, View } from './types.ts';
import type { Order } from './sim/director.ts';
import type { Reply, Request } from './sim/worker.ts';
import { ray } from './gestures.ts';
import { applyAmbient } from './light.ts';
import { button } from './icons.ts';
import { $, tune } from './panel.ts';

const motions = {
  hold: 'Hold pose',
  squat: 'Squat',
  run: 'Run',
  jump: 'Jump',
  leap: 'Leap',
  fall: 'Fall',
};
type Frame = Extract<Reply, { kind: 'frame' }>;
type Post = (request: Request) => void;
type Sim = { post: Post; end: () => void; busy: boolean; settings: Shape | null };

// Play the figure as a physical body. One worker runs the simulation. A second
// one shades it and grows the next body while the first keeps moving.
export function player(asset: Asset, stage: View, app: App, leave: (pose?: Pose) => void) {
  const dock = $('#dock');
  let current: Sim | null = null,
    spare: Sim | null = null;
  let frame: Frame | null = null,
    status: Frame['status'] | null = null,
    vertices: Float32Array | null = null;
  let shape: Shape, pose: Pose, seated: boolean, color: string;
  let growing: Shape | null = null,
    worn: Shape = app.state.shape;
  let motion = 'hold',
    paused = false,
    last = 0,
    shadeAt = 0,
    shown = 0,
    // Frames left of an automatic reframe.
    reach = 0,
    loop = 0;
  const shade: Record<'now' | 'goal', Float32Array> = {
    now: new Float32Array(0),
    goal: new Float32Array(0),
  };
  const focus = new T.Vector3(),
    pelvis = new T.Vector3(),
    travel = new T.Vector3();
  const balls: T.Mesh[] = [];
  let grab: { id: number; plane: T.Plane } | null = null;

  function spawn(): Sim {
    const worker = new Worker(new URL('./sim/worker.ts', import.meta.url), { type: 'module' });
    const post: Post = (request) => worker.postMessage(request, []);
    const sim: Sim = { post, end: () => worker.terminate(), busy: false, settings: null };
    worker.addEventListener('message', ({ data }: MessageEvent<Reply>) => receive(sim, data));
    worker.addEventListener('error', () => fail('Live motion could not start in this browser.'));
    post({ kind: 'load', base: document.baseURI });
    return sim;
  }
  function fail(reason: string) {
    app.message(reason);
    leave();
  }
  function receive(sim: Sim, reply: Reply) {
    if (sim !== current && sim !== spare) return;
    if (reply.kind === 'failed') return fail(reply.reason);
    sim.busy = false;
    if (reply.kind === 'pose') return leave(reply.pose);
    if (reply.kind === 'frame' && sim === current) {
      status = reply.status;
      if (reply.vertices) frame = reply;
    }
    if (reply.kind === 'shade') shade.goal = reply.colors;
    if (reply.kind === 'ready') {
      sim.settings = reply.settings;
      [current, spare] = [sim, current];
      if (spare) spare.busy = false;
      spare ??= spawn();
      stage.canvas.dataset.live = dock.dataset.live = 'true';
      // The clock kept running while this body grew. Catch up.
      if (status) order({ do: 'resume', cue: { ...status.cue, motion, pose, seat: seated } });
      if (growing) worn = growing;
      controls();
      app.preview();
    }
    // An edit may have arrived while this worker was busy.
    if (growing !== shape) grow();
  }
  const order = (value: Order) => current?.post({ kind: 'order', order: value });
  function grow() {
    if (!spare || spare.busy) return;
    growing = shape;
    spare.busy = true;
    const cue = status?.cue ?? {
      motion: 'hold',
      time: 0,
      anchor: [pose.position[0], pose.position[2]],
      pose,
      seat: seated,
    };
    spare.post({ kind: 'build', shape, cue: { ...cue, pose, seat: seated }, tune });
  }

  function follow(seconds: number) {
    if (!status) return;
    const [x, , z] = status.pelvis;
    const step = travel.set(x, 0, z).sub(pelvis);
    if (seconds) step.divideScalar(seconds);
    pelvis.set(x, 0, z);
    if (app.state.lock) return;
    // Track the ground position only, so height and impact stay visible.
    const shift = pelvis
      .clone()
      .sub(focus)
      .multiplyScalar(1 - Math.exp(-5 * seconds));
    focus.add(shift);
    stage.camera.position.add(shift);
    stage.controls.target.add(shift);
    stage.centre(focus);
  }
  function present() {
    if (!frame?.vertices || !current?.settings || !status) return;
    const skin = frame.vertices;
    vertices = skin;
    frame = null;
    if (shade.goal.length) {
      if (shade.now.length !== shade.goal.length) shade.now = shade.goal.slice();
      let change = 0;
      for (let i = 0; i < shade.now.length; i++) {
        const d = 0.18 * (shade.goal[i] - shade.now[i]);
        shade.now[i] += d;
        change = Math.max(change, Math.abs(d));
      }
      if (change > 0.002) applyAmbient(stage.figure.geometry, stage.subdivision, shade.now);
    }
    stage.subdivision.update(skin, current.settings);
    stage.present();
    const { seat } = status;
    const size = app.state.shape.height / 170;
    stage.bench.visible = seat !== null;
    if (seat) {
      stage.bench.position.set(seat.x, seat.height / 2, seat.z);
      stage.bench.scale.set(seat.width, seat.height, seat.depth);
    }
    stage.shadow.draw(skin, seat, focus);
    if (spare && !spare.busy && growing === shape && performance.now() - shadeAt > 220) {
      shadeAt = performance.now();
      spare.busy = true;
      spare.post({ kind: 'shade', vertices: skin, size });
      if (seat)
        stage.bench.contact(stage.subdivision.positions, stage.bench.position, seat.height, size);
    }
    for (const [i, ball] of balls.entries()) {
      const state = status.balls[i];
      ball.visible = Boolean(state);
      if (!state) continue;
      ball.position.fromArray(state.p);
      ball.quaternion.fromArray(state.q);
      ball.scale.setScalar(state.radius);
    }
  }
  function tick(now: number) {
    loop = requestAnimationFrame(tick);
    const seconds = Math.min(0.1, (now - last) / 1000);
    if (!current) return;
    // Ask for the next step first, so both threads work at the same time.
    if (!current.busy) {
      last = now;
      if (!paused) {
        current.busy = true;
        current.post({ kind: 'frame', seconds });
      }
    }
    if (frame) {
      follow(Math.min(0.1, (now - shown) / 1000));
      shown = now;
      present();
      const limp = dock.querySelector('[data-live=limp] span');
      if (limp && status) {
        dock.dataset.limp = String(status.limp);
        limp.textContent = status.limp ? 'Stand up' : 'Go limp';
      }
    }
    if (reach > 0 && !app.state.lock) compose();
    stage.render();
  }
  // Ease the camera back until the whole moving body fits.
  function compose() {
    const { camera, controls: orbit } = stage;
    const height = app.state.shape.height / 100,
      half = Math.tan((camera.fov * Math.PI) / 360);
    const lift = 0.4 * height - orbit.target.y;
    const span = (1.85 * height) / (2 * half * Math.min(1, camera.aspect * 1.8));
    const offset = camera.position.clone().sub(orbit.target);
    const gap = Math.max(0, span - offset.length());
    orbit.target.y += 0.08 * lift;
    camera.position.copy(orbit.target).add(offset.setLength(offset.length() + 0.08 * gap));
    reach--;
    orbit.update();
  }
  // The user's own camera move always wins.
  stage.controls.addEventListener('start', () => {
    reach = 0;
  });

  function controls() {
    dock.innerHTML = current
      ? '<div>' +
        Object.entries(motions)
          .map(
            ([key, name]) =>
              `<button type="button" data-motion="${key}" aria-pressed="${key === motion}">${name}</button>`,
          )
          .join('') +
        '</div><div>' +
        action('throw', 'ball', 'Throw ball') +
        action('limp', 'limp', 'Go limp') +
        '<i></i>' +
        action('slow', 'slow', 'Slow motion', tune.speed < 1, false) +
        action('repeat', 'repeat', 'Repeat motion', tune.repeat, false) +
        action('pause', paused ? 'play' : 'pause', paused ? 'Resume' : 'Pause', paused, false) +
        '<i></i>' +
        action('keep', 'check', 'Keep pose') +
        action('stop', 'close', 'Leave live', undefined, false) +
        '</div>'
      : button('live', loop ? 'slow' : 'play', loop ? 'Growing tissue…' : 'Go live', true);
  }
  function action(id: string, symbol: string, name: string, pressed?: boolean, label = true) {
    return button(id, symbol, name, label)
      .replace('data-action', 'data-live')
      .replace('>', pressed === undefined ? '>' : ` aria-pressed="${pressed}">`);
  }
  function throwBall() {
    if (!status) return;
    const [x, y, z] = status.pelvis;
    const aim = new T.Vector3(x, y + 0.19 * app.state.shape.height * 0.01, z);
    const side = stage.camera.position
      .clone()
      .sub(aim)
      .setY(0)
      .setLength(2.2)
      .applyAxisAngle(stage.camera.up, 0.55);
    const from = aim.clone().add(side);
    // Lead a moving target and allow for the drop on the way.
    const velocity = side.multiplyScalar(-9 / 2.2).add(travel);
    velocity.y = 1.2;
    if (balls.length < 6) {
      const ball = new T.Mesh(
        new T.SphereGeometry(1, 48, 32),
        new T.MeshStandardMaterial({ color: '#c8643c', roughness: 0.6 }),
      );
      ball.castShadow = ball.receiveShadow = true;
      ball.visible = false;
      stage.scene.add(ball);
      balls.push(ball);
    }
    order({ do: 'throw', from: from.toArray(), velocity: velocity.toArray() });
  }
  dock.addEventListener('click', ({ target }) => {
    const pressed = target instanceof Element && target.closest('button');
    if (!pressed) return;
    const { motion: next, live } = pressed.dataset;
    if (next) {
      motion = next;
      order({ do: 'move', motion });
      paused = false;
      reach = 60;
    }
    if (live === 'throw') throwBall();
    if (live === 'limp') {
      const stand = dock.dataset.limp === 'true';
      if (stand && motion === 'fall') motion = 'hold';
      order({ do: stand ? 'stand' : 'limp' });
    }
    if (live === 'slow') tune.speed = tune.speed < 1 ? 1 : 0.25;
    if (live === 'repeat') tune.repeat = !tune.repeat;
    if (live === 'slow' || live === 'repeat') order({ do: 'tune', tune });
    if (live === 'pause') paused = !paused;
    if (live === 'keep') current?.post({ kind: 'capture' });
    if (live === 'stop') leave();
    if (next || (live && !['stop', 'keep'].includes(live))) controls();
  });

  // Take hold of the body and pull.
  const area = $('#frame');
  function hold(event: PointerEvent) {
    if (!vertices || !current || grab || !event.isPrimary || event.button !== 0) return;
    const [hit] = ray(event, stage).intersectObject(stage.figure);
    if (!hit) return;
    let near = Infinity,
      bone = 'root';
    for (let i = 0; i < vertices.length; i += 3) {
      const gap = Math.hypot(
        vertices[i] - hit.point.x,
        vertices[i + 1] - hit.point.y,
        vertices[i + 2] - hit.point.z,
      );
      if (gap < near) {
        near = gap;
        bone = asset.dominant[i / 3];
      }
    }
    event.stopImmediatePropagation();
    stage.canvas.setPointerCapture(event.pointerId);
    const normal = stage.camera.getWorldDirection(new T.Vector3());
    grab = {
      id: event.pointerId,
      plane: new T.Plane().setFromNormalAndCoplanarPoint(normal, hit.point),
    };
    stage.controls.enabled = false;
    order({ do: 'grab', bone, point: hit.point.toArray() });
  }
  function pull(event: PointerEvent) {
    if (grab?.id !== event.pointerId) return;
    const point = ray(event, stage).ray.intersectPlane(grab.plane, new T.Vector3());
    if (!point) return;
    point.y = Math.max(0.02, point.y);
    order({ do: 'drag', point: point.toArray() });
  }
  function drop(event: PointerEvent) {
    if (grab?.id !== event.pointerId) return;
    grab = null;
    stage.controls.enabled = !app.state.lock;
    order({ do: 'release' });
  }
  area.addEventListener('pointerdown', hold, true);
  area.addEventListener('pointermove', pull, true);
  for (const name of ['pointerup', 'pointercancel'] as const)
    area.addEventListener(name, drop, true);
  controls();

  return {
    get active() {
      return loop > 0;
    },
    start() {
      if (loop) return;
      ({ shape, pose, seated, color } = app.state);
      motion = 'hold';
      paused = false;
      tune.speed = 1;
      status = frame = growing = null;
      worn = shape;
      focus.set(pose.position[0], 0, pose.position[2]);
      pelvis.copy(focus);
      stage.centre(focus);
      stage.other.visible = false;
      spare = spawn();
      grow();
      last = performance.now();
      loop = requestAnimationFrame(tick);
      controls();
    },
    stop() {
      cancelAnimationFrame(loop);
      loop = 0;
      for (const sim of [current, spare]) sim?.end();
      current = spare = vertices = grab = null;
      for (const ball of balls.splice(0)) {
        ball.removeFromParent();
        ball.geometry.dispose();
      }
      delete stage.canvas.dataset.live;
      delete dock.dataset.live;
      shade.now = shade.goal = new Float32Array(0);
      stage.home();
      stage.controls.enabled = !app.state.lock;
      controls();
    },
    // The body on screen, which trails the sliders while a new one grows.
    get shape() {
      return worn;
    },
    fit() {
      reach = 60;
    },
    pause() {
      paused = true;
      controls();
    },
    retune() {
      order({ do: 'tune', tune });
    },
    // Carry edits from the inspector into the running body.
    sync() {
      const next = app.state;
      if (next.color !== color) {
        ({ color } = next);
        stage.figure.material.color.set(stage.palette[color]);
      }
      const posed = next.pose !== pose || next.seated !== seated;
      ({ pose, seated } = next);
      if (next.shape !== shape) {
        ({ shape } = next);
        grow();
      } else if (posed) {
        order({ do: 'pose', pose, seat: seated });
        motion = 'hold';
        if (current) controls();
      }
    },
  };
}
