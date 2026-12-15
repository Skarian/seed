import { lineup } from './lineup.ts';
import { body, dials } from '../creator.ts';
import { Type as S } from 'typebox';
import { Check } from 'typebox/value';
import { assertClear, asset, sub, enclosed } from '../tests/model.ts';
import { prepare } from '../cast.ts';
import { defaults } from '../panel.ts';

import fs from 'node:fs';
import { BVHLoader } from 'three/examples/jsm/loaders/BVHLoader.js';
import { Vector3 as V, Quaternion as Q, AnimationMixer, LoopOnce, Matrix4, MathUtils } from 'three';
import { handPose } from '../character/posing.ts';
import { surface, contactHistory } from '../surface.ts';
import { inertia, supportLevels, chestTravel } from '../dynamics.ts';
import { bundle } from './bundle.ts';
import { gzipSync } from 'node:zlib';
// Run from the repository root. Only the local HTML contains clip data.
const tracks: Record<string, unknown> = {};
const builds: Record<string, number>[] = [
  {
    height: 163,
    weight: 0.44,
    muscle: 0.52,
    cupsize: 0.93,
    projection: 0.38,
    bustWidth: 0.18,
    firmness: 0.56,
    bustSoft: 0.6,
    hips: 0.25,
    thighs: 0.25,
    shoulders: -0.06,
  },
  {
    height: 178,
    weight: 0.53,
    muscle: 0.78,
    cupsize: 1,
    projection: 0.41,
    bustWidth: 0.31,
    firmness: 0.75,
    bustSoft: 0.42,
    shoulders: 0.32,
    ribcage: 0.23,
    arms: 0.18,
    thighs: 0.33,
  },
  {
    height: 169,
    weight: 0.71,
    muscle: 0.38,
    cupsize: 1,
    projection: 0.56,
    bustWidth: 0.46,
    firmness: 0.36,
    bustSoft: 0.8,
    hips: 0.48,
    thighs: 0.48,
    glutes: 0.39,
    adipose: 0.17,
    belly: 0.16,
  },
  {
    height: 174,
    weight: 0.86,
    muscle: 0.39,
    cupsize: 1,
    projection: 0.61,
    bustWidth: 0.57,
    firmness: 0.44,
    bustSoft: 0.72,
    hips: 0.42,
    thighs: 0.46,
    armFat: 0.23,
    adipose: 0.37,
    belly: 0.31,
    waist: 0.23,
    ribcage: 0.26,
  },
  {
    height: 168,
    weight: 0.5,
    muscle: 0.58,
    cupsize: 1,
    projection: 0.88,
    bustWidth: 0.26,
    upperPole: 0.64,
    bustLift: 0.32,
    firmness: 0.9,
    bustSoft: 0.38,
    hips: 0.3,
    glutes: 0.31,
    cinch: 0.2,
  },
];
const readClip = (name: string) => {
  const { skeleton, clip } = new BVHLoader().parse(
    fs.readFileSync('.local/' + name + '.bvh', 'utf8').replace(/^\uFEFF/, ''),
  );
  const root = skeleton.bones[0],
    m = new AnimationMixer(root),
    action = m.clipAction(clip);
  action.setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const at = (i: number) => {
    m.setTime(i / 120);
    root.updateMatrixWorld(true);
  };
  const bone = (k: string) => {
    const joint = skeleton.getBoneByName(k);
    if (!joint) throw Error('Missing joint ' + k);
    return joint;
  };
  const p = (k: string) => bone(k).getWorldPosition(new V());
  return { p, at, skeleton, bone };
};

const getBasis = (x: V, y: V) => {
  x.normalize();
  const z = new V().crossVectors(x, y).normalize();
  return new Q().setFromRotationMatrix(new Matrix4().makeBasis(x, z.clone().cross(x), z));
};

