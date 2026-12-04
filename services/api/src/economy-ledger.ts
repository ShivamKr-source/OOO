import type { PoolClient } from 'pg';
import type { Material } from '@field-atlas/craft-core';

export const MATERIALS: readonly Material[] = ['wood', 'water', 'rock'];
export const MS_PER_UNIT = 60_000;
const TERRAIN_DAILY_LIMIT_MS = 30 * MS_PER_UNIT;
const DAY_MS = 24 * 60 * MS_PER_UNIT;

export async function grantXp(
  db: PoolClient, playerId: string, sourceKey: string, reason: string, amount: number, time: Date,
) {
  const logged = await db.query(
    `INSERT INTO xp_ledger (player_id, source_key, reason, xp, created_at)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [playerId, sourceKey, reason, amount, time],
  );
  if (!logged.rowCount) return;
  const { rows: [{ xp }] } = await db.query<{ xp: number }>(
    `INSERT INTO player_progress (player_id, xp) VALUES ($1,$2)
     ON CONFLICT (player_id) DO UPDATE SET xp = player_progress.xp + EXCLUDED.xp RETURNING xp`,
    [playerId, amount],
  );
  await db.query(
    `INSERT INTO player_titles (player_id, title_id, earned_at)
     SELECT $1, id, $2 FROM title_definitions WHERE threshold <= $3 ON CONFLICT DO NOTHING`,
    [playerId, time, xp],
  );
}

export async function grantInventory(
  db: PoolClient, playerId: string, resource: Material, sourceKey: string, reason: string,
  quantity: number, creditedMs: number, time: Date,
) {
  await db.query(
    `INSERT INTO inventory_balances (player_id, resource) VALUES ($1,$2)
     ON CONFLICT DO NOTHING`,
    [playerId, resource],
  );
  const { rows: [balance] } = await db.query<{ quantity: number; carry_ms: number }>(
    'SELECT quantity, carry_ms FROM inventory_balances WHERE player_id = $1 AND resource = $2 FOR UPDATE',
    [playerId, resource],
  );
  const total = balance.carry_ms + creditedMs;
  const delta = quantity + Math.floor(total / MS_PER_UNIT);
  if (balance.quantity + delta < 0) return null;
  const logged = await db.query(
    `INSERT INTO inventory_ledger (player_id, resource, source_key, reason, delta, credited_ms, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [playerId, resource, sourceKey, reason, delta, creditedMs, time],
  );
  if (!logged.rowCount) return null;
  await db.query(
    `UPDATE inventory_balances SET quantity = quantity + $3, carry_ms = $4, credited_ms = credited_ms + $5
     WHERE player_id = $1 AND resource = $2`,
    [playerId, resource, delta, total % MS_PER_UNIT, creditedMs],
  );
  return delta;
}

export async function claimTerrainInterval(
  db: PoolClient, playerId: string, sessionId: string, seq: number, resource: Material,
  startsMs: number, endsMs: number, availableMs: number,
) {
  if (availableMs <= 0) return null;
  const { rowCount: overlaps } = await db.query(
    `SELECT 1 FROM terrain_intervals WHERE player_id = $1 AND starts_at < $3 AND ends_at > $2 LIMIT 1`,
    [playerId, new Date(startsMs), new Date(endsMs)],
  );
  if (overlaps) return null;
  const stored = await db.query(
    `INSERT INTO terrain_intervals (player_id, session_id, sample_seq, starts_at, ends_at)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [playerId, sessionId, seq, new Date(startsMs), new Date(endsMs)],
  );
  if (!stored.rowCount) return null;

  let creditedMs = 0;
  let quantity = 0;
  for (let cursor = startsMs; cursor < endsMs && availableMs > 0;) {
    const dayStart = Math.floor(cursor / DAY_MS) * DAY_MS;
    const day = new Date(dayStart).toISOString().slice(0, 10);
    const sliceEnd = Math.min(dayStart + DAY_MS, endsMs);
    const { rows: [existing] } = await db.query<{ credited_ms: number }>(
      `SELECT credited_ms FROM terrain_daily_credit WHERE player_id = $1 AND captured_day = $2`,
      [playerId, day],
    );
    const availableToday = TERRAIN_DAILY_LIMIT_MS - (existing?.credited_ms ?? 0);
    const ms = Math.min(availableToday, sliceEnd - cursor, availableMs);
    if (ms > 0) {
      await db.query(
        `INSERT INTO terrain_daily_credit (player_id, captured_day, credited_ms) VALUES ($1,$2,$3)
         ON CONFLICT (player_id, captured_day)
         DO UPDATE SET credited_ms = terrain_daily_credit.credited_ms + EXCLUDED.credited_ms`,
        [playerId, day, ms],
      );
      const delta = await grantInventory(
        db, playerId, resource, `terrain:${sessionId}:${seq}:${day}`, 'terrain_time', 0, ms, new Date(sliceEnd),
      );
      if (delta !== null) {
        creditedMs += ms;
        quantity += delta;
      }
      availableMs -= ms;
    }
    cursor = sliceEnd;
  }
  return { id: resource, creditedMs, quantity };
}

export async function grantDemoProgress(db: PoolClient, playerId: string) {
  const time = new Date();
  await grantXp(db, playerId, 'willowmere-demo-v1', 'fixture_demo', 500, time);
  for (const resource of MATERIALS) {
    await grantInventory(db, playerId, resource, 'willowmere-demo-v1', 'fixture_demo', 8, 0, time);
  }
}

export async function purgeEconomy(db: PoolClient, playerId: string) {
  await db.query('DELETE FROM craft_jobs WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM crafts WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM terrain_intervals WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM terrain_daily_credit WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM inventory_ledger WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM inventory_balances WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM xp_ledger WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM player_titles WHERE player_id = $1', [playerId]);
  await db.query('DELETE FROM player_progress WHERE player_id = $1', [playerId]);
}
