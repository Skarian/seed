import { lineup, parts, people } from './lineup.ts';
import type { App, Asset, Shape, State, View, Study } from './types.ts';
import { retained, fitMeasures, buildOptions } from './measure.ts';
import { actor, reshape, preset, castAction } from './cast.ts';
import { config, sanitize, unpack } from './character/kernel.ts';
import { CHAINS, JOINTS, sanitizePose } from './character/posing.ts';
import { defaults, regionValues, $ } from './panel.ts';
import { library } from './library.ts';

import { colors, sets, formats } from './scene.ts';
import { Box3, ShaderMaterial, MeshBasicMaterial, Color } from 'three';

import { Type as T } from 'typebox';
import { Check } from 'typebox/value';
import meta from './character/anny.json' with { type: 'json' };
const xyz = T.Array(T.Number({ minimum: -20, maximum: 20 }), { minItems: 3, maxItems: 3 });
const fields = {
  pose: T.Object({
    version: T.Number(),
    position: xyz,
    rotations: T.Record(
      T.String(),
      T.Array(T.Number({ minimum: -1.01, maximum: 1.01 }), { minItems: 4, maxItems: 4 }),
    ),
  }),
  shape: T.Record(T.String(), T.Number()),
  pins: T.Record(T.String(), xyz),
  color: T.String(),
  preset: T.Integer(),
  joint: T.String(),
  seated: T.Boolean(),
  edited: T.Boolean(),
};
const schema = T.Object({
  format: T.Literal('forma-1'),
  title: T.String(),
  camera: T.Object({
    closeup: T.Optional(T.Boolean()),
    aspect: T.Number({ exclusiveMinimum: 0 }),
    position: xyz,
    target: xyz,
    fov: T.Number({ minimum: 15, maximum: 80 }),
  }),
  state: T.Object({
    ...fields,
    mode: T.String(),
    set: T.String(),
    bearing: T.Number(),
    format: T.String(),
    angle: T.Number(),
    exposure: T.Number(),
    second: T.Boolean(),
    partner: T.Union([T.Null(), T.Object(fields)]),
    limits: T.Boolean(),
    assist: T.Boolean(),
    contact: T.Boolean(),
    grid: T.Boolean(),
    wear: T.Optional(T.Boolean()),
    handles: T.Boolean(),
    lock: T.Boolean(),
  }),
});
type Input = T.Static<typeof schema>['state'];
export const initial: State = {
  set: sets[0],
  bearing: 0,
  format: 'Free',
  partner: null,
  second: false,
  shape: defaults,
  preset: 0,
  pose: { version: 1, rotations: {}, position: [0, 0, 0] },
  joint: 'spine01',
  pins: {},
  seated: false,
  edited: false,
  mode: 'Pose',
  limits: true,
  assist: true,
  contact: true,
  grid: true,
  wear: true,
  handles: true,
  lock: false,
  exposure: 0.88,
  angle: -58,
  color: 'Porcelain',
};

function readShape(shape: Shape) {
  const result = sanitize(shape);
  for (const key of ['bellySoft', 'gluteSoft', 'bustSoft', 'headSize']) {
    const value = shape[key];
    if (!Number.isFinite(value)) throw Error('Incomplete shape settings.');
    result[key] =
      key === 'headSize' ? Math.max(0.78, Math.min(1.65, value)) : Math.max(0, Math.min(1, value));
  }
  return result;
}
function readSettings(state: Input) {
  const safe = structuredClone(initial);
  safe.pose = sanitizePose(state.pose);
  safe.shape = readShape(state.shape);
  for (const key of [
    'second',
    'limits',
    'assist',
    'contact',
    'grid',
    'handles',
    'lock',
    'seated',
    'edited',
  ] as const)
    safe[key] = state[key];
  for (const [key, value] of Object.entries(state.pins))
    if (Object.hasOwn(CHAINS, key)) safe.pins[key] = value;
  safe.wear = state.wear ?? true;
  if (Object.hasOwn(formats, state.format)) safe.format = state.format;
  if (sets.includes(state.set)) safe.set = state.set;
  if (Number.isFinite(state.bearing)) safe.bearing = Math.max(-180, Math.min(180, state.bearing));
  if (Object.hasOwn(colors, state.color)) safe.color = state.color;
  if (JOINTS.some(([id]) => id === state.joint)) safe.joint = state.joint;
  if (Number.isInteger(state.preset) && library[state.preset]) safe.preset = state.preset;
  if (state.mode === 'Pose' || state.mode === 'Stage' || state.mode === 'Body')
    safe.mode = state.mode;
  if (Number.isFinite(state.angle)) safe.angle = Math.min(180, Math.max(-180, state.angle));
  if (Number.isFinite(state.exposure)) safe.exposure = Math.max(0.5, Math.min(1.8, state.exposure));
  return safe;
}
export function readStudy(json: string) {
  const data: unknown = JSON.parse(json);
  if (!Check(schema, data)) throw Error('Choose a Forma study file.');
  const { state, camera } = data;
  const parsed = readSettings(state);
  if (state.partner) parsed.partner = actor(readSettings({ ...state, ...state.partner }));
  else parsed.second = false;
  return {
    state: parsed,
    camera,
    title: typeof data.title === 'string' ? data.title.slice(0, 64) : 'Untitled study',
  };
}

