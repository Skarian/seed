import type { Rig, Shape, State, View } from './types.ts';
import {
  BODY_JOINTS,
  CHAINS,
  JOINTS,
  jointLimits,
  FINGERS,
  jointLabel,
} from './character/posing.ts';
import { people, parts } from './lineup.ts';
import { buildOptions, measureLabel, tapeFields } from './measure.ts';
import { config } from './character/kernel.ts';
import { colors, sets, formats } from './scene.ts';
import { icon, button } from './icons.ts';
import type { Tune } from './sim/director.ts';
import { library } from './library.ts';
import { dials, kneaded, quick } from './build.ts';

export function $<T extends HTMLElement = HTMLElement>(selector: string, kind?: new () => T) {
  const node = document.querySelector<T>(selector);
  if (!node || (kind && !(node instanceof kind))) throw Error('Missing element ' + selector);
  return node;
}
export const defaults: Shape = {
  ...config.defaults,
  gender: 0,
  muscle: 0.82,
  weight: 0.34,
  shoulders: 0.18,
  chest: 0.21,
  abdomen: 0.42,
  relief: 0.54,
  arms: 0.13,
  height: 180,
  headSize: 1,
  bustSoft: 0.55,
  bellySoft: 0.45,
  gluteSoft: 0.6,
  shoulderMuscle: 0.32,
  armMuscle: 0.26,
  forearmMuscle: 0.24,
  thighMuscle: 0.25,
  calfMuscle: 0.2,
  back: 0.22,
  vShape: 0.2,
};

// How hard a live figure works to stay up and hold its pose.
export const tune: Tune = { assist: 3, tone: 1, speed: 1, repeat: true };

export function setup() {
  $('#tools').innerHTML = ['Pose', 'Body', 'Stage']
    .map((name) => button(name, name.toLowerCase(), name, true))
    .join('');
  $('#actions').innerHTML =
    button('undo', 'undo', 'Undo') +
    button('redo', 'redo', 'Redo') +
    '<i></i>' +
    button('open', 'folder', 'Open study') +
    button('export', 'download', 'Export', true);
  $('#document').insertAdjacentHTML('beforeend', icon('edit'));
  $('#filters').innerHTML = ['All', 'Standing', 'Motion', 'Low']
    .map((value) => '<button type="button" data-filter="' + value + '">' + value + '</button>')
    .join('');
  $('#cards').innerHTML = library
    .map(
      (entry, index) =>
        `<button type="button" data-pose="${index}"><img alt=""><span>${entry.name}</span></button>`,
    )
    .join('');
  $('#viewportTools').innerHTML =
    button('handles', 'joints', 'Joint handles') +
    button('grid', 'grid', 'Floor grid') +
    button('fit', 'expand', 'Fit figure');
  $('#cameraTools').innerHTML =
    button('zoomIn', 'plus', 'Zoom in') + button('zoomOut', 'minus', 'Zoom out');
  $('#viewbar').innerHTML =
    icon('camera') +
    ['Front', '¾', 'Side', 'Back']
      .map((name, i) => '<button type="button" data-view="' + i + '">' + name + '</button>')
      .join('');
  $('footer').innerHTML =
    button('library', 'pose', 'Poses', true) +
    button('inspect', 'controls', 'Adjust', true) +
    button('mirror', 'mirror', 'Mirror', true) +
    button('fit', 'expand', 'Fit', true);
}

function range(
  name: string,
  field: string,
  value: number,
  min: number,
  max: number,
  step = 1,
  unit = '',
) {
  return `<label class="range"><span>${name}</span><output>${Number(value.toFixed(2))}${unit}</output><input type="range" aria-label="${name}" data-field="${field}" data-unit="${unit}" value="${value}" min="${min}" max="${max}" step="${step}" style="--pct:${(100 * (value - min)) / (max - min)}%"></label>`;
}

function toggle(field: string, name: string, active: boolean) {
  return `<button type="button" class="toggle" data-action="${field}" aria-pressed="${active}">${name}<i></i></button>`;
}

function tabs(values: string[], field: string, selected: string) {
  return (
    '<div class="segments">' +
    values
      .map(
        (value) =>
          `<button type="button" data-${field}="${value}" aria-pressed="${value === selected}">${value}</button>`,
      )
      .join('') +
    '</div>'
  );
}

