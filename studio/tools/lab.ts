import * as T from 'three';
import { Type as S } from 'typebox';
import { Check } from 'typebox/value';
import { ambient, applyAmbient } from '../light.ts';
import { sculpt, dials } from '../creator.ts';
import { unpack } from '../character/kernel.ts';
import meta from '../character/anny.json' with { type: 'json' };
import { initial, readStudy } from '../study.ts';
import { subdivision } from '../surface.ts';
import { $ } from '../panel.ts';
const nums = S.Array(S.Number()),
  score = S.Array(S.Union([S.Number(), S.Null()]));
const schema = S.Array(
  S.Object({
    id: S.String(),
    name: S.String(),
    gender: S.Number(),
    stance: S.Number(),
    reach: S.Number(),
    height: S.Number(),
    values: S.Array(S.Number(), { minItems: dials.length, maxItems: dials.length }),
    target: score,
    back: score,
    boxes: S.Array(nums),
    photo: S.String(),
  }),
);
const input: unknown = JSON.parse($('#data').textContent ?? '');
if (!Check(schema, input)) throw Error('Invalid lineup');
const roster = input,
  edits = structuredClone(roster);
const bytes = Uint8Array.from(atob('BINARY_HERE'), (c) => c.charCodeAt(0));
const asset = unpack(
  meta,
  await new Response(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).arrayBuffer(),
);
const sub = subdivision(asset.arrays.triangles, asset.chart);
const stage = $('#stage'),
  panel = $('#render'),
  cut = $('#cut'),
  photo = $('#photo', HTMLImageElement);
const r = new T.WebGLRenderer({ alpha: true, antialias: true });
const el = r.domElement;
panel.prepend(el);
const scene = new T.Scene(),
  cam = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
const geo = new T.BufferGeometry();
geo.setIndex(new T.BufferAttribute(new Uint32Array(sub.triangles), 1));
geo.setAttribute('position', new T.BufferAttribute(sub.positions, 3));
const mesh = new T.Mesh(
  geo,
  new T.MeshStandardMaterial({
    color: 0x88a4b8,
    vertexColors: true,
    roughness: 0.68,
    side: T.DoubleSide,
  }),
);
mesh.frustumCulled = false;
scene.add(mesh);
scene.add(new T.HemisphereLight(0xf5f8ff, 0xa19791, 1.16));
for (const [x, y, z, p, col] of [
  [-2.3, 3, 2, 2.85, 0xfff6ea],
  [2, 2, -2, 1.85, 0xd5edff],
  [-2, 1, -1, 0.8, 0x9fd5fa],
]) {
  const light = new T.DirectionalLight(col, p);
  light.position.set(x, y, z);
  scene.add(light);
}
let idx = 0,
  view = 0,
  yaw = 0,
  span = 1,
  mid = 0,
  depth = 0,
  job = 0;
