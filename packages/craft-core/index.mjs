export const GRID = 48;
export const TABLE_Y = 2;
export const MAX_OPERATIONS = 500;
export const MAX_POINTS_PER_OPERATION = 64;
export const MAX_TOTAL_POINTS = 2400;

const AREA = GRID * GRID;
const WORK_VOLUME = AREA * GRID;
const UNITS_PER_VOXEL = 16;
const FIELD_LIMIT = 2 * UNITS_PER_VOXEL;
const materialIds = new Set(['wood', 'water', 'rock']);
const primitives = new Set(['block', 'sphere', 'cylinder']);
const brushes = new Set(['add', 'carve', 'smooth']);
const brushOffsets = new Map();
const blankFields = new Map();

function inRange(value, low, high) {
  return Number.isInteger(value) && value >= low && value <= high;
}

export function decodeDraft(raw) {
  if (!raw || raw.formatVersion !== 1 || !materialIds.has(raw.material) ||
      !primitives.has(raw.primitive) || !Array.isArray(raw.operations) ||
      raw.operations.length > MAX_OPERATIONS) {
    throw new TypeError('Choose a supported material, blank, and draft version.');
  }

  let pointsUsed = 0;
  const operations = raw.operations.map((item) => {
    if (!item || !brushes.has(item.tool) || !inRange(item.radius, 1, 8) ||
        !Array.isArray(item.points) || !inRange(item.points.length, 1, MAX_POINTS_PER_OPERATION)) {
      throw new TypeError('Each stroke needs a supported brush, size and point count.');
    }
    pointsUsed += item.points.length;
    if (pointsUsed > MAX_TOTAL_POINTS) throw new TypeError('The draft has too many brush points.');
    const points = item.points.map((point) => {
      if (!Array.isArray(point) || point.length !== 3 || !point.every((axis) => inRange(axis, 0, GRID - 1))) {
        throw new TypeError('Brush points must fall inside the work volume.');
      }
      return [...point];
    });
    return { tool: item.tool, radius: item.radius, points };
  });
  return { formatVersion: 1, material: raw.material, primitive: raw.primitive, operations };
}

export function volumeIndex(x, y, z) {
  return x + y * GRID + z * AREA;
}

// Fields are signed, fixed-point distances in sixteenths of a voxel. Positive
// distances are outside. The editable band is clipped at two voxels.
function distance2(valueSquared) {
  return Math.round(Math.sqrt(valueSquared * (UNITS_PER_VOXEL / 2) ** 2));
}

function clampDistance(value) {
  return Math.max(-FIELD_LIMIT, Math.min(FIELD_LIMIT, value));
}

function boxDistance(x, y, z) {
  const dx = Math.abs(2 * x - 47) - 24;
  const dy = Math.abs(2 * y - 19) - 16;
  const dz = Math.abs(2 * z - 47) - 20;
  const outside = distance2(Math.max(0, dx) ** 2 + Math.max(0, dy) ** 2 + Math.max(0, dz) ** 2);
  return outside + Math.min(0, Math.max(dx, dy, dz)) * (UNITS_PER_VOXEL / 2);
}

function blankField(primitive) {
  if (!primitives.has(primitive)) throw new TypeError('Choose a supported starting blank.');
  const cached = blankFields.get(primitive);
  if (cached) return cached.slice();
  const field = new Int16Array(WORK_VOLUME).fill(FIELD_LIMIT);
  const half = UNITS_PER_VOXEL / 2;
  for (let z = 0; z < GRID; z++) {
    for (let y = TABLE_Y; y < GRID; y++) {
      for (let x = 0; x < GRID; x++) {
        const horizontal = (2 * x - 47) ** 2 + (2 * z - 47) ** 2;
        const height = 2 * y - 30;
        const distance = primitive === 'block'
          ? boxDistance(x, y, z)
          : primitive === 'sphere'
            ? distance2(horizontal + height ** 2) - 27 * half
            : Math.max(distance2(horizontal) - 24 * half, (Math.abs(2 * y - 24) - 21) * half);
        field[volumeIndex(x, y, z)] = clampDistance(distance);
      }
    }
  }
  blankFields.set(primitive, field);
  return field.slice();
}

