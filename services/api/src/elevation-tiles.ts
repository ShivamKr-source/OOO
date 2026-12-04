import { PNG } from 'pngjs';
import type { OsmBbox, OsmFeature } from './osm.js';

const TERRAIN_SOURCE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const TILE_SIZE = 256;
const TILE_LIMIT = 6;
const TILE_BYTE_LIMIT = 400_000;
const TILE_TIMEOUT_MS = 5_000;
const PIXEL_STEP = 4;
const CONTOUR_STEP_METERS = 20;
const SEGMENT_LIMIT = 12_000;
const MAX_LATITUDE = 85.05112878;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

type Point = [longitude: number, latitude: number];
type Tile = { z: number; x: number; y: number };
type Grid = { columns: number[]; rows: number[]; heights: Float32Array; minimum: number; maximum: number };

export function terrariumHeight(red: number, green: number, blue: number) {
  return red * 256 + green + blue / 256 - 32768;
}

function mercatorPixels(longitude: number, latitude: number, zoom: number): [x: number, y: number] {
  const size = TILE_SIZE * 2 ** zoom;
  return [(longitude + 180) / 360 * size,
    (1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * size];
}

function geographicPoint(x: number, y: number, zoom: number): Point {
  const size = TILE_SIZE * 2 ** zoom;
  return [(x + .5) / size * 360 - 180,
    Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + .5) / size))) * 180 / Math.PI];
}

export function terrainTiles(bounds: OsmBbox): Tile[] {
  const [west, south, east, north] = bounds;
  if (!bounds.every(Number.isFinite) || west < -180 || east > 180 ||
      south < -MAX_LATITUDE || north > MAX_LATITUDE || east <= west || north <= south ||
      east - west > .100001 || north - south > .100001) return [];

  for (let z = 13; z >= 10; z--) {
    const [left, top] = mercatorPixels(west, north, z);
    const [right, bottom] = mercatorPixels(east, south, z);
    const maximum = 2 ** z - 1;
    const tileAt = (coordinate: number) => Math.max(0, Math.min(maximum, Math.floor(coordinate / TILE_SIZE)));
    const [firstX, firstY, lastX, lastY] = [tileAt(left), tileAt(top), tileAt(right - 1e-6), tileAt(bottom - 1e-6)];
    if ((lastX - firstX + 1) * (lastY - firstY + 1) > TILE_LIMIT) continue;
    const tiles: Tile[] = [];
    for (let x = firstX; x <= lastX; x++) {
      for (let y = firstY; y <= lastY; y++) tiles.push({ z, x, y });
    }
    return tiles;
  }
  return [];
}

async function readTerrainTile(tile: Tile, fetcher: typeof fetch) {
  try {
    const response = await fetcher(`${TERRAIN_SOURCE}/${tile.z}/${tile.x}/${tile.y}.png`, {
      headers: { Accept: 'image/png' },
      signal: AbortSignal.timeout(TILE_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) return;
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > TILE_BYTE_LIMIT) return;
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const bytes = Buffer.concat(chunks, length);
    // Limit allocations before handing unknown PNG bytes to the decoder.
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
        bytes.toString('ascii', 12, 16) !== 'IHDR' ||
        bytes.readUInt32BE(16) !== TILE_SIZE || bytes.readUInt32BE(20) !== TILE_SIZE) return;
    const { data } = PNG.sync.read(bytes);
    return data;
  } catch {
    // A missing elevation tile should leave the vector map usable.
    return undefined;
  }
}

function sampleAxis(start: number, finish: number, firstTile: number, lastTile: number) {
  const first = Math.max(Math.floor(start / PIXEL_STEP) * PIXEL_STEP, firstTile * TILE_SIZE);
  const last = Math.min(Math.ceil(finish / PIXEL_STEP) * PIXEL_STEP, (lastTile + 1) * TILE_SIZE - 1);
  const positions: number[] = [];
  for (let i = first; i < last; i += PIXEL_STEP) positions.push(i);
  positions.push(last);
  return positions;
}

