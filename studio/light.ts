import * as T from 'three';
import type { Stencil } from './types.ts';
import { Box3, Sphere, BufferAttribute, ShaderChunk, Vector2 } from 'three';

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

// Fitted training wear, drawn per pixel from the resting body coordinates so
// the edges stay sharp on every build and move with the skin.
export function dress(material: import('three').Material) {
  const wear = { value: new Vector2() };
  material.userData.wear = wear;
  material.onBeforeCompile = (shader) => {
    studioShader(shader);
    shader.uniforms.wear = wear;
    shader.vertexShader =
      'attribute vec3 chart;\nvarying vec3 vChart;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n vChart = chart;',
      );
    shader.fragmentShader =
      `uniform vec2 wear;
varying vec3 vChart;
float cloth() {
  float x = abs(vChart.x), y = vChart.y, front = smoothstep(-.03, .03, vChart.z);
  float shorts = min(min(.07 - y, y + .2 + .25 * (x - .1)), .27 - x);
  float neck = (length(vec2(x / .072, (y - .53) / mix(.075, .135, front))) - 1.) * .072;
  float arm = (length(vec2((x - .215) / .095, (y - .46) / .15)) - 1.) * .095;
  float top = min(min(min(y - .235, neck), arm), min(.2 - x, .62 - y));
  return max(mix(-1., shorts, wear.y), mix(-1., top, wear.x));
}
` +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
  float seam = cloth(), edge = fwidth(seam);
  float worn = smoothstep(-edge, edge, seam);
  vec3 fabric = vec3(.052, .06, .078) * vColor * mix(.72, 1., smoothstep(.004, .0065, seam));
  diffuseColor.rgb = mix(diffuseColor.rgb, fabric, worn);`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          '#include <roughnessmap_fragment>\n  roughnessFactor = mix(roughnessFactor, .92, worn);',
        );
  };
  return wear;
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
  for (let i = 0; i < triangles.length; i += 3) {
    const a = 3 * triangles[i],
      b = 3 * triangles[i + 1],
      c = 3 * triangles[i + 2];
    const ux = v[c] - v[b],
      uy = v[c + 1] - v[b + 1],
      uz = v[c + 2] - v[b + 2],
      wx = v[a] - v[b],
      wy = v[a + 1] - v[b + 1],
      wz = v[a + 2] - v[b + 2];
    const x = uy * wz - uz * wy,
      y = uz * wx - ux * wz,
      z = ux * wy - uy * wx;
    normals[a] += x;
    normals[a + 1] += y;
    normals[a + 2] += z;
    normals[b] += x;
    normals[b + 1] += y;
    normals[b + 2] += z;
    normals[c] += x;
    normals[c + 1] += y;
    normals[c + 2] += z;
  }
  const low = [Infinity, Infinity, Infinity],
    high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.length; i += 3) {
    const scale = 1 / (Math.sqrt(normals[i] ** 2 + normals[i + 1] ** 2 + normals[i + 2] ** 2) || 1);
    for (let k = 0; k < 3; k++) {
      const value = v[i + k];
      normals[i + k] *= scale;
      if (value < low[k]) low[k] = value;
      if (value > high[k]) high[k] = value;
    }
  }
  const bounds = (geometry.boundingBox ??= new Box3());
  bounds.min.fromArray(low);
  bounds.max.fromArray(high);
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
      { x, z }: { x: number; z: number },
    ) {
      plane.position.x = x;
      plane.position.z = z;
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
            254 + 128 * (vertices[i] - x + y * 0.45),
            254 + 128 * (vertices[i + 2] - z - y * 0.23),
            4,
            4,
          );
        }
        if (seat) {
          brush.globalAlpha = 0.7;
          brush.fillRect(
            256 + 128 * (seat.x - x) - seat.width * 64,
            256 + 128 * (seat.z - z) - seat.depth * 64,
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

// Integrate a circular studio light into the nine diffuse probe coefficients.
// A small direct component retains the highlight of the sculpt material.
export function sculptLights(
  scene: T.Scene,
  button: HTMLElement,
  draw: () => void,
  lights: [number, number, number, number, number][],
) {
  const sh = new T.SphericalHarmonics3();
  const basis = Array<number>(9).fill(0);
  const direct: T.DirectionalLight[] = [];
  for (const [x, y, z, power, color] of lights) {
    const light = new T.DirectionalLight(color, power * 0.12);
    light.position.set(x, y, z).normalize();
    scene.add(light);
    direct.push(light);
    T.SphericalHarmonics3.getBasisAt(light.position, basis);
    const tint = new T.Vector3().setFromColor(light.color);
    const cos = 0.79;
    const average = (1 + cos) * 0.5;
    sh.coefficients.forEach((c, i) => {
      const attenuation = i === 0 ? 1 : i < 4 ? average : cos * average;
      c.addScaledVector(tint, (power * 0.88 * basis[i] * attenuation) / average);
    });
  }
  const probe = new T.LightProbe(sh);
  scene.add(probe);
  button.onclick = () => {
    const soft = probe.intensity === 0;
    probe.intensity = Number(soft);
    direct.forEach((light, i) => {
      light.intensity = lights[i][3] * (soft ? 0.12 : 1);
    });
    button.textContent = soft ? 'Soft light' : 'Hard light';
    button.setAttribute('aria-pressed', String(soft));
    draw();
  };
}