function retarget(
  rig: ReturnType<typeof prepare>['rig'],
  shape: Record<string, number>,
  name: string,
  n: string,
  start: number,
  end: number,
  turn: number,
) {
  const raw = { version: 1, rotations: {}, position: [0, 0, 0] };
  rig.apply(raw);
  const rest = (k: string) => rig.position(k);
  const Y = new V(0, 1, 0),
    X = new V(1, 0, 0);
  const world = (k: string) => rig.nodes[k].getWorldQuaternion(new Q());
  const length =
    rest('upperleg01.L').distanceTo(rest('lowerleg01.L')) +
    rest('lowerleg01.L').distanceTo(rest('foot.L'));
  const grounded = name === 'squat' || name === 'fall';
  const grip = name === 'run' ? 'fist' : 'relaxed';
  const base = handPose(rig, handPose(rig, raw, 'L', grip), 'R', grip);
  const { at, p, skeleton, bone } = readClip(n);

  const orient = new Q().setFromAxisAngle(Y, turn);
  const get = (k: string) => p(k).applyQuaternion(orient);
  at(4);
  const distance = (a: string, b: string) => get(a).distanceTo(get(b));
  const scale = length / (distance('LeftUpLeg', 'LeftLeg') + distance('LeftLeg', 'LeftFoot'));
  const center = () => get('LeftUpLeg').lerp(get('RightUpLeg'), 0.5);
  const origin = center().setY(0);
  const first = grounded ? start - 90 : 1;
  const poses = Array.from({ length: end - first }, (_, index) => {
    const i = first + index;
    at(i);
    rig.apply(base);
    const rotate = (k: string, q: Q) => {
      const a = rig.nodes[k];
      a.quaternion.copy((a.parent?.getWorldQuaternion(new Q()) ?? new Q()).invert().multiply(q));
      a.updateMatrixWorld(true);
    };
    const aim = (k: string, child: string, target: V) => {
      const q = new Q().setFromUnitVectors(
        rest(child).sub(rest(k)).normalize(),
        target.normalize(),
      );
      rotate(k, q.multiply(world(k)));
    };
    const hips = orient.clone().multiply(skeleton.bones[0].quaternion);
    rotate('root', hips);
    const up = get('Neck1').sub(center());
    const chest = getBasis(get('LeftArm').sub(get('RightArm')), up);
    rotate('spine05', hips.clone().slerp(chest, 0.32));
    rotate('spine03', hips.clone().slerp(chest, 0.7));
    rotate('spine01', chest);
    rotate(
      'neck01',
      chest.clone().slerp(orient.clone().multiply(bone('Head').getWorldQuaternion(new Q())), 0.68),
    );
    for (const [s, k] of [
      ['.L', 'Left'],
      ['.R', 'Right'],
    ]) {
      const dir = (a: string, b: string) => get(k + b).sub(get(k + a));
      aim('upperleg01' + s, 'lowerleg01' + s, dir('UpLeg', 'Leg'));
      aim('lowerleg01' + s, 'foot' + s, dir('Leg', 'Foot'));
      const foot = dir('Foot', 'ToeBase').normalize();
      // BVH offsets share the bind frame. Carry the bind ankle's transverse
      // axis through recorded roll, even when the toes pass through vertical.
      const ankle = bone(k + 'Foot');
      const side = bone(k + 'ToeBase')
        .position.clone()
        .cross(ankle.position)
        .normalize()
        .applyQuaternion(ankle.getWorldQuaternion(new Q()))
        .applyQuaternion(orient);
      const q = getBasis(side, foot.clone().cross(side));
      rotate('foot' + s, q.multiply(new Q().setFromAxisAngle(X, -0.28)));
      const v = dir('Arm', 'ForeArm'),
        w = dir('ForeArm', 'Hand');
      const outward = s === '.L' ? 1 : -1;
      v.x += outward * 0.2;
      // Keep a hanging upper arm outside the ribs in the torso frame.
      v.applyQuaternion(chest.clone().invert()).normalize();
      const room = 0.2 + 0.06 * shape.muscle + 0.18 * (shape.adipose + Math.max(0, shape.arms));
      v.x += outward * Math.max(0, room - outward * v.x) * MathUtils.smoothstep(-v.y, 0.69, 0.84);
      aim('upperarm01' + s, 'lowerarm01' + s, v.applyQuaternion(chest));
      aim('lowerarm01' + s, 'wrist' + s, w);
      const pivot = rest('upperarm01' + s);
      const upper = 'upperarm01' + s;
      for (let pass = 0; pass < 3; pass++) {
        let correction = 0;
        for (const digit of ['wrist', 'finger3-1', 'finger2-3', 'finger4-3']) {
          const pt = rest(digit + s),
            local = pt.clone().sub(rest('root')).applyQuaternion(hips.clone().invert());
          const high = Math.min(1, Math.max(0, (local.y - 0.12) / 0.15));
          const xrad = ((0.253 - 0.026 * high) * shape.height) / 165;
          const zrad = ((0.215 + 0.072 * high) * shape.height) / 165;
          const goal = xrad * Math.sqrt(Math.max(0, 1 - ((local.z - 0.036) / zrad) ** 2));
          correction = Math.max(
            correction,
            Math.min(0.09, goal - local.x * outward) *
              Math.min(1, Math.max(0, (0.55 - local.y) / 0.1)),
          );
        }
        if (correction < 0.001) break;
        const wrist = rest('wrist' + s).sub(pivot);
        rotate(
          upper,
          new Q()
            .setFromUnitVectors(
              wrist.clone().normalize(),
              wrist.add(new V(outward * correction, 0, 0)).normalize(),
            )
            .multiply(world(upper)),
        );
      }
    }
    let pose = rig.capture(base, [
      'root',
      'spine05',
      'spine03',
      'spine01',
      'neck01',
      ...['.L', '.R'].flatMap((s) =>
        ['upperleg01', 'lowerleg01', 'foot', 'upperarm01', 'lowerarm01'].map((x) => x + s),
      ),
    ]);
    const pos = center()
      .sub(origin)
      .multiplyScalar(scale)
      .sub(rig.position('upperleg01.L').lerp(rig.position('upperleg01.R'), 0.5));
    pose.position = pos.toArray();
    if (name === 'squat' && i >= start + 32) {
      const mix = Math.min(1, (i - start - 32) / 35);
      rig.apply(pose);
      for (const s of ['.L', '.R']) {
        const key = 'foot' + s;
        const current = rest(key);
        const locked = new V(
          ((s === '.L' ? 0.1 : -0.235) * shape.height) / 165,
          (0.084 * shape.height) / 165,
          (-0.085 * shape.height) / 165,
        );
        const goal = current.clone().lerp(locked, mix * mix * (3 - 2 * mix));
        const pole = rest('lowerleg01' + s);
        pose = rig.reach(pose, key, goal, pole);
        rig.apply(pose);
      }
    }

    // Check the exported local rotations after IK. A flipped roll can
    // preserve every recorded ankle and toe position.
    rig.apply(pose);
    for (const [key, source] of [
      ['foot.L', 'Left'],
      ['foot.R', 'Right'],
    ]) {
      const ankle = bone(source + 'Foot');
      const bind = world(key)
        .premultiply(orient.clone().invert())
        .premultiply(ankle.getWorldQuaternion(new Q()).invert());
      const lateral = X.clone().applyQuaternion(bind);
      const toe = bone(source + 'ToeBase')
        .position.clone()
        .normalize();
      const forward = new V(0, 0, 1).applyAxisAngle(X, 0.28).applyQuaternion(bind);
      if (!(
        forward.distanceTo(toe) < 1e-4 &&
        lateral.dot(toe.cross(ankle.position).normalize()) > 0.999999
      )) {
        throw Error(`Lost recorded foot orientation in ${name} at ${i} on ${key}`);
      }
    }
    return pose;
  });
  return { poses, base, offset: start - first };
}
// Keep each offline viewer to five bodies to bound memory on mobile.
const group = process.argv[2];
const review = process.argv.includes('--review');
const checkJump = process.argv.includes('--check-jump');
const sampleBuild = process.argv.find((arg) => arg.startsWith('--sample-motion='))?.split('=')[1];
const auditClip = process.argv.find((arg) => arg.startsWith('--audit-clip='))?.slice(13);
if (auditClip !== undefined && !sampleBuild)
  throw Error('Select a build with --sample-motion for a full-rate audit');
