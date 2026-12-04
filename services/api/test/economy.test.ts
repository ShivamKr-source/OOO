import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { decodeDraft, makeBlank, replay, shapeStats, volumeIndex } from '@field-atlas/craft-core';
import type { Draft } from '@field-atlas/craft-core';
import { HttpException } from '@nestjs/common';
import { migrate } from '../scripts/migrate.js';
import { seed } from '../scripts/seed.js';
import { Atlas } from '../src/atlas.js';
import { readConfig } from '../src/config.js';
import { Database } from '../src/db.js';
import { Economy } from '../src/economy.js';
import { claimTerrainInterval, grantDemoProgress } from '../src/economy-ledger.js';
import type { Identity } from '../src/identity.js';
import { district, fixtureDirectory, fixtures, samplesFor } from './fixture.js';
import type { TraceSample } from './fixture.js';

const draft: Draft = {
  formatVersion: 1, material: 'wood', primitive: 'block',
  operations: [
    { tool: 'carve', radius: 5, points: [[24, 16, 27], [26, 15, 27]] },
    { tool: 'add', radius: 5, points: [[19, 19, 23]] },
    { tool: 'smooth', radius: 6, points: [[19, 18, 23], [22, 16, 23]] },
  ],
};
const hash = (volume: Uint8Array) => createHash('sha256').update(volume).digest('hex');
const identity = (name: string): Identity => ({ sub: `economy-${randomUUID()}`, displayName: name, fixture: true });
const rejects = (code: string) => (error: unknown) =>
  error instanceof HttpException && (error.getResponse() as { code: string }).code === code;

test('shared workshop replay has stable voxel hash, profile, bounds, and controls', () => {
  const restored = decodeDraft(JSON.parse(JSON.stringify(draft)));
  const volume = replay(restored);
  const base = makeBlank(draft.primitive);
  assert.deepEqual(replay(draft), volume);
  assert.notEqual(hash(volume), hash(base));
  assert.equal(hash(volume), '31f02cd6be4c9abd2146d6a6f60900d85694f9acc559eed64b3cf417961ac672');
  assert.equal(volume[volumeIndex(24, 16, 27)], 0);
  assert.equal(volume[volumeIndex(19, 20, 23)], 1);
  assert.equal(volume[volumeIndex(19, 1, 23)], 0);
  const stats = shapeStats(volume);
  assert.equal(stats.silhouette.length, 48 * 48);
  assert.equal(stats.bounds.min[1], 2);
  assert.ok(stats.bounds.max[1] > 17);
  assert.throws(() => decodeDraft({ ...draft, formatVersion: 2 }));
  assert.throws(() => decodeDraft({ ...draft, operations: [{ tool: 'add', radius: 4, points: [[0, 48, 0]] }] }));
});

