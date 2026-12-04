import { loadTerrainContours } from './elevation-tiles.js';
import { loadOpenFreeMap, waterwayWidth } from './osm-tiles.js';

// Map licensing and source timestamps travel with the data. Providers get a
// coarse district and never receive a device fix, player ID, or route.
export const OSM_ATTRIBUTION = '© OpenStreetMap contributors';
export const OSM_ATTRIBUTION_URL = 'https://www.openstreetmap.org/copyright';
export const DEFAULT_OVERPASS_ENDPOINT = 'https://overpass-api.de/api/interpreter';

export type OsmBbox = readonly [west: number, south: number, east: number, north: number];
type Position = [longitude: number, latitude: number];
type Kind = 'forest' | 'park' | 'water' | 'road' | 'building' | 'contour';
type RecordValue = Record<string, unknown>;

export interface OsmFeature {
  type: 'Feature';
  id: string;
  properties: { kind: Kind; width?: number; height?: number; name?: string; elevation?: number };
  geometry:
    | { type: 'LineString'; coordinates: Position[] }
    | { type: 'MultiLineString'; coordinates: Position[][] }
    | { type: 'Polygon'; coordinates: Position[][] }
    | { type: 'MultiPolygon'; coordinates: Position[][][] };
}

export interface OsmMapData {
  features: OsmFeature[];
  fetchedAt: string;
  sourceTimestamp: string | null;
  attribution: string;
  attributionUrl: string;
  attributions?: { label: string; url: string }[];
}

export interface OsmLoadOptions {
  endpoint?: string;
  fetcher?: typeof fetch;
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_PUBLIC_DAILY_BYTES = 10 * 1024 * 1024;
const MAX_PUBLIC_DAILY_REQUESTS = 50;
const PUBLIC_REQUEST_INTERVAL_MS = 3000;
const MAX_ELEMENTS = 7300;
const MAX_COORDINATES = 250_000;
const highwayFilter = '^(motorway|trunk|primary|secondary|tertiary)(_link)?$|^(unclassified|residential|living_street|service|pedestrian|track|footway|path|cycleway|steps)$';
const highwayClass = new RegExp(highwayFilter);
const waterways = new Set(['river', 'canal', 'stream']);
const elevationCredit = {
  label: 'Elevation: Mapzen and source providers',
  url: 'https://github.com/tilezen/joerd/blob/master/docs/attribution.md',
};

let publicDay = -1;
let publicRequests = 0;
let publicBytes = 0;
let nextPublicRequestAt = 0;
let publicInFlight = false;
const imports = new Map<string, Promise<OsmMapData>>();

export class OsmSourceError extends Error {}

export function coarseOsmBounds(bounds: OsmBbox): OsmBbox {
  const [west, south, east, north] = bounds;
  if (!bounds.every(Number.isFinite) || west < -180 || east > 180 ||
      south < -90 || north > 90 || east <= west || north <= south ||
      east - west > .050001 || north - south > .050001) {
    throw new OsmSourceError('The map request needs a single local district.');
  }

  // Scale by 20 before rounding. The epsilon keeps the same canonical tile
  // when binary floating point lands just off an exact grid line.
  const lower = (value: number) => Math.floor(value * 20 + 1e-9) / 20;
  const upper = (value: number) => Math.ceil(value * 20 - 1e-9) / 20;
  return [lower(west), lower(south), upper(east), upper(north)];
}

function providerQuery(bounds: OsmBbox) {
  const [west, south, east, north] = coarseOsmBounds(bounds);
  const bbox = `(${[south, west, north, east].map((value) => value.toFixed(2)).join(',')})`;
  const nature = [
    '["natural"~"^(wood|water)$"]',
    '["landuse"~"^(forest|reservoir|basin)$"]',
    '["landcover"="trees"]',
    '["leisure"~"^(park|garden|nature_reserve)$"]',
    '["waterway"="riverbank"]',
  ];
  const area = (filter: string) => `way${filter}${bbox};relation["type"="multipolygon"]${filter}${bbox};`;
  return `[out:json][timeout:8][maxsize:67108864];` +
    `(${nature.map(area).join('')}) -> .nature;.nature out geom 1800;` +
    `way["waterway"~"^(river|canal|stream)$"]["tunnel"!="yes"]${bbox} -> .waterways;.waterways out geom 400;` +
    `way["highway"~"${highwayFilter}"]${bbox} -> .roads;.roads out geom 2000;` +
    `(${area('["building"]')}) -> .buildings;.buildings out geom 3500;`;
}

function record(value: unknown): RecordValue | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordValue : undefined;
}

