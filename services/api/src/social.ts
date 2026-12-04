import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Config } from './config.js';
import { Database } from './db.js';
import { grantDemoProgress } from './economy-ledger.js';
import { fail } from './errors.js';
import type { Identity } from './identity.js';
import {
  answerInvite, detachMember, invalidateLoans, inviteMember, listAlliances,
  makeAlliance, offerVersion, requireAlliance, revokeVersion,
} from './social-alliances.js';
import { readMessages, requestChat, requireConnection, requireThread, respondToChat, writeMessage } from './social-chat.js';
import {
  cancelMatch, expireMatches, matchFor, MATCH_FIELDS, ownershipFor, recordSubmission, settleMatch,
} from './social-contest.js';
import type { Match } from './social-contest.js';
import { booleanValue, identifier, textValue, uuid, valueObject } from './social-input.js';
import { ensureFixtureParcels, grantFixtureVisits } from './social-visits.js';

const MINUTE = 60_000;
const CONTEST_WINDOW = 24 * 60 * MINUTE;
const CLAIM_XP = 500;
const CLAIM_CAP = 2;

interface Actor {
  id: string;
  alias: string;
  listed: boolean;
  suspendedAt: Date | null;
  fixture: boolean;
}

interface Subplot {
  id: string;
  cellId: string | null;
  boundary: number[][] | null;
  ownerId: string | null;
  ownerAlias: string | null;
  claimed: boolean;
  version: number;
  contestable: boolean;
  blocked: boolean;
}

export async function lockSocial(db: PoolClient) {
  // Pilot social actions share one transaction lock so grant, ownership, moderation,
  // account deletion and settlement changes cannot observe half-applied changes.
  await db.query('SELECT pg_advisory_xact_lock(106125, 5)');
}

function pairBlocked(left: string, right: string) {
  return `EXISTS (SELECT 1 FROM social_blocks b WHERE
         (b.player_id=${left} AND b.blocked_id=${right}) OR
         (b.player_id=${right} AND b.blocked_id=${left}))`;
}

export class Social {
  constructor(
    private readonly database: Database,
    private readonly config: Config,
    private readonly clock: () => number = Date.now,
  ) {}

  private async actor(db: PoolClient, identity: Identity): Promise<Actor> {
    if (this.config.production && process.env.FIELD_ATLAS_ENABLE_SOCIAL !== 'true') {
      fail(404, 'social_unavailable', 'Social play is unavailable.');
    }
    const issuer = this.config.issuer;
    const fingerprint = createHash('sha256').update(`${issuer}\n${identity.sub}`).digest();
    const tombstone = await db.query('SELECT 1 FROM deleted_accounts WHERE identity_fingerprint=$1', [fingerprint]);
    if (tombstone.rowCount) fail(401, 'unauthorized', 'Your account is unavailable.');
    const player = (await db.query<{ id: string }>(
      `SELECT id FROM players WHERE issuer=$1 AND subject=$2`, [issuer, identity.sub],
    )).rows[0] ?? (await db.query<{ id: string }>(
      `INSERT INTO players (id,issuer,subject,display_name) VALUES ($1,$2,$3,$4)
       ON CONFLICT (issuer,subject) DO UPDATE SET subject=EXCLUDED.subject RETURNING id`,
      [randomUUID(), issuer, identity.sub, identity.displayName],
    )).rows[0];
    const displayCharacters = [...identity.displayName.trim()];
    const alias = displayCharacters.length >= 2 ? displayCharacters.slice(0, 40).join('') : 'Explorer';
    const fixture = this.config.fixtureMode && identity.fixture;
    await db.query(
      'INSERT INTO social_profiles (player_id,alias,listed) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [player.id, alias, fixture],
    );
    const profile = (await db.query<Omit<Actor, 'fixture'>>(
      `SELECT player_id AS id, alias, listed, suspended_at AS "suspendedAt" FROM social_profiles WHERE player_id=$1`,
      [player.id],
    )).rows[0];
    return { ...profile, fixture };
  }

  private async view<T>(
    identity: Identity, action: (db: PoolClient, actor: Actor, now: Date) => Promise<T>, allowSuspended = false,
  ) {
    return this.database.transaction(async (db) => {
      await lockSocial(db);
      const actor = await this.actor(db, identity);
      if (actor.suspendedAt && !allowSuspended) fail(403, 'social_suspended', 'Social play is paused for this account.');
      return action(db, actor, new Date(this.clock()));
    });
  }

  private async mutate<T>(
    identity: Identity, name: string, rawKey: unknown, input: unknown,
    action: (db: PoolClient, actor: Actor, now: Date) => Promise<T>,
    allowSuspended = false,
  ) {
    const key = identifier(rawKey);
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.view(identity, async (db, actor, now) => {
      const operation = 'social:' + name;
      const saved = (await db.query<{ hash: string; response: T }>(
        `SELECT payload_hash AS hash,response FROM idempotent_operations
         WHERE player_id=$1 AND operation=$2 AND key=$3`,
        [actor.id, operation, key],
      )).rows[0];
      if (saved) {
        if (saved.hash !== hash) fail(409, 'idempotency_conflict', 'This action key was used for different input.');
        return saved.response;
      }
      const response = await action(db, actor, now);
      await db.query(
        'INSERT INTO idempotent_operations (player_id,operation,key,payload_hash,response) VALUES ($1,$2,$3,$4,$5)',
        [actor.id, operation, key, hash, response],
      );
      return response;
    }, allowSuspended);
  }

