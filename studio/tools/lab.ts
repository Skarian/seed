import { gestures } from './gestures.ts';
import * as T from 'three';
import { Type as S } from 'typebox';
import { Check } from 'typebox/value';
import { ambient, applyAmbient } from '../light.ts';
import { sculpt, dials } from '../creator.ts';
import { unpack } from '../character/kernel.ts';
import meta from '../character/anny.json' with { type: 'json' };
import { initial, readStudy } from '../study.ts';
import { prepare } from '../cast.ts';
import { compose } from '../poses.ts';
import { library } from '../library.ts';
import { surface, subdivision } from '../surface.ts';
import { $ } from '../panel.ts';
const nums = S.Array(S.Number()),
  score = S.Array(S.Union([S.Number(), S.Null()]));
const schema = S.Array(
  S.Object({
    id: S.String(),
    name: S.String(),
    gender: S.Number(),
    evaluation: S.Optional(S.Boolean()),
    elbow: S.Optional(S.Number()),
    stance: S.Number(),
    reach: S.Number(),
    height: S.Number(),
    values: S.Array(S.Number(), { minItems: 13, maxItems: dials.length }),
    target: score,
    back: score,
    boxes: S.Array(nums),
    photo: S.String(),
  }),
);
const input: unknown = JSON.parse($('#data').textContent ?? '');
if (!Check(schema, input)) throw Error('Invalid lineup');
for (const row of input) {
  row.photo = $('#photo-' + row.photo).textContent ?? '';
  while (row.values.length < dials.length) row.values.push(0);
}
const roster = input,
  edits = structuredClone(input);
const mode = $('#pose', HTMLSelectElement);
for (const item of library)
  if (!item.seat && !item.floor) mode.add(new Option(item.name, item.name));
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
    color: 0xb6bfc5,
    vertexColors: true,
    roughness: 0.6,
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
  job = 0,
  focus = 0,
  pitch = 0,
  zone = 0,
  spin = 0;
const region = [
  [0, 1, 2, 13, 17],
  [3, 12, 4, 14, 15],
  [5, 6, 7, 8, 16],
  [9, 10, 11, 18, 22, 23, 20, 21],
  [4, 14, 15, 19, 25, 24, 26, 27, 28, 29, 30, 31],
];
const zoom = $('#zoom', HTMLInputElement);
let built: ReturnType<typeof sculpt>;
function draw() {
  const box = edits[idx].boxes[view],
    w = panel.clientWidth,
    h = panel.clientHeight;
  if (!w || !h) return;
  const height = Math.min(h * 0.91, w * 1.92) * zoom.valueAsNumber,
    scale = height / (box[3] - box[1]);
  const shift = focus * height;
  cut.style.top = h / 2 + shift + 'px';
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
  const y = mid + focus * span;
  cam.position.set(
    Math.sin(yaw) * 4 * Math.cos(pitch),
    y + 4 * Math.sin(pitch),
    depth + Math.cos(yaw) * 4 * Math.cos(pitch),
  );
  cam.lookAt(0, y, depth);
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
  const active = library.find((x) => x.name === mode.value);
  if (active) {
    const { prepared, rig, mask } = prepare(asset, built);
    built.pose = compose(prepared, active, built.shape, mask);
    built.result = surface(prepared, rig, built.pose, mask, built.shape, false);
  }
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
  labels[4] = entry.gender ? 'Bust' : 'Chest';
  labels[15] = entry.gender ? 'Lift' : 'Upper back';
  labels[19] = 'Upper fullness';
  labels[25] = 'Lower fullness';
  for (const i of entry.gender && zone === 1 ? [3, 12] : region[zone]) {
    if (mode.value && (i === 20 || i === 21)) continue;
    const label = labels[i];
    const row = document.createElement('label'),
      slider = document.createElement('input'),
      out = document.createElement('output');
    slider.type = 'range';
    slider.setAttribute('aria-label', label);
    slider.min = i ? '-100' : '145';
    slider.max = i ? '100' : '210';
    slider.valueAsNumber = i ? Math.round(entry.values[i - 1] * 100) : entry.height;
    const update = () => {
      slider.style.setProperty(
        '--fill',
        (100 * (slider.valueAsNumber - Number(slider.min))) /
          (Number(slider.max) - Number(slider.min)) +
          '%',
      );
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
const angle = $('#angle', HTMLSelectElement);
angle.onchange = () => face(Number(angle.value));
$('#men').hidden = !roster.some((x) => !x.gender);
function face(request: number) {
  angle.hidden = edits[idx].boxes.length !== 5;
  const n = angle.hidden && request > 2 ? 0 : request;
  angle.value = String(n);
  pitch = 0;
  view = n;
  yaw = [0, Math.PI / 2, Math.PI, Math.PI / 4, (3 * Math.PI) / 4][n];
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-view]')) {
    b.hidden = !angle.hidden;
    b.classList.toggle('active', Number(b.dataset.view) === n);
  }
  draw();
}
function choose(i: number) {
  idx = i;
  const entry = edits[i];
  $('#name').textContent = entry.name;
  $('#id').textContent = entry.id;
  $('#sample').textContent = entry.evaluation ? 'Evaluation' : 'Study';
  const clip = $('#motion', HTMLAnchorElement);
  clip.hidden = entry.evaluation === undefined;
  const series = entry.boxes.length === 5 ? 'A' : 'W';
  clip.href = `Forma-Orbit-${series}${1 + Math.floor(idx / 5)}.html#${idx % 5}`;
  $('[data-zone="4"]').hidden = !entry.gender;
  if (!entry.gender && zone === 4) selectZone(1, true);
  photo.src = entry.photo;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#strip button'))
    b.classList.toggle('active', b.title === entry.name);
  controls();
  refresh();
  face(view);
}
function group(g: number) {
  $('#women').classList.toggle('active', !!g);
  $('#men').classList.toggle('active', !g);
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
      img.style.top = (-t * unit * b.clientWidth) / 100 + 'px';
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
    if (mode.value) {
      mode.value = '';
      controls();
      refresh();
    }
    stage.className = on ? '' : id;
    for (const key of ['overlay', 'solo'])
      $('#' + key).classList.toggle('active', stage.classList.contains(key));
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
function selectZone(n: number, detail = false) {
  zone = n;
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-zone]'))
    b.classList.toggle('active', Number(b.dataset.zone) === zone);
  zoom.valueAsNumber = detail ? [1, 1.85, 2.1, 1.65, 2.65][n] : 1;
  focus = detail ? [0, 0.204, 0.045, -0.19, 0.227][n] : 0;
  controls();
  draw();
}
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-zone]'))
  b.onclick = () => selectZone(Number(b.dataset.zone), zone !== Number(b.dataset.zone));
