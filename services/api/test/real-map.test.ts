import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { HttpException } from '@nestjs/common';
import { migrate } from '../scripts/migrate.js';
import { seed } from '../scripts/seed.js';
import { Atlas } from '../src/atlas.js';
import { readConfig } from '../src/config.js';
import { Database } from '../src/db.js';
import { Economy } from '../src/economy.js';
import type { Identity } from '../src/identity.js';
import { OSM_ATTRIBUTION, OSM_ATTRIBUTION_URL } from '../src/osm.js';
import type { OsmFeature } from '../src/osm.js';
import { REAL_WORLD_PILOT_ID, RealMap } from '../src/real-map.js';
import { district, fixtureDirectory, fixtures, samplesFor } from './fixture.js';

const clockStart = Date.parse('2026-12-02T08:00:00.000Z');
const observation = '2026-12-02T07:57:00.000Z';
const databaseUrl = process.env.TEST_DATABASE_URL;
const environment = {
  OIDC_ISSUER: 'http://localhost:8081',
  OIDC_AUDIENCE: 'field-atlas-api',
  ENABLE_FIXTURES: 'true',
  CHECKPOINT_KEY: Buffer.alloc(32).toString('base64'),
  CURSOR_SECRET: 'x'.repeat(32),
};

function responseCode(code: string) {
  return (error: unknown) => error instanceof HttpException && (error.getResponse() as { code: string }).code === code;
}

