import * as T from 'three';
import type { Stencil, Shape } from './types.ts';
import { Box3, Sphere, BufferAttribute, ShaderChunk, Vector3 } from 'three';

// Estimate diffuse visibility from oriented patches of the final posed surface.
// Combine adjacent samples before integration and reuse the result on camera moves.
export function ambient(vertices: Float32Array, indices: ArrayLike<number>, scale: number) {
  const patches = new Map<number, number[]>();
  const normals = new Float32Array(vertices.length);
  const inverse = 1 / (0.042 * scale);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3,
      b = indices[i + 1] * 3,
      c = indices[i + 2] * 3;
    const u = vertices[b] - vertices[a],
      v = vertices[b + 1] - vertices[a + 1],
      w = vertices[b + 2] - vertices[a + 2];
    const s = vertices[c] - vertices[a],
      t = vertices[c + 1] - vertices[a + 1],
      r = vertices[c + 2] - vertices[a + 2];
    const nx = v * r - w * t,
      ny = w * s - u * r,
      nz = u * t - v * s;
    const area = Math.sqrt(nx * nx + ny * ny + nz * nz) * 0.5;
    if (area < 1e-12) continue;
    for (const n of [a, b, c]) {
      normals[n] += nx;
      normals[n + 1] += ny;
      normals[n + 2] += nz;
    }
    const x = vertices[a] + (u + s) / 3,
      y = vertices[a + 1] + (v + t) / 3,
      z = vertices[a + 2] + (w + r) / 3;
    const key =
      Math.floor(x * inverse) + Math.floor(y * inverse) * 512 + Math.floor(z * inverse) * 262144;
    const p = patches.get(key) ?? [0, 0, 0, 0, 0, 0, 0];
    patches.set(key, p);
    p[0] += area * x;
    p[1] += area * y;
    p[2] += area * z;
    p[3] += nx;
    p[4] += ny;
    p[5] += nz;
    p[6] += area;
  }
  const data = new Float32Array(patches.size * 7);
  let start = 0;
  for (const p of patches.values()) {
    const area = p[6];
    data.set(
      [p[0] / area, p[1] / area, p[2] / area, p[3] * 0.5, p[4] * 0.5, p[5] * 0.5, area / Math.PI],
      start,
    );
    start += 7;
  }
  const colors = new Float32Array(vertices.length);
  // Cache only patches that can reach this block. Keep the original
  // summation order and test the exact distance per vertex.
  const limit = 0.3 * scale * 0.3 * scale;
  const block = 0.105 * scale;
  const reach = (0.3 * scale + Math.sqrt(3) * block * 0.5) ** 2;
  const neighborhoods = new Map<number, number[]>();
  for (let i = 0; i < vertices.length; i += 3) {
    const x = vertices[i],
      y = vertices[i + 1],
      z = vertices[i + 2];
    const nx = normals[i],
      ny = normals[i + 1],
      nz = normals[i + 2];
    const ix = Math.floor(x / block),
      iy = Math.floor(y / block),
      iz = Math.floor(z / block);
    const key = ix + iy * 512 + iz * 262144;
    let nearby = neighborhoods.get(key);
    if (!nearby) {
      nearby = [];
      const cx = (ix + 0.5) * block,
        cy = (iy + 0.5) * block,
        cz = (iz + 0.5) * block;
      for (let j = 0; j < data.length; j += 7) {
        const dist = (data[j] - cx) ** 2 + (data[j + 1] - cy) ** 2 + (data[j + 2] - cz) ** 2;
        if (dist <= reach) nearby.push(j);
      }
      neighborhoods.set(key, nearby);
    }
    let amount = 0;
    for (const j of nearby) {
      const dy = data[j + 1] - y;
      if (dy * dy > limit) continue;
      const dx = data[j] - x,
        dz = data[j + 2] - z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d > limit) continue;
      const incoming = dx * nx + dy * ny + dz * nz;
      if (incoming <= 0) continue;
      const outgoing = -(dx * data[j + 3] + dy * data[j + 4] + dz * data[j + 5]);
      if (outgoing > 0)
        amount += (incoming * outgoing * (1 - d / limit)) / ((d + data[j + 6]) * (d + 0.00004));
    }
    const value = Math.max(0.22, Math.exp((-amount * 0.53) / (Math.hypot(nx, ny, nz) + 1e-10)));
    colors[i] = value;
    colors[i + 1] = value ** 1.11;
    colors[i + 2] = value ** 1.16;
  }
  return colors;
}

