export type DemoKey = 'w' | 'a' | 's' | 'd';

type DemoPosition = Readonly<{ lat: number; lng: number }>;
type DemoBounds = readonly [west: number, south: number, east: number, north: number];

export interface DemoWalk {
  readonly position: DemoPosition;
  readonly bounds: DemoBounds;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly elapsedMs: number;
  readonly nextSequence: number;
}

export interface DemoSample {
  seq: number;
  capturedAt: string;
  elapsedMs: number;
  lat: number;
  lng: number;
  horizontalAccuracyM: number;
  source: 'fixture';
}

const SAMPLE_INTERVAL_MS = 5_000;
const MAX_WALK_DURATION_MS = 2 * 60 * 60 * 1_000;
const WALK_SPEED_M_PER_SECOND = 3;
const EARTH_RADIUS_M = 6_371_008.8;
const RADIANS_PER_DEGREE = Math.PI / 180;

export function createDemoWalk(
  origin: DemoPosition,
  startedAt: string,
  bounds: readonly number[],
  captureUntil?: string,
): DemoWalk {
  const startedAtMs = Date.parse(startedAt);
  const durationMs = captureUntil === undefined ? MAX_WALK_DURATION_MS
    : Math.min(MAX_WALK_DURATION_MS, Date.parse(captureUntil) - startedAtMs);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error('The demo walk needs an active capture lease.');
  }

  const [west, south, east, north] = bounds;
  if (bounds.length !== 4 || !bounds.every(Number.isFinite) ||
      west < -180 || east > 180 || south <= -90 || north >= 90 ||
      west >= east || south >= north ||
      !Number.isFinite(origin.lat) || !Number.isFinite(origin.lng) ||
      origin.lat < south || origin.lat > north || origin.lng < west || origin.lng > east) {
    throw new Error('The demo walk needs a starting point inside its district.');
  }

  return {
    position: { lat: origin.lat, lng: origin.lng },
    bounds: [west, south, east, north],
    startedAtMs, durationMs, elapsedMs: 0, nextSequence: 1,
  };
}

function move(position: DemoPosition, bounds: DemoBounds, east: number, north: number, ms: number): DemoPosition {
  if (ms <= 0 || (east === 0 && north === 0)) return position;
  const [westLimit, southLimit, eastLimit, northLimit] = bounds;
  const angularDistance = ms * WALK_SPEED_M_PER_SECOND / (1_000 * EARTH_RADIUS_M * RADIANS_PER_DEGREE);
  const lat = Math.min(northLimit, Math.max(southLimit, position.lat + north * angularDistance));
  const meanLatitude = (lat + position.lat) / 2 * RADIANS_PER_DEGREE;
  const longitude = position.lng + east * angularDistance / Math.cos(meanLatitude);
  return { lat, lng: Math.min(eastLimit, Math.max(westLimit, longitude)) };
}

/** Advance the time interval since the previous call with the supplied keys held throughout. */
export function advanceDemoWalk(walk: DemoWalk, elapsedMs: number, keys: ReadonlySet<DemoKey>) {
  const samples: DemoSample[] = [];
  if (!Number.isFinite(elapsedMs) || elapsedMs < walk.elapsedMs) return { walk, samples };

  const endMs = Math.min(elapsedMs, walk.durationMs);
  const east = Number(keys.has('d')) - Number(keys.has('a'));
  const north = Number(keys.has('w')) - Number(keys.has('s'));
  const magnitude = Math.hypot(east, north) || 1;
  const advance = (position: DemoPosition, ms: number) =>
    move(position, walk.bounds, east / magnitude, north / magnitude, ms);

  let { position, nextSequence } = walk;
  let cursorMs = walk.elapsedMs;
  for (let sampleMs = (nextSequence - 1) * SAMPLE_INTERVAL_MS; sampleMs <= endMs; sampleMs += SAMPLE_INTERVAL_MS) {
    position = advance(position, sampleMs - cursorMs);
    samples.push({
      ...position,
      seq: nextSequence++,
      capturedAt: new Date(walk.startedAtMs + sampleMs).toISOString(),
      elapsedMs: sampleMs,
      horizontalAccuracyM: 6,
      source: 'fixture',
    });
    cursorMs = sampleMs;
  }

  position = advance(position, endMs - cursorMs);
  return { walk: { ...walk, position, elapsedMs: endMs, nextSequence }, samples };
}