function swatches(state: State) {
  return (
    '<div class="swatches">' +
    Object.entries(colors)
      .map(
        ([name, value]) =>
          `<button type="button" data-color="${name}" style="--tone:${value}" title="${name}" aria-label="${name}" aria-pressed="${state.color === name}"></button>`,
      )
      .join('') +
    '</div>'
  );
}

function group(title: string, contents: string, expanded = false) {
  return `<details ${expanded ? 'open' : ''}><summary>${title}${icon('dropdown')}</summary>${contents}</details>`;
}

export function regionValues(profile: (typeof config.profiles)[number]) {
  const result: Shape = {};
  for (const { key, group: region } of config.regions)
    if (region === profile.group) result[key] = defaults[key];
  if (profile.group === 'Bust') {
    result.cupsize = defaults.cupsize;
    result.bustSoft = defaults.bustSoft;
  }
  if (profile.group === 'Midsection') result.bellySoft = defaults.bellySoft;
  if (profile.group === 'Hips & glutes') result.gluteSoft = defaults.gluteSoft;
  for (const [key, value] of Object.entries(profile.values))
    if (typeof value === 'number') result[key] = value;
  return result;
}
function bodyPanel(state: State, rig: Rig) {
  const { shape: s } = state;
  const [lo, hi] = config.heightRange;
  const base =
    range('Build blend', 'shape:gender', s.gender, 0, 1, 0.01) +
    '<div class="ends">Masculine<span>Feminine</span></div>';
  const areas: Record<string, string> = {
    Bust: 'spine01',
    Midsection: 'spine03',
    'Hips & glutes': 'root',
    'Muscle volume': 'spine01',
    Face: 'head',
  };
  const names = new Set([...Object.keys(areas), 'Asymmetry']);
  for (const r of config.regions) if (!('learned' in r)) names.add(r.group);
  const groups = [...names]
    .map((name) => {
      const options = config.profiles
        .map((p, i) => {
          if (p.group !== name) return '';
          const match =
            Object.keys(p.values).length &&
            Object.entries(regionValues(p)).every(([key, value]) => s[key] === value);
          return `<option value="region${i}" ${match ? 'selected' : ''}>${p.label}</option>`;
        })
        .join('');
      const fields = config.regions
        .filter((r) => r.group === name && !('learned' in r))
        .map((r) => range(r.label, 'shape:' + r.key, s[r.key], r.min, r.max, 0.01))
        .join('');
      return group(
        name,
        (options
          ? `<div class="profile"><select aria-label="${name} profile"><option value="">Choose a profile</option>${options}</select><button type="button" data-detail="${areas[name]}" title="Inspect ${name}" aria-label="Inspect ${name}">${icon('expand')}</button></div>`
          : '') +
          (name === 'Bust' ? range('Bust volume', 'shape:cupsize', s.cupsize, 0, 1, 0.01) : '') +
          (name === 'Asymmetry' ? '<div class="ends">Right side<span>Left side</span></div>' : '') +
          fields,
        name === 'Bust',
      );
    })
    .join('');
  return (
    '<section>' +
    base +
    '<label>Physique<select id="build"><option value="">Custom</option>' +
    buildOptions(s) +
    '</select></label>' +
    `<div class="ends" title="Standing height divided by crown-to-chin length">Standing proportion<span><b id="head-count">${rig.prepared.standingHeads.toFixed(1)}</b> heads tall</span></div>` +
    `<div class="ends" id="tape" title="Approximate standing circumferences">${measureLabel(rig.prepared)}</div>` +
    group('Fit by measurement', tapeFields(rig.prepared)) +
    range('Height', 'shape:height', s.height, lo, hi, 0.1, ' cm') +
    range('Muscle', 'shape:muscle', s.muscle, 0, 1, 0.01) +
    range('Body fat', 'shape:weight', s.weight, 0, 1, 0.01) +
    range('Head scale', 'shape:headSize', s.headSize, 0.78, 1.65, 0.01, '×') +
    '</section>' +
    group(
      'Quick shape',
      quick.map((i) => range(dials[i], 'dial:' + i, kneaded(s)[i], -1, 1, 0.01)).join(''),
      true,
    ) +
    group(
      'Mix bodies',
      Object.keys(parts)
        .map(
          (part) =>
            `<label>${part}<select class="mix"><option value="">Take from</option>${people.map((p, i) => `<option value="${part}${i}">${p.label}</option>`).join('')}</select></label>`,
        )
        .join(''),
    ) +
    group(
      'Soft tissue',
      range('Belly softness', 'shape:bellySoft', s.bellySoft, 0, 1, 0.01) +
        range('Glute softness', 'shape:gluteSoft', s.gluteSoft, 0, 1, 0.01) +
        range('Bust softness', 'shape:bustSoft', s.bustSoft, 0, 1, 0.01),
      true,
    ) +
    '<div class="subhead">Detailed regions</div>' +
    groups
  );
}