let built: ReturnType<typeof sculpt>;
function draw() {
  const box = edits[idx].boxes[view],
    w = panel.clientWidth,
    h = panel.clientHeight;
  if (!w || !h) return;
  const height = Math.min(h * 0.91, w * 1.92),
    scale = height / (box[3] - box[1]);
  cut.style.width = (box[2] - box[0]) * scale + 'px';
  cut.style.height = height + 'px';
  photo.style.width = photo.naturalWidth * scale + 'px';
  photo.style.left = -box[0] * scale + 'px';
  photo.style.top = -box[1] * scale + 'px';
  const half = (span * h) / (2 * height);
  cam.left = (-half * w) / h;
  cam.right = -cam.left;
  cam.bottom = -half;
  cam.top = half;
  cam.position.set(Math.sin(yaw) * 4, mid, depth + Math.cos(yaw) * 4);
  cam.lookAt(0, mid, depth);
  cam.updateProjectionMatrix();
  r.render(scene, cam);
}
function layout() {
  r.setPixelRatio(Math.min(devicePixelRatio, 2));
  r.setSize(panel.clientWidth, panel.clientHeight);
  draw();
}
new ResizeObserver(layout).observe(panel);
photo.onload = draw;
let shadeJob = 0;
function refresh(dragging = false) {
  const entry = edits[idx];
  built = sculpt(asset, entry.gender, entry.height, entry.values, entry);
  const { result, profile } = built;
  clearTimeout(shadeJob);
  // Keep the previous shading during continuous input. Recompute once settled.
  if (dragging) shadeJob = window.setTimeout(() => refresh(), 125);
  else {
    const occlusion = ambient(result.vertices, asset.arrays.triangles, entry.height / 170);
    applyAmbient(
      geo,
      sub,
      occlusion.map((v) => 0.48 + 0.52 * v),
    );
  }
  sub.update(result.vertices, result.settings);
  geo.attributes.position.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  const bounds = geo.boundingBox;
  if (!bounds) return;
  mid = (bounds.max.y + bounds.min.y) / 2;
  depth = (bounds.max.z + bounds.min.z) / 2;
  span = bounds.max.y - bounds.min.y;
  for (const key of ['fit', 'back']) {
    const target = key === 'fit' ? entry.target : entry.back;
    const diff = target.flatMap((n, j) => (n === null ? [] : [Math.abs(n - profile[j])]));
    $('#' + key).textContent =
      ((100 * diff.reduce((a, b) => a + b, 0)) / diff.length).toFixed(2) + '%';
  }
  draw();
}
function controls() {
  const entry = edits[idx];
  const field = $('#sliders');
  field.replaceChildren();
  const labels = ['Height', ...dials];
  const sections = new Map([
    [0, 'Frame'],
    [4, 'Torso'],
    [7, 'Lower body'],
  ]);
  for (const i of [0, 1, 2, 13, 3, 12, 4, 5, 6, 7, 8, 9, 10, 11]) {
    const label = labels[i],
      section = sections.get(i);
    if (section) {
      const title = document.createElement('h3');
      title.className = 'micro';
      title.textContent = section;
      field.append(title);
    }
    const row = document.createElement('label'),
      slider = document.createElement('input'),
      out = document.createElement('output');
    slider.type = 'range';
    slider.min = i ? '-100' : '145';
    slider.max = i ? '100' : '210';
    slider.valueAsNumber = i ? Math.round(entry.values[i - 1] * 100) : entry.height;
    const update = () => {
      out.textContent = slider.value + (i ? '' : 'cm');
    };
    slider.oninput = () => {
      if (i) entry.values[i - 1] = slider.valueAsNumber / 100;
      else entry.height = slider.valueAsNumber;
      update();
      cancelAnimationFrame(job);
      job = requestAnimationFrame(() => refresh(true));
    };
    row.ondblclick = () => {
      slider.valueAsNumber = i ? 0 : roster[idx].height;
      slider.dispatchEvent(new Event('input'));
    };
    row.append(label, slider, out);
    field.append(row);
    update();
  }
}
function face(n: number) {
  view = n;
  yaw = [0, Math.PI / 2, Math.PI][n];
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-view]'))
    b.classList.toggle('active', Number(b.dataset.view) === n);
  draw();
}
function choose(i: number) {
  idx = i;
  const entry = edits[i];
  $('#name').textContent = entry.name;
  $('#id').textContent = entry.id;
  photo.src = entry.photo;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#strip button'))
    b.classList.toggle('active', b.title === entry.name);
  controls();
  refresh();
  face(view);
}
function group(g: number) {
  $('#women').classList.toggle('active', g === 1);
  $('#men').classList.toggle('active', g === 0);
  const strip = $('#strip');
  strip.replaceChildren();
  for (const [i, entry] of roster.entries()) {
    if (entry.gender !== g) continue;
    const b = document.createElement('button'),
      img = document.createElement('img'),
      tag = document.createElement('span');
    b.title = entry.name;
    b.setAttribute('aria-label', entry.name);
    tag.textContent = entry.id;
    img.onload = () => {
      const [l, t, right, bottom] = entry.boxes[0],
        unit = 100 / ((bottom - t) * 0.23);
      img.style.width = unit * img.naturalWidth + '%';
      img.style.left = 50 - (l + right) * 0.5 * unit + '%';
      img.style.top = '0';
    };
    img.src = entry.photo;
    b.append(img, tag);
    b.onclick = () => choose(i);
    strip.append(b);
  }
  strip.scrollLeft = 0;
  choose(roster.findIndex((x) => x.gender === g));
}
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-view]'))
  b.onclick = () => face(Number(b.dataset.view));
for (const id of ['overlay', 'solo'])
  $('#' + id).onclick = () => {
    const on = stage.classList.contains(id);
    stage.className = on ? '' : id;
    for (const mode of ['overlay', 'solo'])
      $('#' + mode).classList.toggle('active', stage.classList.contains(mode));
    face(view);
    layout();
  };
$('#women').onclick = () => group(1);
$('#men').onclick = () => group(0);
$('#base').onclick = () => {
  edits[idx].values.fill(0);
  choose(idx);
};
$('#reset').onclick = () => {
  edits[idx] = structuredClone(roster[idx]);
  choose(idx);
};
let last = 0;
el.onpointerdown = (e) => {
  el.setPointerCapture(e.pointerId);
  last = e.clientX;
};
el.onpointermove = (e) => {
  if (!el.hasPointerCapture(e.pointerId)) return;
  yaw -= (e.clientX - last) * 0.012;
  last = e.clientX;
  draw();
};
$('#sheet').onclick = () => {
  const popup = window.open();
  if (!popup) return;
  const img = popup.document.createElement('img');
  img.src = edits[idx].photo;
  img.style.maxWidth = '100%';
  popup.document.body.append(img);
};
$('#save').onclick = () => {
  cancelAnimationFrame(job);
  refresh();
  const data = JSON.stringify({
    format: 'forma-1',
    title: edits[idx].name,
    state: { ...initial, mode: 'Body', edited: true, pose: built.pose, shape: built.shape },
    camera: { position: [0, mid, 3.6], target: [0, mid, 0], aspect: 1, fov: 36 },
  });
  readStudy(data);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  link.download = edits[idx].name + '.forma.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
};
group(1);
layout();
$('#loading').remove();