export function snapshot(state: State, stage: View, title: string) {
  const camera = {
    position: stage.camera.position.clone().sub(stage.origin).toArray(),
    target: stage.controls.target.clone().sub(stage.origin).toArray(),
    aspect: stage.camera.aspect,
    closeup: stage.closeup,
    fov: stage.camera.fov,
  };
  return JSON.stringify({ format: 'forma-1', state, camera, title });
}

export function setCamera(stage: View, camera: Study['camera']) {
  stage.closeup = camera.closeup ?? false;
  stage.camera.position.fromArray(camera.position);
  stage.camera.fov = camera.fov;
  stage.camera.updateProjectionMatrix();
  stage.controls.target.fromArray(camera.target);
  stage.controls.update();
}

export function download(blob: Blob, name: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 15000);
}

export function renderFile(stage: View, pass: string, size: number, color: string) {
  const { renderer, scene, figure, grid, bench, shadow } = stage;
  const { material } = figure;
  const other = stage.other;
  const setVisible = stage.set.visible;
  const otherMaterial = other.figure.material;
  const otherSeat = other.bench.visible;
  const aspect = stage.camera.aspect;
  const gridVisible = grid.visible,
    benchVisible = bench.visible;
  const flat = new MeshBasicMaterial({ toneMapped: false, color: colors[color] });
  const secondary = new MeshBasicMaterial({ toneMapped: false, color: otherMaterial.color });
  const depth = new ShaderMaterial({
    vertexShader:
      'varying float depth; void main(){vec4 p=modelViewMatrix*vec4(position,1.);depth=-p.z;gl_Position=projectionMatrix*p;}',
    fragmentShader:
      'varying float depth;uniform float nearLimit,farLimit;void main(){float d=clamp((farLimit-depth)/(farLimit-nearLimit),0.,1.);gl_FragColor=vec4(vec3(d),1.);}',
  });
  try {
    stage.set.visible = setVisible && ['studio', 'depth'].includes(pass);
    other.shadow.plane.visible = pass === 'studio';
    other.bench.visible = otherSeat && pass === 'studio';
    if (pass === 'flat') other.figure.material = secondary;
    renderer.setPixelRatio(1);
    renderer.setSize(
      Math.round(size * Math.min(1, aspect)),
      Math.round(size / Math.max(1, aspect)),
      false,
    );
    grid.visible = false;
    shadow.plane.visible = pass === 'studio';
    bench.visible = benchVisible && pass === 'studio';
    if (pass === 'flat') figure.material = flat;
    if (pass === 'studio') scene.background = new Color('#dbd9d5');
    if (pass === 'depth') {
      const box = new Box3().setFromObject(figure);
      if (other.visible) box.expandByObject(other.figure);
      box.applyMatrix4(stage.camera.matrixWorldInverse);
      depth.uniforms = {
        nearLimit: { value: -box.max.z - 0.04 },
        farLimit: { value: -box.min.z + (setVisible ? 4 : 0.12) },
      };
      scene.overrideMaterial = depth;
      bench.visible = benchVisible;
      other.bench.visible = otherSeat;
    }
    if (pass === 'flat' || pass === 'depth') scene.background = new Color('#000000');
    stage.render(false);
    return new Promise<Blob>((resolve, reject) =>
      renderer.domElement.toBlob((blob) =>
        blob ? resolve(blob) : reject(Error('Reduce the export size and try again.')),
      ),
    );
  } finally {
    scene.overrideMaterial = null;
    depth.dispose();
    secondary.dispose();
    stage.set.visible = setVisible;
    other.figure.material = otherMaterial;
    other.bench.visible = otherSeat;
    other.shadow.plane.visible = true;
    flat.dispose();
    figure.material = material;
    grid.visible = gridVisible;
    shadow.plane.visible = true;
    bench.visible = benchVisible;
    scene.background = null;
    stage.resize();
    stage.render();
  }
}

export function applyBuild(shape: Shape, index: string | number): Shape {
  if (index === '') return shape;
  const study = /^(lineup|person)([0-9]+)$/.exec(String(index));
  if (study) {
    const row = (study[1] === 'person' ? people : lineup)[Number(study[2])];
    return row ? { ...defaults, ...config.defaults, ...row.values } : shape;
  }
  const mix = /^([A-Z][a-z]+)([0-9]+)$/.exec(String(index));
  if (mix) {
    const from: Shape = { ...config.defaults, ...people[Number(mix[2])]?.values };
    const taken = (parts[mix[1]] ?? []).map((key) => [key, from[key]]);
    return { ...shape, ...Object.fromEntries(taken) };
  }
  if (typeof index === 'string' && index.startsWith('region')) {
    const profile = config.profiles[Number(index.slice(6))];
    if (!profile) return shape;
    return { ...shape, ...regionValues(profile) };
  }
  const build = config.builds[Number(index)] ?? config.survey[Number(index) - config.builds.length];
  if (!build) return shape;
  const result: Shape = { ...defaults, ...config.defaults };
  for (const key of retained) result[key] = shape[key];
  for (const [key, value] of Object.entries(build.values))
    if (typeof value === 'number') result[key] = value;
  return result;
}