const labels: string[] = [];
let crossings = 0;
let html = fs.readFileSync('studio/tools/orbit.html', 'utf8');
if (group) {
  const wave = /^W[1-4]$/.test(group);
  const angles = /^A[1-5]$/.test(group);
  if (group === 'A5') builds.length = 2;
  if (!angles && !wave && !/^[FM][12]$/.test(group)) throw Error('Invalid orbit group');
  const preset = S.Object({
    name: S.String({ pattern: '^[A-Za-z ]+$' }),
    gender: S.Number(),
    height: S.Number(),
    values: S.Array(S.Number(), { minItems: 13, maxItems: dials.length }),
  });
  const options = builds.map((_, i) => {
    const id = angles
      ? 'F' + (31 + 5 * (Number(group[1]) - 1) + i)
      : wave
        ? lineup[5 * (Number(group[1]) - 1) + i].id
        : group[0] + String(i + 1 + 5 * (Number(group[1]) - 1)).padStart(2, '0');
    const data: unknown = JSON.parse(
      fs.readFileSync(
        (review
          ? '.local/review/'
          : angles
            ? '.local/angles/'
            : wave
              ? '.local/wave2/'
              : '.local/creator/') +
          id +
          '.json',
        'utf8',
      ),
    );
    if (!Check(preset, data)) throw Error('Invalid character ' + id);
    labels.push(id);
    builds[i] = body(data.gender, data.height, data.values);
    return '<option value="' + i + '">' + id + ' ' + data.name + '</option>';
  });
  html = html.replace(/(<select id="build"[^>]*>)[^]*?(?=<\/select)/, '$1' + options.join(''));
}
if (sampleBuild !== undefined && (!review || checkJump || !labels.includes(sampleBuild)))
  throw Error('Use --review and select one character in this group for --sample-motion');