  private async territoryState(db: PoolClient, playerId: string, now: Date) {
    const result = (await db.query<{ xp: number; lastClaimAt: Date | null }>(
      `SELECT COALESCE((SELECT xp FROM player_progress WHERE player_id=$1),0) AS xp,
       (SELECT max(claimed_at) FROM territory_claims WHERE player_id=$1) AS "lastClaimAt"`, [playerId],
    )).rows[0];
    const configured = Number(process.env.TERRITORY_CLAIM_COOLDOWN_MINUTES ?? 60);
    const cooldown = Number.isFinite(configured) && configured >= 0 ? configured * MINUTE : 60 * MINUTE;
    const next = result.lastClaimAt ? new Date(result.lastClaimAt.getTime() + cooldown) : null;
    return { xp: result.xp, cooldownUntil: next && next > now ? next : null };
  }

  private async recentVisit(db: PoolClient, actor: string, parcelId: string, now: Date) {
    return (await db.query(
      `SELECT 1 FROM parcel_visits v JOIN parcels p ON p.id=v.parcel_id
       WHERE v.player_id=$1 AND v.parcel_id=$2 AND v.expires_at>$3 AND p.eligible
       AND (NOT p.fixture OR $4)`, [actor, parcelId, now, this.config.fixtureMode],
    )).rowCount;
  }

  parcels(identity: Identity) {
    return this.view(identity, async (db, actor, now) => {
      if (actor.fixture) await ensureFixtureParcels(db);
      const current = await this.territoryState(db, actor.id, now);
      const available = (await db.query<{
        id: string; name: string; description: string; eligibleUntil: Date | null; subplots: Subplot[];
      }>(
        `SELECT p.id,p.name,p.description,v.expires_at AS "eligibleUntil",
         jsonb_agg(jsonb_build_object(
           'id',d.id,'cellId',visited.cell_id,
           'boundary',CASE WHEN visited.cell_id IS NOT NULL THEN ST_AsGeoJSON(cell.boundary,12)::jsonb->'coordinates'->0 END,
           'ownerId',CASE WHEN o.player_id=$1 OR (peer.listed AND peer.suspended_at IS NULL
               AND NOT ${pairBlocked('$1','o.player_id')}) THEN o.player_id END,
           'ownerAlias',CASE WHEN o.player_id=$1 OR (peer.listed AND peer.suspended_at IS NULL
               AND NOT ${pairBlocked('$1','o.player_id')}) THEN peer.alias END,
           'claimed',o.player_id IS NOT NULL,'version',COALESCE(o.version,0),
           'contestable',d.contestable,'blocked',${pairBlocked('$1','o.player_id')}
         ) ORDER BY d.id) AS subplots
         FROM parcels p JOIN parcel_defs d ON d.parcel_id=p.id AND d.eligible
         JOIN pilot_cells cell ON cell.pilot_id=d.pilot_id AND cell.cell_id=d.cell_id
         LEFT JOIN parcel_visits v ON v.parcel_id=p.id AND v.player_id=$1 AND v.expires_at>$2
         LEFT JOIN discovered_cells visited ON visited.cell_id=d.cell_id AND visited.pilot_id=d.pilot_id AND visited.player_id=$1
         LEFT JOIN parcel_ownership o ON o.subplot_id=d.id
         LEFT JOIN social_profiles peer ON peer.player_id=o.player_id
         WHERE p.eligible AND (NOT p.fixture OR $3)
         AND (v.parcel_id IS NOT NULL OR visited.cell_id IS NOT NULL OR o.player_id=$1)
         GROUP BY p.id,v.expires_at ORDER BY p.name LIMIT 100`, [actor.id, now, this.config.fixtureMode],
      )).rows;
      const parcels = available.map((parcel) => ({
        ...parcel,
        canClaim: Boolean(parcel.eligibleUntil && current.xp >= CLAIM_XP && !current.cooldownUntil &&
          parcel.subplots.some((subplot) => !subplot.claimed)),
        subplots: parcel.subplots.map(({ contestable, blocked, ...subplot }) => ({
          ...subplot,
          canChallenge: Boolean(contestable && !blocked && subplot.ownerId && subplot.ownerId !== actor.id &&
            parcel.eligibleUntil && current.xp >= CLAIM_XP),
        })),
      }));
      return { parcels, ...current, claimXp: CLAIM_XP, claimCap: CLAIM_CAP };
    });
  }

