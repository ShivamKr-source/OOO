import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import type { OsmBbox, OsmFeature, OsmMapData } from './osm.js';

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const TILE_TEMPLATE = /^https:\/\/tiles\.openfreemap\.org\/planet\/\d{8}_\d{6}_pt\/\{z\}\/\{x\}\/\{y\}\.pbf$/;
const MAP_LIMIT = 20;
const PARALLEL_TILES = 3;
const UNCOMPRESSED_TILE_LIMIT = 1_250_000;
const USER_AGENT = 'FieldAtlas/1.0 (user-requested local maps)';
const ATTRIBUTIONS = [
  { label: '© OpenStreetMap contributors', url: 'https://www.openstreetmap.org/copyright' },
  { label: '© OpenMapTiles', url: 'https://openmaptiles.org/' },
  { label: 'OpenFreeMap', url: 'https://openfreemap.org/' },
];
const ROAD_CLASSES = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track', 'path']);
const WATERWAY_CLASSES = new Set(['river', 'canal', 'stream']);

interface Tile { z: number; x: number; y: number }
let tilejsonCache: { promise: Promise<string>; expires: number } | undefined;
let activeTileRequests = 0;
const waitingTiles: (() => void)[] = [];

function tilePosition(lon: number, lat: number, z: number) {
  const n = 2 ** z;
  const x = Math.floor((lon + 180) / 360 * n);
  const y = Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n);
  return [x, y] as const;
}

export function districtTiles(bounds: OsmBbox): Tile[] {
  const [west, south, east, north] = bounds;
  if (south < -85.05 || north > 85.05) throw new Error('Outside Web Mercator coverage.');
  for (let z = 14; z >= 10; z--) {
    const [firstX, firstY] = tilePosition(west, north, z);
    const [lastX, lastY] = tilePosition(east - 1e-10, south + 1e-10, z);
    if ((lastX - firstX + 1) * (lastY - firstY + 1) > MAP_LIMIT) continue;
    const tiles: Tile[] = [];
    for (let x = firstX; x <= lastX; x++) {
      for (let y = firstY; y <= lastY; y++) tiles.push({ z, x, y });
    }
    return tiles;
  }
  throw new Error('Too many map tiles for one district.');
}

async function request(fetcher: typeof fetch, url: string, accept: string) {
  return fetcher(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: accept },
    signal: AbortSignal.timeout(6500),
    redirect: 'error',
  });
}

async function readBytes(response: Response, maximum: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Map source response was empty.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) throw new Error('Map source response was too large.');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function readTileTemplate(fetcher: typeof fetch) {
  const response = await request(fetcher, TILEJSON_URL, 'application/json');
  if (!response.ok) throw new Error('Map source metadata was unavailable.');
  const bytes = await readBytes(response, 65_536);
  const metadata = JSON.parse(new TextDecoder().decode(bytes)) as { tiles?: string[] };
  const template = metadata.tiles?.[0];
  if (typeof template !== 'string' || !TILE_TEMPLATE.test(template)) {
    throw new Error('Unrecognized map source metadata.');
  }
  return template;
}

function tileTemplate(fetcher: typeof fetch) {
  if (fetcher !== fetch) return readTileTemplate(fetcher);
  if (tilejsonCache && tilejsonCache.expires > Date.now()) return tilejsonCache.promise;
  const promise = readTileTemplate(fetcher).catch((error) => {
    if (tilejsonCache?.promise === promise) tilejsonCache = undefined;
    throw error;
  });
  tilejsonCache = { promise, expires: Date.now() + 15 * 60_000 };
  return promise;
}

function kindFor(layer: string, properties: Record<string, unknown>): OsmFeature['properties']['kind'] | undefined {
  const classification = String(properties.class);
  const subclass = String(properties.subclass);
  if (layer === 'landcover' && (classification === 'wood' || ['forest', 'wood'].includes(subclass))) return 'forest';
  if (layer === 'park' || layer === 'landcover' && ['garden', 'park', 'recreation_ground'].includes(subclass)) return 'park';
  if (layer === 'water' || layer === 'waterway' && WATERWAY_CLASSES.has(classification) &&
      properties.brunnel !== 'tunnel') return 'water';
  if (layer === 'building') return 'building';
  if (layer === 'transportation' && ROAD_CLASSES.has(classification)) return 'road';
  return undefined;
}

