import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { fail } from './errors.js';

export async function requireConnection(db: PoolClient, playerId: string, otherId: string) {
  if (playerId === otherId) fail(400, 'self_action', 'Choose another explorer.');
  const available = (await db.query(
    `SELECT 1 FROM social_profiles peer WHERE peer.player_id=$2 AND peer.suspended_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM social_blocks b WHERE
       (b.player_id=$1 AND b.blocked_id=$2) OR (b.player_id=$2 AND b.blocked_id=$1))`, [playerId, otherId],
  )).rowCount;
  if (!available) fail(404, 'explorer_unavailable', 'This explorer is unavailable.');
}

export async function requestChat(
  db: PoolClient, actor: string, recipient: string, parcelId: string | null, now: Date,
) {
  await requireConnection(db, actor, recipient);
  const visible = (await db.query(
    `SELECT 1 FROM social_profiles s WHERE s.player_id=$2 AND (
       s.listed OR EXISTS (
         SELECT 1 FROM chat_threads t
         WHERE t.first_player_id=LEAST($1,$2) AND t.second_player_id=GREATEST($1,$2)
       )
     )`, [actor, recipient],
  )).rowCount;
  if (!visible) fail(404, 'explorer_unavailable', 'This explorer is unavailable.');
  if (parcelId) {
    const ownsPart = (await db.query(
      `SELECT 1 FROM parcels p JOIN parcel_defs d ON d.parcel_id=p.id
       JOIN parcel_ownership o ON o.subplot_id=d.id AND o.player_id=$2
       WHERE p.id=$3 AND p.eligible AND d.eligible AND (
         EXISTS (SELECT 1 FROM discovered_cells c WHERE c.player_id=$1 AND c.pilot_id=d.pilot_id AND c.cell_id=d.cell_id) OR
         EXISTS (SELECT 1 FROM parcel_visits v WHERE v.player_id=$1 AND v.parcel_id=$3 AND v.expires_at>$4)
       )`, [actor, recipient, parcelId, now],
    )).rowCount;
    if (!ownsPart) fail(404, 'parcel_unavailable', 'The explorer is unavailable from this parcel.');
  }
  const existing = (await db.query<{ threadId: string }>(
    `SELECT id AS "threadId" FROM chat_threads
     WHERE first_player_id=LEAST($1::uuid,$2::uuid) AND second_player_id=GREATEST($1::uuid,$2::uuid)`,
    [actor, recipient],
  )).rows[0];
  if (existing) return { id: existing.threadId, status: 'accepted', ...existing };
  const pending = (await db.query<{ id: string; requesterId: string }>(
    `SELECT id, requester_id AS "requesterId" FROM chat_requests
     WHERE status='pending' AND LEAST(requester_id,recipient_id)=LEAST($1::uuid,$2::uuid)
       AND GREATEST(requester_id,recipient_id)=GREATEST($1::uuid,$2::uuid)`, [actor, recipient],
  )).rows[0];
  if (pending) {
    if (pending.requesterId !== actor) fail(409, 'request_received', 'This explorer already sent you a request. Open Inbox to respond.');
    return { id: pending.id, status: 'pending' };
  }
  const recent = (await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM chat_requests WHERE requester_id=$1 AND created_at>$2',
    [actor, new Date(now.getTime() - 15 * 60_000)],
  )).rows[0].count;
  if (recent >= 8) fail(429, 'requests_limited', 'Wait before sending more chat requests.');
  const id = randomUUID();
  await db.query(
    "INSERT INTO chat_requests (id,requester_id,recipient_id,parcel_id,status,created_at) VALUES ($1,$2,$3,$4,'pending',$5)",
    [id, actor, recipient, parcelId, now],
  );
  return { id, status: 'pending' };
}

export async function respondToChat(db: PoolClient, actor: string, id: string, accept: boolean, now: Date) {
  const request = (await db.query<{ requester: string; status: string }>(
    'SELECT requester_id AS requester,status FROM chat_requests WHERE id=$1 AND recipient_id=$2',
    [id, actor],
  )).rows[0];
  if (!request) fail(404, 'request_unavailable', 'This request is unavailable.');
  if (request.status !== 'pending') fail(409, 'request_state', 'This request has already been answered.');
  await requireConnection(db, actor, request.requester);
  const status = accept ? 'accepted' : 'declined';
  let threadId: string | null = null;
  if (accept) {
    threadId = (await db.query<{ id: string }>(
      `INSERT INTO chat_threads (id,first_player_id,second_player_id,created_at)
       VALUES ($1,LEAST($2::uuid,$3::uuid),GREATEST($2::uuid,$3::uuid),$4)
       ON CONFLICT (first_player_id,second_player_id) DO UPDATE SET first_player_id=EXCLUDED.first_player_id
       RETURNING id`, [randomUUID(), actor, request.requester, now],
    )).rows[0].id;
    await db.query(
      'INSERT INTO thread_members (thread_id,player_id) VALUES ($1,$2),($1,$3) ON CONFLICT DO NOTHING',
      [threadId, actor, request.requester],
    );
  }
  await db.query('UPDATE chat_requests SET status=$2, answered_at=$3, thread_id=$4 WHERE id=$1',
    [id, status, now, threadId]);
  return { id, status, threadId };
}

export async function requireThread(db: PoolClient, actor: string, id: string) {
  const row = (await db.query<{ otherId: string }>(
    `SELECT CASE WHEN t.first_player_id=$2 THEN t.second_player_id ELSE t.first_player_id END AS "otherId"
     FROM chat_threads t JOIN thread_members m ON m.thread_id=t.id WHERE t.id=$1 AND m.player_id=$2`, [id, actor],
  )).rows[0];
  if (!row) fail(404, 'thread_unavailable', 'This conversation is unavailable.');
  await requireConnection(db, actor, row.otherId);
  return row;
}

export async function readMessages(db: PoolClient, actor: string, id: string, before: string | null) {
  await requireThread(db, actor, id);
  const messages = (await db.query<{ id: string; authorId: string | null; text: string; createdAt: Date }>(
    `SELECT m.id,m.author_id AS "authorId",m.text,m.created_at AS "createdAt"
     FROM chat_messages m
     WHERE m.thread_id=$1 AND m.removed_at IS NULL AND ($2::uuid IS NULL OR
       (m.created_at,m.id)<(SELECT previous.created_at,previous.id FROM chat_messages previous
        WHERE previous.thread_id=$1 AND previous.id=$2))
     ORDER BY m.created_at DESC,m.id DESC LIMIT 41`, [id, before],
  )).rows;
  const page = messages.slice(0, 40);
  return { messages: page.reverse(), nextCursor: messages.length > 40 ? messages[39].id : null };
}

export async function writeMessage(db: PoolClient, actor: string, id: string, text: string, now: Date) {
  await requireThread(db, actor, id);
  const recent = (await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM chat_messages WHERE author_id=$1 AND created_at>$2',
    [actor, new Date(now.getTime() - 60_000)],
  )).rows[0].count;
  if (recent >= 20) fail(429, 'messages_limited', 'Wait a moment before sending another message.');
  const message = { id: randomUUID(), authorId: actor, text, createdAt: now };
  await db.query('INSERT INTO chat_messages (id,thread_id,author_id,text,created_at) VALUES ($1,$2,$3,$4,$5)',
    [message.id, id, actor, text, now]);
  return message;
}
