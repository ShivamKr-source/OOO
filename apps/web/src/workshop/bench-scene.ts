import * as THREE from 'three';
import { GRID, volumeIndex } from '../../../../packages/craft-core/index.mjs';
import type { Brush, Material, Point } from '../../../../packages/craft-core/index.mjs';

export type View = { yaw: number; pitch: number; zoom: number };

export interface BenchScene {
  setPiece(volume: Uint8Array, material: Material): void;
  setView(view: View): void;
  setTarget(point: Point | null, brush: Brush, radius: number): void;
  setPreference(leftHanded: boolean, reducedMotion: boolean): void;
  pick(x: number, y: number): Point | null;
  dispose(): void;
}

export const INITIAL_VIEW: View = { yaw: -0.36, pitch: 0.59, zoom: 1 };

const VOXEL = 0.11;
const CENTER = GRID / 2;
const INK = 0x182824;
const materialColors: Record<Material, number> = { wood: 0xce8f52, rock: 0x9ca99b, water: 0x83bcae };
const brushColors: Record<Brush, number> = { add: 0xdce9a4, carve: 0xe49574, smooth: 0xb4d3cb };

function gridToWorld(point: Point): THREE.Vector3 {
  return new THREE.Vector3((point[0] + 0.5 - CENTER) * VOXEL, (point[1] + 0.5) * VOXEL, (point[2] + 0.5 - CENTER) * VOXEL);
}

function worldToGrid(point: THREE.Vector3): Point {
  return [point.x / VOXEL + CENTER, point.y / VOXEL, point.z / VOXEL + CENTER].map(
    (value) => Math.max(0, Math.min(GRID - 1, Math.floor(value))),
  ) as Point;
}

function targetCamera(camera: THREE.PerspectiveCamera, view: View) {
  const distance = 9.6 / view.zoom;
  const plane = Math.cos(view.pitch) * distance;
  camera.position.set(Math.sin(view.yaw) * plane, Math.sin(view.pitch) * distance + 0.92, Math.cos(view.yaw) * plane);
  camera.lookAt(0, 0.92, 0);
  camera.updateMatrixWorld();
}

export function surfaceGeometry(volume: Uint8Array) {
  const positions: number[] = [];
  const normals: number[] = [];
  const uv: number[] = [];
  const faces: number[] = [];
  const point = [0, 0, 0];
  const mask = new Int8Array(GRID * GRID);

  for (let axis = 0; axis < 3; axis++) {
    const across = (axis + 1) % 3;
    const up = (axis + 2) % 3;
    for (let slice = -1; slice < GRID; slice++) {
      for (let row = 0; row < GRID; row++) {
        point[up] = row;
        for (let column = 0; column < GRID; column++) {
          point[across] = column;
          point[axis] = slice;
          const near = slice >= 0 && volume[volumeIndex(point[0], point[1], point[2])] > 0;
          point[axis]++;
          const far = slice + 1 < GRID && volume[volumeIndex(point[0], point[1], point[2])] > 0;
          mask[row * GRID + column] = near === far ? 0 : near ? 1 : -1;
        }
      }

      for (let row = 0; row < GRID; row++) {
        for (let column = 0; column < GRID;) {
          const sign = mask[row * GRID + column];
          if (!sign) {
            column++;
            continue;
          }
          let width = 1;
          while (column + width < GRID && mask[row * GRID + column + width] === sign) width++;
          let height = 1;
          grow: for (; row + height < GRID; height++) {
            for (let offset = 0; offset < width; offset++) {
              if (mask[(row + height) * GRID + column + offset] !== sign) break grow;
            }
          }

          const start = positions.length / 3;
          const normal = [0, 0, 0];
          normal[axis] = sign;
          for (const [x, y] of [[column, row], [column + width, row], [column + width, row + height], [column, row + height]]) {
            point[axis] = slice + 1;
            point[across] = x;
            point[up] = y;
            positions.push((point[0] - CENTER) * VOXEL, point[1] * VOXEL, (point[2] - CENTER) * VOXEL);
            normals.push(...normal);
            uv.push((point[0] + point[2] * 0.18) / 24, (point[1] + point[2] * 0.63) / 17);
          }
          if (sign === 1) faces.push(start, start + 1, start + 2, start, start + 2, start + 3);
          else faces.push(start, start + 2, start + 1, start, start + 3, start + 2);
          for (let line = 0; line < height; line++) {
            mask.fill(0, (row + line) * GRID + column, (row + line) * GRID + column + width);
          }
          column += width;
        }
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(faces);
  return geometry;
}

function solid(geometry: THREE.BufferGeometry, color: number, metalness = 0) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.72, metalness }));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function cylinder(top: number, bottom: number, height: number, color: number, sides = 20) {
  return solid(new THREE.CylinderGeometry(top, bottom, height, sides), color);
}

