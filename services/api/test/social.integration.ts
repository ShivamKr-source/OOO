import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { migrate } from '../scripts/migrate.js';
import { seed } from '../scripts/seed.js';
import { resetFixturePlayers } from '../scripts/reset-fixtures.js';
import { Account } from '../src/account.js';
import { defaultFixtureDirectory, readConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { Database } from '../src/db.js';
import type { Identity } from '../src/identity.js';
import { Social } from '../src/social.js';
import { recordParcelVisits } from '../src/social-visits.js';

const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl) throw new Error('TEST_DATABASE_URL is required for social integration tests');
const base = new Database(baseUrl);
const schema = `social_test_${randomBytes(6).toString('hex')}`;
const url = new URL(baseUrl);
url.searchParams.set('options', `-c search_path=${schema},public`);
const db = new Database(url.href);
const config: Config = readConfig({
  DATABASE_URL: url.href, OIDC_ISSUER: 'http://localhost:8081',
  OIDC_AUDIENCE: 'field-atlas-api', ENABLE_FIXTURES: 'true',
  CHECKPOINT_KEY: randomBytes(32).toString('base64'), CURSOR_SECRET: randomBytes(32).toString('hex'),
});
let now = Date.parse('2026-01-15T12:00:00.000Z');
const hour = 60 * 60 * 1_000;
const social = new Social(db, config, () => now);
const uid = randomUUID;
const first: Identity = { sub: uid(), displayName: 'Ada', fixture: true };
const second: Identity = { sub: uid(), displayName: 'Rowan', fixture: true };
const third: Identity = { sub: uid(), displayName: 'Juniper', fixture: true };
let a: string;
let b: string;
let c: string;

before(async () => {
  await base.transaction(async (connection) => {
    await connection.query('SELECT pg_advisory_xact_lock(106125,1)');
    await connection.query('CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public');
    await connection.query(`CREATE SCHEMA ${schema}`);
  });
  await migrate(db);
  await seed(db, defaultFixtureDirectory);
  a = (await social.players(first)).profile.id;
  b = (await social.players(second)).profile.id;
  c = (await social.players(third)).profile.id;
});

after(async () => {
  await db.onApplicationShutdown();
  await base.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await base.onApplicationShutdown();
});

const isError = (status: number, code: string) => (error: unknown) => {
  const exception = error as { getStatus: () => number; getResponse: () => { code: string } };
  return exception.getStatus() === status && exception.getResponse().code === code;
};

async function addCraft(player: string, type: 'bridge' | 'block') {
  const craftId = uid();
  const versionId = uid();
  const silhouette = new Array(48 * 48).fill('0');
  const stats = type === 'bridge'
    ? { bounds: { min: [12, 0, 0], max: [35, 10, 3] }, occupied: 512, silhouette: '' }
    : { bounds: { min: [22, 0, 0], max: [25, 3, 3] }, occupied: 64, silhouette: '' };
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 48; x++) {
      const pier = (x >= 14 && x <= 17) || (x >= 30 && x <= 33);
      const target = type === 'bridge'
        ? (y <= 8 && pier) || (y >= 8 && y <= 10 && x >= 12 && x <= 35)
        : y <= 3 && x >= 22 && x <= 25;
      if (target) silhouette[y * 48 + x] = '1';
    }
  }
  stats.silhouette = silhouette.join('');
  await db.transaction(async (connection) => {
    await connection.query("INSERT INTO crafts (id,player_id,title,material,created_at) VALUES ($1,$2,$3,'wood',$4)",
      [craftId, player, type, new Date(now)]);
    await connection.query(
      `INSERT INTO craft_versions (id,craft_id,revision,draft,shape_hash,stats,created_at)
       VALUES ($1,$2,1,'{}','fixture',$3,$4)`, [versionId, craftId, stats, new Date(now)],
    );
  });
  return versionId;
}

