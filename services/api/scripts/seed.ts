import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultFixtureDirectory } from '../src/config.js';
import { Database } from '../src/db.js';
import { seedFixtureTerrain } from '../src/economy-terrain.js';
import { ensureFixtureParcels } from '../src/social-visits.js';

interface District {
  id: string;
  name: string;
  bbox: number[];
  resolution: number;
  styleVersion: string;
  cells: { cellId: string; boundary: number[][] }[];
  features: {
    id: string;
    properties: Record<string, unknown>;
    geometry: { type: 'Polygon'; coordinates: number[][][] };
  }[];
}

export async function seed(database: Database, directory: string) {
  const district = JSON.parse(await readFile(join(directory, 'district.json'), 'utf8')) as District;
  await database.transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(106125, 2)');
    const seeded = await db.query(
      `INSERT INTO pilots (id, name, bbox, h3_resolution, style_version, rules_version, fixture)
       VALUES ($1, $2, $3, $4, $5, 1, true)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, bbox = EXCLUDED.bbox,
         style_version = EXCLUDED.style_version WHERE pilots.fixture RETURNING id`,
      [district.id, district.name, district.bbox, district.resolution, district.styleVersion],
    );
    if (!seeded.rowCount) throw new Error('Fixture seed would overwrite an existing non-fixture pilot');
    for (const cell of district.cells) {
      await db.query(
        `INSERT INTO pilot_cells (pilot_id, cell_id, boundary)
         VALUES ($1, $2, ST_SetSRID(ST_GeomFromGeoJSON($3::jsonb), 4326))
         ON CONFLICT (pilot_id, cell_id) DO UPDATE SET boundary = EXCLUDED.boundary`,
        [district.id, cell.cellId, { type: 'Polygon', coordinates: [cell.boundary] }],
      );
    }
    await db.query('DELETE FROM cell_features WHERE pilot_id = $1', [district.id]);
    for (const feature of district.features) {
      await db.query(
        `WITH source AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON($4::jsonb), 4326) AS geom),
         clipped AS (
           SELECT cell_id, ST_Multi(ST_CollectionExtract(ST_Intersection(boundary, geom), 3)) AS geom
           FROM pilot_cells CROSS JOIN source
           WHERE pilot_id = $1 AND ST_Intersects(boundary, geom)
         )
         INSERT INTO cell_features (pilot_id, cell_id, feature_id, properties, geometry)
         SELECT $1, cell_id, $2, $3, geom FROM clipped WHERE NOT ST_IsEmpty(geom)`,
        [district.id, feature.id, feature.properties, feature.geometry],
      );
    }
    await seedFixtureTerrain(db, district.id, district.features);
    await ensureFixtureParcels(db);
  });
  console.log(`Seeded ${district.name} with ${district.cells.length} cells`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.NODE_ENV === 'production' || process.env.ENABLE_FIXTURES !== 'true') {
    throw new Error('Fixture seeding requires non-production ENABLE_FIXTURES=true');
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const database = new Database(process.env.DATABASE_URL);
  try {
    await seed(database, process.env.FIXTURE_DIR ?? defaultFixtureDirectory);
  } finally {
    await database.onApplicationShutdown();
  }
}