  claim(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const parcelId = identifier(rawId);
    const input = valueObject(raw);
    if (input.subplotIds !== undefined && (!Array.isArray(input.subplotIds) ||
        input.subplotIds.length === 0 || input.subplotIds.length > CLAIM_CAP)) {
      fail(400, 'invalid_claim', `Choose up to ${CLAIM_CAP} subplots.`);
    }
    const requested = Array.isArray(input.subplotIds) ? [...new Set(input.subplotIds.map(identifier))].sort() : null;
    return this.mutate(identity, 'claim', key, { parcelId, requested }, async (db, actor, now) => {
      const progress = await this.territoryState(db, actor.id, now);
      if (progress.xp < CLAIM_XP) fail(403, 'claim_locked', `Earn ${CLAIM_XP} XP to unlock claims.`);
      if (progress.cooldownUntil) fail(409, 'claim_cooldown', 'Your next claim is still cooling down.');
      if (!await this.recentVisit(db, actor.id, parcelId, now)) {
        fail(403, 'visit_required', 'Make a recent qualifying visit to this parcel first.');
      }
      const free = (await db.query<{ id: string }>(
        `SELECT d.id FROM parcel_defs d LEFT JOIN parcel_ownership o ON o.subplot_id=d.id
         WHERE d.parcel_id=$1 AND d.eligible AND o.player_id IS NULL ORDER BY d.id`, [parcelId],
      )).rows.map(({ id }) => id);
      const ids = requested ?? free.slice(0, CLAIM_CAP);
      if (!ids.length || ids.some((id) => !free.includes(id))) {
        fail(409, 'claim_unavailable', 'One or more selected subplots are already owned or unavailable.');
      }
      const subplots = (await db.query(
        `INSERT INTO parcel_ownership (subplot_id,player_id,updated_at)
         SELECT unnest($1::text[]),$2,$3
         ON CONFLICT (subplot_id) DO UPDATE SET player_id=EXCLUDED.player_id,
           version=parcel_ownership.version+1, updated_at=EXCLUDED.updated_at
         WHERE parcel_ownership.player_id IS NULL
         RETURNING subplot_id AS id,player_id AS "ownerId",version`, [ids, actor.id, now],
      )).rows;
      if (subplots.length !== ids.length) fail(409, 'claim_unavailable', 'A competing claim was accepted first.');
      await db.query(
        'INSERT INTO territory_claims (id,player_id,parcel_id,subplot_ids,claimed_at) VALUES ($1,$2,$3,$4,$5)',
        [randomUUID(), actor.id, parcelId, ids, now],
      );
      return { parcelId, subplots: subplots.map((subplot) => ({ ...subplot, ownerAlias: actor.alias })) };
    });
  }

  profile(identity: Identity) {
    return this.view(identity, async (_db, actor) => ({
      alias: actor.alias, listed: actor.listed, canModerate: this.isModerator(identity),
    }), true);
  }

  players(identity: Identity) {
    return this.view(identity, async (db, actor) => ({
      profile: { id: actor.id, alias: actor.alias, listed: actor.listed },
      players: (await db.query(
        `SELECT peer.player_id AS id,peer.alias FROM social_profiles peer
         WHERE peer.player_id<>$1 AND peer.suspended_at IS NULL AND peer.listed
         AND NOT ${pairBlocked('$1','peer.player_id')} ORDER BY peer.alias,peer.player_id LIMIT 100`, [actor.id],
      )).rows,
    }));
  }

  visibility(identity: Identity, raw: unknown, key: unknown) {
    const body = valueObject(raw);
    const alias = textValue(body.alias, 2, 40);
    const listed = booleanValue(body.listed);
    return this.mutate(identity, 'visibility', key, { alias, listed }, async (db, actor) => {
      await db.query('UPDATE social_profiles SET alias=$2,listed=$3 WHERE player_id=$1', [actor.id, alias, listed]);
      return { alias, listed };
    });
  }

  demo(identity: Identity, key: unknown) {
    if (!identity.fixture || !this.config.fixtureMode || this.config.production) {
      fail(404, 'fixtures_disabled', 'The demo kit is unavailable.');
    }
    return this.mutate(identity, 'demo', key, {}, async (db, actor, now) => {
      await grantDemoProgress(db, actor.id);
      await grantFixtureVisits(db, actor.id, now);
      return { granted: true, xp: (await this.territoryState(db, actor.id, now)).xp };
    });
  }

