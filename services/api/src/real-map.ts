import { Logger } from '@nestjs/common';
import { cellToBoundary } from 'h3-js';
import type { PoolClient } from 'pg';
import type { Database } from './db.js';
import { fail } from './errors.js';
import { loadOsmFeatures, OSM_ATTRIBUTION, OSM_ATTRIBUTION_URL } from './osm.js';
import type { OsmMapData } from './osm.js';

export const REAL_WORLD_PILOT_ID = 'real-world';
const BAND_SCALE = 20;
const CACHE_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 60_000;
const MAX_CONCURRENT_IMPORTS = 2;
const MAP_IMPORT_VERSION = 2;

type Bounds = [number, number, number, number];
type Region = {
  latitudeBand: number;
  longitudeBand: number;
  bbox: Bounds;
};
type Credit = { label: string; url: string };
type CachedRegion = { importedAt: Date | null; observedAt: Date | null; importVersion: number; attributions: Credit[] };
export type RealMapLoader = (bbox: Bounds) => Promise<OsmMapData>;

function regionFrom(input: Record<string, unknown>): Region {
  const { latitudeBand, longitudeBand } = input;
  if (typeof latitudeBand !== 'number' || !Number.isInteger(latitudeBand) ||
      latitudeBand < -85 * BAND_SCALE || latitudeBand >= 85 * BAND_SCALE ||
      typeof longitudeBand !== 'number' || !Number.isInteger(longitudeBand) ||
      longitudeBand < -180 * BAND_SCALE || longitudeBand >= 180 * BAND_SCALE) {
    fail(400, 'invalid_real_region', 'Choose a valid nearby map area.');
  }
  return {
    latitudeBand, longitudeBand,
    bbox: [longitudeBand / BAND_SCALE, latitudeBand / BAND_SCALE,
      (longitudeBand + 1) / BAND_SCALE, (latitudeBand + 1) / BAND_SCALE],
  };
}

function boundaryOf(cell: string) {
  const ring = cellToBoundary(cell, true);
  const longitudes = ring.map(([lng]) => lng);
  // Our north-up viewport cannot span the date line. Reject the cells
  // straddling it instead of treating their rings as globe-wide polygons.
  if (Math.max(...longitudes) - Math.min(...longitudes) > 180) return undefined;
  return ring;
}

export function eligibleRealCell(cellId: string, lng: number) {
  return Math.abs(lng) < 179.98 || Boolean(boundaryOf(cellId));
}

export async function rememberRealCell(db: PoolClient, cellId: string) {
  const ring = boundaryOf(cellId);
  if (!ring) return false;
  await db.query(
    `INSERT INTO pilot_cells (pilot_id, cell_id, boundary)
     VALUES ($1, $2, ST_GeomFromGeoJSON($3::jsonb))
     ON CONFLICT (pilot_id, cell_id) DO NOTHING`,
    [REAL_WORLD_PILOT_ID, cellId, JSON.stringify({ type: 'Polygon', coordinates: [ring] })],
  );
  return true;
}

export class RealMap {
  private readonly logger = new Logger('RealMap');
  private readonly imports = new Map<string, Promise<void>>();

  constructor(
    private readonly database: Database,
    private readonly now: () => number,
    private readonly load: RealMapLoader = loadOsmFeatures,
  ) {}

  private async cached({ latitudeBand, longitudeBand }: Region) {
    return (await this.database.pool.query<CachedRegion>(
      `SELECT imported_at AS "importedAt", observed_at AS "observedAt", import_version AS "importVersion", attributions
       FROM real_map_regions WHERE latitude_band = $1 AND longitude_band = $2`,
      [latitudeBand, longitudeBand],
    )).rows[0];
  }