function rings(radius: number, color: number, height: number) {
  const marks = new THREE.Group();
  const band = new THREE.Mesh(new THREE.RingGeometry(radius - 0.012, radius, 100), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.62 }));
  band.rotateX(-Math.PI / 2);
  band.position.y = height;
  marks.add(band);
  for (let i = 0; i < 40; i++) {
    const angle = i * Math.PI * 2 / 40;
    const length = i % 5 === 0 ? 0.115 : 0.055;
    const tick = new THREE.Mesh(new THREE.PlaneGeometry(0.009, length), band.material);
    tick.rotation.set(-Math.PI / 2, 0, -angle);
    tick.position.set(Math.sin(angle) * (radius + 0.08), height, Math.cos(angle) * (radius + 0.08));
    marks.add(tick);
  }
  return marks;
}

function makeTable(scene: THREE.Scene) {
  const floor = solid(new THREE.PlaneGeometry(180, 180), INK);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.98;
  scene.add(floor);

  const base = cylinder(2.62, 2.38, 0.40, 0x41352a, 48);
  base.position.y = -0.49;
  const rim = cylinder(2.77, 2.61, 0.22, 0x85674a, 48);
  rim.position.y = -0.24;
  const top = cylinder(2.68, 2.76, 0.15, 0xa98a60, 48);
  top.position.y = -0.13;
  const worktop = cylinder(1.81, 1.92, 0.18, 0x506659, 48);
  worktop.position.y = 0.015;
  const gasket = cylinder(1.95, 1.95, 0.045, 0x787957, 48);
  gasket.position.y = -0.018;
  scene.add(base, rim, top, gasket, worktop, rings(2.28, 0xd4b987, -0.051));

  const tray = cylinder(0.36, 0.29, 0.078, 0x504739, 10);
  const insert = cylinder(0.307, 0.30, 0.017, 0x6f654b, 10);
  tray.position.set(-1.86, 0.018, -1.17);
  insert.position.copy(tray.position).add(new THREE.Vector3(0, 0.045, 0));
  scene.add(tray, insert);
  for (const [index, color] of [0xdabc81, 0xc1a775, 0xa47c4c, 0xb89762].entries()) {
    const shaving = solid(new THREE.BoxGeometry(0.12, 0.026, 0.049), color);
    shaving.rotation.y = index * 1.3;
    shaving.position.copy(tray.position).add(new THREE.Vector3(Math.sin(index * 2.5) * 0.15, 0.065, Math.cos(index * 2.5) * 0.15));
    scene.add(shaving);
  }

  const jar = cylinder(0.24, 0.20, 0.37, 0x547569, 12);
  jar.position.set(1.32, 0.135, -1.97);
  const jarRim = cylinder(0.244, 0.244, 0.032, 0x9aab88, 12);
  jarRim.position.copy(jar.position).add(new THREE.Vector3(0, 0.177, 0));
  const jarTop = cylinder(0.183, 0.19, 0.012, 0x334c44, 12);
  jarTop.position.copy(jar.position).add(new THREE.Vector3(0, 0.195, 0));
  scene.add(jar, jarRim, jarTop);
}

function makeHands() {
  const hand = new THREE.Group();
  const skin = 0xbf805d;
  const palm = solid(new THREE.SphereGeometry(0.25, 9, 6), skin);
  palm.scale.set(1.15, 0.52, 1.42);
  const sleeve = solid(new THREE.CapsuleGeometry(0.22, 0.49, 3, 9), 0x435b4d);
  sleeve.rotation.x = Math.PI / 2;
  sleeve.position.set(0.01, 0.046, -0.55);
  const cuff = cylinder(0.225, 0.228, 0.13, 0x667462, 9);
  cuff.rotation.x = Math.PI / 2;
  cuff.position.set(0, 0.044, -0.263);
  hand.add(palm, sleeve, cuff);

  for (let finger = 0; finger < 4; finger++) {
    const length = [0.29, 0.36, 0.33, 0.25][finger];
    const digit = solid(new THREE.CapsuleGeometry(0.063, length, 3, 7), skin);
    digit.rotation.x = Math.PI / 2.14;
    digit.position.set((finger - 1.5) * 0.115, -0.013, 0.28);
    hand.add(digit);
  }
  const thumb = solid(new THREE.CapsuleGeometry(0.077, 0.22, 3, 7), 0xc78965);
  thumb.rotation.set(Math.PI / 2.7, 0, 0.57);
  thumb.position.set(-0.232, -0.046, 0.13);
  hand.add(thumb);
  return hand;
}

