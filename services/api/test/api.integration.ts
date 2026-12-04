import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { migrate } from '../scripts/migrate.js';
import { seed } from '../scripts/seed.js';
import { createApplication } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { Database } from '../src/db.js';
import { district, fixtureDirectory, fixtures, samplesFor } from './fixture.js';
import type { WalkFixtures } from './fixture.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required for the PostGIS integration tests');
const audience = 'field-atlas-api-integration';
const hour = 60 * 60 * 1000;
const initialTime = Date.UTC(2026, 0, 15);
let simulatedNow = initialTime;
let database: Database;
let application: Awaited<ReturnType<typeof createApplication>>;
let oidcServer: Server;
let signer: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let issuer: string;
let api: string;

before(async () => {
  database = new Database(databaseUrl);
  await migrate(database);
  await seed(database, fixtureDirectory);
  const keys = await generateKeyPair('RS256');
  signer = keys.privateKey;
  const jwk = { ...await exportJWK(keys.publicKey), kid: 'integration-key', alg: 'RS256', use: 'sig' };
  oidcServer = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/jwks') response.end(JSON.stringify({ keys: [jwk] }));
    else response.writeHead(404).end('{}');
  });
  oidcServer.listen(0, '127.0.0.1');
  await once(oidcServer, 'listening');
  issuer = `http://127.0.0.1:${(oidcServer.address() as AddressInfo).port}`;
  application = await createApplication(readConfig({
    OIDC_ISSUER: issuer, OIDC_AUDIENCE: audience, ENABLE_FIXTURES: 'true',
    DATABASE_URL: databaseUrl, CHECKPOINT_KEY: randomBytes(32).toString('base64'),
    CURSOR_SECRET: randomBytes(32).toString('hex'),
  }), () => simulatedNow);
  await application.app.listen(0, '127.0.0.1');
  api = await application.app.getUrl();
});

after(async () => {
  await application?.app.close();
  if (oidcServer) await new Promise<void>((resolve, reject) => {
    oidcServer.close((error) => error ? reject(error) : resolve());
  });
  await database?.onApplicationShutdown();
});

interface Player { jwt: string; deviceId: string; consentEpoch: number }

async function authenticate(name: string, fixture = true, tokenAudience = audience): Promise<Player> {
  const jwt = await new SignJWT({ name, fixture })
    .setProtectedHeader({ alg: 'RS256', kid: 'integration-key' })
    .setIssuer(issuer)
    .setSubject(randomUUID())
    .setAudience(tokenAudience)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(signer);
  return { jwt, deviceId: randomUUID(), consentEpoch: 0 };
}

interface Lease {
  sessionId: string;
  startedAt: string;
  captureUntil: string;
  uploadUntil: string;
}

interface Cell { cellId: string; revision: number; boundary: number[][] }
interface Snapshot { cells: Cell[]; cursor: string; asOfRevision: number }
interface Ack {
  watermark: number;
  discoveryRevision: number;
  discoveries: Cell[];
  results: { seq: number; status: string; reason?: string }[];
}

