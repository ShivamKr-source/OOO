import type { PoolClient } from 'pg';
import { fail } from './errors.js';

const GRID_SIDE = 48;

export interface Match {
  id: string;
  subplotId: string;
  challengerId: string;
  defenderId: string;
  ownershipVersion: number;
  theme: string;
  status: string;
  deadline: Date;
  createdAt: Date;
  reason: string | null;
}

interface CraftStats {
  occupied: number;
  bounds: { min: [number, number, number]; max: [number, number, number] };
  silhouette: string;
}

interface Submission {
  playerId: string;
  versionId: string | null;
  grantId: string | null;
  stats: CraftStats | null;
}

interface Settlement {
  rubric: string;
  winnerId: string | null;
  outcome: 'challenger_won' | 'defender_won' | 'tie';
  transferred: boolean;
  ownerId: string;
  challenger: ReturnType<typeof bridgeScore> & { playerId: string; versionId: string | null };
  defender: ReturnType<typeof bridgeScore> & { playerId: string; versionId: string | null };
}

export const MATCH_FIELDS = `m.id, m.subplot_id AS "subplotId",
  m.challenger_id AS "challengerId", m.defender_id AS "defenderId",
  m.ownership_version AS "ownershipVersion", m.theme, m.status, m.deadline,
  m.created_at AS "createdAt", m.reason`;

export async function matchFor(db: PoolClient, id: string, actor: string) {
  const match = (await db.query<Match>(
    `SELECT ${MATCH_FIELDS} FROM craft_challenges m WHERE m.id = $1
     AND $2 IN (m.challenger_id,m.defender_id) FOR UPDATE OF m`, [id, actor],
  )).rows[0];
  if (!match) fail(404, 'contest_unavailable', 'This contest is unavailable.');
  return match;
}

export async function ownershipFor(db: PoolClient, subplotId: string) {
  return (await db.query<{ ownerId: string | null; version: number; parcelId: string }>(
    `SELECT o.player_id AS "ownerId", o.version, d.parcel_id AS "parcelId"
     FROM parcel_defs d JOIN parcels p ON p.id = d.parcel_id
     JOIN parcel_ownership o ON o.subplot_id = d.id
     WHERE d.id = $1 AND d.eligible AND d.contestable AND p.eligible FOR UPDATE OF o`, [subplotId],
  )).rows[0];
}

export async function craftPermission(db: PoolClient, playerId: string, versionId: string, now: Date) {
  return (await db.query<{ grantId: string | null }>(
    `SELECT CASE WHEN c.player_id = $1 THEN NULL ELSE g.id END AS "grantId"
     FROM craft_versions v JOIN crafts c ON c.id = v.craft_id
     LEFT JOIN moderated_crafts removed ON removed.craft_id = c.id
     LEFT JOIN LATERAL (
       SELECT grant_row.id FROM craft_use_grants grant_row
       JOIN alliances a ON a.id = grant_row.alliance_id AND a.closed_at IS NULL
       JOIN alliance_members borrower ON borrower.alliance_id = a.id AND borrower.player_id = $1
       JOIN alliance_members owner ON owner.alliance_id = a.id AND owner.player_id = c.player_id
       WHERE grant_row.version_id = v.id AND grant_row.owner_id = c.player_id AND grant_row.revoked_at IS NULL
       AND (grant_row.expires_at IS NULL OR grant_row.expires_at > $3)
       AND NOT EXISTS (
         SELECT 1 FROM social_blocks b WHERE
         (b.player_id = $1 AND b.blocked_id = c.player_id) OR
         (b.player_id = c.player_id AND b.blocked_id = $1)
       )
       ORDER BY grant_row.created_at, grant_row.id LIMIT 1
     ) g ON c.player_id <> $1
     WHERE v.id = $2 AND removed.craft_id IS NULL AND (c.player_id = $1 OR g.id IS NOT NULL)`,
    [playerId, versionId, now],
  )).rows[0];
}

export async function matchSubmissions(db: PoolClient, id: string) {
  return (await db.query<Submission>(
    `SELECT s.player_id AS "playerId", s.version_id AS "versionId",
       s.grant_id AS "grantId", v.stats FROM challenge_submissions s
       LEFT JOIN craft_versions v ON v.id = s.version_id
       WHERE s.challenge_id = $1 ORDER BY s.player_id`, [id],
  )).rows;
}

export async function recordSubmission(db: PoolClient, match: Match, actor: string, versionId: string, now: Date) {
  if (match.status !== 'accepted') fail(409, 'contest_state', 'Accept the contest before submitting a craft.');
  const permission = await craftPermission(db, actor, versionId, now);
  if (!permission) fail(403, 'craft_unavailable', 'Choose one of your crafts or an active alliance loan.');
  await db.query(
    `INSERT INTO challenge_submissions (challenge_id,player_id,version_id,grant_id,submitted_at)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (challenge_id,player_id) DO UPDATE
     SET version_id = EXCLUDED.version_id, grant_id = EXCLUDED.grant_id, submitted_at = EXCLUDED.submitted_at`,
    [match.id, actor, versionId, permission.grantId, now],
  );
  const submissions = await matchSubmissions(db, match.id);
  if (submissions.length !== 2) return { id: match.id, status: 'accepted', versionId };
  for (const submission of submissions) {
    const stillPermitted = submission.versionId && await craftPermission(db, submission.playerId, submission.versionId, now);
    if (!stillPermitted || stillPermitted.grantId !== submission.grantId) {
      await db.query('DELETE FROM challenge_submissions WHERE challenge_id=$1 AND player_id=$2',
        [match.id, submission.playerId]);
      return { id: match.id, status: 'accepted', versionId };
    }
  }
  await db.query("UPDATE craft_challenges SET status='locked' WHERE id=$1", [match.id]);
  return { id: match.id, status: 'locked', versionId };
}