const databaseUrl = process.env.TEST_DATABASE_URL;
test('PostGIS awards XP and terrain once, then atomically saves and shares a sculpture', { skip: !databaseUrl }, async () => {
  const time = Date.parse('2026-12-02T00:00:00.000Z');
  const config = readConfig({
    DATABASE_URL: databaseUrl, OIDC_ISSUER: 'http://localhost:8081', OIDC_AUDIENCE: 'field-atlas-api',
    ENABLE_FIXTURES: 'true', CHECKPOINT_KEY: Buffer.alloc(32).toString('base64'), CURSOR_SECRET: 'x'.repeat(32),
  });
  const db = new Database(config.databaseUrl);
  try {
    await migrate(db);
    await seed(db, fixtureDirectory);
    const atlas = new Atlas(db, config, () => time);
    const economy = new Economy(db, config, () => time);
    const explorer = identity('Craft Tester');
    const visitor = identity('Gallery Tester');
    const profile = await atlas.profile(explorer);
    assert.equal((await economy.progress(explorer)).xp, 0);
    await assert.rejects(economy.equipTitle(explorer, { titleId: 'beginner' }), rejects('title_locked'));
    const binding = { deviceId: 'economy-test', consentEpoch: profile.consentEpoch };
    const lease = await atlas.start(explorer, { ...binding, pilotId: district.id, source: 'fixture' }, 'start');
    const { gathering } = fixtures as typeof fixtures & { gathering: TraceSample[] };
    const samples = samplesFor(time, gathering);
    const upload = { ...binding, schemaVersion: 1, samples };
    const first = await atlas.ingest(explorer, lease.sessionId, { ...upload, samples: samples.slice(0, 5) });
    assert.equal(first.discoveries.length, 1);
    const firstProgress = await economy.progress(explorer);
    assert.equal(firstProgress.xp, 10);
    assert.equal(firstProgress.titles.find(({ id }) => id === 'beginner')?.earned, true);
    const firstInventory = await economy.inventory(explorer);
    assert.equal(firstInventory.resources.find(({ id }) => id === 'wood')?.carryMs, 40_000);
    const responses = await Promise.all([
      atlas.ingest(explorer, lease.sessionId, upload),
      atlas.ingest(explorer, lease.sessionId, upload),
    ]);
    assert.equal(responses.flatMap(({ discoveries }) => discoveries).length, 2);
    const progress = await economy.progress(explorer);
    assert.equal(progress.xp, 30);
    assert.equal(progress.discoveredCells, 3);
    assert.equal(progress.titles.find(({ id }) => id === 'beginner')?.earned, true);
    assert.equal(progress.nextTitle?.id, 'explorer');
    assert.equal((await economy.equipTitle(explorer, { titleId: 'beginner' })).equippedTitle, 'beginner');
    assert.equal((await economy.equipTitle(explorer, { titleId: null })).equippedTitle, null);
    const inventory = await economy.inventory(explorer);
    assert.deepEqual(inventory.resources.find(({ id }) => id === 'wood'),
      { id: 'wood', quantity: 2, carryMs: 0, creditedMs: 120_000 });
    assert.deepEqual(inventory.resources.find(({ id }) => id === 'water'),
      { id: 'water', quantity: 1, carryMs: 0, creditedMs: 60_000 });
    assert.deepEqual(inventory.resources.find(({ id }) => id === 'rock'),
      { id: 'rock', quantity: 2, carryMs: 0, creditedMs: 120_000 });
    const notEnough = await economy.finalize(visitor, { recipeId: 'wood-sculpture', title: 'Unfunded', draft }, 'one');
    assert.equal(notEnough.error?.code, 'insufficient_materials');
    const payload = { recipeId: 'wood-sculpture', title: 'Orchard Keepsake', draft };
    const race = await Promise.all([
      economy.finalize(explorer, payload, 'a'),
      economy.finalize(explorer, payload, 'b'),
    ]);
    const complete = race.find(({ status }) => status === 'complete');
    assert.ok(complete?.craftId);
    assert.equal(race.find(({ status }) => status === 'failed')?.error?.code, 'insufficient_materials');
    assert.equal((await economy.finalize(explorer, payload, complete === race[0] ? 'a' : 'b')).id, complete.id);
    assert.equal((await economy.inventory(explorer)).resources.find(({ id }) => id === 'wood')?.quantity, 0);
    await assert.rejects(economy.craftJob(visitor, complete.id), rejects('craft_job_not_found'));
    await assert.rejects(economy.craft(visitor, complete.craftId), rejects('craft_not_found'));
    assert.deepEqual(await economy.crafts(visitor), { crafts: [] });
    await economy.shareCraft(explorer, complete.craftId, { visibility: 'shared' });
    const shared = await economy.craft(visitor, complete.craftId);
    assert.equal(shared.craft.version.shapeHash, hash(replay(draft)));
    assert.ok((await economy.sharedCrafts(visitor)).crafts.some(({ id }) => id === complete.craftId));

    await db.transaction(async (transaction) => {
      await grantDemoProgress(transaction, profile.playerId);
      await grantDemoProgress(transaction, profile.playerId);
    });
    const earned = await economy.progress(explorer);
    assert.equal(earned.xp, 530);
    assert.equal(earned.titles.filter(({ earned }) => earned).length, 3);
    const revision = await economy.finalize(explorer, {
      ...payload, craftId: complete.craftId, baseVersionId: complete.versionId,
    }, 'revision');
    assert.equal(revision.status, 'complete');
    assert.notEqual(revision.versionId, complete.versionId);
    await assert.rejects(economy.craft(visitor, complete.craftId), rejects('craft_not_found'));
    const stale = await economy.finalize(explorer, {
      ...payload, craftId: complete.craftId, baseVersionId: complete.versionId,
    }, 'stale');
    assert.equal(stale.error?.code, 'stale_craft_version');
    assert.equal((await economy.inventory(explorer)).resources.find(({ id }) => id === 'wood')?.quantity, 6);

    await economy.shareCraft(explorer, complete.craftId, { visibility: 'shared' });
    await db.pool.query('INSERT INTO moderated_crafts (craft_id,removed_at) VALUES ($1,$2)', [complete.craftId, new Date(time)]);
    await assert.rejects(economy.craft(visitor, complete.craftId), rejects('craft_not_found'));
    await assert.rejects(economy.shareCraft(explorer, complete.craftId, { visibility: 'shared' }), rejects('craft_removed'));
    assert.equal((await economy.craft(explorer, complete.craftId)).craft.id, complete.craftId);
  } finally {
    await db.onApplicationShutdown();
  }
});

