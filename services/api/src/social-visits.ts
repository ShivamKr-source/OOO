import type { PoolClient } from 'pg';

interface VisitFix {
  lat: number;
  lng: number;
  capturedMs: number;
}

const VISIT_LIFETIME_MS = 24 * 60 * 60 * 1_000;

export async function ensureFixtureParcels(db: PoolClient) {
  // Use curated dry areas and explicitly allowlisted H3 subplots from Willowmere.
  await db.query(
    `WITH candidates AS (
       SELECT p.id AS pilot_id, f.feature_id, f.geometry
       FROM pilots p JOIN cell_features f ON f.pilot_id = p.id
       WHERE p.fixture AND p.id = 'willowmere' AND f.feature_id IN ('orchard-park', 'birch-park')
     )
     INSERT INTO parcels (id, pilot_id, name, description, access_zone, fixture)
       SELECT 'orchard-commons', pilot_id, 'Orchard Commons',
         'A public orchard and the paths around it.', ST_Multi(ST_Union(geometry)), true
       FROM candidates WHERE feature_id = 'orchard-park' GROUP BY pilot_id
       UNION ALL
       SELECT 'birch-green', pilot_id, 'Birch Green',
         'A grass commons bordered by public paths.', ST_Multi(ST_Union(geometry)), true
       FROM candidates WHERE feature_id = 'birch-park' GROUP BY pilot_id
     ON CONFLICT (id) DO NOTHING`,
  );
  await db.query(
    `INSERT INTO parcel_defs (id, parcel_id, pilot_id, cell_id)
     SELECT c.id, c.parcel_id, p.pilot_id, p.cell_id
     FROM (VALUES
       ('orchard-west', 'orchard-commons', '8a283475085ffff'),
       ('orchard-east', 'orchard-commons', '8a28347508effff'),
       ('birch-green-main', 'birch-green', '8a28347508c7fff')
     ) c(id, parcel_id, cell_id)
     JOIN parcels s ON s.id = c.parcel_id AND s.fixture
     JOIN pilot_cells p ON p.pilot_id = s.pilot_id AND p.cell_id = c.cell_id
     ON CONFLICT (id) DO NOTHING`,
  );
}

export async function recordParcelVisits(
  db: PoolClient,
  playerId: string,
  pilotId: string,
  previous: VisitFix | undefined,
  next: VisitFix,
  receivedMs: number,
) {
  if (!previous || next.capturedMs <= previous.capturedMs ||
      next.capturedMs - previous.capturedMs > 45_000 ||
      receivedMs - next.capturedMs > 15 * 60 * 1_000) return;
  const qualifiedMs = Math.min(next.capturedMs, receivedMs);
  await db.query(
    `WITH route AS (
       SELECT ST_MakeLine(ST_SetSRID(ST_MakePoint($3, $4), 4326),
                         ST_SetSRID(ST_MakePoint($5, $6), 4326)) AS geometry
     )
     INSERT INTO parcel_visits (player_id, parcel_id, qualified_at, expires_at)
       SELECT $1, p.id, $7, $8
       FROM parcels p CROSS JOIN route r
       WHERE p.pilot_id = $2 AND p.eligible AND ST_Covers(p.access_zone, r.geometry)
       AND NOT EXISTS (SELECT 1 FROM terrain_exclusions x
                       WHERE x.pilot_id=p.pilot_id AND ST_Intersects(x.boundary,r.geometry))
     ON CONFLICT (player_id, parcel_id) DO UPDATE
       SET qualified_at = EXCLUDED.qualified_at, expires_at = EXCLUDED.expires_at
       WHERE EXCLUDED.qualified_at > parcel_visits.qualified_at`,
    [playerId, pilotId, previous.lng, previous.lat, next.lng, next.lat,
      new Date(qualifiedMs), new Date(qualifiedMs + VISIT_LIFETIME_MS)],
  );
}

export async function grantFixtureVisits(db: PoolClient, playerId: string, now: Date) {
  await ensureFixtureParcels(db);
  await db.query(
    `INSERT INTO parcel_visits (player_id, parcel_id, qualified_at, expires_at)
       SELECT $1, id, $2, $3 FROM parcels WHERE fixture AND eligible
     ON CONFLICT (player_id, parcel_id) DO UPDATE
       SET qualified_at = EXCLUDED.qualified_at, expires_at = EXCLUDED.expires_at`,
    [playerId, now, new Date(now.getTime() + VISIT_LIFETIME_MS)],
  );
}