function featureKind(tags: RecordValue): Kind | undefined {
  if (tags.natural === 'wood' || tags.landuse === 'forest' || tags.landcover === 'trees') return 'forest';
  if (tags.natural === 'water' || tags.waterway === 'riverbank' ||
      tags.landuse === 'reservoir' || tags.landuse === 'basin' ||
      waterways.has(String(tags.waterway)) && tags.tunnel !== 'yes') return 'water';
  if (tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'nature_reserve') return 'park';
  if (typeof tags.building === 'string' && tags.building !== 'no') return 'building';
  if (typeof tags.highway === 'string' && highwayClass.test(tags.highway)) return 'road';
  return undefined;
}

function coords(raw: unknown, budget: { remaining: number }): Position[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  budget.remaining -= raw.length;
  if (budget.remaining < 0) throw new OsmSourceError('The map source exceeded the geometry limit.');
  const result: Position[] = [];
  for (const item of raw) {
    const point = record(item);
    const [lon, lat] = [point?.lon, point?.lat];
    if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return undefined;
    const previous = result.at(-1);
    if (!previous || previous[0] !== lon || previous[1] !== lat) result.push([lon, lat]);
  }
  return result.length >= 2 ? result : undefined;
}

const pointKey = (point: Position) => `${point[0]},${point[1]}`;
const closed = (line: Position[]) => pointKey(line[0]) === pointKey(line.at(-1)!);
const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

function area(ring: Position[]) {
  const [lon, lat] = ring[0];
  let sum = 0;
  for (let index = 1; index < ring.length; index++) {
    const [previous, current] = [ring[index - 1], ring[index]];
    sum += (previous[0] - lon) * (current[1] - lat) - (current[0] - lon) * (previous[1] - lat);
  }
  return sum / 2;
}

function orient(line: Position[], outer: boolean): Position[] | undefined {
  if (line.length < 4 || !closed(line)) return undefined;
  const signedArea = area(line);
  if (Math.abs(signedArea) < 1e-15) return undefined;
  return (signedArea > 0) === outer ? line : [...line].reverse();
}

function stitch(segments: Position[][], outer: boolean) {
  const ends = new Map<string, number[]>();
  segments.forEach((segment, index) => {
    const keys = new Set([pointKey(segment[0]), pointKey(segment.at(-1)!)]);
    for (const key of keys) {
      const indices = ends.get(key);
      if (indices) indices.push(index);
      else ends.set(key, [index]);
    }
  });

  const unused = new Set(segments.keys());
  const rings: Position[][] = [];
  for (const index of unused) {
    unused.delete(index);
    const line = [...segments[index]];
    while (!closed(line)) {
      const endpoint = pointKey(line.at(-1)!);
      const match = ends.get(endpoint)?.find((segment) => unused.has(segment));
      if (match === undefined) break;
      unused.delete(match);
      const segment = segments[match];
      const next = pointKey(segment[0]) === endpoint ? segment : [...segment].reverse();
      for (let point = 1; point < next.length; point++) line.push(next[point]);
    }
    const ring = orient(line, outer);
    if (ring) rings.push(ring);
  }
  return rings;
}

function contains(ring: Position[], [lon, lat]: Position) {
  let inside = false;
  for (let index = 1; index < ring.length; index++) {
    const [[x1, y1], [x2, y2]] = [ring[index - 1], ring[index]];
    if ((y1 > lat) !== (y2 > lat) && lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1) inside = !inside;
  }
  return inside;
}

function multipolygon(element: RecordValue, budget: { remaining: number }) {
  if (!Array.isArray(element.members)) return undefined;
  const outer: Position[][] = [];
  const inner: Position[][] = [];
  const members: number[] = [];
  for (const raw of element.members) {
    const member = record(raw);
    if (member?.type !== 'way' || !['', 'outer', 'inner'].includes(String(member.role ?? ''))) continue;
    const line = coords(member.geometry, budget);
    if (!line) continue;
    (member.role === 'inner' ? inner : outer).push(line);
    if (validId(member.ref)) members.push(member.ref);
  }
  const polygons = stitch(outer, true).map((ring) => ({ rings: [ring], size: area(ring) }));
  if (!polygons.length) return undefined;
  const smallestFirst = [...polygons].sort((a, b) => a.size - b.size);
  for (const hole of stitch(inner, false)) {
    smallestFirst.find(({ rings }) => contains(rings[0], hole[0]))?.rings.push(hole);
  }
  return { polygons: polygons.map(({ rings }) => rings), members };
}