function occupancy(field) {
  const volume = new Uint8Array(field.length);
  for (let i = 0; i < field.length; i++) volume[i] = Number(field[i] <= 0);
  return volume;
}

export function makeBlank(primitive) {
  return occupancy(blankField(primitive));
}

function offsetsFor(radius) {
  if (brushOffsets.has(radius)) return brushOffsets.get(radius);
  const offsets = [];
  const range = radius + FIELD_LIMIT / UNITS_PER_VOXEL;
  for (let z = -range; z <= range; z++) {
    for (let y = -range; y <= range; y++) {
      for (let x = -range; x <= range; x++) {
        const distance = distance2(4 * (x * x + y * y + z * z)) - radius * UNITS_PER_VOXEL;
        if (distance <= FIELD_LIMIT) offsets.push([x, y, z, distance]);
      }
    }
  }
  brushOffsets.set(radius, offsets);
  return offsets;
}

function smoother(source, index, x, y, z) {
  const center = source[index];
  // Samples and rounding are defined once for the whole stroke. Ties round
  // towards positive infinity, consistently in Node and the browser.
  const sum = center +
    (x > 0 ? source[index - 1] : FIELD_LIMIT) + (x < GRID - 1 ? source[index + 1] : FIELD_LIMIT) +
    (y > TABLE_Y ? source[index - GRID] : center) + (y < GRID - 1 ? source[index + GRID] : FIELD_LIMIT) +
    (z > 0 ? source[index - AREA] : FIELD_LIMIT) + (z < GRID - 1 ? source[index + AREA] : FIELD_LIMIT);
  return Math.round(sum / 7);
}

function applyFieldOperation(field, operation) {
  const source = operation.tool === 'smooth' ? field.slice() : null;
  const offsets = offsetsFor(operation.radius);
  for (const [pointX, pointY, pointZ] of operation.points) {
    for (const [dx, dy, dz, brush] of offsets) {
      const x = pointX + dx;
      const y = pointY + dy;
      const z = pointZ + dz;
      if (x < 0 || x >= GRID || y < TABLE_Y || y >= GRID || z < 0 || z >= GRID) continue;
      const index = volumeIndex(x, y, z);
      if (source) {
        if (brush <= 0) field[index] = smoother(source, index, x, y, z);
      } else {
        const distance = operation.tool === 'add' ? Math.min(field[index], brush) : Math.max(field[index], 1 - brush);
        field[index] = clampDistance(distance);
      }
    }
  }
}

export function replay(draft) {
  const field = blankField(draft.primitive);
  for (const operation of draft.operations) applyFieldOperation(field, operation);
  return occupancy(field);
}

export function shapeStats(volume) {
  let occupied = 0;
  let surfaceFaces = 0;
  const silhouette = new Array(AREA).fill('0');
  const min = [GRID, GRID, GRID];
  const max = [0, 0, 0];
  for (let z = 0; z < GRID; z++) {
    for (let y = TABLE_Y; y < GRID; y++) {
      for (let x = 0; x < GRID; x++) {
        const index = volumeIndex(x, y, z);
        if (!volume[index]) continue;
        occupied++;
        silhouette[y * GRID + x] = '1';
        min[0] = Math.min(min[0], x); max[0] = Math.max(max[0], x);
        min[1] = Math.min(min[1], y); max[1] = Math.max(max[1], y);
        min[2] = Math.min(min[2], z); max[2] = Math.max(max[2], z);
        surfaceFaces += Number(x === 0 || !volume[index - 1]) + Number(x === GRID - 1 || !volume[index + 1]) +
          Number(y === TABLE_Y || !volume[index - GRID]) + Number(y === GRID - 1 || !volume[index + GRID]) +
          Number(z === 0 || !volume[index - AREA]) + Number(z === GRID - 1 || !volume[index + AREA]);
      }
    }
  }
  return { occupied, surfaceFaces, bounds: { min: occupied ? min : [0, 0, 0], max }, silhouette: silhouette.join('') };
}