builds.forEach((params, idx) => {
  if (sampleBuild && sampleBuild !== labels[idx]) return;
  const shape: Record<string, number> = group
    ? params
    : {
        ...defaults,
        gender: 1,
        shoulders: 0,
        chest: 0,
        arms: 0,
        vShape: 0,
        back: 0,
        abdomen: 0.2,
        ...params,
      };
  const { prepared, rig, mask } = prepare(asset, { shape });
  const clips = [
    ['squat', '13_30', 1410, 1710, 0],
    ['fall', '90_17', 244, 556, 0],
    ['jump', '143_06', 52, 364, Math.PI],
    ['run', '09_01', 5, 145, 0],
    ['leap', '118_20', 131, 431, 0],
  ] as const;
  if (auditClip !== undefined && !clips.some(([name]) => name === auditClip))
    throw Error('Unknown motion clip for --audit-clip');
  clips.forEach(([name, n, start, end, turn]) => {
    if (auditClip && name !== auditClip) return;
    if (checkJump && name !== 'jump') return;
    const id = name + idx;
    const { poses, base, offset } = retarget(rig, shape, name, n, start, end, turn);
    if (checkJump || sampleBuild) {
      // Advance the same 120 Hz clock through the lead-in. The measured
      // window includes the entire hand pass and both knees closing.
      let peak = 0,
        at = 0,
        vertex = 0;
      const failures: number[] = [];
      const strain = { peak: 0, tick: 0, edge: [0, 0], referenceMm: 0, lengthMm: 0, doubled: 0 };
      const displayDriftMl: number[] = [],
        stepsMm: number[] = [];
      let first = '';
      let last: Float32Array | undefined;
      const startTick = checkJump ? 90 : 0;
      const endTick = checkJump ? 125 : poses.length - offset;
      const stride = checkJump || auditClip ? 1 : 12;
      for (let i = 0; i < offset + endTick; i++) {
        const pose = poses[i];
        const tick = inertia(rig, { shape, pose, seated: false }, false, i === 0, (i * 1000) / 120);
        const delta = new Float32Array(asset.chart.length);
        const { vertices, settings, unloaded } = surface(
          prepared,
          rig,
          pose,
          mask,
          shape,
          false,
          tick,
          undefined,
          (stage, v) => {
            if (stage === 'skin') delta.set(v);
          },
        );
        if (i < offset + startTick) continue;
        const { edges } = prepared;
        for (let j = 0; j < edges.length; j += 3) {
          const a = edges[j],
            b = edges[j + 1];
          // Undo the allowance in skinEdges. The reference is the longer
          // of the fitted unposed edge and the standing edge.
          const reference = (Math.sqrt(edges[j + 2]) - 0.0006) / 1.35;
          const x = vertices[a] - vertices[b],
            y = vertices[a + 1] - vertices[b + 1],
            z = vertices[a + 2] - vertices[b + 2];
          const length = Math.sqrt(x * x + y * y + z * z);
          if (length > 2 * reference) strain.doubled++;
          if (length > strain.peak * reference) {
            strain.peak = length / reference;
            strain.tick = i - offset;
            strain.edge = [a / 3, b / 3];
            strain.referenceMm = reference * 1000;
            strain.lengthMm = length * 1000;
          }
        }
        // Sample only the costly display audit. History, strain and step
        // measurements always advance at the source rate.
        if ((i - offset - startTick) % stride === 0) {
          sub.update(unloaded, settings);
          const baseline = enclosed(sub.positions, sub.triangles);
          sub.update(vertices, settings);
          displayDriftMl.push(enclosed(sub.positions, sub.triangles) - baseline);
          try {
            assertClear('Body');
          } catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith('Body crossing at '))
              throw error;
            if (!first) first = error.message;
            failures.push(i - offset);
          }
        }
        for (let j = 0; j < delta.length; j++) delta[j] = vertices[j] - delta[j];
        if (last) {
          let step = 0;
          for (let j = 0; j < delta.length; j += 3) {
            const change = Math.hypot(
              delta[j] - last[j],
              delta[j + 1] - last[j + 1],
              delta[j + 2] - last[j + 2],
            );
            step = Math.max(step, change);
            if (change > peak) {
              peak = change;
              at = i - offset;
              vertex = j / 3;
            }
          }
          stepsMm.push(step * 1000);
        }
        last = delta;
      }
      crossings += failures.length;
      console.log(
        JSON.stringify({
          build: labels[idx] ?? id,
          name,
          frames: endTick - startTick,
          startTick,
          stride,
          failures,
          displayDriftMl,
          stepsMm,
          strain,
          first,
          peakMm: peak * 1000,
          at,
          vertex,
          bone: asset.dominant[vertex],
        }),
      );
      return;
    }
    // Frame the entire clip once so the camera never absorbs the jump.

    const lo = [Infinity, Infinity, Infinity],
      hi = lo.map((x) => -x),
      feet = [];
    for (let i = offset; i < poses.length; i += group ? 6 : name === 'jump' ? 1 : 5) {
      const { vertices } = surface(prepared, rig, poses[i], mask, shape, false);
      let low = Infinity;
      for (let j = 0; j < vertices.length; j++) {
        const d = j % 3;
        lo[d] = Math.min(lo[d], vertices[j]);
        hi[d] = Math.max(hi[d], vertices[j]);
        if (d === 1) low = Math.min(low, vertices[j]);
      }
      feet.push(low);
    }
    const levels = chestTravel({ ...shape, bustSupport: 1 }).restraint ? supportLevels : [0];
    const histories = levels.map((level) =>
      contactHistory(rig, mask, { ...shape, bustSupport: level / 100 }, poses),
    );
    for (const pose of poses) {
      pose.rotations = Object.fromEntries(
        Object.entries(pose.rotations).filter(([k]) => !k.startsWith('finger')),
      );
    }
    tracks[id] = {
      histories,
      shape,
      base: base.rotations,
      poses,
      offset,
      bounds: { lo, hi, ground: feet.sort((a, b) => a - b)[Math.floor(feet.length * 0.15)] },
    };
  });
});
if (checkJump || sampleBuild) process.exit(crossings ? 1 : 0);
const { script, licenses } = await bundle('orbit');
const data = JSON.stringify(tracks, (_, v: unknown) => (typeof v === 'number' ? +v.toFixed(7) : v));
const credits =
  '<template>CMU Graphics Lab Motion Capture Database, NSF EIA-0196217. BVH conversions by Bruce Hahne. https://github.com/una-dinosauria/cmu-mocap - 13_30, 90_17, 143_06, 09_01, 118_20</template>';
fs.writeFileSync(
  (review ? '.local/review/' : '.local/') + 'Forma-Orbit' + (group ? '-' + group : '') + '.html',
  html +
    credits +
    licenses +
    '<script type=module>' +
    script.replace('POSES_HERE', gzipSync(data).toString('base64')) +
    '</script>',
);
