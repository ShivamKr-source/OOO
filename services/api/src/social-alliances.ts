import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { fail } from './errors.js';
import { requireConnection } from './social-chat.js';

export async function requireAlliance(db: PoolClient, id: string, actor: string, ownerOnly = false) {
  const alliance = (await db.query<{ ownerId: string; name: string }>(
    `SELECT a.owner_id AS "ownerId",a.name FROM alliances a JOIN alliance_members m ON m.alliance_id=a.id
     WHERE a.id=$1 AND m.player_id=$2 AND a.closed_at IS NULL`, [id, actor],
  )).rows[0];
  if (!alliance || (ownerOnly && alliance.ownerId !== actor)) {
    fail(404, 'alliance_unavailable', 'This alliance action is unavailable.');
  }
  return alliance;
}

export async function listAlliances(db: PoolClient, actor: string, now: Date) {
  const alliances = (await db.query(
    `SELECT a.id,a.name,a.owner_id AS "ownerId",
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id', member.player_id, 'playerId', member.player_id,
          'alias', s.alias, 'role', CASE WHEN a.owner_id=member.player_id THEN 'owner' ELSE 'member' END)
          ORDER BY member.joined_at,member.player_id)
          FROM alliance_members member JOIN social_profiles s ON s.player_id=member.player_id
          WHERE member.alliance_id=a.id), '[]'::jsonb) AS members,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id', g.id, 'grantId', g.id, 'versionId', g.version_id,
          'ownerId', g.owner_id, 'title', c.title, 'material', c.material, 'expiresAt', g.expires_at) ORDER BY g.created_at,g.id)
          FROM craft_use_grants g JOIN craft_versions v ON v.id=g.version_id JOIN crafts c ON c.id=v.craft_id
          WHERE g.alliance_id=a.id AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>$2)
          AND NOT EXISTS (SELECT 1 FROM moderated_crafts removed WHERE removed.craft_id=c.id)
          AND NOT EXISTS (SELECT 1 FROM social_blocks b WHERE
            (b.player_id=$1 AND b.blocked_id=g.owner_id) OR (b.player_id=g.owner_id AND b.blocked_id=$1))
       ), '[]'::jsonb) AS pool
     FROM alliance_members self JOIN alliances a ON a.id=self.alliance_id
     WHERE self.player_id=$1 AND a.closed_at IS NULL ORDER BY a.created_at,a.id LIMIT 100`, [actor, now],
  )).rows;
  return { alliances };
}

export async function makeAlliance(db: PoolClient, actor: string, name: string, now: Date) {
  const id = randomUUID();
  await db.query('INSERT INTO alliances (id,name,owner_id,created_at) VALUES ($1,$2,$3,$4)', [id, name, actor, now]);
  await db.query('INSERT INTO alliance_members (alliance_id,player_id,joined_at) VALUES ($1,$2,$3)', [id, actor, now]);
  return { id, name, ownerId: actor };
}

export async function inviteMember(db: PoolClient, id: string, actor: string, recipient: string, now: Date) {
  await requireAlliance(db, id, actor, true);
  await requireConnection(db, actor, recipient);
  const canInvite = (await db.query(
    `SELECT 1 FROM social_profiles s WHERE s.player_id=$2 AND s.listed AND NOT EXISTS (
       SELECT 1 FROM alliance_members m WHERE m.alliance_id=$1 AND m.player_id=$2
     )`, [id, recipient],
  )).rowCount;
  if (!canInvite) fail(409, 'invitation_unavailable', 'This explorer cannot be invited.');
  const invitation = (await db.query(
    `INSERT INTO alliance_invitations (id,alliance_id,inviter_id,recipient_id,status,created_at)
     VALUES ($1,$2,$3,$4,'pending',$5)
     ON CONFLICT (alliance_id,recipient_id) WHERE status='pending' DO UPDATE SET alliance_id=EXCLUDED.alliance_id
     RETURNING id,status`, [randomUUID(), id, actor, recipient, now],
  )).rows[0];
  return { ...invitation, allianceId: id };
}

export async function answerInvite(db: PoolClient, invitationId: string, actor: string, accept: boolean, now: Date) {
  const invite = (await db.query<{ allianceId: string; inviter: string; status: string }>(
    `SELECT i.alliance_id AS "allianceId",i.inviter_id AS inviter,i.status
     FROM alliance_invitations i JOIN alliances a ON a.id=i.alliance_id
     WHERE i.id=$1 AND i.recipient_id=$2 AND a.closed_at IS NULL`, [invitationId, actor],
  )).rows[0];
  if (!invite) fail(404, 'invitation_unavailable', 'This alliance invitation is unavailable.');
  if (invite.status !== 'pending') fail(409, 'invitation_state', 'This invitation has already been answered.');
  await requireConnection(db, actor, invite.inviter);
  const status = accept ? 'accepted' : 'declined';
  if (accept) await db.query(
    'INSERT INTO alliance_members (alliance_id,player_id,joined_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
    [invite.allianceId, actor, now],
  );
  await db.query('UPDATE alliance_invitations SET status=$2 WHERE id=$1', [invitationId, status]);
  return { id: invitationId, allianceId: invite.allianceId, status };
}