function propertiesFor(kind: Kind, tags: RecordValue): OsmFeature['properties'] {
  const properties: OsmFeature['properties'] = { kind };
  if (typeof tags.name === 'string') {
    const name = tags.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
    if (name) properties.name = name;
  }
  if (kind === 'building') {
    const numericTag = (value: unknown) => typeof value === 'string' && /^\d+(\.\d+)?(?:\s*m)?$/.test(value)
      ? Number.parseFloat(value) : 0;
    const height = numericTag(tags.height) || numericTag(tags['building:levels']) * 3;
    if (height > 0) properties.height = Math.min(height, 500);
  }
  if (kind === 'road') {
    const type = String(tags.highway).replace(/_link$/, '');
    properties.width = ['motorway', 'trunk', 'primary'].includes(type) ? 10
      : ['secondary', 'tertiary', 'residential', 'unclassified'].includes(type) ? 6
      : ['service', 'living_street', 'track', 'pedestrian'].includes(type) ? 4 : 2;
  }
  if (kind === 'water' && waterways.has(String(tags.waterway))) properties.width = waterwayWidth(String(tags.waterway));
  return properties;
}

export function parseOsmMap(raw: unknown, fetchedAt = new Date().toISOString()): OsmMapData {
  const data = record(raw);
  if (!Array.isArray(data?.elements) || data.elements.length > MAX_ELEMENTS || data.remark) {
    throw new OsmSourceError('The map source returned incomplete district data.');
  }
  const recorded = record(data.osm3s)?.timestamp_osm_base;
  const timestamp = typeof recorded === 'string' ? Date.parse(recorded) : NaN;
  const relations: OsmFeature[] = [];
  const ways: OsmFeature[] = [];
  const consumed = new Set<string>();
  const seen = new Set<string>();
  const budget = { remaining: MAX_COORDINATES };
  for (const item of data.elements) {
    const element = record(item);
    if (!validId(element?.id)) continue;
    const tags = record(element.tags);
    const kind = tags && featureKind(tags);
    if (!tags || !kind || (element.type !== 'way' && element.type !== 'relation')) continue;
    const id = `osm-${element.type}-${element.id}`;
    if (seen.has(id)) continue;

    if (element.type === 'relation') {
      if (tags.type !== 'multipolygon' || kind === 'road') continue;
      const result = multipolygon(element, budget);
      if (!result) continue;
      const geometry: OsmFeature['geometry'] = result.polygons.length === 1
        ? { type: 'Polygon', coordinates: result.polygons[0] }
        : { type: 'MultiPolygon', coordinates: result.polygons };
      relations.push({ type: 'Feature', id, properties: propertiesFor(kind, tags), geometry });
      for (const member of result.members) consumed.add(`${kind}:osm-way-${member}`);
    } else {
      const line = coords(element.geometry, budget);
      const linear = kind === 'road' || kind === 'water' && waterways.has(String(tags.waterway));
      if (!line || tags.area === 'no' && !linear) continue;
      let geometry: OsmFeature['geometry'];
      if (linear && tags.area !== 'yes') geometry = { type: 'LineString', coordinates: line };
      else {
        const polygon = orient(line, true);
        if (!polygon) continue;
        geometry = { type: 'Polygon', coordinates: [polygon] };
      }
      ways.push({ type: 'Feature', id, properties: propertiesFor(kind, tags), geometry });
    }
    seen.add(id);
  }
  return {
    features: [...relations, ...ways.filter((way) => !consumed.has(`${way.properties.kind}:${way.id}`))],
    fetchedAt,
    sourceTimestamp: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
    attribution: OSM_ATTRIBUTION,
    attributionUrl: OSM_ATTRIBUTION_URL,
  };
}