function posePanel(state: State, rig: Rig) {
  const { joint: key, pose, pins } = state;
  const angles = rig.angles(pose, key);
  const jointOptions = JOINTS.map(
    ([id, label]) =>
      '<option value="' + id + '" ' + (id === key ? 'selected' : '') + '>' + label + '</option>',
  ).join('');
  const limits = jointLimits(key);
  const anglesUI = ['Bend', 'Twist', 'Tilt']
    .map((name, i) => {
      const value = Math.round(angles[i]);
      const [min, max] = state.limits ? limits[i] : [-180, 180];
      return range(name, 'angle:' + i, value, Math.min(value, min), Math.max(value, max), 1, '°');
    })
    .join('');
  const hand = key.startsWith('wrist') || key.startsWith('finger');
  const handUI = hand
    ? group(
        'Hand pose',
        tabs(['Open', 'Relaxed', 'Fist', 'Point'], 'hand', '') +
          FINGERS.map((name, i) =>
            range(
              name,
              'finger:' + (i + 1),
              Math.round(
                (rig.angles(pose, 'finger' + (i + 1) + '-1.' + key.slice(-1))[0] / (i ? 63 : 35)) *
                  100,
              ),
              0,
              100,
              1,
              '%',
            ),
          ).join(''),
        true,
      )
    : '';
  const move =
    key === 'root' || (CHAINS[key] && !pins[key])
      ? group(
          'Position',
          ['Across', 'Height', 'Depth']
            .map((name, i) =>
              range(
                name,
                'move:' + i,
                Math.round(
                  (key === 'root' ? pose.position[i] : rig.position(key).getComponent(i)) * 100,
                ),
                -250,
                300,
                1,
                ' cm',
              ),
            )
            .join(''),
        )
      : '';
  return (
    '<section><div class="joint"><select aria-label="Selected joint" id="joint">' +
    jointOptions +
    '</select>' +
    button('focus', 'focus', 'Focus on joint') +
    '</div>' +
    (CHAINS[key] ? toggle('pin', 'Pin ' + jointLabel(key).toLowerCase(), Boolean(pins[key])) : '') +
    '<div class="subhead">Rotation' +
    button('resetJoint', 'reset', 'Reset rotation') +
    '</div>' +
    anglesUI +
    '</section>' +
    move +
    handUI +
    '<section><h3>Movement</h3>' +
    toggle('assist', 'Follow reach', state.assist) +
    toggle('limits', 'Joint limits', state.limits) +
    toggle('contact', 'Partner contact', state.contact) +
    toggle('feet', 'Pin both feet', Boolean(pins['foot.L'] && pins['foot.R'])) +
    '</section>' +
    '<section><h3>Live body</h3>' +
    range('Balance', 'live:assist', tune.assist, 0, 3, 0.05) +
    range('Muscle tone', 'live:tone', tune.tone, 0.1, 1, 0.01) +
    '</section>' +
    '<section class="buttons">' +
    button('mirror', 'mirror', 'Mirror pose', true) +
    button('ground', 'grid', 'Place on floor', true) +
    button('freeArms', 'pose', 'Move free arms clear of thighs', true) +
    '</section>'
  );
}