export async function invalidateLoans(db: PoolClient, now: Date) {
  await db.query(
    `DELETE FROM challenge_submissions s USING craft_challenges m, craft_use_grants g
     WHERE s.challenge_id=m.id AND m.status='accepted' AND g.id=s.grant_id AND (
       g.revoked_at IS NOT NULL OR g.expires_at <= $1 OR NOT EXISTS (
         SELECT 1 FROM alliance_members am WHERE am.alliance_id=g.alliance_id AND am.player_id=s.player_id
       ) OR EXISTS (SELECT 1 FROM social_blocks b WHERE
         (b.player_id=s.player_id AND b.blocked_id=g.owner_id) OR
         (b.player_id=g.owner_id AND b.blocked_id=s.player_id)) )`, [now],
  );
}

export async function offerVersion(
  db: PoolClient, id: string, actor: string, versionId: string, expiresAt: Date | null, now: Date,
) {
  await requireAlliance(db, id, actor);
  const mine = (await db.query(
    `SELECT 1 FROM craft_versions v JOIN crafts c ON c.id=v.craft_id WHERE v.id=$1 AND c.player_id=$2
     AND NOT EXISTS (SELECT 1 FROM moderated_crafts mc WHERE mc.craft_id=c.id)`, [versionId, actor],
  )).rowCount;
  if (!mine) fail(404, 'craft_unavailable', 'Choose an immutable craft version you own.');
  await db.query(
    'UPDATE craft_use_grants SET revoked_at=$3 WHERE alliance_id=$1 AND version_id=$2 AND revoked_at IS NULL AND expires_at<=$3',
    [id, versionId, now],
  );
  const grant = (await db.query(
    `INSERT INTO craft_use_grants (id,alliance_id,owner_id,version_id,created_at,expires_at)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (alliance_id,version_id) WHERE revoked_at IS NULL DO UPDATE SET alliance_id=EXCLUDED.alliance_id
     RETURNING id,version_id AS "versionId",expires_at AS "expiresAt"`, [randomUUID(), id, actor, versionId, now, expiresAt],
  )).rows[0];
  await invalidateLoans(db, now);
  return { grantId: grant.id, ...grant };
}

export async function revokeVersion(db: PoolClient, id: string, actor: string, grantId: string, now: Date) {
  await requireAlliance(db, id, actor);
  const revoked = await db.query(
    'UPDATE craft_use_grants SET revoked_at=COALESCE(revoked_at,$4) WHERE id=$1 AND alliance_id=$2 AND owner_id=$3',
    [grantId, id, actor, now],
  );
  if (!revoked.rowCount) fail(404, 'grant_unavailable', 'This loan is unavailable.');
  await invalidateLoans(db, now);
  return { id: grantId, revoked: true };
}

export async function detachMember(db: PoolClient, id: string, playerId: string, ownerId: string, now: Date) {
  const membership = await db.query('DELETE FROM alliance_members WHERE alliance_id=$1 AND player_id=$2',
    [id, playerId]);
  if (!membership.rowCount) fail(404, 'member_unavailable', 'This alliance member is unavailable.');
  await db.query('UPDATE craft_use_grants SET revoked_at=$3 WHERE alliance_id=$1 AND owner_id=$2 AND revoked_at IS NULL',
    [id, playerId, now]);
  await db.query(
    `UPDATE alliance_invitations SET status='canceled'
     WHERE alliance_id=$1 AND status='pending' AND $2 IN (inviter_id,recipient_id)`, [id, playerId],
  );
  if (ownerId === playerId) {
    const replacement = (await db.query<{ id: string }>(
      'SELECT player_id AS id FROM alliance_members WHERE alliance_id=$1 ORDER BY joined_at,player_id LIMIT 1', [id],
    )).rows[0];
    if (replacement) await db.query('UPDATE alliances SET owner_id=$2 WHERE id=$1', [id, replacement.id]);
    else await db.query('UPDATE alliances SET closed_at=$2 WHERE id=$1', [id, now]);
  }
  await invalidateLoans(db, now);
  return { id, playerId, removed: true };
}