test('eligible fixture claims contend for one owner and reveal zero private geography by themselves', async () => {
  const reserve = { subplotIds: ['orchard-west'] };
  await assert.rejects(social.claim(first, 'orchard-commons', reserve, uid()), isError(403, 'claim_locked'));
  const kit = uid();
  assert.deepEqual(await social.demo(first, kit), await social.demo(first, kit));
  await Promise.all([social.demo(second, uid()), social.demo(third, uid())]);
  assert.equal((await social.parcels(first)).xp, 500);
  assert.equal((await social.parcels(first)).parcels[0].subplots[0].boundary, null);
  const attempts = await Promise.allSettled([
    social.claim(first, 'orchard-commons', reserve, uid()),
    social.claim(second, 'orchard-commons', reserve, uid()),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
  const { rows: [row] } = await db.pool.query<{ players: number }>(
    "SELECT count(*)::int AS players FROM parcel_ownership WHERE subplot_id='orchard-west' AND player_id IS NOT NULL",
  );
  assert.equal(row.players, 1);
});

test('a precise contiguous visit qualifies within the upload window', async () => {
  await db.pool.query("DELETE FROM parcel_visits WHERE player_id=$1 AND parcel_id='orchard-commons'", [c]);
  const left = { lat: 37.4226413078489, lng: -122.08530785963775, capturedMs: now - 10_000 };
  const right = { lat: 37.422675066823295, lng: -122.08515943557913, capturedMs: now };
  const lookup = () => db.pool.query("SELECT 1 FROM parcel_visits WHERE player_id=$1 AND parcel_id='orchard-commons'", [c]);
  await db.transaction((connection) => recordParcelVisits(connection, c, 'willowmere', left, right, now + hour));
  assert.equal((await lookup()).rowCount, 0);
  await db.transaction((connection) => recordParcelVisits(connection, c, 'willowmere', left, right, now));
  assert.equal((await lookup()).rowCount, 1);
});

test('chat requires acceptance and hides history after a block', async () => {
  const request = await social.chatRequest(first, { playerId: b }, uid());
  assert.equal(request.status, 'pending');
  assert.equal((await social.inbox(second)).requests[0].requesterId, a);
  await assert.rejects(social.respondToChat(third, request.id, { accept: true }, uid()), isError(404, 'request_unavailable'));
  const accepted = await social.respondToChat(second, request.id, { accept: true }, uid());
  const id = accepted.threadId!;
  assert.equal((await social.inbox(second)).threads[0].otherPlayerId, a);
  await assert.rejects(social.messages(third, id, undefined), isError(404, 'thread_unavailable'));
  const messageKey = uid();
  const message = { text: 'Meet at the next workshop contest.' };
  assert.equal((await social.sendMessage(first, id, message, messageKey)).id,
    (await social.sendMessage(first, id, message, messageKey)).id);
  assert.equal((await social.messages(second, id, undefined)).messages.length, 1);
  await social.mute(second, id, { muted: true }, uid());
  assert.equal((await social.inbox(second)).threads[0].muted, true);
  await social.block(second, { playerId: a }, uid());
  assert.equal((await social.inbox(first)).threads.length, 0);
  await assert.rejects(social.messages(first, id, undefined), isError(404, 'explorer_unavailable'));
  await assert.rejects(social.sendMessage(first, id, message, uid()), isError(404, 'explorer_unavailable'));
  await social.block(second, { playerId: a, blocked: false }, uid());
  assert.equal((await social.messages(second, id, undefined)).messages.length, 1);
});

test('contest locking, replay, stale ownership, expiry, and revoked loans', async () => {
  const land = async () => (await db.pool.query<{ player_id: string; version: number }>(
    "SELECT player_id,version FROM parcel_ownership WHERE subplot_id='orchard-west'",
  )).rows[0];
  const owner = (await land()).player_id;
  const defender = owner === a ? first : second;
  const challenger = owner === a ? second : first;
  const contenderId = owner === a ? b : a;
  const weakDefender = await addCraft(owner, 'block');
  const weakChallenger = await addCraft(contenderId, 'block');
  const bridge = await addCraft(contenderId, 'bridge');
  const loan = await addCraft(c, 'bridge');
  const propose = () => social.challenge(challenger, { subplotId: 'orchard-west' }, uid());
  const lockOwn = async (id: string, contestantVersion: string) => {
    assert.equal((await social.respondToChallenge(defender, id, { accept: true }, uid())).status, 'accepted');
    await social.submit(challenger, id, { versionId: contestantVersion }, uid());
    assert.equal((await social.inbox(defender)).challenges.find((entry) => entry.id === id).submissions, null);
    assert.equal((await social.submit(defender, id, { versionId: weakDefender }, uid())).status, 'locked');
  };

  const tie = await propose();
  await lockOwn(tie.id, weakChallenger);
  const outcomes = await Promise.all([
    social.settleChallenge(challenger, tie.id, uid()),
    social.settleChallenge(defender, tie.id, uid()),
  ]);
  assert.deepEqual(outcomes[0], outcomes[1]);
  assert.equal(outcomes[0].status, 'settled');
  assert.equal(outcomes[0].settlement?.transferred, false);
  assert.equal(outcomes[0].settlement?.winnerId, null);
  assert.equal((await land()).version, 1);

  now += 25 * hour;
  await Promise.all([social.demo(challenger, uid()), social.demo(defender, uid())]);
  const stale = await propose();
  await lockOwn(stale.id, bridge);
  await db.pool.query("UPDATE parcel_ownership SET version=version+1 WHERE subplot_id='orchard-west'");
  assert.deepEqual(await social.settleChallenge(challenger, stale.id, uid()),
    { id: stale.id, status: 'canceled', reason: 'ownership_changed' });

  const expired = await propose();
  now += 25 * hour;
  await social.tick();
  assert.equal((await social.inbox(challenger)).challenges.find((entry) => entry.id === expired.id).status, 'expired');
  await Promise.all([social.demo(challenger, uid()), social.demo(defender, uid())]);

  const alliance = await social.createAlliance(third, { name: 'Bridge builders' }, uid());
  const invite = await social.invite(third, alliance.id, { playerId: contenderId }, uid());
  await social.respondToInvite(challenger, invite.id, { accept: true }, uid());
  const grant = await social.offerCraft(third, alliance.id, { versionId: loan }, uid());
  assert.equal((await social.alliances(challenger)).alliances[0].pool[0].versionId, loan);
  const next = await propose();
  await social.respondToChallenge(defender, next.id, { accept: true }, uid());
  assert.equal((await social.submit(challenger, next.id, { versionId: loan }, uid())).status, 'accepted');
  await social.revokeCraft(third, alliance.id, grant.grantId, uid());
  assert.equal((await social.submit(defender, next.id, { versionId: weakDefender }, uid())).status, 'accepted');
  await assert.rejects(social.submit(challenger, next.id, { versionId: loan }, uid()), isError(403, 'craft_unavailable'));
  assert.equal((await social.submit(challenger, next.id, { versionId: bridge }, uid())).status, 'locked');
  await social.tick();
  const winner = (await social.inbox(challenger)).challenges.find((entry) => entry.id === next.id);
  assert.equal(winner.settlement.transferred, true);
  assert.equal(winner.settlement.challenger.total, 100);
  assert.equal((await land()).player_id, contenderId);
  assert.equal((await db.pool.query('SELECT challenge_id FROM challenge_settlements')).rowCount, 2);
});

test('account deletion cancels an active contest and releases owned subplots', async () => {
  const { rows: [stake] } = await db.pool.query<{ player_id: string }>(
    "SELECT player_id FROM parcel_ownership WHERE subplot_id='orchard-west'",
  );
  const defender = stake.player_id === a ? first : second;
  await social.demo(third, uid());
  const proposal = await social.challenge(third, { subplotId: 'orchard-west' }, uid());
  await new Account(db, config).remove(defender, { confirm: 'DELETE' });
  const match = (await social.inbox(third)).challenges.find((entry) => entry.id === proposal.id);
  assert.equal(match.status, 'canceled');
  assert.equal(match.reason, 'account_deleted');
  assert.equal((await db.pool.query("SELECT player_id FROM parcel_ownership WHERE subplot_id='orchard-west'")).rows[0].player_id, null);
});

test('reports are scoped and allow a dismissed decision to be appealed', async () => {
  const record = await social.report(third, { kind: 'place', targetId: 'orchard-commons', reason: 'The signage should be reviewed.' }, uid());
  assert.equal(record.status, 'open');
  assert.throws(() => social.moderationQueue(third), isError(404, 'moderation_unavailable'));
  const moderator = { sub: uid(), displayName: 'Operator', fixture: true };
  const previous = process.env.FIELD_ATLAS_MODERATORS;
  process.env.FIELD_ATLAS_MODERATORS = moderator.sub;
  try {
    assert.equal((await social.moderationQueue(moderator)).reports[0].id, record.id);
    await social.moderate(moderator, record.id, { decision: 'dismissed', note: 'This sign is within the curated public area.' }, uid());
    assert.equal((await social.appeal(third, record.id, { reason: 'The current route has a changed access point.' }, uid())).status, 'appealed');
  } finally {
    if (previous === undefined) delete process.env.FIELD_ATLAS_MODERATORS;
    else process.env.FIELD_ATLAS_MODERATORS = previous;
  }
});


test('development reset clears only the named fixture accounts and restores a deleted fixture identity', async () => {
  const ada: Identity = { sub: 'fixture-ada', displayName: 'Ada Mercer', fixture: true };
  const rowan: Identity = { sub: 'fixture-rowan', displayName: 'Rowan Ellis', fixture: true };
  await Promise.all([social.demo(ada, uid()), social.demo(rowan, uid())]);
  const rowanId = (await social.players(rowan)).profile.id;
  const request = await social.chatRequest(ada, { playerId: rowanId }, uid());
  const accepted = await social.respondToChat(rowan, request.id, { accept: true }, uid());
  await social.sendMessage(ada, accepted.threadId!, { text: 'A fixture reset exercise.' }, uid());
  await social.claim(ada, 'birch-green', { subplotIds: ['birch-green-main'] }, uid());
  await resetFixturePlayers(db, config);
  assert.equal((await social.parcels(ada)).xp, 0);
  assert.equal((await social.inbox(rowan)).threads.length, 0);
  assert.equal((await social.parcels(third)).xp, 500);
  await new Account(db, config).remove(rowan, { confirm: 'DELETE' });
  await assert.rejects(social.parcels(rowan), isError(401, 'unauthorized'));
  await resetFixturePlayers(db, config);
  assert.equal((await social.parcels(rowan)).xp, 0);
  assert.notEqual((await social.players(rowan)).profile.id, rowanId);
});