export function waterwayWidth(kind: string) {
  return kind === 'river' ? 9 : kind === 'canal' ? 6 : 3;
}

export function vectorFeatures(bytes: Uint8Array, tile: Tile): OsmFeature[] {
  const { z, x, y } = tile;
  const tiles = new VectorTile(new Pbf(bytes)).layers;
  const result: OsmFeature[] = [];
  for (const key of ['park', 'landcover', 'water', 'waterway', 'transportation', 'building']) {
    const layer = tiles[key];
    for (let index = 0; layer && index < layer.length; index++) {
      const feature = layer.feature(index);
      const kind = kindFor(key, feature.properties);
      // Vector tiles use 1 for points, 2 for lines, and 3 for polygons.
      if (!kind || feature.type !== 3 && (feature.type !== 2 || kind !== 'road' && kind !== 'water')) continue;
      const geometry = feature.toGeoJSON(x, y, z).geometry;
      if (!geometry) continue;
      const id = `ofm-${z}-${x}-${y}-${key}-${index}`;
      const properties: OsmFeature['properties'] = { kind };
      if (key === 'waterway') properties.width = waterwayWidth(String(feature.properties.class));
      if (kind === 'road') {
        const classification = String(feature.properties.class);
        properties.width = ['motorway', 'trunk', 'primary'].includes(classification) ? 10
          : ['secondary', 'tertiary', 'minor'].includes(classification) ? 6
          : ['service', 'track'].includes(classification) ? 4 : 2;
      }
      if (kind === 'building' && typeof feature.properties.render_height === 'number' &&
          Number.isFinite(feature.properties.render_height)) {
        properties.height = Math.max(0, Math.min(500, feature.properties.render_height));
      }
      if (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon' ||
          geometry.type === 'LineString' || geometry.type === 'MultiLineString') {
        result.push({ type: 'Feature', id, properties, geometry: geometry as OsmFeature['geometry'] });
      }
    }
  }
  return result;
}

async function readTile(fetcher: typeof fetch, template: string, tile: Tile) {
  if (activeTileRequests < PARALLEL_TILES) activeTileRequests++;
  else await new Promise<void>((resolve) => waitingTiles.push(resolve));
  try {
    const url = template.replace('{z}', String(tile.z)).replace('{x}', String(tile.x)).replace('{y}', String(tile.y));
    const response = await request(fetcher, url, 'application/vnd.mapbox-vector-tile');
    if (response.status === 404 || response.status === 204) return [];
    if (!response.ok) throw new Error('Map source tile was unavailable.');
    const bytes = await readBytes(response, UNCOMPRESSED_TILE_LIMIT);
    return bytes.length ? vectorFeatures(bytes, tile) : [];
  } finally {
    const next = waitingTiles.shift();
    if (next) next();
    else activeTileRequests--;
  }
}

export async function loadOpenFreeMap(bounds: OsmBbox, fetcher: typeof fetch): Promise<OsmMapData> {
  const tiles = districtTiles(bounds);
  const template = await tileTemplate(fetcher);
  const features: OsmFeature[] = [];
  for (let offset = 0; offset < tiles.length; offset += PARALLEL_TILES) {
    const batch = tiles.slice(offset, offset + PARALLEL_TILES);
    const data = await Promise.all(batch.map((tile) => readTile(fetcher, template, tile)));
    for (const tileFeatures of data) for (const feature of tileFeatures) features.push(feature);
  }
  return {
    features,
    fetchedAt: new Date().toISOString(),
    sourceTimestamp: null,
    attribution: ATTRIBUTIONS[0].label,
    attributionUrl: ATTRIBUTIONS[0].url,
    attributions: ATTRIBUTIONS,
  };
}
