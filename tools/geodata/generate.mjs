import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../services/api/package.json', import.meta.url));
const { cellToBoundary, cellToLatLng, gridDisk, latLngToCell } = require('h3-js');
const resolution = 10;
const origin = latLngToCell(37.4225, -122.086, resolution);
const lngLat = ([lat, lng]) => [lng, lat];
const center = (cell) => lngLat(cellToLatLng(cell));

function eastNeighbor(cell) {
  return gridDisk(cell, 1)
    .filter((neighbor) => neighbor !== cell)
    .sort((a, b) => center(b)[0] - center(a)[0])[0];
}

const middle = eastNeighbor(origin);
const east = eastNeighbor(middle);
const expectedCells = [origin, middle, east];
const [a, b, c] = expectedCells.map(center);

function between(from, to, fraction) {
  return from.map((coordinate, index) => coordinate + (to[index] - coordinate) * fraction);
}

function offset([lng, lat], eastM, northM) {
  return [lng + eastM / (111_320 * Math.cos(lat * Math.PI / 180)), lat + northM / 110_540];
}

function polygon(id, kind, around, offsets, properties = {}) {
  const coordinates = offsets.map(([eastM, northM]) => offset(around, eastM, northM));
  return {
    type: 'Feature', id,
    properties: { kind, ...properties },
    geometry: { type: 'Polygon', coordinates: [[...coordinates, coordinates[0]]] },
  };
}

function building(id, around, x, y, width, depth, height) {
  return polygon(id, 'building', around, [[x, y], [x + width, y], [x + width, y + depth], [x, y + depth]], { height });
}

const features = [
  polygon('orchard-park', 'park', a, [[-88, -17], [-66, -53], [33, -55], [64, -23], [46, 35], [-20, 64], [-73, 34]], { name: 'Orchard Park' }),
  polygon('birch-park', 'park', c, [[-25, -50], [74, -62], [87, -22], [61, 9], [22, 20], [-24, -7]], { name: 'Birch Park' }),
  polygon('mirror-pond', 'water', b, [[-36, 1], [-9, -22], [37, -19], [61, 4], [49, 31], [16, 45], [-25, 35]], { name: 'Mirror Pond' }),
  polygon('lantern-way', 'road', a, [[-110, 6], [-27, -8], [49, -2], [118, -18], [215, -11], [286, -8], [405, -21], [406, -26], [286, -13], [215, -16], [118, -23], [49, -7], [-27, -13], [-110, 1]]),
  polygon('mirror-boardwalk', 'road', b, [[-52, -36], [30, -36], [48, -30], [48, -34], [30, -40], [-52, -40]], { name: 'Mirror Pond boardwalk' }),
  polygon('pond-path', 'road', b, [[-55, 12], [-55, 42], [-24, 58], [29, 57], [64, 40], [78, 13], [73, 11], [60, 37], [28, 52], [-22, 53], [-50, 39], [-50, 12]]),
  building('orchard-kiosk', a, 22, 23, 11, 8, 4),
  building('pond-pavilion', b, 25, 49, 15, 8, 6),
  building('atlas-house', c, -23, 31, 27, 20, 18),
  building('east-studio', c, 13, 34, 23, 17, 10),
  building('workroom', c, -36, 12, 16, 10, 8),
  building('corner-house', c, 48, 24, 15, 14, 13),
];

const cellSet = new Set(expectedCells.flatMap((cell) => gridDisk(cell, 2)));
const cells = [...cellSet].sort().map((cellId) => {
  const ring = cellToBoundary(cellId).map(lngLat);
  return { cellId, boundary: [...ring, ring[0]], center: center(cellId) };
});
const points = cells.flatMap(({ boundary }) => boundary);
const lngs = points.map(([lng]) => lng);
const lats = points.map(([, lat]) => lat);
const bbox = [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)];

function fix(elapsedMs, [lng, lat], horizontalAccuracyM = 6) {
  return { elapsedMs, lat, lng, horizontalAccuracyM };
}

const walk = [
  fix(0, between(a, b, -0.32)),
  fix(8_000, between(a, b, -0.28)),
  fix(28_000, a),
  fix(38_000, between(a, b, 0.10)),
  fix(68_000, between(a, b, 0.67)),
  fix(83_000, between(a, b, 0.84)),
  fix(113_000, between(b, c, 0.60)),
  fix(128_000, between(b, c, 0.78)),
];

const firstRevealSeq = 4;
for (const [index, cell] of expectedCells.entries()) {
  const seq = firstRevealSeq + index * 2;
  for (const { lat, lng } of walk.slice(seq - 2, seq)) {
    if (latLngToCell(lat, lng, resolution) !== cell) throw new Error('Fixture sample is outside its expected H3 cell');
  }
}

// Start the longer route beyond the standard fixture's captured timestamps so
// accelerated replay can follow that route without overlapping its credit windows.
const gatheringOffset = 150_000;
const atOffset = (sample, offset = 0) => ({ ...sample, elapsedMs: sample.elapsedMs + gatheringOffset + offset });
const orchardDwell = Array.from({ length: 5 }, (_, index) => atOffset(walk[3], (index + 1) * 30_000));
const shoreStart = orchardDwell.at(-1).elapsedMs + 30_000;
const boardwalk = [-24, -7, 10].map((x, index) => fix(shoreStart + index * 30_000, offset(b, x, -38)));
const ridgeStart = boardwalk.at(-1).elapsedMs + 30_000;
const ridge = [walk[6], walk[7]].map((sample, index) => ({ ...sample, elapsedMs: ridgeStart + index * 15_000 }));
const ridgeDwell = Array.from({ length: 4 }, (_, index) => ({
  ...ridge[1], elapsedMs: ridge[1].elapsedMs + (index + 1) * 30_000,
}));
const gathering = [
  ...walk.slice(0, 4).map((sample) => atOffset(sample)),
  ...orchardDwell,
  ...boardwalk,
  ...ridge,
  ...ridgeDwell,
];

const traces = {
  walk, gathering, firstRevealSeq, expectedCells,
  jitter: [0, 10_000, 20_000, 30_000, 40_000].map((time, i) => fix(time, offset(a, i % 2 ? -3 : 4, i))),
  invalidAccuracy: walk.map((sample) => ({ ...sample, horizontalAccuracyM: 80 })),
  gap: [...walk.slice(0, 3), fix(94_000, a), fix(104_000, between(a, b, 0.05)), fix(114_000, between(a, b, 0.10))],
  jump: [...walk.slice(0, 2), fix(9_000, c), fix(19_000, between(c, b, 0.03)), fix(29_000, c)],
};

function write(name, data) {
  writeFileSync(new URL(`../../fixtures/${name}.json`, import.meta.url), JSON.stringify(data, null, 2) + '\n');
}

write('district', {
  id: 'willowmere', name: 'Willowmere District', bbox, resolution, styleVersion: 'fixture-v1',
  attribution: 'Field Atlas synthetic district', features, cells,
});
write('walks', traces);