export function studioShader(shader: import('three').WebGLProgramParametersWithUniforms) {
  // Approximate a broad studio softbox. The smooth positive part of the
  // cosine softens the terminator where the key and rim cross on curved skin.
  const physical = ShaderChunk.lights_physical_pars_fragment.replace(
    'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );',
    `float incident = dot(geometryNormal, directLight.direction);
     float energy = (incident + sqrt(incident * incident + 0.18)) * 0.478;
     reflectedLight.directDiffuse += energy * directLight.color * BRDF_Lambert(material.diffuseColor);`,
  );
  shader.fragmentShader = shader.fragmentShader.replace(
    '#include <lights_physical_pars_fragment>',
    physical,
  );
  const source = ShaderChunk.shadowmap_pars_fragment;
  const start = source.indexOf('#if defined( SHADOWMAP_TYPE_PCF )');
  const end = source.indexOf('#elif defined( SHADOWMAP_TYPE_PCF_SOFT )', start);
  const filter = `
  #if defined( SHADOWMAP_TYPE_PCF )
    float angle = 6.2831853 * fract(52.982 * fract(dot(gl_FragCoord.xy,vec2(.06711,.005837))));
    vec2 dir = vec2(cos(angle),sin(angle));
    mat2 rot = mat2(-.737369,.67549,-.67549,-.737369);
    float sum = 0.0;
    for(int i=0;i<24;i++){
      dir = rot*dir;
      vec2 offset=dir*sqrt((float(i)+.5)/24.)*shadowRadius/shadowMapSize;
      sum+=texture2DCompare(shadowMap,shadowCoord.xy+offset,shadowCoord.z);
    }
    shadow=sum/24.;
  `;
  shader.fragmentShader = shader.fragmentShader.replace(
    '#include <shadowmap_pars_fragment>',
    source.slice(0, start) + filter + source.slice(end),
  );
}

export function applyAmbient(
  geometry: import('three').BufferGeometry,
  stencil: Stencil,
  values: Float32Array,
) {
  stencil.update(values);
  const color = geometry.getAttribute('color');
  if (color) {
    color.array.set(stencil.positions);
    color.needsUpdate = true;
  } else geometry.setAttribute('color', new BufferAttribute(stencil.positions.slice(), 3));
}