  inbox(identity: Identity, allowSuspended = false) {
    return this.view(identity, async (db, actor, now) => {
      await expireMatches(db, now);
      const requests = (await db.query(
        `SELECT r.id,r.requester_id AS "requesterId",requester.alias AS "requesterAlias",
          r.recipient_id AS "recipientId",recipient.alias AS "recipientAlias",
          r.parcel_id AS "parcelId",r.thread_id AS "threadId",r.status,r.created_at AS "createdAt"
         FROM chat_requests r LEFT JOIN social_profiles requester ON requester.player_id=r.requester_id
         LEFT JOIN social_profiles recipient ON recipient.player_id=r.recipient_id
         WHERE $1 IN (r.requester_id,r.recipient_id) AND NOT ${pairBlocked('r.requester_id','r.recipient_id')}
         ORDER BY r.created_at DESC,r.id LIMIT 100`, [actor.id],
      )).rows;
      const threads = (await db.query(
        `SELECT t.id,other.player_id AS "otherPlayerId",other.alias AS "otherAlias",other.alias,
           m.muted,GREATEST(t.created_at,last_message."createdAt") AS "updatedAt"
         FROM thread_members m JOIN chat_threads t ON t.id=m.thread_id
         JOIN social_profiles other ON other.player_id=CASE WHEN t.first_player_id=$1 THEN t.second_player_id ELSE t.first_player_id END
         LEFT JOIN LATERAL (
           SELECT created_at AS "createdAt" FROM chat_messages WHERE thread_id=t.id AND removed_at IS NULL
           ORDER BY created_at DESC,id DESC LIMIT 1
         ) last_message ON true
         WHERE m.player_id=$1 AND other.suspended_at IS NULL AND NOT ${pairBlocked('$1','other.player_id')}
         ORDER BY "updatedAt" DESC,t.id LIMIT 100`, [actor.id],
      )).rows;
      const challenges = (await db.query(
        `SELECT ${MATCH_FIELDS},ca.alias AS "challengerAlias",da.alias AS "defenderAlias",
           pd.parcel_id AS "parcelId",p.name AS "parcelName",self.version_id AS "myVersionId",
           settled.result AS settlement,
           CASE WHEN m.status IN ('locked','settled') THEN (SELECT jsonb_agg(jsonb_build_object(
             'playerId',s.player_id,'versionId',s.version_id) ORDER BY s.player_id)
             FROM challenge_submissions s WHERE s.challenge_id=m.id) END AS submissions
         FROM craft_challenges m JOIN parcel_defs pd ON pd.id=m.subplot_id JOIN parcels p ON p.id=pd.parcel_id
         LEFT JOIN social_profiles ca ON ca.player_id=m.challenger_id LEFT JOIN social_profiles da ON da.player_id=m.defender_id
         LEFT JOIN challenge_submissions self ON self.challenge_id=m.id AND self.player_id=$1
         LEFT JOIN challenge_settlements settled ON settled.challenge_id=m.id
         WHERE $1 IN (m.challenger_id,m.defender_id) AND NOT ${pairBlocked('m.challenger_id','m.defender_id')}
         ORDER BY m.created_at DESC,m.id LIMIT 100`, [actor.id],
      )).rows;
      const allianceInvites = (await db.query(
        `SELECT i.id,i.alliance_id AS "allianceId",a.name AS "allianceName",i.status,
           i.inviter_id AS "inviterId",inviter.alias AS "inviterAlias",i.recipient_id AS "recipientId",i.created_at AS "createdAt"
         FROM alliance_invitations i JOIN alliances a ON a.id=i.alliance_id AND a.closed_at IS NULL
         LEFT JOIN social_profiles inviter ON inviter.player_id=i.inviter_id
         WHERE $1 IN (i.inviter_id,i.recipient_id) AND NOT ${pairBlocked('i.inviter_id','i.recipient_id')}
         ORDER BY i.created_at DESC,i.id LIMIT 100`, [actor.id],
      )).rows;
      const blocks = (await db.query(
        `SELECT b.blocked_id AS "playerId",s.alias FROM social_blocks b
         LEFT JOIN social_profiles s ON s.player_id=b.blocked_id WHERE b.player_id=$1 ORDER BY s.alias LIMIT 100`,
        [actor.id],
      )).rows;
      return { requests, threads, challenges, allianceInvites, blocks };
    }, allowSuspended);
  }

  chatRequest(identity: Identity, raw: unknown, key: unknown) {
    const body = valueObject(raw);
    const playerId = uuid(body.playerId);
    const parcelId = body.parcelId == null ? null : identifier(body.parcelId);
    return this.mutate(identity, 'chat-request', key, { playerId, parcelId },
      (db, actor, now) => requestChat(db, actor.id, playerId, parcelId, now));
  }

  respondToChat(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const accept = booleanValue(valueObject(raw).accept);
    return this.mutate(identity, 'chat-response', key, { id, accept },
      (db, actor, now) => respondToChat(db, actor.id, id, accept, now));
  }

  messages(identity: Identity, rawId: unknown, rawBefore: unknown) {
    const id = uuid(rawId);
    const before = rawBefore == null ? null : uuid(rawBefore);
    return this.view(identity, (db, actor) => readMessages(db, actor.id, id, before));
  }

  sendMessage(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const content = textValue(valueObject(raw).text, 1, 1_000);
    return this.mutate(identity, 'chat-message', key, { id, content },
      (db, actor, now) => writeMessage(db, actor.id, id, content, now));
  }

  mute(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const muted = booleanValue(valueObject(raw).muted);
    return this.mutate(identity, 'chat-mute', key, { id, muted }, async (db, actor) => {
      await requireThread(db, actor.id, id);
      await db.query('UPDATE thread_members SET muted=$3 WHERE thread_id=$1 AND player_id=$2', [id, actor.id, muted]);
      return { muted };
    });
  }

