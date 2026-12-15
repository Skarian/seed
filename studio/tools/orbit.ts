import { sculptLights } from '../light.ts';
import { gestures } from './gestures.ts';
import * as T from 'three';
import { prepare } from '../cast.ts';
import { inertia, replayContact, supportLevels } from '../dynamics.ts';
import { unpack } from '../character/kernel.ts';
import meta from '../character/anny.json' with { type: 'json' };
import { surface, subdivision } from '../surface.ts';
import { $ as select } from '../panel.ts';
import { Type as S, type Static } from 'typebox';
import { Check } from 'typebox/value';
const vector = S.Array(S.Number(), { minItems: 3, maxItems: 3 });
const rotations = S.Record(S.String(), S.Array(S.Number(), { minItems: 4, maxItems: 4 }));
const clip = S.Object({
  histories: S.Array(
    S.Object({
      forces: S.Array(S.Number()),
      pressure: S.Array(S.Array(S.Tuple([S.Integer({ minimum: 0 }), S.Number({ maximum: 0 })]))),
    }),
  ),
  shape: S.Record(S.String(), S.Number()),
  offset: S.Integer(),
  base: rotations,
  poses: S.Array(S.Object({ version: S.Number(), position: vector, rotations })),
  bounds: S.Object({ lo: vector, hi: vector, ground: S.Number() }),
});
const $ = (id: string) => select('#' + id);
const zoom = select('#zoom', HTMLInputElement),
  seek = select('#seek', HTMLInputElement);

function inflate(str: string) {
  return new Response(
    new Blob([Uint8Array.from(atob(str), (c) => c.charCodeAt(0))])
      .stream()
      .pipeThrough(new DecompressionStream('gzip')),
  ).arrayBuffer();
}
const asset = unpack(meta, await inflate('BINARY_HERE')),
  all: unknown = JSON.parse(new TextDecoder().decode(await inflate('POSES_HERE')));
if (!Check(S.Record(S.String(), clip), all)) throw Error('Invalid motion clips');
const clips = all;
for (const { histories, poses } of Object.values(clips)) {
  if (
    ![1, supportLevels.length].includes(histories.length) ||
    histories.some(
      (h) => h.forces.length !== 18 * poses.length || h.pressure.length !== poses.length,
    )
  )
    throw Error('Incomplete contact history');
}
const sub = subdivision(asset.arrays.triangles, asset.chart);
const r = new T.WebGLRenderer({ antialias: true, alpha: true });
const el = r.domElement;
$('view').prepend(el);
const scene = new T.Scene(),
  cam = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
const geo = new T.BufferGeometry();
geo.setIndex(new T.BufferAttribute(new Uint32Array(sub.triangles), 1));
geo.setAttribute('position', new T.BufferAttribute(sub.positions, 3));
const mesh = new T.Mesh(
  geo,
  new T.MeshStandardMaterial({ color: 0x8faac2, roughness: 0.72, side: T.DoubleSide }),
);
mesh.frustumCulled = false;
scene.add(mesh);
scene.add(new T.HemisphereLight(0xe8f5ff, 0x907978, 1.26));
sculptLights(scene, $('lighting'), draw, [
  [-1, 3, 2, 2.6, 0xfff3df],
  [2, 2, -2, 2.1, 0xc2eaff],
  [-2, 1, -1, 0.8, 0x87caf4],
]);
let key = '',
  model: ReturnType<typeof prepare>,
  track: Static<typeof clip>,
  frame = 0,
  last = -1,
  motion: ReturnType<typeof inertia>,
  angle = 0,
  pitch = 3,
  playing = true,
  clock = 0,
  stamp = 0,
  focus = new T.Vector3();