export function reliefScale(s: Shape) {
  return (
    (s.relief *
      (0.29 + 0.95 * s.muscle) *
      (1 - 0.77 * s.weight) *
      (1 - 0.55 * s.adipose) *
      s.height) /
    170
  );
}
const bell = (t: number) => Math.exp(-t * t);
const ramp = (t: number) => Math.max(0, Math.min(1, t));
export function kneeRelief(x: number, y: number, z: number) {
  const knee = x - 0.143 + 0.09 * (y + 0.433);
  const shin = ramp((z - 0.019) / 0.052) * bell(knee / 0.036);
  const patella = shin * (0.011 * bell((y + 0.422) / 0.032) - 0.002 * bell((y + 0.461) / 0.019));
  const tibia = shin * 0.003 * bell((y + 0.574) / 0.124) * bell(knee / 0.019);
  const condyle =
    0.0035 *
    bell((Math.abs(knee) - 0.042) / 0.02) *
    bell((y + 0.431) / 0.031) *
    bell((z - 0.04) / 0.049);
  // The medial calf head extends farther down the shin than the lateral head.
  const rear = ramp((0.006 - z) / 0.04);
  const calf = x - 0.15 + 0.096 * (y + 0.54);
  const medial = bell((calf + 0.024) / 0.029) * bell((y + 0.582) / 0.105);
  const lateral = bell((calf - 0.026) / 0.03) * bell((y + 0.552) / 0.092);
  const hollow = bell(calf / 0.034) * bell((y + 0.414) / 0.039);
  return patella + tibia + condyle + rear * (0.009 * medial + 0.006 * lateral - 0.004 * hollow);
}
export function thighRelief(x: number, y: number, z: number) {
  return (
    ramp((z + 0.01) / 0.09) *
    (0.011 * bell((x - 0.119 + 0.044 * (y + 0.29)) / 0.048) * bell((y + 0.235) / 0.122) +
      0.008 * bell((x - 0.089) / 0.032) * bell((y + 0.349) / 0.055) -
      0.004 * bell((x - 0.075 + 0.14 * (y + 0.245)) / 0.02) * bell((y + 0.247) / 0.088))
  );
}
// Sculpt in material space at the subdivided resolution. Store the relief
// once, then follow the actual surface normals under twist and flexion.
export function reliefMap(chart: Float32Array, indices: Uint32Array) {
  const marks: number[] = [];
  const active = new Uint8Array(chart.length / 3);
  for (let i = 0; i < chart.length; i += 3) {
    const x = Math.abs(chart[i]),
      y = chart[i + 1],
      z = chart[i + 2];
    if (y < -0.883 || y > 0.622 || x > 0.474) continue;
    const front = ramp((z - 0.018) / 0.083),
      rear = ramp((-z - 0.008) / 0.072);
    const line = x - 0.043;
    // Paired rectus bellies, obliques and the inguinal transition.
    const wall = bell((y - 0.194) / 0.16) * bell(x / 0.118);
    const abs =
      bell((line + 0.008 * bell((y - 0.09) / 0.066)) / 0.041) *
      (bell((y - 0.264 + line * 0.23) / 0.03) +
        bell((y - 0.204 + line * 0.12) / 0.031) +
        0.93 * bell((y - 0.144 - line * 0.09) / 0.032) +
        0.66 * bell((y - 0.075 - line * 0.19) / 0.052));
    const oblique = bell((x - 0.112 - 0.19 * (y - 0.18)) / 0.034) * bell((y - 0.174) / 0.106);
    const hip = bell((y - 0.025 - 0.68 * (x - 0.072)) / 0.021) * bell((x - 0.12) / 0.057);
    const abdomen =
      front * (0.011 * abs + 0.008 * oblique - 0.004 * hip - 0.0035 * wall * bell(x / 0.014));
    // A curved inferior border and central groove separate the pectorals.
    const edge = 0.315 + 0.041 * bell((x - 0.175) / 0.055);
    const pec =
      front *
      bell((x - 0.076) / 0.106) *
      (0.018 * bell((y - 0.407) / 0.078) -
        0.005 * bell((y - edge) / 0.019) -
        0.012 * bell(x / 0.016) * bell((y - 0.39) / 0.078));
    // The medial clavicle turns forward and drops at the sternal notch.
    const arch =
      0.478 + 0.085 * x + 0.005 * bell((x - 0.053) / 0.04) - 0.003 * bell((x - 0.114) / 0.027);
    const collar =
      front *
      bell((x - 0.085) / 0.079) *
      (0.008 * bell((y - arch) / 0.013) - 0.004 * bell((y - arch - 0.023) / 0.021));
    const neck =
      ramp((z - 0.003) / 0.032) *
      bell((x - 0.025 - 0.285 * (y - 0.49)) / 0.012) *
      bell((y - 0.532) / 0.049) *
      0.0035;
    const blade =
      rear *
      bell((x - 0.1) / 0.062) *
      (0.005 * bell((y - 0.431 - 0.43 * (x - 0.078)) / 0.023) + 0.004 * bell((y - 0.384) / 0.055));
    const spine =
      rear *
      bell((y - 0.292) / 0.219) *
      (0.003 * bell((x - 0.033) / 0.028) - 0.0028 * bell(x / 0.016));
    const sacrum = -rear * 0.003 * bell((x - 0.048) / 0.018) * bell((y - 0.015) / 0.022);
    const crest =
      front * 0.0045 * bell((x - 0.124) / 0.026) * bell((y - 0.046 - 0.55 * (x - 0.124)) / 0.028);
    // The fold fades before the outer hip. Follow the posed surface
    // normal so the lower pole rolls into the hamstring under flexion.
    const seam = y + 0.125 - 0.024 * bell(x / 0.037) - 0.029 * bell((x - 0.174) / 0.051);
    const seat =
      rear *
      (0.021 * bell((x - 0.072) / 0.073) * bell((seam - 0.052) / 0.073) -
        0.013 * bell(seam / 0.015) * bell((x - 0.063) / 0.065) * ramp(x / 0.028) -
        0.017 * bell(x / 0.019) * bell((y + 0.048) / 0.079) -
        0.004 * bell((y - 0.09) / 0.078) * bell(x / 0.117));
    const torso = seat + 1.26 * collar + neck + 1.34 * blade + 1.4 * spine + 1.42 * sacrum + crest;

    const back =
      rear *
      (0.011 * bell((x - 0.047) / 0.037) * bell((y - 0.169) / 0.24) -
        0.007 * bell(x / 0.021) * bell((y - 0.246) / 0.227) +
        0.012 * bell((x - 0.112) / 0.061) * bell((y - 0.338) / 0.109));
    const thigh = thighRelief(x, y, z);
    // Bony landmarks remain visible at low muscle tone. Coordinates follow
    // the neutral material chart, so changing limb length carries them along.
    const ankle =
      0.004 *
      bell((Math.abs(x - 0.175) - 0.031) / 0.018) *
      bell((y + 0.846 + 0.3 * (x - 0.175)) / 0.026) *
      bell((z + 0.014) / 0.029);
    const elbow =
      0.005 * bell((x - 0.356) / 0.036) * bell((y - 0.257) / 0.032) * ramp((0.01 - z) / 0.03);
    const socket = 0.004 * bell((x - 0.171) / 0.031) * bell((y - 0.499) / 0.027) * bell(z / 0.048);
    const notch = 0.004 * bell(x / 0.019) * bell((y - 0.481) / 0.022) * front;
    const bone = kneeRelief(x, y, z) + ankle + elbow + socket + torso - notch;
    const radial = x - 0.218 + 0.89 * (y - 0.41);
    const delt =
      0.008 * bell((radial - 0.048) / 0.052) * bell((y - 0.427) / 0.077) * bell(z / 0.066);
    const forearm =
      0.005 * bell((x - 0.395) / 0.054) * bell((y - 0.217) / 0.055) * bell((z - 0.081) / 0.053);
    const tone = abdomen + back + thigh + delt + forearm;
    if (Math.abs(tone) + Math.abs(pec) + Math.abs(bone) < 0.000045) continue;
    marks.push(i, tone, pec, bone);
    active[i / 3] = 1;
  }
  const faces: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    if (active[a] + active[b] + active[c]) faces.push(a * 3, b * 3, c * 3);
  }
  const normals = new Float32Array(chart.length);
  return (v: Float32Array, s: Shape, thickness?: Float32Array) => {
    const force = reliefScale(s);
    const landmark = (s.height / 170) * (1 - 0.45 * s.weight - 0.28 * s.adipose);
    const flat = 1 - ramp((s.cupsize - 0.45) * 2 + s.gender * 0.76 + s.projection);
    const height = (i: number) =>
      force * (marks[i + 1] + flat * marks[i + 2]) + landmark * marks[i + 3];
    if (thickness) {
      for (let i = 0; i < marks.length; i += 4) thickness[marks[i] / 3] = Math.max(0, height(i));
      return;
    }
    normals.fill(0);
    const a = new Vector3(),
      b = new Vector3(),
      c = new Vector3();
    for (let i = 0; i < faces.length; i += 3) {
      a.fromArray(v, faces[i]);
      b.fromArray(v, faces[i + 1]);
      c.fromArray(v, faces[i + 2]);
      b.sub(a).cross(c.sub(a));
      for (let k = 0; k < 3; k++) {
        const j = faces[i + k];
        normals[j] += b.x;
        normals[j + 1] += b.y;
        normals[j + 2] += b.z;
      }
    }
    for (let i = 0; i < marks.length; i += 4) {
      const j = marks[i];
      const d = height(i);
      a.fromArray(v, j).addScaledVector(b.fromArray(normals, j).normalize(), d).toArray(v, j);
    }
  };
}

