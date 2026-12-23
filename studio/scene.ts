import { inspectRender } from './comparison.ts';
import type { Asset, Result, Actor, App } from './types.ts';
import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { subdivision } from './surface.ts';
import { groundShadow, ambient, applyAmbient, studioShader, dress, shadeSurface } from './light.ts';

export const colors: Record<string, string> = {
  Porcelain: '#ede2d3',
  Graphite: '#62636a',
  Sienna: '#bb7256',
  Sage: '#8da29a',
  Cobalt: '#567bb4',
  Rose: '#bb8086',
};

function lamp(color: number, intensity: number, x: number, y: number, z: number) {
  const light = new T.DirectionalLight(color, intensity);
  light.position.set(x, y, z);
  return light;
}

// A short-range occlusion field on the top of each support. Sample
// distance to the posed skin so the contact follows individual fingers.
function supportBlock() {
  const data = new Uint8Array(256 * 128).fill(255);
  const map = new T.DataTexture(data, 256, 128, T.RedFormat);
  map.minFilter = map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  const material = new T.MeshStandardMaterial({ color: '#878887', roughness: 0.95, map });
  material.onBeforeCompile = (shader) => {
    studioShader(shader);
    shader.vertexShader =
      'varying float benchTop;\n' +
      shader.vertexShader.replace(
        '#include <uv_vertex>',
        '#include <uv_vertex>\n vMapUv = position.xz+.5; benchTop = smoothstep(.2,1.0,normal.y);',
      );
    shader.fragmentShader =
      'varying float benchTop;\n' +
      shader.fragmentShader.replace(
        '#include <map_fragment>',
        'diffuseColor.rgb *= mix(1.0,texture2D(map,vMapUv).r,benchTop);',
      );
  };
  const geometry = new RoundedBoxGeometry(1, 1, 1, 4, 0.038);

  const mesh = new T.Mesh(geometry, material);
  mesh.receiveShadow = mesh.castShadow = true;
  const kernel = new Float32Array(1024).map((_, i) => Math.exp(-i / 154));
  return Object.assign(mesh, {
    contact(v: Float32Array, root: T.Vector3, height: number, size: number) {
      data.fill(255);
      const pixels = 256 / (0.86 * size);
      for (let i = 0; i < v.length; i += 3) {
        const y = (v[i + 1] - height) * pixels;
        if (y < -6 || y > 34) continue;
        const x = 128 + (v[i] - root.x) * pixels,
          z = 64 + (v[i + 2] - root.z) * pixels;
        const radius = Math.ceil(15 + 0.42 * Math.max(0, y));
        const power = 184 * Math.exp(-Math.max(0, y) / 15);
        for (
          let j = Math.max(1, Math.floor(z) - radius);
          j <= Math.min(126, Math.ceil(z) + radius);
          j++
        ) {
          const d = (j + 0.5 - z) ** 2;
          for (
            let k = Math.max(1, Math.floor(x) - radius);
            k <= Math.min(254, Math.ceil(x) + radius);
            k++
          ) {
            const index = j * 256 + k;
            const r = Math.floor(((d + (k + 0.5 - x) ** 2) * 675) / (radius * radius));
            if (r < 1024) data[index] = Math.min(data[index], 255 - power * kernel[r]);
          }
        }
      }
      map.needsUpdate = true;
    },
  });
}

