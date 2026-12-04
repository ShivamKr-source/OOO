import { pathToFileURL } from 'node:url';
import { accountFingerprint } from '../src/account.js';
import { readConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { Database } from '../src/db.js';
import { purgeEconomy } from '../src/economy-ledger.js';
import { lockSocial, purgePlayer } from '../src/social.js';

const subjects = ['fixture-ada', 'fixture-rowan'];

export async function resetFixturePlayers(database: Database, config: Config) {
  if (config.production || !config.fixtureMode) throw new Error('Fixture reset requires a development fixture database');
  await database.transaction(async (db) => {
    await lockSocial(db);
    const fixture = await db.query("SELECT 1 FROM pilots WHERE fixture AND id='willowmere'");
    if (!fixture.rowCount) throw new Error('Seed Willowmere before resetting the fixture accounts');
    const { rows: players } = await db.query<{ id: string }>(
      'SELECT id FROM players WHERE issuer=$1 AND subject=ANY($2::text[]) ORDER BY id FOR UPDATE',
      [config.issuer, subjects],
    );
    const ids = players.map(({ id }) => id);
    const { rows: threads } = await db.query<{ id: string }>(
      'SELECT id FROM chat_threads WHERE first_player_id=ANY($1::uuid[]) AND second_player_id=ANY($1::uuid[])', [ids],
    );
    const threadIds = threads.map(({ id }) => id);
    await db.query(
      `DELETE FROM chat_requests WHERE thread_id=ANY($1::uuid[]) OR
       (requester_id=ANY($2::uuid[]) AND recipient_id=ANY($2::uuid[]))`, [threadIds, ids],
    );
    await db.query('DELETE FROM thread_members WHERE thread_id=ANY($1::uuid[])', [threadIds]);
    await db.query('DELETE FROM chat_messages WHERE thread_id=ANY($1::uuid[])', [threadIds]);
    await db.query('DELETE FROM chat_threads WHERE id=ANY($1::uuid[])', [threadIds]);
    const { rows: matches } = await db.query<{ id: string }>(
      'SELECT id FROM craft_challenges WHERE challenger_id=ANY($1::uuid[]) AND defender_id=ANY($1::uuid[])', [ids],
    );
    const matchIds = matches.map(({ id }) => id);
    await db.query('DELETE FROM challenge_settlements WHERE challenge_id=ANY($1::uuid[])', [matchIds]);
    await db.query('DELETE FROM challenge_submissions WHERE challenge_id=ANY($1::uuid[])', [matchIds]);
    await db.query('DELETE FROM craft_challenges WHERE id=ANY($1::uuid[])', [matchIds]);
    await db.query('DELETE FROM alliance_invitations WHERE inviter_id=ANY($1::uuid[]) AND recipient_id=ANY($1::uuid[])', [ids]);
    await db.query(
      `DELETE FROM social_moderation_actions WHERE report_id IN (
         SELECT id FROM social_reports WHERE reporter_id=ANY($1::uuid[]))`, [ids],
    );
    await db.query('DELETE FROM social_reports WHERE reporter_id=ANY($1::uuid[])', [ids]);
    for (const { id } of players) {
      await purgePlayer(db, id);
      await purgeEconomy(db, id);
    }
    await db.query('DELETE FROM discovery_changes WHERE player_id=ANY($1::uuid[])', [ids]);
    await db.query('DELETE FROM discovered_cells WHERE player_id=ANY($1::uuid[])', [ids]);
    await db.query('DELETE FROM walk_sessions WHERE player_id=ANY($1::uuid[])', [ids]);
    await db.query('DELETE FROM devices WHERE player_id=ANY($1::uuid[])', [ids]);
    await db.query('DELETE FROM idempotent_operations WHERE player_id=ANY($1::uuid[])', [ids]);
    await db.query(
      'UPDATE players SET discovery_revision=0,consent_epoch=consent_epoch+1 WHERE id=ANY($1::uuid[])', [ids],
    );
    const tombstones = subjects.map((subject) => accountFingerprint(config.issuer, subject));
    await db.query('DELETE FROM deleted_accounts WHERE identity_fingerprint=ANY($1::bytea[])', [tombstones]);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = readConfig();
  const database = new Database(config.databaseUrl);
  try {
    await resetFixturePlayers(database, config);
    console.log('Reset Ada Mercer and Rowan Ellis in the fixture database.');
  } finally {
    await database.onApplicationShutdown();
  }
}