  block(identity: Identity, raw: unknown, key: unknown) {
    const body = valueObject(raw);
    const playerId = uuid(body.playerId);
    const blocked = body.blocked === undefined ? true : booleanValue(body.blocked);
    return this.mutate(identity, 'block', key, { playerId, blocked }, async (db, actor, now) => {
      if (actor.id === playerId) fail(400, 'self_action', 'Choose another explorer.');
      if (blocked) {
        const target = (await db.query('SELECT 1 FROM social_profiles WHERE player_id=$1', [playerId])).rowCount;
        if (!target) fail(404, 'explorer_unavailable', 'This explorer is unavailable.');
        await db.query('INSERT INTO social_blocks (player_id,blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
          [actor.id, playerId]);
        await db.query(
          `UPDATE chat_requests SET status='canceled',answered_at=$3 WHERE status='pending'
           AND $1 IN (requester_id,recipient_id) AND $2 IN (requester_id,recipient_id)`, [actor.id, playerId, now],
        );
        await db.query(
          `UPDATE alliance_invitations SET status='canceled' WHERE status='pending'
           AND $1 IN (inviter_id,recipient_id) AND $2 IN (inviter_id,recipient_id)`, [actor.id, playerId],
        );
        await db.query(
          `UPDATE craft_challenges SET status='canceled',closed_at=$3,reason='connection_closed'
           WHERE status IN ('proposed','accepted') AND $1 IN (challenger_id,defender_id) AND $2 IN (challenger_id,defender_id)`,
          [actor.id, playerId, now],
        );
        await invalidateLoans(db, now);
      } else {
        await db.query('DELETE FROM social_blocks WHERE player_id=$1 AND blocked_id=$2', [actor.id, playerId]);
      }
      return { playerId, blocked };
    });
  }

  challenge(identity: Identity, raw: unknown, key: unknown) {
    const subplotId = identifier(valueObject(raw).subplotId);
    return this.mutate(identity, 'contest-create', key, { subplotId }, async (db, actor, now) => {
      await expireMatches(db, now);
      const land = await ownershipFor(db, subplotId);
      if (!land?.ownerId || land.ownerId === actor.id) fail(404, 'subplot_unavailable', 'Choose an eligible subplot owned by another explorer.');
      await requireConnection(db, actor.id, land.ownerId);
      const defender = (await db.query('SELECT 1 FROM social_profiles WHERE player_id=$1 AND listed', [land.ownerId])).rowCount;
      if (!defender) fail(404, 'subplot_unavailable', 'This subplot is not open to challenges.');
      const progress = await this.territoryState(db, actor.id, now);
      if (progress.xp < CLAIM_XP || !await this.recentVisit(db, actor.id, land.parcelId, now)) {
        fail(403, 'contest_locked', `Earn ${CLAIM_XP} XP and complete a qualifying visit first.`);
      }
      const overlap = (await db.query(
        `SELECT 1 FROM craft_challenges WHERE subplot_id=$1 AND (
           status IN ('proposed','accepted','locked') OR
           (status='settled' AND created_at>$2 AND $3 IN (challenger_id,defender_id) AND $4 IN (challenger_id,defender_id))
         )`, [subplotId, new Date(now.getTime() - CONTEST_WINDOW), actor.id, land.ownerId],
      )).rowCount;
      if (overlap) fail(409, 'contest_busy', 'A contest is open or this matchup is on cooldown.');
      const id = randomUUID();
      const deadline = new Date(now.getTime() + CONTEST_WINDOW);
      const challengerAlias = actor.alias;
      const proposal = (await db.query(
        `INSERT INTO craft_challenges (id,subplot_id,challenger_id,defender_id,ownership_version,status,created_at,deadline)
         VALUES ($1,$2,$3,$4,$5,'proposed',$6,$7)
         RETURNING id,subplot_id AS "subplotId",challenger_id AS "challengerId",defender_id AS "defenderId",
           ownership_version AS "ownershipVersion",theme,status,deadline`,
        [id, subplotId, actor.id, land.ownerId, land.version, now, deadline],
      )).rows[0];
      return { ...proposal, challengerAlias };
    });
  }

  respondToChallenge(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const accept = booleanValue(valueObject(raw).accept);
    return this.mutate(identity, 'contest-response', key, { id, accept }, async (db, actor, now) => {
      await expireMatches(db, now);
      const match = await matchFor(db, id, actor.id);
      if (match.defenderId !== actor.id || match.status !== 'proposed') fail(409, 'contest_state', 'This contest cannot be answered.');
      await requireConnection(db, actor.id, match.challengerId);
      const land = await ownershipFor(db, match.subplotId);
      if (!land || land.version !== match.ownershipVersion || land.ownerId !== actor.id) {
        return cancelMatch(db, id, 'ownership_changed', now);
      }
      const status = accept ? 'accepted' : 'declined';
      const deadline = accept ? new Date(now.getTime() + CONTEST_WINDOW) : match.deadline;
      await db.query('UPDATE craft_challenges SET status=$2,deadline=$3,closed_at=$4 WHERE id=$1',
        [id, status, deadline, accept ? null : now]);
      return { id, status, deadline };
    });
  }

  submit(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const versionId = uuid(valueObject(raw).versionId);
    return this.mutate(identity, 'contest-submit', key, { id, versionId }, async (db, actor, now) => {
      await expireMatches(db, now);
      await invalidateLoans(db, now);
      const match = await matchFor(db, id, actor.id);
      await requireConnection(db, actor.id, match.challengerId === actor.id ? match.defenderId : match.challengerId);
      return recordSubmission(db, match, actor.id, versionId, now);
    });
  }