  async region(input: Record<string, unknown>) {
    const region = regionFrom(input);
    const key = `${region.latitudeBand}:${region.longitudeBand}`;
    let map = await this.cached(region);
    if (!map?.importedAt || map.importVersion < MAP_IMPORT_VERSION || this.now() - map.importedAt.getTime() >= CACHE_MS) {
      let importJob = this.imports.get(key);
      if (!importJob && this.imports.size < MAX_CONCURRENT_IMPORTS) {
        importJob = this.import(region).finally(() => this.imports.delete(key));
        this.imports.set(key, importJob);
      }
      if (importJob) {
        await importJob;
        map = await this.cached(region);
      }
    }
    return {
      pilot: {
        id: REAL_WORLD_PILOT_ID, name: 'Real-world atlas', bbox: region.bbox,
        resolution: 10, styleVersion: 'osm-v1', source: 'osm' as const,
      },
      map: {
        status: map?.importedAt ? 'ready' as const : 'unavailable' as const,
        observedAt: map?.observedAt?.toISOString() ?? null,
        fetchedAt: map?.importedAt?.toISOString() ?? null,
        attribution: OSM_ATTRIBUTION, attributionUrl: OSM_ATTRIBUTION_URL,
        attributions: map?.attributions.length ? map.attributions : [{ label: OSM_ATTRIBUTION, url: OSM_ATTRIBUTION_URL }],
      },
    };
  }

  private async import({ latitudeBand, longitudeBand, bbox }: Region) {
    const now = this.now();
    const claimed = await this.database.pool.query(
      `INSERT INTO real_map_regions (latitude_band, longitude_band, attempted_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (latitude_band, longitude_band) DO UPDATE SET attempted_at = EXCLUDED.attempted_at
       WHERE real_map_regions.attempted_at <= $4
         AND (real_map_regions.imported_at IS NULL OR real_map_regions.imported_at <= $5 OR real_map_regions.import_version < $6)
       RETURNING 1`,
      [latitudeBand, longitudeBand, new Date(now), new Date(now - RETRY_DELAY_MS), new Date(now - CACHE_MS), MAP_IMPORT_VERSION],
    );
    if (!claimed.rowCount) return;

    let data: OsmMapData;
    try {
      data = await this.load(bbox);
    } catch {
      // The upstream source is optional for discovering H3 cells. Keep old
      // imagery available and throttle another request after a failed import.
      return;
    }
    await this.database.transaction(async (db) => {
      await db.query(
        'DELETE FROM real_map_features WHERE latitude_band = $1 AND longitude_band = $2', [latitudeBand, longitudeBand],
      );
      await db.query(
        `WITH region AS (
           SELECT ST_MakeEnvelope($4, $5, $6, $7, 4326) AS bounds
         ), incoming AS MATERIALIZED (
           SELECT id, properties, ST_MakeValid(ST_GeomFromGeoJSON(geometry)) AS shape
           FROM jsonb_to_recordset($3::jsonb) AS x(id text, properties jsonb, geometry jsonb)
         ), areas AS MATERIALIZED (
           SELECT id, properties,
             CASE WHEN properties->>'kind' IN ('road', 'water', 'contour') AND ST_Dimension(shape) = 1 THEN ST_Buffer(
               shape::geography,
               CASE WHEN jsonb_typeof(properties->'width') = 'number'
                 THEN LEAST(25, GREATEST(0.5, (properties->>'width')::double precision / 2))
                 ELSE 2 END
             )::geometry ELSE shape END AS shape
           FROM incoming CROSS JOIN region
           WHERE shape && ST_Expand(bounds, 0.004)
         ), clipped AS MATERIALIZED (
           SELECT id, properties, ST_Multi(ST_CollectionExtract(ST_Intersection(
             shape, bounds
           ), 3)) AS shape
           FROM areas CROSS JOIN region
         )
         INSERT INTO real_map_features (latitude_band, longitude_band, feature_id, properties, geometry)
         SELECT $1, $2, id, properties, shape FROM clipped WHERE NOT ST_IsEmpty(shape)
         ON CONFLICT (latitude_band, longitude_band, feature_id) DO NOTHING`,
        [latitudeBand, longitudeBand, JSON.stringify(data.features), ...bbox],
      );
      await db.query(
        `UPDATE real_map_regions SET imported_at = $3, observed_at = $4, attributions = $5::jsonb, import_version = $6
         WHERE latitude_band = $1 AND longitude_band = $2`,
        [
          latitudeBand, longitudeBand, new Date(this.now()), data.sourceTimestamp,
          JSON.stringify(data.attributions ?? [{ label: data.attribution, url: data.attributionUrl }]),
          MAP_IMPORT_VERSION,
        ],
      );
    }).catch(() => this.logger.warn('Real map geometry import was unavailable'));
  }
}