function elevationGrid(bounds: OsmBbox, tiles: Tile[], rasters: (Buffer | undefined)[]): Grid {
  const [{ z, x: firstX, y: firstY }, { x: lastX, y: lastY }] = [tiles[0], tiles.at(-1)!];
  const [west, south, east, north] = bounds;
  const [left, top] = mercatorPixels(west, north, z);
  const [right, bottom] = mercatorPixels(east, south, z);
  const columns = sampleAxis(left, right, firstX, lastX);
  const rows = sampleAxis(top, bottom, firstY, lastY);
  const heights = new Float32Array(columns.length * rows.length).fill(NaN);
  const tileRows = lastY - firstY + 1;
  let minimum = Infinity;
  let maximum = -Infinity;

  rows.forEach((row, rowIndex) => {
    columns.forEach((column, columnIndex) => {
      const raster = rasters[(Math.floor(column / TILE_SIZE) - firstX) * tileRows + Math.floor(row / TILE_SIZE) - firstY];
      if (!raster) return;
      const offset = ((row % TILE_SIZE) * TILE_SIZE + column % TILE_SIZE) * 4;
      if (!raster[offset + 3]) return;
      const height = terrariumHeight(raster[offset], raster[offset + 1], raster[offset + 2]);
      if (height < -11_000 || height > 9_000) return;
      heights[rowIndex * columns.length + columnIndex] = height;
      minimum = Math.min(minimum, height);
      maximum = Math.max(maximum, height);
    });
  });
  return { columns, rows, heights, minimum, maximum };
}

function contourSegments(grid: Grid, zoom: number, interval: number) {
  const { columns, rows, heights } = grid;
  const segments = new Map<number, Point[][]>();
  let count = 0;
  for (let row = 0; row < rows.length - 1; row++) {
    for (let column = 0; column < columns.length - 1; column++) {
      const index = row * columns.length + column;
      const corners = [heights[index], heights[index + 1], heights[index + columns.length + 1], heights[index + columns.length]];
      if (!corners.every(Number.isFinite)) continue;
      const minimum = Math.min(...corners);
      const maximum = Math.max(...corners);
      const [left, right, top, bottom] = [columns[column], columns[column + 1], rows[row], rows[row + 1]];
      const points = [[left, top], [right, top], [right, bottom], [left, bottom]];
      for (let level = Math.ceil(minimum / interval) * interval; level < maximum; level += interval) {
        const crossings: Point[] = [];
        for (let edge = 0; edge < 4; edge++) {
          const next = (edge + 1) % 4;
          if ((corners[edge] > level) === (corners[next] > level)) continue;
          const fraction = (level - corners[edge]) / (corners[next] - corners[edge]);
          crossings.push(geographicPoint(
            points[edge][0] + fraction * (points[next][0] - points[edge][0]),
            points[edge][1] + fraction * (points[next][1] - points[edge][1]), zoom,
          ));
        }
        if (crossings.length === 4) {
          const centerAbove = corners.reduce((sum, height) => sum + height, 0) / 4 > level;
          if (centerAbove !== (corners[0] > level)) crossings.unshift(crossings.pop()!);
        }
        for (let i = 0; i + 1 < crossings.length; i += 2) {
          const a = crossings[i];
          const b = crossings[i + 1];
          if (a[0] === b[0] && a[1] === b[1]) continue;
          if (++count > SEGMENT_LIMIT) return;
          const lines = segments.get(level);
          if (lines) lines.push([a, b]);
          else segments.set(level, [[a, b]]);
        }
      }
    }
  }
  return segments;
}

export async function loadTerrainContours(bounds: OsmBbox, fetcher: typeof fetch): Promise<OsmFeature[]> {
  const tiles = terrainTiles(bounds);
  if (!tiles.length) return [];
  const rasters = await Promise.all(tiles.map((tile) => readTerrainTile(tile, fetcher)));
  if (!rasters.some(Boolean)) return [];
  const grid = elevationGrid(bounds, tiles, rasters);
  const relief = grid.maximum - grid.minimum;
  if (!Number.isFinite(relief) || relief < CONTOUR_STEP_METERS) return [];

  const [{ z, x, y }] = tiles;
  // Steep areas use wider elevation intervals to keep the map legible and bounded.
  let interval = CONTOUR_STEP_METERS * 2 ** Math.max(0, Math.ceil(Math.log2(relief / (48 * CONTOUR_STEP_METERS))));
  let segments = contourSegments(grid, z, interval);
  while (!segments && interval <= relief) {
    interval *= 2;
    segments = contourSegments(grid, z, interval);
  }
  if (!segments) return [];
  return [...segments.entries()].sort(([a], [b]) => a - b).map(([elevation, coordinates]) => ({
    type: 'Feature' as const,
    id: `dem-${z}-${x}-${y}-${elevation}`,
    properties: { kind: 'contour' as const, elevation },
    geometry: { type: 'MultiLineString' as const, coordinates },
  }));
}