async function request<T>(
  path: string, player: Player | undefined, status: number, body?: unknown, key?: string,
) {
  const response = await fetch(`${api}/v1${path}`, {
    method: body !== undefined || key !== undefined ? 'POST' : 'GET',
    headers: {
      ...(player ? { Authorization: `Bearer ${player.jwt}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  assert.equal(response.status, status, `${path}: ${JSON.stringify(data)}`);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  return data as T;
}

const pilot = district.id;
const fullView = `?pilot=${pilot}&bbox=${district.bbox.join(',')}`;
const start = (player: Player, key = randomUUID(), status = 201, source = 'fixture') =>
  request<Lease>('/walks', player, status, { pilotId: pilot, deviceId: player.deviceId, consentEpoch: player.consentEpoch, source }, key);
const end = (player: Player, lease: Lease, lastSeq: number, key = randomUUID(), status = 200) =>
  request<{ lastSeq: number; watermark: number }>(`/walks/${lease.sessionId}/end`, player, status,
    { deviceId: player.deviceId, consentEpoch: player.consentEpoch, lastSeq }, key);
const batch = (player: Player, lease: Lease, samples: ReturnType<typeof samplesFor>, status = 200) =>
  request<Ack & { code?: string; expectedSeq?: number }>(`/walks/${lease.sessionId}/samples:batch`, player, status,
    { schemaVersion: 1, deviceId: player.deviceId, consentEpoch: player.consentEpoch, samples });
const snapshot = (player: Player, view = fullView) => request<Snapshot>(`/exploration/cells${view}`, player, 200);
const features = (player: Player) => request<{ type: string; features: { id: string; properties: { cellId: string } }[] }>(
  `/map/features${fullView}&zoom=16`, player, 200,
);

test('OIDC authentication, discovery, ordered end, offline replay and private atlas isolation', async () => {
  const alice = await authenticate('Alice');
  const bob = await authenticate('Bob');

  await request('/me', undefined, 401);
  await request('/me', await authenticate('Wrong audience', true, 'some-other-service'), 401);
  const me = await request<{ playerId: string; displayName: string; consentEpoch: number }>('/me', alice, 200);
  assert.equal(me.displayName, 'Alice');
  assert.equal(me.consentEpoch, 0);
  assert.deepEqual((await request<WalkFixtures>('/fixtures/walks', alice, 200)).expectedCells, fixtures.expectedCells);
  assert.deepEqual((await features(alice)).features, []);
  assert.deepEqual((await features(bob)).features, []);
  const initial = await snapshot(alice);
  assert.deepEqual(initial.cells, []);
  assert.deepEqual((await snapshot(bob)).cells, []);

  const key = randomUUID();
  const lease = await start(alice, key);
  assert.deepEqual(await start(alice, key), lease);
  const otherDevice = { ...alice, deviceId: 'another-device' };
  await start(otherDevice, key, 409);
  await start(otherDevice, randomUUID(), 409);
  const samples = samplesFor(Date.parse(lease.startedAt), fixtures.walk);
  await batch(bob, lease, samples, 404);
  await batch(otherDevice, lease, samples, 404);
  const oversize = await request<{ code: string }>(`/walks/${lease.sessionId}/samples:batch`, alice, 413,
    { schemaVersion: 1, samples: [], padding: 'x'.repeat(65_536) });
  assert.equal(oversize.code, 'request_too_large');
  const gap = await batch(alice, lease, samples.slice(1, 3), 409);
  assert.equal(gap.code, 'sequence_gap');
  assert.equal(gap.expectedSeq, 1);
  const [first, , third] = samples;
  assert.equal((await batch(alice, lease, [first, third], 409)).expectedSeq, 1);

  const beforeReveal = await batch(alice, lease, samples.slice(0, fixtures.firstRevealSeq - 1));
  assert.deepEqual(beforeReveal.discoveries, []);
  assert.deepEqual((await snapshot(alice)).cells, []);
  const firstReveal = await batch(alice, lease, samples.slice(fixtures.firstRevealSeq - 1, fixtures.firstRevealSeq));
  assert.deepEqual(firstReveal.discoveries.map((cell) => cell.cellId), fixtures.expectedCells.slice(0, 1));
  assert.equal(firstReveal.watermark, fixtures.firstRevealSeq);
  assert.equal((await snapshot(alice)).cells.length, 1);

  // End retains the old lease's queued suffix. One client loses its successful response and retries verbatim.
  const endKey = randomUUID();
  assert.equal((await end(alice, lease, samples.length, endKey)).watermark, fixtures.firstRevealSeq);
  const suffix = samples.slice(fixtures.firstRevealSeq);
  const [accepted, replay] = await Promise.all([batch(alice, lease, suffix), batch(alice, lease, suffix)]);
  assert.equal(accepted.discoveries.length + replay.discoveries.length, fixtures.expectedCells.length - 1);
  assert.ok([accepted, replay].some((ack) => ack.results.every((item) => item.status === 'already_processed')));
  const repeated = await batch(alice, lease, samples);
  assert.equal(repeated.watermark, samples.length);
  assert.equal(repeated.discoveryRevision, fixtures.expectedCells.length);
  assert.deepEqual(repeated.discoveries, []);
  assert.ok(repeated.results.every((item) => item.status === 'already_processed'));
  assert.equal((await end(alice, lease, samples.length, endKey)).watermark, fixtures.firstRevealSeq);
  await end(alice, lease, samples.length + 1, endKey, 409);
  await batch(alice, lease, [{ ...samples.at(-1)!, seq: samples.length + 1 }], 409);

  const complete = await snapshot(alice);
  assert.equal(complete.asOfRevision, fixtures.expectedCells.length);
  assert.deepEqual(complete.cells.map((cell) => cell.cellId).sort(), [...fixtures.expectedCells].sort());
  assert.ok(complete.cells.every((cell) => cell.boundary.length === 7));
  const revealedFeatures = await features(alice);
  assert.equal(revealedFeatures.type, 'FeatureCollection');
  assert.ok(revealedFeatures.features.length > 0);
  assert.ok(revealedFeatures.features.every((item) => fixtures.expectedCells.includes(item.properties.cellId)));
  assert.deepEqual((await snapshot(alice, `?pilot=${pilot}&bbox=-123,37,-122.99,37.01`)).cells, []);
  assert.equal((await snapshot(alice)).asOfRevision, complete.asOfRevision);
  assert.deepEqual((await snapshot(bob)).cells, []);
  assert.deepEqual((await features(bob)).features, []);

  const deltaPath = `/exploration/changes?cursor=${encodeURIComponent(initial.cursor)}`;
  const delta = await request<Snapshot>(deltaPath, alice, 200);
  assert.deepEqual(delta.cells.map((cell) => cell.cellId), fixtures.expectedCells);
  assert.deepEqual(await request<Snapshot>(deltaPath, alice, 200), delta);
  await request(deltaPath, bob, 410);

  const bobLease = await start(bob);
  await batch(bob, bobLease, samplesFor(Date.parse(bobLease.startedAt), fixtures.walk).slice(0, 4));
  assert.equal((await snapshot(bob)).cells.length, 1);
  assert.deepEqual((await snapshot(alice)).cells, complete.cells);

  const persisted = await database.pool.query<{ discoveries: number; changes: number; watermark: number }>(
    `SELECT (SELECT COUNT(*)::integer FROM discovered_cells WHERE player_id = $1) AS discoveries,
       (SELECT COUNT(*)::integer FROM discovery_changes WHERE player_id = $1) AS changes,
       watermark FROM walk_sessions WHERE id = $2`, [me.playerId, lease.sessionId],
  );
  assert.deepEqual(persisted.rows[0], { discoveries: 3, changes: 3, watermark: samples.length });
});

test('native-format samples use the same validation and discovery path with normal receipt time', async () => {
  const player = await authenticate('Native source');
  const lease = await start(player, randomUUID(), 201, 'native');
  const samples = samplesFor(Date.parse(lease.startedAt), fixtures.walk, 'native');
  try {
    simulatedNow = Date.parse(samples.at(-1)!.capturedAt) + 3000;
    const reply = await batch(player, lease, samples);
    assert.deepEqual(reply.discoveries.map((cell) => cell.cellId), fixtures.expectedCells);
    assert.ok(reply.results.every((item) => item.status !== 'rejected'));
  } finally {
    simulatedNow = initialTime;
  }
});

test('a consumed invalid sample does not stall contiguous batches and negative traces award nothing', async () => {
  for (const name of ['jitter', 'invalidAccuracy', 'gap', 'jump'] as const) {
    const player = await authenticate(name);
    const lease = await start(player);
    const samples = samplesFor(Date.parse(lease.startedAt), fixtures[name]);
    const ack = await batch(player, lease, samples);
    assert.equal(ack.watermark, samples.length, name);
    assert.deepEqual(ack.discoveries, [], name);
    assert.deepEqual((await snapshot(player)).cells, [], name);
  }
  const player = await authenticate('Continue after a rejected fix');
  const lease = await start(player);
  const samples = samplesFor(Date.parse(lease.startedAt), fixtures.walk);
  const bad = { ...samples[0], lat: 900 };
  const first = await batch(player, lease, [bad]);
  assert.equal(first.results[0].reason, 'invalid_coordinates');
  const next = await batch(player, lease, samples.slice(1));
  assert.equal(next.watermark, samples.length);
});

test('expiry, consent withdrawal, fixture authorization and cursor recovery are enforced', async () => {
  const player = await authenticate('Revoked');
  const lease = await start(player);
  const withdrawalKey = randomUUID();
  const withdrawn = await request<{ consentEpoch: number }>('/privacy/location:withdraw', player, 200, undefined, withdrawalKey);
  assert.equal(withdrawn.consentEpoch, 1);
  assert.deepEqual(await request('/privacy/location:withdraw', player, 200, undefined, withdrawalKey), withdrawn);
  const denied = await batch(player, lease, samplesFor(Date.parse(lease.startedAt), fixtures.walk), 409);
  assert.equal(denied.code, 'consent_changed');
  assert.deepEqual((await snapshot(player)).cells, []);

  const nativePlayer = await authenticate('Managed OIDC', false);
  await request('/fixtures/walks', nativePlayer, 404);
  await start(nativePlayer, randomUUID(), 403);
  const nativeLease = await start(nativePlayer, randomUUID(), 201, 'native');
  const nativeSamples = samplesFor(Date.parse(nativeLease.startedAt), fixtures.walk, 'native');
  assert.equal((await batch(nativePlayer, nativeLease, nativeSamples)).results[1].reason, 'clock_drift');

  const expiring = await authenticate('Expired');
  const expiringLease = await start(expiring);
  const samples = samplesFor(Date.parse(expiringLease.startedAt), fixtures.walk);
  try {
    simulatedNow = initialTime + 2 * hour + 1;
    const late = [{ ...samples[0], capturedAt: new Date(simulatedNow).toISOString(), elapsedMs: 2 * hour + 1 }];
    const expiredCapture = await batch(expiring, expiringLease, late);
    assert.equal(expiredCapture.results[0].reason, 'outside_capture_lease');
    simulatedNow = initialTime + 26 * hour + 1;
    assert.equal((await batch(expiring, expiringLease, samples, 409)).code, 'walk_expired');
    const recovering = await authenticate('Cursor recovery');
    const initial = await snapshot(recovering);
    const current = await start(recovering);
    await batch(recovering, current, samplesFor(Date.parse(current.startedAt), fixtures.walk));
    simulatedNow += 7 * 24 * hour + 1;
    const expired = await request<{ code: string }>(`/exploration/changes?cursor=${initial.cursor}`, recovering, 410);
    assert.equal(expired.code, 'cursor_expired');
    const refreshed = await snapshot(recovering);
    assert.equal(refreshed.asOfRevision, fixtures.expectedCells.length);
    assert.deepEqual((await request<Snapshot>(`/exploration/changes?cursor=${refreshed.cursor}`, recovering, 200)).cells, []);
  } finally {
    simulatedNow = initialTime;
  }
});

test('account export contains confirmed discoveries and deletion fences identity replay', async () => {
  const player = await authenticate('Account privacy test');
  const profile = await request<{ playerId: string }>('/me', player, 200);
  const lease = await start(player);
  await batch(player, lease, samplesFor(Date.parse(lease.startedAt), fixtures.walk), 200);
  const exported = await request<{ discoveries: unknown[]; progress: { xp: number } }>('/account/export', player, 200);
  assert.equal(exported.discoveries.length, 3);
  assert.equal(exported.progress.xp, 30);
  await request('/account:delete', player, 400, { confirm: 'yes' });
  assert.deepEqual(await request('/account:delete', player, 200, { confirm: 'DELETE' }), { deleted: true });
  await request('/me', player, 401);
  await batch(player, lease, samplesFor(Date.parse(lease.startedAt), fixtures.walk), 401);
  const privateRows = await database.pool.query('SELECT 1 FROM discovered_cells WHERE player_id=$1', [profile.playerId]);
  assert.equal(privateRows.rowCount, 0);
});