  cancelChallenge(identity: Identity, rawId: unknown, key: unknown) {
    const id = uuid(rawId);
    return this.mutate(identity, 'contest-cancel', key, { id }, async (db, actor, now) => {
      await expireMatches(db, now);
      const match = await matchFor(db, id, actor.id);
      if (!['proposed','accepted'].includes(match.status)) fail(409, 'contest_state', 'This contest can no longer be canceled.');
      return cancelMatch(db, id, 'withdrawn', now);
    });
  }

  settleChallenge(identity: Identity, rawId: unknown, key: unknown) {
    const id = uuid(rawId);
    return this.mutate(identity, 'contest-settle', key, { id }, async (db, actor, now) => {
      const match = await matchFor(db, id, actor.id);
      await requireConnection(db, actor.id, match.challengerId === actor.id ? match.defenderId : match.challengerId);
      return settleMatch(db, match, now);
    });
  }

  alliances(identity: Identity) {
    return this.view(identity, (db, actor, now) => listAlliances(db, actor.id, now));
  }

  createAlliance(identity: Identity, raw: unknown, key: unknown) {
    const name = textValue(valueObject(raw).name, 2, 60);
    return this.mutate(identity, 'alliance-create', key, { name },
      (db, actor, now) => makeAlliance(db, actor.id, name, now));
  }

  invite(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const playerId = uuid(valueObject(raw).playerId);
    return this.mutate(identity, 'alliance-invite', key, { id, playerId },
      (db, actor, now) => inviteMember(db, id, actor.id, playerId, now));
  }

  respondToInvite(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const accept = booleanValue(valueObject(raw).accept);
    return this.mutate(identity, 'alliance-response', key, { id, accept },
      (db, actor, now) => answerInvite(db, id, actor.id, accept, now));
  }

  offerCraft(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const body = valueObject(raw);
    const versionId = uuid(body.versionId);
    const expiresAt = body.expiresAt == null ? null : new Date(typeof body.expiresAt === 'string' ? body.expiresAt : NaN);
    if (expiresAt && !Number.isFinite(expiresAt.getTime())) fail(400, 'invalid_deadline', 'Enter a valid loan deadline.');
    return this.mutate(identity, 'alliance-offer', key, { id, versionId, expiresAt }, (db, actor, now) => {
      if (expiresAt && (expiresAt <= now || expiresAt.getTime()-now.getTime() > 365 * CONTEST_WINDOW)) {
        fail(400, 'invalid_deadline', 'Choose a future expiry within one year.');
      }
      return offerVersion(db, id, actor.id, versionId, expiresAt, now);
    });
  }

  revokeCraft(identity: Identity, rawId: unknown, rawGrantId: unknown, key: unknown) {
    const id = uuid(rawId);
    const grantId = uuid(rawGrantId);
    return this.mutate(identity, 'alliance-revoke', key, { id, grantId },
      (db, actor, now) => revokeVersion(db, id, actor.id, grantId, now));
  }

  leaveAlliance(identity: Identity, rawId: unknown, key: unknown) {
    const id = uuid(rawId);
    return this.mutate(identity, 'alliance-leave', key, { id }, async (db, actor, now) => {
      const alliance = await requireAlliance(db, id, actor.id);
      return detachMember(db, id, actor.id, alliance.ownerId, now);
    });
  }

  removeMember(identity: Identity, rawId: unknown, rawPlayerId: unknown, key: unknown) {
    const id = uuid(rawId);
    const playerId = uuid(rawPlayerId);
    return this.mutate(identity, 'alliance-remove', key, { id, playerId }, async (db, actor, now) => {
      const alliance = await requireAlliance(db, id, actor.id, true);
      if (playerId === actor.id) fail(400, 'self_action', 'Use Leave alliance to leave as the owner.');
      return detachMember(db, id, playerId, alliance.ownerId, now);
    });
  }

  async tick() {
    return this.database.transaction(async (db) => {
      await lockSocial(db);
      const now = new Date(this.clock());
      await expireMatches(db, now);
      await invalidateLoans(db, now);
      const locked = (await db.query<Match>(
        `SELECT ${MATCH_FIELDS} FROM craft_challenges m WHERE m.status='locked' ORDER BY m.created_at,m.id LIMIT 20 FOR UPDATE OF m SKIP LOCKED`,
      )).rows;
      for (const match of locked) await settleMatch(db, match, now);
      await db.query('DELETE FROM parcel_visits WHERE expires_at <= $1', [now]);
    });
  }

  reports(identity: Identity) {
    return this.view(identity, async (db, actor) => ({
      reports: (await db.query(
        `SELECT id,kind,target_id AS "targetId",status,
           CASE WHEN reporter_id=$1 THEN reason END AS reason,
           ((reporter_id=$1 AND status='dismissed') OR
             (target_owner_id=$1 AND status='removed')) AS "canAppeal", created_at AS "createdAt"
         FROM social_reports WHERE reporter_id=$1 OR target_owner_id=$1 ORDER BY created_at DESC,id LIMIT 100`, [actor.id],
      )).rows,
    }), true);
  }