function woodGrain() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.fillStyle = '#fff8ed';
  context.fillRect(0, 0, 128, 128);
  for (let band = 0; band < 34; band++) {
    context.beginPath();
    const y = band * 3.9 - 2;
    context.moveTo(0, y);
    context.bezierCurveTo(44, y + 1.7 * Math.sin(band), 84, y - 1.3 * Math.cos(band), 128, y);
    context.strokeStyle = `rgba(121, 62, 24, ${0.025 + (band % 7) * 0.011})`;
    context.lineWidth = band % 4 === 0 ? 1.4 : 0.55;
    context.stroke();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

function makeTool() {
  const tool = new THREE.Group();
  const grip = cylinder(0.086, 0.094, 0.57, 0x694632, 10);
  grip.rotateX(Math.PI / 2);
  grip.position.z = 0.22;
  const ferrule = solid(new THREE.CylinderGeometry(0.066, 0.081, 0.17, 10), 0xd4ab6c, 0.46);
  ferrule.rotateX(Math.PI / 2);
  ferrule.position.z = 0.55;
  const tip = solid(new THREE.BoxGeometry(0.15, 0.042, 0.28), 0xc0c7b7, 0.52);
  tip.position.z = 0.72;
  grip.position.y = -0.10;
  ferrule.position.y = -0.10;
  tip.position.y = -0.10;
  tool.add(grip, ferrule, tip);
  return tool;
}

function disposeScene(scene: THREE.Scene) {
  const materials = new Set<THREE.Material>();
  const geometries = new Set<THREE.BufferGeometry>();
  scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh) && !(object instanceof THREE.LineSegments)) return;
    geometries.add(object.geometry);
    const attached = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of attached) materials.add(material);
  });
  for (const material of materials) material.dispose();
  for (const geometry of geometries) geometry.dispose();
}