mode.onchange = () => {
  controls();
  stage.className = mode.value ? 'solo' : '';
  $('#solo').classList.toggle('active', !!mode.value);
  $('#overlay').classList.remove('active');
  zoom.valueAsNumber = 1;
  focus = pitch = 0;
  refresh();
  layout();
};
zoom.oninput = () => {
  if (zoom.valueAsNumber === 1) focus = 0;
  draw();
};
$('#spin').onclick = () => {
  $('#spin').classList.toggle('active', !spin);
  if (spin) {
    cancelAnimationFrame(spin);
    spin = 0;

    return;
  }

  let last = performance.now();
  function turn(t: number) {
    yaw += Math.min(64, t - last) * 0.0006;
    last = t;
    draw();
    spin = requestAnimationFrame(turn);
  }
  spin = requestAnimationFrame(turn);
};
$('#finish', HTMLSelectElement).onchange = () => {
  mesh.material.color.set('#' + $('#finish', HTMLSelectElement).value);
  draw();
};
el.onpointerdown = () => spin && $('#spin').click();
gestures(
  el,
  zoom,
  (dx, dy) => {
    yaw -= dx * 0.012;
    const height = 0.91 * panel.clientHeight * zoom.valueAsNumber;
    if (zoom.valueAsNumber > 1) focus = T.MathUtils.clamp(focus + dy / height, -0.4, 0.4);
    else pitch = T.MathUtils.clamp(pitch + dy * 0.006, -1, 1);
  },
  (t) => {
    if (mode.value) return;
    if (zoom.valueAsNumber > 1) return selectZone(0, true);
    const upper = edits[idx].gender && t > 0.18 ? 4 : 1;
    selectZone(t < 0.36 ? upper : t < 0.56 ? 2 : 3, true);
  },
);
$('#sheet').onclick = () => {
  const img = Object.assign(new Image(), { src: photo.src, style: 'max-width:100%' });
  window.open()?.document.body.append(img);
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
const start = roster.findIndex((x) => x.id === location.hash.slice(1));
group(roster[start]?.gender ?? 1);
if (start >= 0) choose(start);
layout();
$('#loading').remove();
