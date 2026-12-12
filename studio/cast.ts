import type { Asset, Shape, State, App, View } from './types.ts';
import { AnnyRig, prepareCharacter, groundPose, mirrorPose } from './character/posing.ts';
import { compose, library } from './poses.ts';
import { weights, surface } from './surface.ts';
import { meetPalm } from './support.ts';
import { $, defaults } from './panel.ts';
import { fitPins } from './contacts.ts';

export function actor(state: State) {
  const { shape, pose, joint, pins, seated, edited, color } = state;
  return { shape, pose, preset: state.preset, joint, pins, seated, edited, color };
}
export function prepare(asset: Asset, state: { shape: Shape }) {
  const prepared = prepareCharacter(asset, state.shape);
  const mask = weights(prepared);
  return { prepared, mask, rig: new AnnyRig(prepared) };
}

export function preset(app: App, index: number) {
  const { prepared, mask, state: s } = app;
  const entry = library[index];
  const pose = compose(prepared, entry, s.shape, mask);
  if (s.partner) {
    pose.position[0] = s.pose.position[0];
    pose.position[2] = s.pose.position[2];
  }
  Object.assign(s, { preset: index, pose, pins: {}, seated: Boolean(entry.seat), edited: false });
}
export function reshape(app: App, asset: Asset, shape: Shape) {
  const s = app.state;
  s.shape = shape;
  Object.assign(app, prepare(asset, s));
  const pinned = Object.keys(s.pins).length;
  if (!s.edited && !pinned) preset(app, s.preset);
  else s.pose = pinned ? fitPins(app.rig, s.pose, s.pins) : groundPose(app.prepared, s.pose);
}
export function castAction(app: App, asset: Asset, id: string) {
  const s = app.state;
  if (id === 'add') {
    const partner = structuredClone(actor(s));
    const shift = s.pose.position[0];
    partner.pose.position[0] = shift - 0.51;
    for (const point of Object.values(partner.pins)) point[0] -= 0.51;
    s.partner = partner;
    s.second = true;
    s.pose.position[0] = shift + 0.51;
    s.color = partner.color === 'Cobalt' ? 'Rose' : 'Cobalt';
    preset(app, s.preset === 1 ? 0 : 1);
    s.joint = 'root';
  } else if (!s.partner) return;
  else if (id === 'pair') {
    const height = Math.min(s.shape.height, s.partner.shape.height) * 0.0091;
    const partner = structuredClone(s.partner);
    s.partner = partner;
    for (const [index, figure] of (s.second ? [partner, s] : [s, partner]).entries()) {
      const { prepared, mask, rig } = prepare(asset, figure);
      const pose = compose(
        prepared,
        {
          name: 'Meeting',
          group: 'Standing',
          joints: {
            root: [0, index ? 48 : 39, -3],
            spine03: [4, 9, -3],
            head: [-4, index ? 17 : 27, 4],
            'upperleg01.L': [-12, 9, 1],
            'lowerleg01.L': [19],
            'foot.L': [-8],
            'upperleg01.R': [10, -15, -8],
            'lowerleg01.R': [9],
            'foot.R': [3],
            'upperarm01.L': [-51, 0, 34],
            'lowerarm01.L': [-30, 0, 17],
            'clavicle.L': [0, -8, 11],
            'upperarm01.R': [index ? 37 : 19, 0, index ? -15 : -5],
            'lowerarm01.R': [index ? -18 : -5],
          },
        },
        figure.shape,
        mask,
      );
      Object.assign(figure, {
        pose: meetPalm(rig, index ? mirrorPose(pose) : pose, index ? -1 : 1, height),
        joint: index ? 'wrist.R' : 'wrist.L',
        pins: {},
        edited: true,
        seated: false,
      });
    }
  } else if (id === 'remove') {
    Object.assign(s, s.partner, { partner: null, second: false });
  } else {
    const old = actor(s);
    Object.assign(s, s.partner, { partner: old, second: !s.second });
  }
  Object.assign(app, prepare(asset, s));
}
export function drawCast(app: App, asset: Asset, stage: View, quality: boolean) {
  const { state: s, rig, mask, prepared } = app;
  if (stage.cached !== s.partner) {
    stage.cached = s.partner;
    stage.other.visible = Boolean(s.partner);
    if (s.partner) {
      const other = prepare(asset, s.partner);
      const { shape, pose, seated, color } = s.partner;
      const result = surface(other.prepared, other.rig, pose, other.mask, shape, seated);
      stage.update(result, other.rig.position('root'), shape.height / 170, true, stage.other);
      stage.other.figure.material.color.set(stage.palette[color]);
    }
  }
  const result = surface(prepared, rig, s.pose, mask, s.shape, s.seated);
  stage.update(result, rig.position('root'), s.shape.height / 170, quality);
  stage.figure.material.color.set(stage.palette[s.color]);
}

export function thumbnails(app: App, stage: View) {
  const { prepared, mask } = app;
  stage.grid.visible = false;
  stage.renderer.shadowMap.enabled = false;
  for (const [index, entry] of library.entries()) {
    const pose = compose(prepared, entry, defaults, mask);
    const result = surface(prepared, app.rig, pose, mask, defaults, entry.seat);
    stage.update(result, app.rig.position('root'), defaults.height / 170, false);
    $('[data-pose="' + index + '"] img', HTMLImageElement).src = stage.thumbnail();
  }
  stage.resize();
  stage.renderer.shadowMap.enabled = true;
}