  report(identity: Identity, raw: unknown, key: unknown) {
    const body = valueObject(raw);
    const kind = body.kind;
    if (kind !== 'place' && kind !== 'player' && kind !== 'message' && kind !== 'craft') {
      fail(400, 'invalid_report', 'Choose a place, explorer, message, or craft to report.');
    }
    const targetId = kind === 'place' ? identifier(body.targetId) : uuid(body.targetId);
    const reason = textValue(body.reason, 8, 500);
    return this.mutate(identity, 'report', key, { kind, targetId, reason }, async (db, actor, now) => {
      const queries = {
        place: `SELECT NULL::uuid AS owner FROM parcels p WHERE p.id=$1 AND (
          EXISTS (SELECT 1 FROM parcel_visits v WHERE v.parcel_id=p.id AND v.player_id=$2) OR
          EXISTS (SELECT 1 FROM parcel_defs d JOIN discovered_cells c ON c.pilot_id=d.pilot_id AND c.cell_id=d.cell_id
            WHERE d.parcel_id=p.id AND c.player_id=$2))`,
        player: `SELECT p.player_id AS owner FROM social_profiles p WHERE p.player_id=$1 AND (
          p.listed OR EXISTS (SELECT 1 FROM chat_threads t WHERE $1 IN (t.first_player_id,t.second_player_id)
                            AND $2 IN (t.first_player_id,t.second_player_id)))`,
        message: `SELECT c.author_id AS owner FROM chat_messages c JOIN thread_members t ON t.thread_id=c.thread_id
                  WHERE c.id=$1 AND t.player_id=$2`,
        craft: `SELECT c.player_id AS owner FROM crafts c WHERE c.id=$1 AND (c.player_id=$2 OR c.visibility='shared' OR
          EXISTS (SELECT 1 FROM craft_versions v JOIN craft_use_grants g ON g.version_id=v.id
                  JOIN alliance_members m ON m.alliance_id=g.alliance_id AND m.player_id=$2
                  WHERE v.craft_id=c.id AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>$3)))`,
      };
      const permitted = (await db.query<{ owner: string | null }>(
        queries[kind], kind === 'craft' ? [targetId, actor.id, now] : [targetId, actor.id],
      )).rows[0];
      if (!permitted) fail(404, 'report_unavailable', 'This report target is unavailable.');
      const recent = (await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM social_reports WHERE reporter_id=$1 AND created_at>$2',
        [actor.id, new Date(now.getTime() - CONTEST_WINDOW)],
      )).rows[0].count;
      if (recent >= 20) fail(429, 'reports_limited', 'Wait before sending another report.');
      const id = randomUUID();
      await db.query(
        `INSERT INTO social_reports (id,reporter_id,target_owner_id,kind,target_id,reason,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'open',$7)`, [id, actor.id, permitted.owner, kind, targetId, reason, now],
      );
      return { id, status: 'open' };
    }, true);
  }

  appeal(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    const id = uuid(rawId);
    const reason = textValue(valueObject(raw).reason, 8, 500);
    return this.mutate(identity, 'appeal', key, { id, reason }, async (db, actor) => {
      const updated = await db.query(
        `UPDATE social_reports SET appeal=$3,status='appealed' WHERE id=$1 AND (
           (reporter_id=$2 AND status='dismissed') OR (target_owner_id=$2 AND status='removed'))`, [id, actor.id, reason],
      );
      if (!updated.rowCount) fail(404, 'appeal_unavailable', 'This report cannot be appealed.');
      return { id, status: 'appealed' };
    }, true);
  }

  private isModerator(identity: Identity) {
    const allowed = (process.env.FIELD_ATLAS_MODERATORS ?? '').split(',').map((entry) => entry.trim());
    return allowed.includes(identity.sub);
  }

  private requireModerator(identity: Identity) {
    if (!this.isModerator(identity)) fail(404, 'moderation_unavailable', 'Moderation is unavailable.');
  }

  moderationQueue(identity: Identity) {
    this.requireModerator(identity);
    return this.view(identity, async (db) => ({
      reports: (await db.query(
        `SELECT id,kind,target_id AS "targetId",reason,status,appeal,created_at AS "createdAt"
         FROM social_reports WHERE status IN ('open','appealed') ORDER BY created_at,id LIMIT 100`,
      )).rows,
    }), true);
  }

  moderate(identity: Identity, rawId: unknown, raw: unknown, key: unknown) {
    this.requireModerator(identity);
    const id = uuid(rawId);
    const body = valueObject(raw);
    const decision = body.decision;
    if (decision !== 'dismissed' && decision !== 'removed') fail(400, 'invalid_decision', 'Choose a valid moderation decision.');
    const note = textValue(body.note, 8, 500);
    return this.mutate(identity, 'moderation', key, { id, decision, note }, async (db, _actor, now) => {
      const report = (await db.query<{ kind: string; targetId: string; status: string }>(
        `SELECT kind,target_id AS "targetId",status FROM social_reports WHERE id=$1`, [id],
      )).rows[0];
      if (!report || !['open','appealed'].includes(report.status)) fail(404, 'report_unavailable', 'This report is unavailable for review.');
      if (decision === 'removed') await dismissTarget(db, report.kind, report.targetId, now);
      await db.query('UPDATE social_reports SET status=$2 WHERE id=$1', [id, decision]);
      await db.query(
        `INSERT INTO social_moderation_actions (id,report_id,operator_subject,decision,note,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), id, identity.sub, decision, note, now],
      );
      return { id, status: decision };
    }, true);
  }
}

async function dismissTarget(db: PoolClient, kind: string, target: string, now: Date) {
  switch (kind) {
    case 'message':
      await db.query("UPDATE chat_messages SET text='[removed]',removed_at=$2 WHERE id=$1", [target, now]);
      break;
    case 'place':
      await db.query('UPDATE parcels SET eligible=false WHERE id=$1', [target]);
      await db.query(
        `UPDATE craft_challenges SET status='canceled',closed_at=$2,reason='parcel_removed'
         WHERE status IN ('proposed','accepted','locked')
         AND subplot_id IN (SELECT id FROM parcel_defs WHERE parcel_id=$1)`, [target, now],
      );
      await db.query(
        `UPDATE parcel_ownership o SET player_id=NULL,version=version+1,updated_at=$2
         FROM parcel_defs d WHERE d.id=o.subplot_id AND d.parcel_id=$1 AND o.player_id IS NOT NULL`, [target, now],
      );
      await db.query('DELETE FROM parcel_visits WHERE parcel_id=$1', [target]);
      break;
    case 'player':
      await db.query('UPDATE social_profiles SET suspended_at=$2,listed=false WHERE player_id=$1', [target, now]);
      await cancelPlayerContests(db, target, 'player_suspended', now);
      await db.query('UPDATE craft_use_grants SET revoked_at=$2 WHERE owner_id=$1 AND revoked_at IS NULL', [target, now]);
      await invalidateLoans(db, now);
      break;
    case 'craft':
      await db.query(
        'INSERT INTO moderated_crafts (craft_id,removed_at) SELECT id,$2 FROM crafts WHERE id=$1 ON CONFLICT DO NOTHING',
        [target, now],
      );
      await db.query("UPDATE crafts SET visibility='private' WHERE id=$1", [target]);
      await db.query(
        `UPDATE craft_challenges m SET status='canceled',reason='craft_removed',closed_at=$2
         WHERE m.status='locked' AND EXISTS (
           SELECT 1 FROM challenge_submissions s JOIN craft_versions v ON v.id=s.version_id
           WHERE s.challenge_id=m.id AND v.craft_id=$1)`, [target, now],
      );
      await db.query(
        `DELETE FROM challenge_submissions s USING craft_challenges m,craft_versions v
         WHERE s.challenge_id=m.id AND s.version_id=v.id AND m.status='accepted' AND v.craft_id=$1`, [target],
      );
      break;
  }
}

async function cancelPlayerContests(db: PoolClient, playerId: string, reason: string, now: Date) {
  await db.query(
    `UPDATE craft_challenges SET status='canceled',reason=$2,closed_at=$3
     WHERE status IN ('proposed','accepted','locked') AND $1 IN (challenger_id,defender_id)`, [playerId, reason, now],
  );
}

export async function purgePlayer(db: PoolClient, playerId: string) {
  const now = new Date();
  await cancelPlayerContests(db, playerId, 'account_deleted', now);
  await db.query(
    "UPDATE chat_messages SET author_id=NULL,text='[deleted]',removed_at=$2 WHERE author_id=$1", [playerId, now],
  );
  await db.query(
    `UPDATE chat_requests SET status='canceled',answered_at=$2 WHERE status='pending'
     AND $1 IN (requester_id,recipient_id)`, [playerId, now],
  );
  await db.query('DELETE FROM thread_members WHERE player_id=$1', [playerId]);
  await db.query('DELETE FROM social_blocks WHERE player_id=$1 OR blocked_id=$1', [playerId]);
  const memberships = (await db.query<{ id: string; ownerId: string }>(
    `SELECT a.id,a.owner_id AS "ownerId" FROM alliance_members m JOIN alliances a ON a.id=m.alliance_id
     WHERE m.player_id=$1 ORDER BY a.id`, [playerId],
  )).rows;
  for (const membership of memberships) await detachMember(db, membership.id, playerId, membership.ownerId, now);
  await db.query(
    "UPDATE alliance_invitations SET status='canceled' WHERE status='pending' AND $1 IN (inviter_id,recipient_id)", [playerId],
  );
  await db.query(
    'UPDATE parcel_ownership SET player_id=NULL,version=version+1,updated_at=$2 WHERE player_id=$1', [playerId, now],
  );
  await db.query('DELETE FROM parcel_visits WHERE player_id=$1', [playerId]);
  await db.query('DELETE FROM territory_claims WHERE player_id=$1', [playerId]);
  await db.query("UPDATE social_reports SET reason='[deleted]',appeal=NULL WHERE reporter_id=$1", [playerId]);
  await db.query('UPDATE social_reports SET appeal=NULL, target_owner_id=NULL WHERE target_owner_id=$1', [playerId]);
  await db.query('DELETE FROM social_profiles WHERE player_id=$1', [playerId]);
}
