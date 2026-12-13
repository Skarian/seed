import { MathUtils, Quaternion, Vector3 } from 'three';
import type { Actor, Rig } from './types.ts';
// Six attachments and six independent contact loads. Keep transient state
// outside the study so reopening or exporting always uses the settled mesh.

const movement = new WeakMap<
  Rig,
  {
    time: number;
    dragging: boolean;
    anchors: Vector3[];
    offsets: Vector3[];
    velocity: Vector3[];
    memory: Float64Array;
  }
>();
// Exact response to a linear ramp. Store input and filtered output for
// each channel so the lag is independent of how often a frame is drawn.
function delay(memory: Float64Array, index: number, value: number, t: number) {
  const blend = -Math.expm1(-t);
  const i = 2 * index;
  const result =
    memory[i] * (1 - blend) + value * blend + (memory[i + 1] - value) * (blend / t - (1 - blend));
  memory[i] = result;
  memory[i + 1] = value;
  return result;
}
// Integrate a damped oscillator over a linearly moving attachment.
// World-space velocity lets tissue follow steady motion without drag.
function integrate(
  x: Vector3,
  v: Vector3,
  drive: Vector3,
  dt: number,
  rate: number,
  damping: number,
  radius: number,
) {
  const decay = rate * damping;
  const omega = rate * Math.sqrt(1 - damping * damping);
  const envelope = Math.exp(-decay * dt);
  const cos = envelope * Math.cos(omega * dt);
  const sin = (envelope * Math.sin(omega * dt)) / omega;
  v.sub(drive);
  const start = x.clone();
  x.multiplyScalar(cos + decay * sin).addScaledVector(v, sin);
  v.multiplyScalar(cos - decay * sin)
    .addScaledVector(start, -rate * rate * sin)
    .add(drive);

  x.clampLength(0, radius);
  v.clampLength(0, radius * rate);
}
export function inertia(
  rig: Rig,
  s: Pick<Actor, 'pose' | 'shape' | 'seated'>,
  quality: boolean,
  stop: boolean,
  now = performance.now(),
) {
  const { shape, pose } = s;
  const scale = shape.height / 170;
  rig.apply(pose);
  const previous = movement.get(rig);
  const elapsed = previous ? (now - previous.time) * 0.001 : 0;
  const running =
    previous &&
    !stop &&
    (!quality || previous.dragging) &&
    elapsed >= 0 &&
    (elapsed < 0.5 || !previous.dragging);
  const dt = elapsed >= 0.5 ? 1 / 60 : Math.max(0.001, elapsed);
  const vectors = (length = 12) => Array.from({ length }, () => new Vector3());
  const { offsets, velocity, memory } = running
    ? previous
    : { offsets: vectors(), velocity: vectors(6), memory: new Float64Array(16) };
  const anchors = vectors();
  const next = { time: now, dragging: !stop && !quality, anchors, offsets, velocity, memory };
  movement.set(rig, next);
  const motion = { active: false, offsets: offsets.slice(0, 6), respond, displace };

  function moving(distance: number, threshold = 0.00015) {
    if (distance <= threshold * scale) return false;
    motion.active = true;
    next.dragging = true;
    return true;
  }
  function advance(i: number, k: number, soft: number) {
    if (!running) return;
    const x = offsets[i],
      v = velocity[i];
    const amount = soft * [0.43, 0.36, 1.25 * (2 - soft)][k];
    const drive = anchors[i]
      .clone()
      .sub(previous.anchors[i])
      .multiplyScalar(amount / dt);
    const rate = [47, 52, 47][k] - soft * [23, 24, 27][k];
    const damping = [0.96, 0.96, 0.25][k] - soft * [0.29, 0.22, -0.36][k];
    integrate(x, v, drive, dt, rate, damping, scale * soft * [0.022, 0.018, 0.039][k]);
    if (!moving(x.length() + v.length() / rate, 0.00018)) {
      x.setScalar(0);
      v.setScalar(0);
    }
  }
  const resistance = [0, 0],
    shell = vectors(2);
  const shift = new Vector3(),
    residual = new Vector3();
  function displace(v: Float32Array, i: number, k: number, w: number) {
    if (!w || !motion.active) return;
    const width = [0.107, 0.056, 0.044][k];
    const chart = rig.prepared.asset.chart;
    const side = MathUtils.smoothstep(chart[i], -width, width);
    const depth = k === 1 ? -chart[i + 2] : chart[i + 2];
    shift.lerpVectors(motion.offsets[2 * k], motion.offsets[2 * k + 1], side);
    const weight = k === 2 ? rig.prepared.chestProfile[i + 1] : w;
    let travel = weight * (0.38 + 0.72 * MathUtils.smoothstep(depth, 0.027, 0.119));
    if (k === 2) {
      const load = MathUtils.lerp(resistance[0], resistance[1], side);
      // Normalized spring load alone allows very soft builds to stretch
      // too far. Limit actual core travel as well (21 mm at 170 cm).
      // Both terms saturate monotonically and leave small steps almost linear.
      const excursion = (travel * shift.length()) / (0.021 * scale);
      travel *= (1 + ((travel * load) / 1.12) ** 6 + excursion ** 6) ** (-1 / 6);
      const outer = rig.prepared.chestProfile[i + 2];
      shift.addScaledVector(residual.lerpVectors(shell[0], shell[1], side), outer);
    }
    v[i] += travel * shift.x;
    v[i + 1] += travel * shift.y;
    v[i + 2] += travel * shift.z;
  }
  function respond(force: Vector3, k: number, soft: number) {
    const i = 6 + k;
    anchors[i].copy(force);
    if (!running) return;
    // Immediate elastic response plus a slower relaxation under sustained
    // pressure. A released contact cannot pull tissue back past equilibrium.
    const loading = force.lengthSq() > previous.anchors[i].lengthSq();
    const t = dt / ((loading ? 0.023 : 0.046) * (1 + soft));
    const creep = offsets[i]
      .multiplyScalar(Math.exp(-t))
      .addScaledVector(previous.anchors[i].clone().sub(force), (-Math.expm1(-t) * 0.6 * soft) / t)
      .clampLength(0, 0.014 * scale * soft);
    if (moving(creep.length())) {
      force.add(creep);
    } else creep.setScalar(0);
  }
  const softness = [shape.bellySoft, shape.gluteSoft, shape.bustSoft * (1 - 0.35 * shape.firmness)];
  for (const [k, key] of ['spine03', 'root', 'spine02'].entries()) {
    const rotation = rig.nodes[key].getWorldQuaternion(new Quaternion());
    const normal = new Vector3(0, 0, 1).applyQuaternion(rotation);
    for (const side of [-1, 1]) {
      const i = 2 * k + Number(side > 0);
      const soft = softness[k];
      if (k === 2) anchors[i].copy(rig.prepared.chestCenters[i - 4]);
      else anchors[i].set(side * [0.065, 0.089][k], 0, [0.132, -0.1][k]).multiplyScalar(scale);
      anchors[i].applyQuaternion(rotation).add(rig.position(key));
      if (k === 1) {
        const suffix = side > 0 ? '.L' : '.R';
        const axis = rig
          .position('lowerleg01' + suffix)
          .sub(rig.position('upperleg01' + suffix))
          .normalize();
        anchors[i].addScaledVector(axis, 0.038 * scale);
      }
      advance(i, k, soft);
      // Preserve the oscillator's state while restricting normal motion
      // against the abdominal wall, pelvis and rib cage.
      motion.offsets[i] = offsets[i]
        .clone()
        .addScaledVector(normal, -[0.68, 0.53, 0.41][k] * offsets[i].dot(normal));
      if (k === 1 && s.seated) motion.offsets[i].y *= 0.12;
      if (k === 2) {
        const delta = motion.offsets[i].applyQuaternion(rotation.clone().invert());
        const rise = 0.014 * scale * Math.tanh(delta.y / (0.014 * scale));
        const lag = delay(memory, i - 4, rise, dt / 0.038);
        // Lateral travel follows the curved chest wall. Both sides
        // recede on outward motion and project on inward motion.
        delta.z -= 1.45 * lag + 1.55 * side * delta.x;
        delta.x += 0.82 * side * lag;
        // Progressive resistance at large excursions preserves small oscillations
        // without a hard stop at the turning point of a high-impact motion.
        const radius = scale * soft * 0.034;
        const ratio = delta.length() / Math.max(radius, 1e-8);
        const gain = (1 + ratio ** 6) ** (-1 / 6);
        resistance[i - 4] = ratio * gain;
        delta.multiplyScalar(gain);
        // The lower surface trails its own core in rib-cage coordinates.
        const skin = shell[i - 4];
        const channel = 2 + 3 * (i - 4),
          t = dt / (0.016 + 0.034 * soft);
        skin
          .set(
            delay(memory, channel, delta.x, t),
            delay(memory, channel + 1, delta.y, t),
            delay(memory, channel + 2, delta.z, t),
          )
          .sub(delta);
        skin
          .multiplyScalar(soft * 0.68)
          .clampLength(0, 0.003 * scale)
          .applyQuaternion(rotation);
        moving(skin.length());
        delta.applyQuaternion(rotation);
      }
    }
  }
  return motion;
}