// The studio owns packed position and index buffers. Accumulate the same
// area-weighted normals as Three and collect bounds during normalization.
export function shadeSurface(geometry: import('three').BufferGeometry, stencil: Stencil) {
  const { positions: v, triangles } = stencil;
  let attribute = geometry.getAttribute('normal');
  if (!attribute) {
    attribute = new BufferAttribute(new Float32Array(v.length), 3);
    geometry.setAttribute('normal', attribute);
  }
  const normals = attribute.array;
  normals.fill(0);
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  for (let i = 0; i < triangles.length; i += 3) {
    a.fromArray(v, 3 * triangles[i]);
    b.fromArray(v, 3 * triangles[i + 1]);
    c.fromArray(v, 3 * triangles[i + 2]);
    c.sub(b).cross(a.sub(b));
    for (let j = i; j < i + 3; j++) {
      const k = 3 * triangles[j];
      normals[k] += c.x;
      normals[k + 1] += c.y;
      normals[k + 2] += c.z;
    }
  }
  const bounds = (geometry.boundingBox ??= new Box3());
  bounds.makeEmpty();
  for (let i = 0; i < v.length; i += 3) {
    a.fromArray(normals, i).normalize().toArray(normals, i);
    bounds.expandByPoint(b.fromArray(v, i));
  }
  bounds.getBoundingSphere((geometry.boundingSphere ??= new Sphere()));
  attribute.needsUpdate = true;
}