const grid = new T.GridHelper(8, 32, 0x94d4cd, 0x8dabbc);
grid.material.transparent = true;
grid.material.opacity = 0.32;
grid.material.depthWrite = false;
scene.add(grid);
let ext = new T.Vector3();
function draw() {
  const x = (angle * Math.PI) / 180,
    y = (pitch * Math.PI) / 180;
  cam.position
    .set(Math.sin(x) * Math.cos(y), Math.sin(y), Math.cos(x) * Math.cos(y))
    .multiplyScalar(6)
    .add(focus);
  cam.up.set(0, 1, 0);
  cam.lookAt(focus);
  const a = el.width / el.height;
  const span = (v: T.Vector3) => {
    v.applyQuaternion(cam.quaternion);
    return Math.abs(v.x) * ext.x + Math.abs(v.y) * ext.y + Math.abs(v.z) * ext.z;
  };
  const h =
    (Math.max(span(new T.Vector3(1, 0, 0)) / a, span(new T.Vector3(0, 1, 0))) * 1.065) /
    zoom.valueAsNumber;
  cam.left = -h * a;
  cam.right = h * a;
  cam.top = h;
  cam.bottom = -h;
  cam.updateProjectionMatrix();
  r.render(scene, cam);
}
function show(i: number) {
  const k = select('#action', HTMLSelectElement).value + select('#build', HTMLSelectElement).value;
  if (key !== k) {
    key = k;
    track = clips[k];
    $('support').hidden =
      !track.shape.gender || track.shape.cupsize + 0.48 * track.shape.projection <= 0.22;
    model = prepare(asset, { shape: track.shape });
    last = -1;
    seek.max = String(track.poses.length - track.offset - 1);
  }
  const { shape, poses, offset, base } = track,
    { rig, prepared, mask } = model;
  frame = Math.max(0, Math.min(i, +seek.max));
  const n = offset + frame;
  if (n < last) last = -1;
  for (let j = last + 1; j <= n; j++) {
    const p = poses[j];
    p.rotations = { ...base, ...p.rotations };
    motion = inertia(rig, { pose: p, shape, seated: false }, false, j === 0, (j * 1000) / 120);
  }
  last = n;
  const p = poses[n],
    o = surface(
      prepared,
      rig,
      p,
      mask,
      { ...shape, bustSupport: shape.gender ? support / 100 : 0 },
      false,
      replayContact(motion, track.histories, n, support),
    );
  $('support').textContent = 'Support ' + support + '%';
  sub.update(o.vertices, o.settings);
  geo.attributes.position.needsUpdate = true;
  geo.computeVertexNormals();
  const { lo, hi, ground } = track.bounds;
  focus.fromArray(lo).lerp(new T.Vector3().fromArray(hi), 0.5);
  ext.fromArray(hi).sub(focus);
  grid.position.set(focus.x, ground, focus.z);
  seek.valueAsNumber = frame;
  $('count').textContent = (frame / 120).toFixed(2) + ' / ' + (+seek.max / 120).toFixed(2) + ' s';
  draw();
}
function resize() {
  const b = $('view');
  r.setPixelRatio(Math.min(devicePixelRatio, 2));
  r.setSize(b.clientWidth, b.clientHeight);
  if (track) draw();
}
resize();
window.onresize = resize;
function play(on: boolean) {
  playing = on;
  stamp = 0;
  clock = 0;
  $('play').textContent = on ? 'Pause' : 'Play';
}
$('play').onclick = () => play(!playing);
seek.oninput = () => {
  play(false);
  show(seek.valueAsNumber);
};
for (const id of ['build', 'action'])
  $(id).onchange = () => {
    show(id === 'action' ? 0 : frame);
    stamp = 0;
  };
$('fit').onclick = () => {
  zoom.valueAsNumber = 1;
  angle = 0;
  pitch = 3;
  draw();
};
zoom.oninput = draw;
for (const b of document.querySelectorAll<HTMLElement>('[data-angle]'))
  b.onclick = () => {
    angle = Number(b.dataset.angle);
    pitch = 3;
    draw();
  };
function step(d: number) {
  play(false);
  show(frame + d);
}
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
window.onkeydown = (e) => {
  if (e.target instanceof Element && e.target.matches('select,input,button')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    play(!playing);
  }
  if (e.key === 'ArrowRight') step(1);
  if (e.key === 'ArrowLeft') step(-1);
};
gestures(el, zoom, (dx, dy) => {
  angle -= dx * 0.45;
  pitch = Math.min(85, Math.max(-85, pitch + dy * 0.35));
});
function loop(t: number) {
  if (playing) {
    if (stamp)
      clock += Math.min(120, t - stamp) * 0.12 * Number(select('#speed', HTMLSelectElement).value);
    stamp = t;
    if (clock >= 1) {
      show((frame + Math.floor(clock)) % (1 + Number(seek.max)));
      clock %= 1;
    }
  }
  requestAnimationFrame(loop);
}
const choice = select('#build', HTMLSelectElement);
// Optional #build/action/frame/azimuth/support for repeatable motion reviews.
const [build, action, at, yaw, level] = location.hash.slice(1).split('/');
let support = /^(\d{1,2}|100)$/.test(level) ? Number(level) : 0;
$('support').onclick = () => {
  support = supportLevels.find((n) => n > support) ?? 0;
  show(frame);
};
if (/^[0-4]$/.test(build) && Number(build) < choice.length) choice.value = build;
if (action && Object.hasOwn(clips, action + choice.value) && /^\d+$/.test(at)) {
  select('#action', HTMLSelectElement).value = action;
  if (Number.isFinite(Number(yaw))) angle = Number(yaw) % 360;
  frame = Number(at);
  playing = false;
}
show(frame);
play(playing);
$('loading').remove();
requestAnimationFrame(loop);