export async function expireMatches(db: PoolClient, now: Date) {
  await db.query(
    `UPDATE craft_challenges SET status='expired', closed_at=$1, reason='deadline'
     WHERE status IN ('proposed','accepted') AND deadline <= $1`, [now],
  );
}

export async function cancelMatch(db: PoolClient, id: string, reason: string, now: Date) {
  await db.query("UPDATE craft_challenges SET status='canceled', reason=$2, closed_at=$3 WHERE id=$1",
    [id, reason, now]);
  return { id, status: 'canceled' as const, reason };
}

export async function settleMatch(db: PoolClient, match: Match, now: Date) {
  if (match.status === 'settled') {
    const existing = (await db.query<{ result: Settlement }>(
      'SELECT result FROM challenge_settlements WHERE challenge_id=$1', [match.id],
    )).rows[0];
    return { id: match.id, status: 'settled' as const, settlement: existing.result };
  }
  if (match.status !== 'locked') fail(409, 'contest_state', 'Both craft versions must be locked before settlement.');
  const land = await ownershipFor(db, match.subplotId);
  if (!land || land.ownerId !== match.defenderId || land.version !== match.ownershipVersion) {
    return cancelMatch(db, match.id, 'ownership_changed', now);
  }
  const submissions = await matchSubmissions(db, match.id);
  const challenger = submissions.find(({ playerId }) => playerId === match.challengerId);
  const defender = submissions.find(({ playerId }) => playerId === match.defenderId);
  if (!challenger?.stats || !defender?.stats) return cancelMatch(db, match.id, 'craft_unavailable', now);
  const challengerScore = bridgeScore(challenger.stats);
  const defenderScore = bridgeScore(defender.stats);
  const transferred = challengerScore.total > defenderScore.total;
  const winnerId = transferred ? match.challengerId : defenderScore.total > challengerScore.total ? match.defenderId : null;
  if (transferred) {
    await db.query(
      'UPDATE parcel_ownership SET player_id=$2, version=version+1, updated_at=$3 WHERE subplot_id=$1',
      [match.subplotId, match.challengerId, now],
    );
  }
  const settlement: Settlement = {
    rubric: match.theme, winnerId, transferred,
    outcome: transferred ? 'challenger_won' : winnerId ? 'defender_won' : 'tie',
    ownerId: transferred ? match.challengerId : match.defenderId,
    challenger: { playerId: match.challengerId, versionId: challenger.versionId, ...challengerScore },
    defender: { playerId: match.defenderId, versionId: defender.versionId, ...defenderScore },
  };
  await db.query('INSERT INTO challenge_settlements (challenge_id,result,settled_at) VALUES ($1,$2,$3)',
    [match.id, settlement, now]);
  await db.query("UPDATE craft_challenges SET status='settled', closed_at=$2 WHERE id=$1", [match.id, now]);
  return { id: match.id, status: 'settled' as const, settlement };
}

export function bridgeScore(stats: CraftStats) {
  const { occupied, bounds, silhouette } = stats;
  const [width, height, depth] = bounds.max.map((max, i) => max - bounds.min[i] + 1);
  const offsetX = Math.floor((GRID_SIDE - width) / 2) - bounds.min[0];
  const offsetY = -bounds.min[1];
  let intersection = 0;
  let union = 0;
  for (let y = 0; y < GRID_SIDE; y++) {
    for (let x = 0; x < GRID_SIDE; x++) {
      const originalX = x - offsetX;
      const originalY = y - offsetY;
      const occupiedPixel = originalX >= 0 && originalX < GRID_SIDE && originalY >= 0 && originalY < GRID_SIDE &&
        silhouette[originalY * GRID_SIDE + originalX] === '1';
      const pier = (x >= 14 && x <= 17) || (x >= 30 && x <= 33);
      const targetPixel = (y <= 8 && pier) || (y >= 8 && y <= 10 && x >= 12 && x <= 35);
      if (targetPixel && occupiedPixel) intersection++;
      if (targetPixel || occupiedPixel) union++;
    }
  }
  const silhouettePoints = Math.round(60 * intersection / union);
  const dimensionPoints = width >= 16 && width <= 32 && height >= 6 && height <= 16 && depth >= 3 && depth <= 20 ? 25 : 0;
  const budgetPoints = occupied >= 60 && occupied <= 5000 ? 15 : 0;
  return { total: silhouettePoints + dimensionPoints + budgetPoints, silhouettePoints, dimensionPoints, budgetPoints };
}