test('terrain limits and carry split at UTC midnight across different resources', { skip: !databaseUrl }, async () => {
  const nextDay = Date.parse('2026-12-03T00:00:00.000Z');
  const config = readConfig({
    DATABASE_URL: databaseUrl, OIDC_ISSUER: 'http://localhost:8081', OIDC_AUDIENCE: 'field-atlas-api',
    ENABLE_FIXTURES: 'true', CHECKPOINT_KEY: Buffer.alloc(32).toString('base64'), CURSOR_SECRET: 'x'.repeat(32),
  });
  const db = new Database(config.databaseUrl);
  try {
    await migrate(db);
    await seed(db, fixtureDirectory);
    const atlas = new Atlas(db, config, () => nextDay - 60_000);
    const economy = new Economy(db, config);
    const explorer = identity('Terrain Quota Tester');
    const profile = await atlas.profile(explorer);
    const lease = await atlas.start(explorer, {
      pilotId: district.id, source: 'fixture', consentEpoch: profile.consentEpoch, deviceId: 'quota-test',
    }, 'start');
    await db.transaction(async (transaction) => {
      await transaction.query(
        'INSERT INTO terrain_daily_credit (player_id,captured_day,credited_ms) VALUES ($1,$2,$3)',
        [profile.playerId, '2026-12-02', 1_799_000],
      );
      const first = await claimTerrainInterval(
        transaction, profile.playerId, lease.sessionId, 1, 'water', nextDay - 10_000, nextDay + 20_000, 30_000,
      );
      assert.deepEqual(first, { id: 'water', creditedMs: 21_000, quantity: 0 });
      const overlap = await claimTerrainInterval(
        transaction, profile.playerId, lease.sessionId, 2, 'wood', nextDay + 19_000, nextDay + 29_000, 10_000,
      );
      assert.equal(overlap, null);
      const second = await claimTerrainInterval(
        transaction, profile.playerId, lease.sessionId, 3, 'water', nextDay + 20_000, nextDay + 60_000, 40_000,
      );
      assert.deepEqual(second, { id: 'water', creditedMs: 40_000, quantity: 1 });
    });
    assert.deepEqual((await economy.inventory(explorer)).resources.find(({ id }) => id === 'water'),
      { id: 'water', quantity: 1, carryMs: 1000, creditedMs: 61_000 });
  } finally {
    await db.onApplicationShutdown();
  }
});