async function addTerrain(map: Promise<OsmMapData>, bounds: OsmBbox, fetcher: typeof fetch) {
  const [data, contours] = await Promise.all([map, loadTerrainContours(bounds, fetcher).catch(() => [])]);
  if (!contours.length) return data;
  return {
    ...data,
    features: [...data.features, ...contours],
    attributions: [...(data.attributions ?? [{ label: data.attribution, url: data.attributionUrl }]), elevationCredit],
  };
}

async function readSource(response: Response, debitBytes: (count: number) => boolean) {
  const reader = response.body?.getReader();
  if (!reader) throw new OsmSourceError('The map source returned no district data.');
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown;
      bytes += chunk.value.byteLength;
      if (!debitBytes(chunk.value.byteLength) || bytes > MAX_RESPONSE_BYTES) {
        throw new OsmSourceError('The map source exceeded the response limit.');
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function fetchDistrict(endpoint: URL, query: string, fetcher: typeof fetch, publicEndpoint: boolean) {
  const now = Date.now();
  if (publicEndpoint) {
    const day = Math.floor(now / 86_400_000);
    if (day !== publicDay) {
      publicDay = day;
      publicRequests = 0;
      publicBytes = 0;
    }
    if (publicInFlight || now < nextPublicRequestAt || publicRequests >= MAX_PUBLIC_DAILY_REQUESTS ||
        publicBytes >= MAX_PUBLIC_DAILY_BYTES) {
      throw new OsmSourceError('The public map source is temporarily busy.');
    }
    publicInFlight = true;
    publicRequests++;
  }
  try {
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers: { 'User-Agent': 'FieldAtlas/1.0 (on-demand district maps)', Accept: 'application/json' },
      body: new URLSearchParams({ data: query }),
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    });
    if (!response.ok) {
      if (publicEndpoint && [406, 429, 503, 504].includes(response.status)) nextPublicRequestAt = Date.now() + 30_000;
      await response.body?.cancel().catch(() => undefined);
      throw new OsmSourceError('The map source is temporarily unavailable.');
    }
    const raw = await readSource(response, (count) => {
      if (!publicEndpoint) return true;
      publicBytes += count;
      return publicBytes <= MAX_PUBLIC_DAILY_BYTES;
    });
    return parseOsmMap(raw);
  } catch (error) {
    if (error instanceof OsmSourceError) throw error;
    throw new OsmSourceError('The map source is temporarily unavailable.');
  } finally {
    if (publicEndpoint) {
      publicInFlight = false;
      nextPublicRequestAt = Math.max(nextPublicRequestAt, Date.now() + PUBLIC_REQUEST_INTERVAL_MS);
    }
  }
}

export async function loadOsmFeatures(bounds: OsmBbox, options: OsmLoadOptions = {}): Promise<OsmMapData> {
  const configured = options.endpoint ?? process.env.FIELD_ATLAS_OVERPASS_URL;
  if (!configured) {
    const coarse = coarseOsmBounds(bounds);
    const fetcher = options.fetcher ?? fetch;
    if (options.fetcher) return addTerrain(loadOpenFreeMap(coarse, fetcher), coarse, fetcher);
    const key = `openfreemap:${coarse.join(',')}`;
    const existing = imports.get(key);
    if (existing) return existing;
    const pending = addTerrain(loadOpenFreeMap(coarse, fetcher), coarse, fetcher)
      .catch(() => { throw new OsmSourceError('The map source is temporarily unavailable.'); })
      .finally(() => imports.delete(key));
    imports.set(key, pending);
    return pending;
  }
  let endpoint: URL;
  try {
    endpoint = new URL(configured);
  } catch {
    throw new OsmSourceError('Configure an HTTPS map source URL.');
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) {
    throw new OsmSourceError('Configure an HTTPS map source URL.');
  }
  const query = providerQuery(bounds);
  const coarse = coarseOsmBounds(bounds);
  if (options.fetcher) return addTerrain(fetchDistrict(endpoint, query, options.fetcher, false), coarse, options.fetcher);

  const key = `${endpoint.href}\n${query}`;
  const existing = imports.get(key);
  if (existing) return existing;
  const publicEndpoint = endpoint.hostname === new URL(DEFAULT_OVERPASS_ENDPOINT).hostname;
  const pending = addTerrain(fetchDistrict(endpoint, query, fetch, publicEndpoint), coarse, fetch)
    .finally(() => imports.delete(key));
  imports.set(key, pending);
  return pending;
}
