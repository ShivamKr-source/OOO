import { createHash, randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { fail } from './errors.js';
import type { Identity } from './identity.js';
import { purgeEconomy } from './economy.js';
import { lockSocial, purgePlayer } from './social.js';

export function accountFingerprint(issuer: string, subject: string) {
  return createHash('sha256').update(`${issuer}\n${subject}`).digest();
}

export class Account {
  constructor(private readonly database: Database, private readonly config: Config) {}

  async remove(identity: Identity, input: unknown) {
    if (!input || typeof input !== 'object' || !('confirm' in input) || input.confirm !== 'DELETE') {
      fail(400, 'confirmation_required', 'Enter DELETE to remove your account.');
    }
    const fingerprint = accountFingerprint(this.config.issuer, identity.sub);
    return this.database.transaction(async (db) => {
      await lockSocial(db);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,106125))', [`${this.config.issuer}\n${identity.sub}`]);
      const { rows: [player] } = await db.query<{ id: string }>(
        'SELECT id FROM players WHERE issuer=$1 AND subject=$2 FOR UPDATE', [this.config.issuer, identity.sub],
      );
      await db.query('INSERT INTO deleted_accounts (identity_fingerprint) VALUES ($1) ON CONFLICT DO NOTHING', [fingerprint]);
      if (player) {
        await purgePlayer(db, player.id);
        await purgeEconomy(db, player.id);
        await db.query('DELETE FROM discovery_changes WHERE player_id = $1', [player.id]);
        await db.query('DELETE FROM discovered_cells WHERE player_id = $1', [player.id]);
        await db.query('DELETE FROM walk_sessions WHERE player_id = $1', [player.id]);
        await db.query('DELETE FROM devices WHERE player_id = $1', [player.id]);
        await db.query('DELETE FROM idempotent_operations WHERE player_id = $1', [player.id]);
        await db.query(
          `UPDATE players SET subject=$2, display_name='Deleted explorer', discovery_revision=0,
           consent_epoch=consent_epoch+1 WHERE id=$1`, [player.id, `deleted-${randomUUID()}`],
        );
      }
      return { deleted: true };
    });
  }

  async export(identity: Identity) {
    const { rows: [player] } = await this.database.pool.query<{ id: string; display_name: string; consent_epoch: number }>(
      'SELECT id,display_name,consent_epoch FROM players WHERE issuer=$1 AND subject=$2', [this.config.issuer, identity.sub],
    );
    if (!player) fail(404, 'account_not_found', 'Sign in to initialize your account.');
    const { rows: discoveries } = await this.database.pool.query(
      'SELECT pilot_id AS "pilotId", cell_id AS "cellId", discovered_at AS "discoveredAt" FROM discovered_cells WHERE player_id=$1 ORDER BY revision',
      [player.id],
    );
    return { profile: { displayName: player.display_name, consentEpoch: player.consent_epoch }, discoveries };
  }
}