function stagePanel(state: State, stage: View) {
  return (
    (state.partner
      ? '<section><h3>Two figures</h3>' +
        button('pair', 'pose', 'Palm to palm', true) +
        '</section>'
      : '') +
    '<section><h3>Environment</h3>' +
    tabs(sets, 'set', state.set) +
    range('Set rotation', 'stage:bearing', state.bearing, -180, 180, 1, '\u00b0') +
    '</section><section><h3>Material</h3>' +
    swatches(state) +
    '<div class="ends">' +
    state.color +
    '</div></section><section><h3>Camera</h3>' +
    '<label>Frame<select id="format" ' +
    (state.lock ? 'disabled' : '') +
    '>' +
    Object.keys(formats)
      .map(
        (name) => '<option ' + (state.format === name ? 'selected' : '') + '>' + name + '</option>',
      )
      .join('') +
    '</select></label>' +
    range('Field of view', 'camera:fov', stage.camera.fov, 15, 80, 1, '°') +
    toggle('lock', 'Lock camera', state.lock) +
    toggle('grid', 'Floor grid', state.grid) +
    '</section><section><h3>Lighting</h3>' +
    range('Exposure', 'stage:exposure', state.exposure, 0.5, 1.8, 0.01) +
    range('Light angle', 'stage:angle', state.angle, -180, 180, 1, '°') +
    '</section><section>' +
    toggle('wear', 'Training wear', state.wear) +
    toggle('seated', 'Seat block', state.seated) +
    '</section>'
  );
}

export function panel(state: State, rig: Rig, stage: View) {
  const cast = $('#cast');
  const partner = state.partner;
  cast.innerHTML = partner
    ? ['A', 'B']
        .map((name, index) => {
          const active = Boolean(index) === state.second;
          return (
            '<button type="button" data-action="switch" ' +
            (active ? 'disabled' : '') +
            ' aria-pressed="' +
            active +
            '"><i style="background:' +
            colors[active ? state.color : partner.color] +
            '"></i>' +
            name +
            '</button>'
          );
        })
        .join('') +
      '<button type="button" data-action="remove" title="Remove selected figure" aria-label="Remove selected figure">&times;</button>'
    : button('add', 'plus', 'Figure', true);
  const area = $('#inspector');
  const focus =
    document.activeElement instanceof HTMLElement && area.contains(document.activeElement)
      ? document.activeElement.dataset.field
      : null;
  const same = area.dataset.mode === state.mode;
  const expanded = [...area.querySelectorAll<HTMLDetailsElement>('details[open] summary')].map(
    (el) => el.textContent,
  );
  const scroll = same ? area.scrollTop : 0;
  const content =
    state.mode === 'Body'
      ? bodyPanel(state, rig)
      : state.mode === 'Pose'
        ? posePanel(state, rig)
        : stagePanel(state, stage);
  area.innerHTML =
    '<div class="heading"><h2>' +
    { Pose: 'Joint controls', Body: 'Body shape', Stage: 'Stage' }[state.mode] +
    '</h2>' +
    button('reset', 'reset', 'Reset ' + state.mode.toLowerCase()) +
    '</div>' +
    content;
  if (same && state.mode === 'Body')
    for (const row of area.querySelectorAll<HTMLDetailsElement>('details'))
      row.open = expanded.includes(row.querySelector('summary')?.textContent ?? '');
  if (state.mode === 'Stage')
    $('[data-field="camera:fov"]', HTMLInputElement).disabled = state.lock;
  area.scrollTop = scroll;
  area.dataset.mode = state.mode;
  if (same && focus)
    area.querySelector<HTMLElement>('[data-field="' + focus + '"]')?.focus({ preventScroll: true });
  for (const b of document.querySelectorAll<HTMLElement>('nav button'))
    b.setAttribute('aria-pressed', String(b.dataset.action === state.mode));
  for (const b of document.querySelectorAll<HTMLElement>('[data-pose]'))
    b.setAttribute(
      'aria-pressed',
      String(!state.edited && Number(b.dataset.pose) === state.preset),
    );
  for (const field of ['handles', 'grid'] as const)
    $('[data-action="' + field + '"]').setAttribute('aria-pressed', String(state[field]));
}

export const handles = BODY_JOINTS.filter(([key]) =>
  /^(root|head|spine01|upperarm01|lowerarm01|wrist|lowerleg01|foot)/.test(key),
);

export function filter(category: string) {
  let count = 0;
  for (const el of document.querySelectorAll<HTMLElement>('[data-pose]')) {
    el.hidden = category !== 'All' && library[Number(el.dataset.pose)].group !== category;
    if (!el.hidden) count++;
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-filter]'))
    el.setAttribute('aria-pressed', String(el.dataset.filter === category));
  $('#count').textContent = String(count);
}