export function webglBench(host: HTMLElement, onContextLost: () => void): BenchScene {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(INK);
  scene.fog = new THREE.FogExp2(0x192925, 0.035);
  const camera = new THREE.PerspectiveCamera(37, 1, 0.1, 40);
  targetCamera(camera, INITIAL_VIEW);
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.65));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.21;
  renderer.domElement.setAttribute('aria-hidden', 'true');
  host.appendChild(renderer.domElement);

  const key = new THREE.DirectionalLight(0xffe0ab, 3.15);
  key.position.set(-3.6, 6, 3);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.normalBias = 0.028;
  key.shadow.camera.left = -4.5;
  key.shadow.camera.right = 4.5;
  key.shadow.camera.top = 4.5;
  key.shadow.camera.bottom = -4.5;
  const fill = new THREE.HemisphereLight(0xd0e5de, 0x385344, 1.93);
  const back = new THREE.DirectionalLight(0xa9c9af, 1.3);
  back.position.set(4, 2.4, -4);
  scene.add(key, fill, back);
  makeTable(scene);

  const piece = solid(new THREE.BufferGeometry(), materialColors.wood);
  const pieceMaterial = piece.material;
  const grain = woodGrain();
  scene.add(piece);

  const dominant = makeHands();
  const support = makeHands();
  const tool = makeTool();
  dominant.add(tool);
  scene.add(dominant, support);
  const cursorGeometry = new THREE.SphereGeometry(1, 16, 10);
  const cursorOutline = new THREE.WireframeGeometry(cursorGeometry);
  cursorGeometry.dispose();
  const cursor = new THREE.LineSegments(cursorOutline, new THREE.LineBasicMaterial({ color: brushColors.add, transparent: true, opacity: 0.75, depthTest: false }));
  cursor.visible = false;
  cursor.renderOrder = 10;
  scene.add(cursor);

  const raycaster = new THREE.Raycaster();
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.22);
  const ndc = new THREE.Vector2();
  const aimed = new THREE.Vector3();
  const defaultAim = new THREE.Vector3(0.12, 0.75, 0);
  const handAim = new THREE.Vector3();
  const bracing = new THREE.Vector3();
  let target: THREE.Vector3 | null = null;
  let left = false;
  let still = false;
  let raf: number | null = null;

  const resize = () => {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    camera.aspect = width / height;
    camera.fov = camera.aspect < 1 ? 42 : 37;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    schedule();
  };

  function pose(immediate: boolean) {
    const side = left ? -1 : 1;
    aimed.copy(target ?? defaultAim);
    handAim.set(side * 0.69, 0.30, 0.61).add(aimed);
    if (!target) handAim.set(side * 2.02, 0.43, 0.68);
    bracing.set(-side * 1.76, 0.39, 0.78);
    dominant.position.lerp(handAim, immediate ? 1 : 0.26);
    support.position.lerp(bracing, immediate ? 1 : 0.26);
    dominant.lookAt(aimed);
    support.lookAt(-side * 0.70, 0.66, 0.23);
    dominant.scale.x = side;
    support.scale.x = -side;
  }

  function schedule() {
    if (raf !== null) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      pose(still);
      renderer.render(scene, camera);
      if (!still && dominant.position.distanceToSquared(handAim) + support.position.distanceToSquared(bracing) > 0.00008) schedule();
    });
  }

  pose(true);
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();
  const lost = (event: Event) => {
    event.preventDefault();
    onContextLost();
  };
  renderer.domElement.addEventListener('webglcontextlost', lost);

  return {
    setPiece(volume, material) {
      piece.geometry.dispose();
      piece.geometry = surfaceGeometry(volume);
      pieceMaterial.color.setHex(materialColors[material]);
      const texture = material === 'wood' ? grain : null;
      if (pieceMaterial.map !== texture) {
        pieceMaterial.map = texture;
        pieceMaterial.needsUpdate = true;
      }
      pieceMaterial.roughness = material === 'water' ? 0.37 : 0.72;
      schedule();
    },
    setView(view) {
      targetCamera(camera, view);
      schedule();
    },
    setTarget(point, brush, radius) {
      target = point && gridToWorld(point);
      cursor.visible = Boolean(target);
      if (target) {
        cursor.position.copy(target);
        cursor.scale.setScalar((radius + 0.35) * VOXEL);
        cursor.material.color.setHex(brushColors[brush]);
      }
      schedule();
    },
    setPreference(leftHanded, reducedMotion) {
      left = leftHanded;
      still = reducedMotion;
      schedule();
    },
    pick(x, y) {
      ndc.set(x * 2 - 1, 1 - y * 2);
      raycaster.setFromCamera(ndc, camera);
      const hit = raycaster.intersectObject(piece, false)[0];
      if (hit) {
        const point = hit.point.clone();
        if (hit.face) point.addScaledVector(hit.face.normal, -0.002);
        return worldToGrid(point);
      }
      const tabletop = raycaster.ray.intersectPlane(ground, new THREE.Vector3());
      return tabletop && Math.abs(tabletop.x) <= 2.3 && Math.abs(tabletop.z) <= 2.3
        ? worldToGrid(tabletop)
        : null;
    },
    dispose() {
      observer.disconnect();
      if (raf !== null) cancelAnimationFrame(raf);
      renderer.domElement.removeEventListener('webglcontextlost', lost);
      disposeScene(scene);
      grain?.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}

export function canvasBench(host: HTMLElement): BenchScene {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable');
  canvas.setAttribute('aria-hidden', 'true');
  host.appendChild(canvas);
  const camera = new THREE.PerspectiveCamera(37, 1, 0.1, 40);
  targetCamera(camera, INITIAL_VIEW);

  const piece = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  const ndc = new THREE.Vector2();
  const raycaster = new THREE.Raycaster();
  const tablePlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.22);
  let material: Material = 'wood';
  let point: Point | null = null;
  let brush: Brush = 'add';
  let radius = 1;

  const project = (point3: THREE.Vector3) => {
    const clip = point3.project(camera);
    return [(clip.x + 1) * canvas.width / 2, (1 - clip.y) * canvas.height / 2, clip.z];
  };

  function paint() {
    if (!context) return;
    const gradient = context.createRadialGradient(canvas.width / 2, canvas.height * 0.45, 0, canvas.width / 2, canvas.height * 0.45, Math.max(canvas.width, canvas.height) * 0.65);
    gradient.addColorStop(0, '#3e5349');
    gradient.addColorStop(1, '#182824');
    context.fillStyle = gradient;
    context.fillRect(0, 0, canvas.width, canvas.height);

    for (const [diameter, height, color] of [[2.69, -0.27, '#533e30'], [2.68, -0.06, '#a78961'], [1.84, 0.10, '#516a5a']] as const) {
      context.beginPath();
      for (let step = 0; step <= 64; step++) {
        const angle = step * Math.PI / 32;
        const [x, y] = project(new THREE.Vector3(Math.sin(angle) * diameter, height, Math.cos(angle) * diameter));
        if (step === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      }
      context.fillStyle = color;
      context.fill();
    }

    const positions = piece.geometry.getAttribute('position');
    const normals = piece.geometry.getAttribute('normal');
    const faces: { depth: number; corners: number[][]; tint: string }[] = [];
    if (positions && normals) {
      const eye = new THREE.Vector3();
      const normal = new THREE.Vector3();
      const tint = new THREE.Color(materialColors[material]);
      for (let start = 0; start < positions.count; start += 4) {
        normal.fromBufferAttribute(normals, start);
        eye.copy(camera.position).sub(new THREE.Vector3().fromBufferAttribute(positions, start));
        if (normal.dot(eye) <= 0) continue;
        const corners = [0, 1, 2, 3].map((offset) => project(new THREE.Vector3().fromBufferAttribute(positions, start + offset)));
        const light = 0.45 + normal.y * 0.32 + normal.x * -0.13 + normal.z * 0.07;
        faces.push({ corners, depth: corners.reduce((sum, corner) => sum + corner[2] / 4, 0), tint: tint.clone().multiplyScalar(light).getStyle() });
      }
    }
    faces.sort((a, b) => b.depth - a.depth);
    for (const { corners, tint } of faces) {
      context.beginPath();
      context.moveTo(corners[0][0], corners[0][1]);
      for (const [x, y] of corners.slice(1)) context.lineTo(x, y);
      context.closePath();
      context.fillStyle = tint;
      context.strokeStyle = tint;
      context.lineWidth = 1;
      context.fill();
      context.stroke();
    }

    if (point) {
      const [x, y] = project(gridToWorld(point));
      const [side] = project(gridToWorld([point[0] + radius, point[1], point[2]]));
      context.beginPath();
      context.strokeStyle = new THREE.Color(brushColors[brush]).getStyle();
      context.lineWidth = 2;
      context.arc(x, y, Math.max(3, Math.abs(side - x)), 0, Math.PI * 2);
      context.stroke();
    }
  }

  function resize() {
    const ratio = Math.min(window.devicePixelRatio, 1.65);
    canvas.width = Math.max(1, host.clientWidth * ratio);
    canvas.height = Math.max(1, host.clientHeight * ratio);
    camera.aspect = canvas.width / canvas.height;
    camera.fov = camera.aspect < 1 ? 42 : 37;
    camera.updateProjectionMatrix();
    paint();
  }

  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();
  return {
    setPiece(volume, nextMaterial) {
      material = nextMaterial;
      piece.geometry.dispose();
      piece.geometry = surfaceGeometry(volume);
      paint();
    },
    setView(view) {
      targetCamera(camera, view);
      paint();
    },
    setTarget(nextPoint, nextBrush, nextRadius) {
      point = nextPoint;
      brush = nextBrush;
      radius = nextRadius;
      paint();
    },
    setPreference() {},
    pick(x, y) {
      ndc.set(x * 2 - 1, 1 - y * 2);
      raycaster.setFromCamera(ndc, camera);
      const hit = raycaster.intersectObject(piece, false)[0];
      if (hit) {
        const point3 = hit.point;
        if (hit.face) point3.addScaledVector(hit.face.normal, -0.002);
        return worldToGrid(point3);
      }
      const tabletop = raycaster.ray.intersectPlane(tablePlane, new THREE.Vector3());
      return tabletop && Math.abs(tabletop.x) <= 2.3 && Math.abs(tabletop.z) <= 2.3 ? worldToGrid(tabletop) : null;
    },
    dispose() {
      observer.disconnect();
      piece.geometry.dispose();
      piece.material.dispose();
      canvas.remove();
    },
  };
}