export async function exportFile(
  stage: View,
  state: State,
  title: string,
  message: (text: string) => void,
) {
  const pass = $('#pass', HTMLSelectElement).value;
  const name = title.trim().replace(/[^a-z0-9 _-]/gi, '') || 'Forma';
  try {
    const json = pass === 'scene';
    const result = json
      ? new Blob([snapshot(state, stage, title)], { type: 'application/json' })
      : await renderFile(stage, pass, Number($('#size', HTMLSelectElement).value), state.color);
    download(result, name + (json ? '.json' : '.png'));
    $('#export', HTMLDialogElement).close();
  } catch (error) {
    $('#export', HTMLDialogElement).close();
    message(error instanceof Error ? error.message : 'Export failed');
  }
}

export function bindFiles(
  remember: () => void,
  applyStudy: (study: Study) => void,
  message: (text: string) => void,
) {
  $('#open').addEventListener('change', (event) => {
    if (!(event.target instanceof HTMLInputElement)) return;
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 1000000) return message('Choose a smaller Forma study file.');
    void file
      .text()
      .then((text) => {
        const study = readStudy(text);
        remember();
        applyStudy(study);
      })
      .catch(() => message('Unable to open this study.'));
  });
  $('#pass').addEventListener('change', (e) => {
    const json = e.target instanceof HTMLSelectElement && e.target.value === 'scene';
    $('#sizeLabel').hidden = json;
    $('#download').textContent = json ? 'Download study' : 'Download PNG';
  });
}

export async function loadAsset(base = document.baseURI) {
  const response = await fetch(new URL('./character/anny.bin.gz', base));
  if (!response.ok || !response.body) throw Error('Unable to load figure data.');
  const raw = await response.arrayBuffer();
  const buffer =
    raw.byteLength === meta.byteLength
      ? raw
      : await new Response(
          new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip')),
        ).arrayBuffer();
  return unpack(meta, buffer);
}

export async function startExample(name: string, app: App, asset: Asset) {
  const { state } = app;
  if (name === 'duet') {
    castAction(app, asset, 'add');
    castAction(app, asset, 'pair');
    Object.assign(state, { set: 'Arcade', grid: false, mode: 'Stage', format: '4:5' });
    return 'Palm to palm';
  }
  if (!['anatomy', 'anime', 'composition', 'pilot', 'lineup'].includes(name)) return null;
  Object.assign(state, { mode: 'Body', grid: false, handles: false });
  if (name === 'lineup') {
    reshape(app, asset, applyBuild(defaults, 'lineup3'));
    preset(app, 1);
    return 'Figure studies';
  }
  if (name === 'pilot') {
    reshape(app, asset, applyBuild({ ...defaults, gender: 1, height: 169 }, 15));
    preset(app, 3);
    return 'Support study';
  }
  if (name === 'composition') {
    const i = config.survey.findIndex((b) => b.label === 'Male - Middle');
    const base = applyBuild(defaults, config.builds.length + i);
    for (const distribution of ['soft', 'strong']) {
      const result = await fitMeasures(
        asset,
        base,
        config.survey[i].target,
        () => true,
        distribution,
      );
      if (distribution === 'strong') castAction(app, asset, 'add');
      reshape(app, asset, result?.shape ?? base);
      preset(app, 1);
      state.color = 'Porcelain';
    }
    return 'Same measurements';
  }
  const anime = name === 'anime';
  const shape = { ...defaults, gender: 1, cupsize: anime ? 0.38 : 0.64 };
  reshape(app, asset, applyBuild(shape, anime ? 21 : 17));
  preset(app, anime ? 1 : 8);
  return anime ? 'Anime proportions' : 'Anatomy study';
}

export function studyPicker(app: App, asset: Asset, stage: View) {
  let picker = document.querySelector<HTMLSelectElement>('#lineup');
  if (!picker) {
    const select = document.createElement('select');
    select.id = 'lineup';
    select.setAttribute('aria-label', 'Figure study');
    select.onchange = () => {
      app.remember();
      reshape(app, asset, applyBuild(app.state.shape, select.value));
      app.refresh(!stage.closeup);
    };
    $('#view').append(select);
    picker = select;
  }
  picker.innerHTML =
    '<option selected disabled value="">Custom</option>' + buildOptions(app.state.shape, true);
}
