import type { Stencil } from './types.ts';
import { BufferAttribute, ShaderChunk } from 'three';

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
  const limit = 0.3 * scale * 0.3 * scale;
  for (let i = 0; i < vertices.length; i += 3) {
    const x = vertices[i],
      y = vertices[i + 1],
      z = vertices[i + 2];
    const nx = normals[i],
      ny = normals[i + 1],
      nz = normals[i + 2];
    let amount = 0;
    for (let j = 0; j < data.length; j += 7) {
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