// Excursions are tape changes in millimetres. Keep the posterior attachment
// nearly still, with more of the expansion on the anterior abdominal wall.
export function breathe(rig: Rig, v: Float32Array, waist = 0, ribs = (waist * 17) / 24) {
  if (!waist && !ribs) return;
  const { chart } = rig.prepared.asset;
  const delta = new Vector3();
  const frame = rig.nodes.spine02.getWorldQuaternion(new Quaternion());
  for (let i = 0; i < chart.length; i += 3) {
    const x = chart[i],
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < -0.055 || y > 0.5 || Math.abs(x) > 0.235) continue;
    const flank = 1 - MathUtils.smoothstep(Math.abs(x), 0.148, 0.19);
    const low = 1 - MathUtils.smoothstep(Math.abs(y - 0.105), 0.018, 0.16);
    const high = 1 - MathUtils.smoothstep(Math.abs(y - 0.344), 0.03, 0.156);
    const depth = Math.tanh((z - 0.005) / 0.091);
    const step = flank * (waist * low + ribs * high) * 0.001;
    delta
      .set(0.155 * Math.tanh(x / 0.115), 0, depth * (depth > 0 ? 0.339 : 0.024))
      .applyQuaternion(frame)
      .multiplyScalar(step);
    v[i] += delta.x;
    v[i + 1] += delta.y;
    v[i + 2] += delta.z;
  }
}
