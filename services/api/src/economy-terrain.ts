import type { Material } from '@field-atlas/craft-core';
import type { PoolClient } from 'pg';
import { claimTerrainInterval } from './economy-ledger.js';
import { distanceM } from './evaluator.js';
import type { Checkpoint, Fix } from './evaluator.js';

const VISIT_LIMIT_MS = 120_000;
const CONTIGUOUS_INTERVAL_MS = 45_000;

export interface TerrainVisit {
  zone: string;
  reference: Fix;
  creditedMs: number;
}

export function consecutiveFixes(previous: Checkpoint, next: Checkpoint) {
  const endClock = next.clock;
  const end = next.previous;
  if (!endClock || !end || end.elapsedMs !== endClock.elapsedMs) return;
  const start = previous.previous;
  const startClock = previous.clock;
  const elapsedMs = start ? end.elapsedMs - start.elapsedMs : 0;
  const contiguous = start && startClock && start.elapsedMs === startClock.elapsedMs &&
    startClock.segment === endClock.segment && elapsedMs > 0 && elapsedMs <= CONTIGUOUS_INTERVAL_MS;
  return {
    end: { ...end, capturedMs: endClock.capturedMs },
    start: contiguous ? { ...start, capturedMs: startClock.capturedMs } : undefined,
  };
}

export async function recordTerrain(
  db: PoolClient, playerId: string, sessionId: string, pilotId: string, seq: number,
  previous: Checkpoint, next: Checkpoint,
) {
  const fixes = consecutiveFixes(previous, next);
  if (!fixes?.start || !previous.movementEstablished || !next.movementEstablished) return undefined;
  const { start, end } = fixes;
  const { rows } = await db.query<{ id: string; resource: Material; priority: number; covers: boolean }>(
    `WITH points AS (
       SELECT ST_SetSRID(ST_MakePoint($2,$3),4326)::geography AS start_point,
         ST_SetSRID(ST_MakePoint($5,$6),4326)::geography AS end_point
     ), corridor AS (
       SELECT ST_ConvexHull(ST_Collect(ST_Buffer(start_point,$4)::geometry,ST_Buffer(end_point,$7)::geometry)) AS geom
       FROM points
     )
     SELECT id, resource, priority, ST_Covers(boundary, geom) AS covers
     FROM terrain_zones CROSS JOIN corridor
     WHERE pilot_id = $1 AND ST_Intersects(boundary, geom) AND NOT EXISTS (
       SELECT 1 FROM terrain_exclusions WHERE pilot_id = $1 AND ST_Intersects(terrain_exclusions.boundary, geom)
     )
     ORDER BY priority DESC, id LIMIT 2`,
    [pilotId, start.lng, start.lat, start.accuracy, end.lng, end.lat, end.accuracy],
  );
  const zone = rows[0];
  if (!zone?.covers || rows[1]?.priority === zone.priority) return { reason: 'terrain_unverified' };

  let visit = previous.terrainVisit;
  if (!visit || visit.zone !== zone.id || distanceM(visit.reference, end) >= Math.max(30, visit.reference.accuracy + end.accuracy)) {
    visit = { zone: zone.id, reference: end, creditedMs: 0 };
  }
  next.terrainVisit = visit;
  const possibleMs = VISIT_LIMIT_MS - visit.creditedMs;
  if (possibleMs <= 0) return { reason: 'stationary_limit' };
  const credit = await claimTerrainInterval(
    db, playerId, sessionId, seq, zone.resource, start.capturedMs, end.capturedMs,
    Math.min(possibleMs, end.elapsedMs - start.elapsedMs),
  );
  if (!credit) return { reason: 'terrain_replay' };
  if (!credit.creditedMs) return { reason: 'daily_material_limit' };
  next.terrainVisit = { ...visit, creditedMs: visit.creditedMs + credit.creditedMs };
  return { credit };
}

// The synthetic terrain polygons are curated corridors along public paths in the
// demo district. The pond footprint is separately excluded from all awards.
export async function seedFixtureTerrain(
  db: PoolClient,
  pilotId: string,
  features: { id: string; geometry: { type: 'Polygon'; coordinates: number[][][] } }[],
) {
  if (pilotId !== 'willowmere') return;
  const zones = [
    { id: 'orchard-loop', name: 'Orchard Park path', resource: 'wood',
      from: [-122.08557, 37.42260], to: [-122.08498, 37.42272], radius: 24 },
    { id: 'pond-shoreline', name: 'Mirror Pond boardwalk', resource: 'water',
      from: [-122.084298694, 37.422635131], to: [-122.083552148, 37.422635131], radius: 12 },
    { id: 'birch-ridge', name: 'Birch Ridge trail', resource: 'rock',
      from: [-122.08307, 37.42315], to: [-122.08247, 37.42328], radius: 25 },
  ];
  for (const zone of zones) {
    await db.query(
      `INSERT INTO terrain_zones (pilot_id,id,name,resource,priority,version,boundary)
       VALUES ($1,$2,$3,$4,1,1,ST_Buffer(ST_SetSRID(ST_MakeLine(
         ST_MakePoint($5,$6),ST_MakePoint($7,$8)),4326)::geography,$9)::geometry)
       ON CONFLICT (pilot_id,id) DO UPDATE SET name = EXCLUDED.name, boundary = EXCLUDED.boundary,
         priority = EXCLUDED.priority, version = EXCLUDED.version, resource = EXCLUDED.resource`,
      [pilotId, zone.id, zone.name, zone.resource, ...zone.from, ...zone.to, zone.radius],
    );
  }
  const pond = features.find(({ id }) => id === 'mirror-pond');
  if (pond) {
    await db.query(
      `INSERT INTO terrain_exclusions (pilot_id,id,boundary)
       VALUES ($1,$2,ST_SetSRID(ST_GeomFromGeoJSON($3::jsonb),4326))
       ON CONFLICT (pilot_id,id) DO UPDATE SET boundary = EXCLUDED.boundary`,
      [pilotId, pond.id, pond.geometry],
    );
  }
}