async function isolatedDatabase(task: (database: Database, scopedUrl: string) => Promise<void>) {
  const control = new Database(databaseUrl!);
  const schema = `real_map_${randomUUID().replaceAll('-', '')}`;
  try {
    await control.pool.query('CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public');
    await control.pool.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set('options', `-c search_path=${schema},public`);
    const database = new Database(scoped.toString());
    try {
      await migrate(database);
      await task(database, scoped.toString());
    } finally {
      await database.onApplicationShutdown();
      await control.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  } finally {
    await control.onApplicationShutdown();
  }
}

function explorer(): Identity {
  return { sub: `real-map-${randomUUID()}`, displayName: 'Explorer', fixture: true };
}

test('real atlas is enabled in development and separately configured for production', () => {
  const dev = { ...environment, DATABASE_URL: 'postgresql://localhost/test' };
  assert.equal(readConfig(dev).enableRealWorld, true);
  assert.equal(readConfig({ ...dev, FIELD_ATLAS_ENABLE_REAL_WORLD: 'false' }).enableRealWorld, false);
  const prod = { ...dev, NODE_ENV: 'production', ENABLE_FIXTURES: 'false', OIDC_ISSUER: 'https://id.example.com' };
  assert.equal(readConfig(prod).enableRealWorld, false);
  assert.equal(readConfig({ ...prod, FIELD_ATLAS_ENABLE_REAL_WORLD: 'true' }).enableRealWorld, true);
});

test('coarse map imports expose only geometry inside the signed-in player’s confirmed real cells', { skip: !databaseUrl }, async () => {
  await isolatedDatabase(async (database, scopedUrl) => {
    await seed(database, fixtureDirectory);
    const config = readConfig({ ...environment, DATABASE_URL: databaseUrl });
    const first = explorer();
    const second = explorer();
    let now = clockStart;
    let requests = 0;
    let providerBounds: readonly number[] | undefined;
    const atlas = new Atlas(database, config, () => now, async (bbox) => {
      requests++;
      providerBounds = bbox;
      const [west, south, east, north] = bbox;
      const forest: OsmFeature = {
        type: 'Feature', id: 'osm-way-123', properties: { kind: 'forest', name: 'Canopy' },
        geometry: { type: 'Polygon', coordinates: [[
          [west - .01, south - .01], [east + .01, south - .01], [east + .01, north + .01],
          [west - .01, north + .01], [west - .01, south - .01],
        ]] },
      };
      const road: OsmFeature = {
        type: 'Feature', id: 'osm-way-456', properties: { kind: 'road', width: 6 },
        geometry: { type: 'LineString', coordinates: fixtures.walk.map(({ lat, lng }) => [lng, lat]) },
      };
      const stream: OsmFeature = {
        type: 'Feature', id: 'osm-way-789', properties: { kind: 'water', width: 3 },
        geometry: { type: 'LineString', coordinates: fixtures.walk.map(({ lat, lng }) => [lng, lat + .00005]) },
      };
      const contour: OsmFeature = {
        type: 'Feature', id: 'dem-900', properties: { kind: 'contour', elevation: 900 },
        geometry: { type: 'MultiLineString', coordinates: [fixtures.walk.map(({ lat, lng }) => [lng, lat - .00005])] },
      };
      return {
        features: [forest, road, stream, contour], fetchedAt: new Date(now).toISOString(), sourceTimestamp: observation,
        attribution: OSM_ATTRIBUTION, attributionUrl: OSM_ATTRIBUTION_URL,
      };
    });
    const region = {
      latitudeBand: Math.floor(fixtures.walk[0].lat * 20),
      longitudeBand: Math.floor(fixtures.walk[0].lng * 20),
    };
    await assert.rejects(atlas.realRegion(first, { ...region, latitudeBand: 1.001 }), responseCode('invalid_real_region'));
    const [selected, same] = await Promise.all([atlas.realRegion(first, region), atlas.realRegion(second, region)]);
    assert.equal(requests, 1);
    assert.deepEqual(selected, same);
    assert.deepEqual(providerBounds, selected.pilot.bbox);
    const [west, south, east, north] = selected.pilot.bbox;
    assert.ok(Math.abs(east - west - .05) < 1e-10 && Math.abs(north - south - .05) < 1e-10);
    assert.equal(selected.map.status, 'ready');
    assert.equal(selected.map.observedAt, observation);
    assert.equal(selected.map.attribution, OSM_ATTRIBUTION);
    const viewport = selected.pilot.bbox.join(',');
    assert.deepEqual((await atlas.features(first, REAL_WORLD_PILOT_ID, viewport, undefined)).features, []);
    assert.deepEqual((await atlas.snapshot(first, REAL_WORLD_PILOT_ID, viewport, undefined)).cells, []);
    await assert.rejects(atlas.features(first, REAL_WORLD_PILOT_ID, undefined, undefined), responseCode('invalid_viewport'));
    assert.equal((await atlas.pilots()).pilots[0].id, district.id);

    const binding = { deviceId: 'real-map-device', consentEpoch: 0 };
    await assert.rejects(
      atlas.start(first, { ...binding, pilotId: REAL_WORLD_PILOT_ID, source: 'fixture' }, 'synthetic-real'),
      responseCode('real_location_required'),
    );
    const demo = await atlas.start(first, { ...binding, pilotId: district.id, source: 'fixture' }, 'demo');
    const demoSamples = samplesFor(now, fixtures.walk);
    const demoResult = await atlas.ingest(first, demo.sessionId, { ...binding, schemaVersion: 1, samples: demoSamples });
    assert.equal(demoResult.discoveries.length, 3);
    await atlas.end(first, demo.sessionId, { ...binding, lastSeq: demoSamples.length }, 'demo-end');

    const live = await atlas.start(first, { ...binding, pilotId: REAL_WORLD_PILOT_ID, source: 'native' }, 'live');
    const nativeSamples = samplesFor(now, fixtures.walk, 'native');
    now += nativeSamples.at(-1)!.elapsedMs;
    const result = await atlas.ingest(first, live.sessionId, { ...binding, schemaVersion: 1, samples: nativeSamples });
    assert.equal(result.discoveries.length, 3);
    assert.deepEqual(result.discoveries.map(({ cellId }) => cellId), demoResult.discoveries.map(({ cellId }) => cellId));
    assert.equal((await new Economy(database, config, () => now).progress(first)).xp, 60);
    assert.equal((await atlas.snapshot(first, REAL_WORLD_PILOT_ID, viewport, undefined)).cells.length, 3);
    assert.deepEqual((await atlas.snapshot(second, REAL_WORLD_PILOT_ID, viewport, undefined)).cells, []);
    assert.deepEqual((await atlas.features(second, REAL_WORLD_PILOT_ID, viewport, undefined)).features, []);

    const { features } = await atlas.features(first, REAL_WORLD_PILOT_ID, viewport, undefined);
    assert.equal(features.filter(({ properties }) => (properties as { kind: string }).kind === 'forest').length, 3);
    assert.ok(features.some(({ properties }) => (properties as { kind: string }).kind === 'road'));
    assert.ok(features.some(({ properties }) => (properties as { kind: string }).kind === 'water'));
    assert.ok(features.some(({ properties }) =>
      (properties as { kind: string }).kind === 'contour' && (properties as { elevation?: number }).elevation === 900));
    for (const feature of features) {
      const { cellId } = feature.properties as { cellId: string };
      const { rows: [containment] } = await database.pool.query<{ clipped: boolean }>(
        `SELECT ST_Covers(ST_Buffer(boundary, 1e-10), ST_GeomFromGeoJSON($1::jsonb)) AS clipped
          FROM pilot_cells WHERE pilot_id = $2 AND cell_id = $3`,
        [JSON.stringify(feature.geometry), REAL_WORLD_PILOT_ID, cellId],
      );
      assert.equal(containment.clipped, true);
    }
    const replay = await atlas.ingest(first, live.sessionId, { ...binding, schemaVersion: 1, samples: nativeSamples });
    assert.deepEqual(replay.discoveries, []);

    const reopenedDatabase = new Database(scopedUrl);
    try {
      await migrate(reopenedDatabase);
      const reopened = new Atlas(reopenedDatabase, config, () => now);
      const restored = await reopened.snapshot(first, REAL_WORLD_PILOT_ID, viewport, undefined);
      assert.deepEqual(restored.cells, (await atlas.snapshot(first, REAL_WORLD_PILOT_ID, viewport, undefined)).cells);
      assert.equal((await new Economy(reopenedDatabase, config, () => now).progress(first)).xp, 60);
      assert.deepEqual((await reopened.snapshot(second, REAL_WORLD_PILOT_ID, viewport, undefined)).cells, []);
    } finally {
      await reopenedDatabase.onApplicationShutdown();
    }

    const blocked = new Atlas(database, { ...config, enableRealWorld: false }, () => now);
    assert.equal((await blocked.pilots()).pilots.some(({ id }) => id === REAL_WORLD_PILOT_ID), false);
    await assert.rejects(blocked.realRegion(first, region), responseCode('real_world_disabled'));
  });
});

test('a map source outage keeps the atlas usable and coalesces subsequent retries', { skip: !databaseUrl }, async () => {
  await isolatedDatabase(async (database) => {
    let now = clockStart;
    let attempts = 0;
    const realMap = new RealMap(database, () => now, async () => {
      attempts++;
      if (attempts === 1) throw new Error('source not reachable');
      return {
        features: [], fetchedAt: new Date(now).toISOString(), sourceTimestamp: null,
        attribution: OSM_ATTRIBUTION, attributionUrl: OSM_ATTRIBUTION_URL,
      };
    });
    const area = { latitudeBand: 91, longitudeBand: 22 };
    const unavailable = await realMap.region(area);
    assert.equal(unavailable.pilot.id, REAL_WORLD_PILOT_ID);
    assert.equal(unavailable.map.status, 'unavailable');
    assert.equal(unavailable.map.observedAt, null);
    await realMap.region(area);
    assert.equal(attempts, 1);
    now += 60_000;
    assert.equal((await realMap.region(area)).map.status, 'ready');
    assert.equal(attempts, 2);

    const { lat, lng } = fixtures.walk[0];
    const atlas = new Atlas(database, readConfig({ ...environment, DATABASE_URL: databaseUrl }), () => now, async () => {
      throw new Error('source not reachable');
    });
    const player = explorer();
    const nearby = await atlas.realRegion(player, { latitudeBand: Math.floor(lat * 20), longitudeBand: Math.floor(lng * 20) });
    assert.equal(nearby.map.status, 'unavailable');
    const binding = { deviceId: 'outage-walk-device', consentEpoch: 0 };
    const lease = await atlas.start(player, { ...binding, pilotId: REAL_WORLD_PILOT_ID, source: 'native' }, 'outage-walk');
    const samples = samplesFor(now, fixtures.walk, 'native');
    now += samples.at(-1)!.elapsedMs;
    const receipt = await atlas.ingest(player, lease.sessionId, { ...binding, schemaVersion: 1, samples });
    assert.equal(receipt.discoveries.length, 3);
    assert.deepEqual((await atlas.features(player, REAL_WORLD_PILOT_ID, nearby.pilot.bbox.join(','), undefined)).features, []);
  });
});