export function groundShadow() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const context = canvas.getContext('2d');
  if (!context) throw Error('Canvas unavailable');
  const texture = new T.CanvasTexture(canvas);
  const plane = new T.Mesh(
    new T.PlaneGeometry(4, 4),
    new T.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, opacity: 0.78 }),
  );
  plane.rotation.x = -Math.PI / 2;
  plane.position.y = 0.001;
  const field = document.createElement('canvas');
  field.width = field.height = 512;
  const brush = field.getContext('2d');
  if (!brush) throw Error('Canvas unavailable');
  return {
    plane,
    draw(
      vertices: Float32Array,
      seat: { x: number; z: number; width: number; depth: number } | null,
    ) {
      context.clearRect(0, 0, 512, 512);
      for (const [blur, strength, depth] of [
        [15, 0.23, 2.5],
        [5, 0.34, 0.35],
        [1.6, 0.56, 0.08],
      ]) {
        brush.clearRect(0, 0, 512, 512);
        brush.fillStyle = '#392e27';
        for (let i = 0; i < vertices.length; i += 9) {
          const y = Math.max(0, vertices[i + 1]);
          if (y > depth) continue;
          brush.globalAlpha = 0.22 * (1 - y / depth);
          brush.fillRect(
            254 + 128 * (vertices[i] + y * 0.45),
            254 + 128 * (vertices[i + 2] - y * 0.23),
            4,
            4,
          );
        }
        if (seat) {
          brush.globalAlpha = 0.7;
          brush.fillRect(
            256 + 128 * seat.x - seat.width * 64,
            256 + 128 * seat.z - seat.depth * 64,
            seat.width * 128,
            seat.depth * 128,
          );
        }
        context.globalAlpha = strength;
        context.filter = 'blur(' + blur + 'px)';
        context.drawImage(field, 0, 0);
      }
      texture.needsUpdate = true;
    },
  };
}