export const formats: Record<string, number> = {
  Free: 0,
  '9:16': 9 / 16,
  '4:5': 0.8,
  '1:1': 1,
  '3:2': 1.5,
  '16:9': 16 / 9,
  '2.39:1': 2.39,
};
export const sets = ['Studio', 'Arcade', 'Steps'];
function architecture() {
  const group = new T.Group();
  const limestone = new T.MeshStandardMaterial({ color: '#c8b9a6', roughness: 0.95 });
  const clay = new T.MeshStandardMaterial({ color: '#a6715c', roughness: 0.95 });
  const blocks = new RoundedBoxGeometry(1, 1, 1, 2, 0.016);
  function block(
    parent: T.Object3D,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    depth: number,
    material: T.Material,
  ) {
    const mesh = new T.Mesh(blocks, material);
    mesh.scale.set(w, h, depth);
    mesh.position.set(x, y, z);
    mesh.receiveShadow = mesh.castShadow = true;
    parent.add(mesh);
  }
  const arcade = new T.Group(),
    steps = new T.Group();
  group.add(arcade, steps);
  for (const parent of group.children) {
    block(parent, 0, -0.055, 0, 14, 0.1, 14, limestone);
    block(parent, 0, 1.8, -4, 13, 3.6, 0.25, clay);
  }
  const outline = new T.Shape();
  outline.moveTo(-1.25, 0);
  outline.lineTo(-0.91, 0);
  outline.lineTo(-0.91, 1.36);
  outline.absarc(0, 1.36, 0.91, Math.PI, 0, true);
  outline.lineTo(0.91, 0);
  outline.lineTo(1.25, 0);
  outline.lineTo(1.25, 3.8);
  outline.lineTo(-1.25, 3.8);
  outline.closePath();
  const arch = new T.ExtrudeGeometry(outline, {
    depth: 0.36,
    bevelSize: 0.012,
    bevelThickness: 0.01,
    bevelSegments: 3,
    curveSegments: 48,
  });
  for (let i = -2; i <= 2; i++) {
    const wall = new T.Mesh(arch, limestone);
    wall.position.set(2.52 * i, 0, -1.84);
    wall.castShadow = wall.receiveShadow = true;
    arcade.add(wall);
  }
  for (let i = 0; i < 9; i++)
    block(steps, 0, 0.095 * (i + 1), -1 - i * 0.345, 10, 0.19 * (i + 1), 0.35, limestone);
  block(steps, -1.79, 1.6, -1.41, 1.08, 3.2, 1.8, clay);
  block(steps, 1.85, 1.05, -1.8, 1.2, 2.1, 1.85, clay);
  group.visible = false;
  return group;
}
export class Stage {
  canvas;
  display;
  scene;
  camera;
  renderer;
  controls;
  subdivision;
  figure: T.Mesh<T.BufferGeometry, T.MeshStandardMaterial | T.MeshBasicMaterial>;
  bench;
  shadow;
  key;
  grid;
  other;
  set;
  palette;
  wear: { value: T.Vector2 }[];
  // Ground point the lights, shadow and grid stay centered on.
  origin = new T.Vector3();
  azimuth = 0;
  cached?: Actor | null;
  constructor(canvas: HTMLCanvasElement, asset: Asset, redraw: () => void) {
    this.palette = colors;
    this.canvas = canvas;
    this.scene = new T.Scene();
    this.camera = new T.PerspectiveCamera(29, 1, 0.025, 100);
    this.camera.position.set(-2.3, 1.34, 3.15);
    // Some WebKit compositors stop presenting resized WebGL surfaces even
    // when the drawing buffer remains valid. Keep presentation independent.
    const webkit =
      /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent);
    this.display = webkit ? canvas.getContext('2d') : null;
    this.renderer = new T.WebGLRenderer({
      canvas: this.display ? document.createElement('canvas') : canvas,
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: true,
    });
    this.renderer.toneMapping = T.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = T.PCFShadowMap;
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, 0.89, 0);
    this.controls.minDistance = 0.28;
    this.controls.maxDistance = 12;
    this.controls.maxPolarAngle = Math.PI * 0.82;
    this.controls.update();
    this.controls.addEventListener('change', redraw);
    this.subdivision = subdivision(asset);
    const geometry = new T.BufferGeometry();
    geometry.setIndex(new T.BufferAttribute(this.subdivision.triangles, 1));
    geometry.setAttribute('position', new T.BufferAttribute(this.subdivision.positions, 3));
    this.figure = new T.Mesh(
      geometry,
      new T.MeshStandardMaterial({ color: colors.Porcelain, roughness: 0.58, vertexColors: true }),
    );
    this.wear = [dress(this.figure.material)];
    this.subdivision.update(asset.chart);
    geometry.setAttribute('fit', new T.BufferAttribute(this.subdivision.positions.slice(), 3));
    geometry.setAttribute(
      'color',
      new T.BufferAttribute(new Float32Array(this.subdivision.positions.length).fill(1), 3),
    );
    this.figure.castShadow = this.figure.receiveShadow = true;
    this.bench = supportBlock();
    this.shadow = groundShadow();
    this.key = lamp(0xfff1e0, 2.42, -2.7, 4.3, 2.5);
    this.key.shadow.radius = 18;
    this.key.shadow.intensity = 0.68;
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    Object.assign(this.key.shadow.camera, {
      left: -1.65,
      right: 1.65,
      top: 1.65,
      bottom: -1.65,
      near: 0.1,
      far: 12,
    });
    this.key.shadow.camera.updateProjectionMatrix();
    this.key.shadow.normalBias = 0.003;
    this.key.shadow.bias = -0.00018;
    this.key.target.position.y = 0.9;
    this.grid = new T.GridHelper(15, 75, 0x777674, 0x888784);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.17;
    this.grid.material.depthWrite = false;
    this.grid.material.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        '#include <opaque_fragment>\n gl_FragColor.a*=1.0-smoothstep(3.5,6.3,gl_FragCoord.z/gl_FragCoord.w);',
      );
    };
    this.scene.add(
      this.figure,
      this.bench,
      this.shadow.plane,
      this.key,
      this.key.target,
      this.grid,
      new T.HemisphereLight(0xe6edff, 0xdfc6bc, 0.42),
      lamp(0xcae0ff, 0.56, 3, 1, 2),
      lamp(0xfff8ea, 1.68, 1.8, 2.8, -3),
    );
    const other = Object.assign(new T.Group(), {
      figure: this.figure.clone(),
      bench: supportBlock(),
      shadow: groundShadow(),
    });

    other.figure.geometry = this.figure.geometry.clone();
    other.figure.material = this.figure.material.clone();
    this.wear.push(dress(other.figure.material));

    other.add(other.figure, other.bench, other.shadow.plane);
    other.visible = false;
    this.other = other;
    this.set = architecture();
    this.scene.add(other, this.set);
  }
  update(
    result: Result,
    root: T.Vector3,
    size: number,
    quality = true,
    layer: Pick<Stage, 'figure' | 'bench' | 'shadow'> = this,
  ) {
    if (quality)
      applyAmbient(
        layer.figure.geometry,
        this.subdivision,
        ambient(result.vertices, result.indices, size),
      );
    const { fit } = layer.figure.geometry.attributes;
    if (layer.figure.userData.pattern !== result.pattern) {
      layer.figure.userData.pattern = result.pattern;
      this.subdivision.update(result.pattern);
      fit.array.set(this.subdivision.positions);
      fit.needsUpdate = true;
    }
    this.subdivision.update(result.vertices, result.settings, result.seat, root);
    this.present(layer);
    layer.bench.visible = result.seat !== null;
    const seat =
      result.seat === null
        ? null
        : { x: root.x, z: root.z, width: 0.86 * size, depth: 0.43 * size };
    if (seat && result.seat !== null) {
      if (quality) layer.bench.contact(this.subdivision.positions, root, result.seat, size);
      layer.bench.position.set(root.x, result.seat / 2, root.z);
      layer.bench.scale.set(seat.width, Math.max(0.01, result.seat), seat.depth);
    }
    if (quality) layer.shadow.draw(result.vertices, seat, this.origin);
  }
  present({ figure: { geometry } }: Pick<Stage, 'figure'> = this) {
    const { position } = geometry.attributes;
    if (position.array !== this.subdivision.positions)
      position.array.set(this.subdivision.positions);
    position.needsUpdate = true;
    shadeSurface(geometry, this.subdivision);
  }
  centre({ x, z }: T.Vector3) {
    this.origin.set(x, 0, z);
    this.key.position.set(x + 4 * Math.sin(this.azimuth), 4.3, z + 4 * Math.cos(this.azimuth));
    this.key.target.position.set(x, 0.9, z);
    // Move the grid by whole cells so its lines hold still in the world.
    this.grid.position.set(Math.round(x * 5) / 5, 0, Math.round(z * 5) / 5);
  }
  // Bring the view back from wherever the figure traveled.
  home() {
    this.camera.position.sub(this.origin);
    this.controls.target.sub(this.origin);
    this.centre(new T.Vector3());
  }
  format = 'Free';
  resize() {
    const rect = this.canvas.parentElement;
    const view = rect?.parentElement;
    if (!view || !rect) return;
    const ratio = formats[this.format];
    const width = view.clientWidth,
      height = view.clientHeight;
    const usableHeight = Math.max(100, height - Math.min(136, height * 0.28));
    rect.style.width = (ratio ? Math.min(width - 16, ratio * usableHeight) : width) + 'px';
    rect.style.height = (ratio ? Math.min(usableHeight, (width - 16) / ratio) : height) + 'px';
    rect.classList.toggle('crop', Boolean(ratio));
    const w = this.canvas.clientWidth,
      h = this.canvas.clientHeight;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, Math.sqrt(2600000 / (w * h))));
    this.renderer.setSize(w, h, false);
    if (this.display) {
      this.canvas.width = this.renderer.domElement.width;
      this.canvas.height = this.renderer.domElement.height;
    }
    this.camera.aspect = ratio || w / h;
    this.camera.updateProjectionMatrix();
  }
  closeup = false;
  detail(key: string, app: App) {
    if (app.state.lock) return app.message('Unlock the camera in Stage to change view');
    const { height, headSize } = app.state.shape;
    const focus = app.rig.position(key);
    if (key === 'head') {
      const q = app.rig.nodes.head.getWorldQuaternion(new T.Quaternion());
      focus.add(
        new T.Vector3(0, 0.044, 0.035).applyQuaternion(q).multiplyScalar((headSize * height) / 170),
      );
    }
    this.frame(null, focus, ((key === 'head' ? 0.39 * headSize : 0.72) * height) / 170);
  }
  view(index: number) {
    const angle = [0, 0.68, Math.PI / 2, Math.PI][index];
    if (!this.closeup) return this.frame(angle);
    const { target } = this.controls;
    const distance = this.camera.position.distanceTo(target);
    this.camera.position
      .set(Math.sin(angle), 0.03, Math.cos(angle))
      .setLength(distance)
      .add(target);
    this.controls.update();
  }
  frame(angle: number | null = null, focus: T.Vector3 | null = null, span = 0.62) {
    this.closeup = Boolean(focus);
    const box = new T.Box3().setFromObject(this.figure);
    if (this.other.visible) box.expandByObject(this.other.figure);
    const center = focus ?? box.getCenter(new T.Vector3());
    const direction = this.camera.position.clone().sub(this.controls.target).normalize();
    if (angle !== null) direction.set(Math.sin(angle), 0.105, Math.cos(angle)).normalize();
    const halfFov = Math.tan((this.camera.fov * Math.PI) / 360);
    const up = new T.Vector3(0, 1, 0);
    const right = up.clone().cross(direction).normalize();
    up.crossVectors(direction, right);
    const visibleY = formats[this.format]
      ? 0.89
      : Math.max(0.52, 1 - 2 * Math.min(0.24, 72 / this.canvas.clientHeight));
    const delta = new T.Vector3();
    let distance = span / (2 * halfFov * Math.min(1, this.camera.aspect * 1.1));
    if (!focus) {
      for (const figure of this.other.visible ? [this.figure, this.other.figure] : [this.figure]) {
        const points = figure.geometry.attributes.position;
        for (let i = 0; i < points.count; i += 3) {
          delta.fromBufferAttribute(points, i).sub(center);
          const y = Math.abs(delta.dot(up)) / visibleY;
          const x = Math.abs(delta.dot(right)) / (this.camera.aspect * 0.85);
          distance = Math.max(distance, delta.dot(direction) + Math.max(x, y) / halfFov);
        }
      }
    }
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(direction, distance);
    this.controls.update();
  }
  render(present = true) {
    if (present && inspectRender(this)) return this.presentFrame();
    this.renderer.render(this.scene, this.camera);
    if (present) this.presentFrame();
  }
  presentFrame() {
    if (this.display) {
      this.display.globalCompositeOperation = 'copy';
      this.display.drawImage(this.renderer.domElement, 0, 0);
    }
  }
  thumbnail() {
    const camera = this.camera.clone();
    camera.aspect = 1.16;
    camera.updateProjectionMatrix();
    const box = new T.Box3().setFromObject(this.figure);
    const size = box.getSize(new T.Vector3());
    const center = box.getCenter(new T.Vector3());
    const flat = size.z > size.y;
    const d = Math.max(size.y, size.x * 0.9, size.z * 0.94) * 2.58;
    const angle = flat ? new T.Vector3(1, 0.85, 0.41) : new T.Vector3(-0.56, 0.16, 0.82);
    camera.position.copy(center).addScaledVector(angle.normalize(), d);
    camera.lookAt(center);
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(240, 208, false);
    this.renderer.render(this.scene, camera);
    return this.renderer.domElement.toDataURL();
  }
}
