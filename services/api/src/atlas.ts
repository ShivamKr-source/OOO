import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import type { Config } from './config.js';
import { Database } from './db.js';
import { fail } from './errors.js';
import { grantXp } from './economy-ledger.js';
import { consecutiveFixes, recordTerrain } from './economy-terrain.js';
import { recordParcelVisits } from './social-visits.js';
import { evaluateSample } from './evaluator.js';
import type { Checkpoint } from './evaluator.js';
import type { Identity } from './identity.js';
import { openCheckpoint, readCursor, sealCheckpoint, signCursor } from './privacy.js';
import { eligibleRealCell, RealMap, REAL_WORLD_PILOT_ID, rememberRealCell } from './real-map.js';
import type { RealMapLoader } from './real-map.js';

const HOUR_MS = 60 * 60 * 1000;
const UPLOAD_GRACE_MS = 24 * HOUR_MS;
const DELTA_RETENTION_MS = 7 * 24 * HOUR_MS;
const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const PAGE_SIZE = 100;
const VIEW_BOX_SQL = 'ST_MakeEnvelope($4, $5, $6, $7, 4326)';
const CELL_FIELDS_SQL = `d.pilot_id AS "pilotId", d.cell_id AS "cellId",
  ST_AsGeoJSON(p.boundary, 12)::jsonb->'coordinates'->0 AS boundary,
  d.discovered_at AS "discoveredAt", d.revision`;

interface Player {
  id: string;
  display_name: string;
  consent_epoch: number;
  discovery_revision: number;
}

interface Pilot {
  id: string;
  name: string;
  bbox: [number, number, number, number];
  resolution: number;
  styleVersion: string;
  rulesVersion: number;
  source: 'fixture' | 'osm' | 'curated';
}

interface Session {
  id: string;
  device_id: string;
  pilot_id: string;
  consent_epoch: number;
  rules_version: number;
  source: 'native' | 'fixture';
  started_at: Date;
  capture_until: Date;
  upload_until: Date;
  ended_at: Date | null;
  last_seq: number | null;
  revoked_at: Date | null;
  watermark: number;
  checkpoint: Buffer | null;
  checkpoint_updated_at: Date | null;
}

interface Cell {
  pilotId: string;
  cellId: string;
  boundary: [number, number][];
  discoveredAt: Date;
  revision: number;
}

interface Result {
  seq: number;
  status: 'already_processed' | 'rejected' | 'valid' | 'confirmed';
  reason?: string;
  terrain?: { credit?: { id: string; creditedMs: number; quantity: number }; reason?: string };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'invalid_request', 'Expected a JSON object.');
  }
  return value as Record<string, unknown>;
}

function token(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(value)) {
    fail(400, 'invalid_request', `Invalid ${label}.`);
  }
  return value;
}

function integer(value: unknown, label: string, min: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 2_147_483_647) {
    fail(400, 'invalid_request', `Invalid ${label}.`);
  }
  return value;
}

function sessionId(id: string) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) {
    fail(404, 'walk_not_found', 'This walk is unavailable.');
  }
  return id;
}

function viewBox(raw: unknown, pilot: Pilot): number[] {
  if (raw === undefined && pilot.source !== 'osm') return pilot.bbox;
  const parts = typeof raw === 'string' ? raw.split(',') : [];
  const bbox = parts.map((part) => part.trim() ? Number(part) : NaN);
  const [w, s, e, n] = bbox;
  if (bbox.length !== 4 || bbox.some((value) => !Number.isFinite(value)) ||
      w < -180 || s < -90 || e > 180 || n > 90 || w >= e || s >= n ||
      e - w > 0.25 || n - s > 0.25) {
    fail(400, 'invalid_viewport', 'Choose a smaller map viewport.');
  }
  return bbox;
}

export class Atlas {
  private readonly realMap: RealMap;

  constructor(
    private readonly database: Database,
    private readonly config: Config,
    private readonly now: () => number = Date.now,
    loadMap?: RealMapLoader,
  ) {
    this.realMap = new RealMap(database, now, loadMap);
  }

  private get db() { return this.database.pool; }

  private async player(identity: Identity): Promise<Player> {
    const params = [this.config.issuer, identity.sub];
    const select = () => this.db.query<Player>(
      'SELECT * FROM players WHERE issuer = $1 AND subject = $2', params,
    );
    const found = (await select()).rows[0];
    if (found) return found;
    await this.db.query(
      `INSERT INTO players (issuer, subject, id, display_name) VALUES ($1, $2, $3, $4)
       ON CONFLICT (issuer, subject) DO NOTHING`,
      [...params, randomUUID(), identity.displayName],
    );
    const player = (await select()).rows[0];
    if (!player) fail(401, 'account_unavailable', 'This account is no longer available.');
    return player;
  }

  private async mutation<T>(identity: Identity, work: (db: PoolClient, player: Player) => Promise<T>) {
    const player = await this.player(identity);
    return this.database.transaction(async (db) => {
      const { rows: [row] } = await db.query<Player>(
        'SELECT * FROM players WHERE id = $1 AND issuer = $2 AND subject = $3 FOR UPDATE',
        [player.id, this.config.issuer, identity.sub],
      );
      if (!row) fail(401, 'account_unavailable', 'This account is no longer available.');
      return work(db, row);
    });
  }

  private async once<T>(
    db: PoolClient, player: Player, operation: string, key: string, payload: unknown,
    perform: () => Promise<T>,
  ): Promise<T> {
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const existing = (await db.query<{ payload_hash: string; response: T }>(
      'SELECT payload_hash, response FROM idempotent_operations WHERE player_id = $1 AND operation = $2 AND key = $3',
      [player.id, operation, key],
    )).rows[0];
    if (existing) {
      if (hash !== existing.payload_hash) {
        fail(409, 'idempotency_conflict', 'That request key was already used for different input.');
      }
      return existing.response;
    }
    const response = await perform();
    await db.query(
      `INSERT INTO idempotent_operations (player_id, operation, key, payload_hash, response)
       VALUES ($1, $2, $3, $4, $5)`,
      [player.id, operation, key, hash, response],
    );
    return response;
  }

  async profile(identity: Identity) {
    const player = await this.player(identity);
    return { playerId: player.id, displayName: player.display_name, consentEpoch: player.consent_epoch };
  }

  async pilots() {
    const { rows } = await this.db.query<Pilot>(
      `SELECT id, name, bbox, h3_resolution AS resolution, style_version AS "styleVersion",
         CASE WHEN id = $2 THEN 'osm' WHEN fixture THEN 'fixture' ELSE 'curated' END AS source
       FROM pilots WHERE (NOT fixture OR $1) AND (id <> $2 OR $3)
       ORDER BY (id = $2), id`,
      [this.config.fixtureMode, REAL_WORLD_PILOT_ID, this.config.enableRealWorld],
    );
    return { pilots: rows };
  }

  private async pilot(raw: unknown, db: Database['pool'] | PoolClient = this.db) {
    const id = token(raw, 'pilot ID');
    const pilot = (await db.query<Pilot>(
      `SELECT id, name, bbox, h3_resolution AS resolution, style_version AS "styleVersion",
         rules_version AS "rulesVersion",
         CASE WHEN id = $3 THEN 'osm' WHEN fixture THEN 'fixture' ELSE 'curated' END AS source
       FROM pilots WHERE id = $1 AND (NOT fixture OR $2) AND (id <> $3 OR $4)`,
      [id, this.config.fixtureMode, REAL_WORLD_PILOT_ID, this.config.enableRealWorld],
    )).rows[0];
    if (!pilot) fail(404, 'pilot_not_found', 'This atlas district is unavailable.');
    return pilot;
  }

  async realRegion(identity: Identity, raw: unknown) {
    if (!this.config.enableRealWorld) fail(404, 'real_world_disabled', 'The real-world atlas is unavailable.');
    await this.player(identity);
    return this.realMap.region(object(raw));
  }

  async fixtures(identity: Identity) {
    if (!this.config.fixtureMode || !identity.fixture) {
      fail(404, 'fixtures_disabled', 'Fixture capture is unavailable.');
    }
    return JSON.parse(await readFile(join(this.config.fixtureDirectory, 'walks.json'), 'utf8'));
  }

  private checkEpoch(player: Player, epoch: number) {
    if (player.consent_epoch !== epoch) {
      fail(409, 'consent_changed', 'Location consent changed. Refresh your account before starting a walk.');
    }
  }

  async start(identity: Identity, raw: unknown, idempotencyKey: unknown) {
    const body = object(raw);
    const pilotId = token(body.pilotId, 'pilot ID');
    const deviceId = token(body.deviceId, 'device ID');
    const consentEpoch = integer(body.consentEpoch, 'consent epoch', 0);
    const source = body.source ?? 'native';
    if (source !== 'native' && source !== 'fixture') fail(400, 'invalid_request', 'Invalid capture source.');
    if (source === 'fixture' && (!this.config.fixtureMode || !identity.fixture)) {
      fail(403, 'fixtures_disabled', 'Fixture capture is unavailable.');
    }
    const key = token(idempotencyKey, 'Idempotency-Key');

    return this.mutation(identity, (db, player) => this.once(
      db, player, 'start', key, { pilotId, deviceId, consentEpoch, source }, async () => {
        this.checkEpoch(player, consentEpoch);
        const pilot = await this.pilot(pilotId, db);
        if (pilot.source === 'osm' && source !== 'native') {
          fail(403, 'real_location_required', 'Use device location to explore the real-world atlas.');
        }
        const start = this.now();
        const startedAt = new Date(start);
        const active = (await db.query(
          `SELECT 1 FROM walk_sessions WHERE player_id = $1 AND ended_at IS NULL
           AND revoked_at IS NULL AND capture_until > $2 LIMIT 1`,
          [player.id, startedAt],
        )).rowCount;
        if (active) fail(409, 'walk_active', 'End the active walk or wait for its capture lease to expire.');

        const lease = {
          sessionId: randomUUID(), deviceId, pilotId, consentEpoch, startedAt,
          captureUntil: new Date(start + 2 * HOUR_MS),
          uploadUntil: new Date(start + 2 * HOUR_MS + UPLOAD_GRACE_MS),
          rulesVersion: pilot.rulesVersion,
        };
        await db.query(
          'INSERT INTO devices (player_id, id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [player.id, deviceId],
        );
        await db.query(
          `INSERT INTO walk_sessions (id, player_id, device_id, pilot_id, consent_epoch, rules_version,
           source, started_at, capture_until, upload_until) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [lease.sessionId, player.id, deviceId, pilotId, consentEpoch, pilot.rulesVersion,
            source, startedAt, lease.captureUntil, lease.uploadUntil],
        );
        return lease;
      },
    ));
  }

  private async session(db: PoolClient, player: Player, id: string, deviceId: string, epoch: number) {
    const session = (await db.query<Session>(
      'SELECT * FROM walk_sessions WHERE id = $1 AND player_id = $2 AND device_id = $3 FOR UPDATE',
      [id, player.id, deviceId],
    )).rows[0];
    if (!session) fail(404, 'walk_not_found', 'This walk is unavailable for this device.');
    if (session.revoked_at || session.consent_epoch !== player.consent_epoch || session.consent_epoch !== epoch) {
      fail(409, 'consent_changed', 'Location consent changed. This walk can no longer upload.');
    }
    return session;
  }

  async end(identity: Identity, id: string, raw: unknown, idempotencyKey: unknown) {
    id = sessionId(id);
    const { deviceId, consentEpoch, lastSeq } = this.binding(raw, true);
    const key = token(idempotencyKey, 'Idempotency-Key');
    return this.mutation(identity, (db, player) => this.once(
      db, player, `end:${id}`, key, { deviceId, consentEpoch, lastSeq }, async () => {
        const session = await this.session(db, player, id, deviceId, consentEpoch);
        if ((session.last_seq !== null && session.last_seq !== lastSeq) ||
            lastSeq < session.watermark || lastSeq > session.watermark + 10_000) {
          fail(409, 'invalid_close_sequence', 'End at the last queued sample sequence.');
        }
        const endedAt = session.ended_at ?? new Date(this.now());
        await db.query(
          `UPDATE walk_sessions SET ended_at = $1, last_seq = $2,
           checkpoint = CASE WHEN watermark = $2 THEN NULL ELSE checkpoint END,
           checkpoint_updated_at = CASE WHEN watermark = $2 THEN NULL ELSE checkpoint_updated_at END WHERE id = $3`,
          [endedAt, lastSeq, id],
        );
        return { endedAt, lastSeq, watermark: session.watermark };
      },
    ));
  }

  private binding(raw: unknown, close: true): { deviceId: string; consentEpoch: number; lastSeq: number };
  private binding(raw: unknown, close?: false): { deviceId: string; consentEpoch: number; body: Record<string, unknown> };
  private binding(raw: unknown, close = false) {
    const body = object(raw);
    const deviceId = token(body.deviceId, 'device ID');
    const consentEpoch = integer(body.consentEpoch, 'consent epoch', 0);
    return close
      ? { deviceId, consentEpoch, lastSeq: integer(body.lastSeq, 'last sequence', 0) }
      : { deviceId, consentEpoch, body };
  }

  async withdraw(identity: Identity, idempotencyKey: unknown) {
    const key = token(idempotencyKey, 'Idempotency-Key');
    return this.mutation(identity, (db, player) => this.once(db, player, 'withdraw', key, {}, async () => {
      const consentEpoch = player.consent_epoch + 1;
      await db.query('UPDATE players SET consent_epoch = $1 WHERE id = $2', [consentEpoch, player.id]);
      await db.query(
        `UPDATE walk_sessions SET revoked_at = $1, checkpoint = NULL, checkpoint_updated_at = NULL
         WHERE player_id = $2 AND revoked_at IS NULL`,
        [new Date(this.now()), player.id],
      );
      return { consentEpoch };
    }));
  }

  async ingest(identity: Identity, id: string, raw: unknown) {
    id = sessionId(id);
    const { deviceId, consentEpoch, body } = this.binding(raw);
    if (body.schemaVersion !== 1 || !Array.isArray(body.samples) ||
        body.samples.length < 1 || body.samples.length > 100) {
      fail(400, 'invalid_batch', 'Send between 1 and 100 samples using schema version 1.');
    }
    const batch = body.samples.map((value) => {
      const sample = object(value);
      return { sample, seq: integer(sample.seq, 'sample sequence', 1) };
    });

    return this.mutation(identity, async (db, player) => {
      const session = await this.session(db, player, id, deviceId, consentEpoch);
      const receivedMs = this.now();
      const expectedSeq = session.watermark + 1;
      let expected = Math.min(batch[0].seq, expectedSeq);
      for (const { seq } of batch) {
        if (seq !== expected) {
          fail(409, 'sequence_gap', 'Send the expected sequence in contiguous order.', { expectedSeq });
        }
        expected++;
      }
      if (session.last_seq !== null && batch.at(-1)!.seq > session.last_seq) {
        fail(409, 'walk_closed', 'This walk has already stopped accepting new captures.');
      }

      const results: Result[] = [];
      let watermark = session.watermark;
      let discoveryRevision = player.discovery_revision;
      const discoveries: Cell[] = [];
      if (batch.at(-1)!.seq <= watermark) {
        for (const item of batch) results.push({ seq: item.seq, status: 'already_processed' });
        return { watermark, discoveryRevision, discoveries, results };
      }
      if (receivedMs > session.upload_until.getTime()) {
        fail(409, 'walk_expired', 'This walk is past its offline upload deadline.');
      }
      const pilot = await this.pilot(session.pilot_id, db);
      const real = pilot.source === 'osm';
      const eligibleCells = real ? undefined : new Set((await db.query<{ cell_id: string }>(
        'SELECT cell_id FROM pilot_cells WHERE pilot_id = $1', [pilot.id],
      )).rows.map((row) => row.cell_id));
      const [w, s, e, n] = pilot.bbox;
      const clock = {
        startMs: session.started_at.getTime(),
        captureUntilMs: Math.min(session.capture_until.getTime(),
          session.source === 'native' && session.ended_at ? session.ended_at.getTime() : Infinity),
        receivedMs, source: session.source, resolution: pilot.resolution,
      };
      // Rewriting a checkpoint that contains earlier fixes must not extend their retention.
      const currentCheckpointAt = session.checkpoint_updated_at &&
        receivedMs - session.checkpoint_updated_at.getTime() < UPLOAD_GRACE_MS
        ? session.checkpoint_updated_at : null;
      let checkpoint: Checkpoint = session.checkpoint && currentCheckpointAt
        ? openCheckpoint(this.config.checkpointKey, id, session.checkpoint) : {};

      for (const { seq, sample } of batch) {
        if (seq <= session.watermark) {
          results.push({ seq, status: 'already_processed' });
          continue;
        }
        const evaluated = evaluateSample(checkpoint, sample, clock, (cellId, lat, lng) =>
          lng >= w && lng <= e && lat >= s && lat <= n &&
          (real ? eligibleRealCell(cellId, lng) : Boolean(eligibleCells?.has(cellId))),
        );
        const previous = checkpoint;
        checkpoint = evaluated.next;
        watermark = seq;
        if (evaluated.reason) {
          results.push({ seq, status: 'rejected', reason: evaluated.reason });
          continue;
        }
        const terrain = await recordTerrain(db, player.id, id, pilot.id, seq, previous, checkpoint);
        const fixes = consecutiveFixes(previous, checkpoint);
        if (fixes) await recordParcelVisits(db, player.id, pilot.id, fixes.start, fixes.end, receivedMs);
        const discovered = evaluated.cellId && (!real || await rememberRealCell(db, evaluated.cellId))
          ? await this.discover(db, player.id, pilot.id, evaluated.cellId, discoveryRevision + 1, receivedMs)
          : undefined;
        if (discovered) {
          discoveries.push(discovered);
          discoveryRevision = discovered.revision;
        }
        results.push({ seq, status: discovered ? 'confirmed' : 'valid', ...(terrain && { terrain }) });
      }

      if (discoveryRevision !== player.discovery_revision) {
        await db.query('UPDATE players SET discovery_revision = $1 WHERE id = $2', [discoveryRevision, player.id]);
      }
      const checkpointBytes = watermark === session.last_seq
        ? null : sealCheckpoint(this.config.checkpointKey, id, checkpoint);
      await db.query(
        'UPDATE walk_sessions SET watermark = $1, checkpoint = $2, checkpoint_updated_at = $3 WHERE id = $4',
        [watermark, checkpointBytes, checkpointBytes ? currentCheckpointAt ?? new Date(receivedMs) : null, id],
      );
      return { watermark, discoveryRevision, discoveries, results };
    });
  }

  private async discover(db: PoolClient, player: string, pilot: string, cell: string, revision: number, time: number) {
    const now = new Date(time);
    const inserted = (await db.query<Cell>(
      `WITH inserted AS (
        INSERT INTO discovered_cells (player_id, pilot_id, cell_id, revision, discovered_at)
        VALUES ($1, $2, $3, $4, $5) ON CONFLICT (player_id, pilot_id, cell_id) DO NOTHING RETURNING *
       )
       SELECT ${CELL_FIELDS_SQL} FROM inserted d
       JOIN pilot_cells p ON p.pilot_id = d.pilot_id AND p.cell_id = d.cell_id`,
      [player, pilot, cell, revision, now],
    )).rows[0];
    if (inserted) {
      const key = pilot === REAL_WORLD_PILOT_ID ? `first-cell:${pilot}:${cell}` : `first-cell:${cell}`;
      await grantXp(db, player, key, 'first_discovery', 10, now);
      await db.query(
        'INSERT INTO discovery_changes (player_id, revision, created_at) VALUES ($1, $2, $3)',
        [player, revision, now],
      );
    }
    return inserted;
  }

  private deltaCursor(player: string, revision: number) {
    return signCursor(this.config.cursorSecret, { kind: 'delta', player, revision });
  }

  async snapshot(identity: Identity, pilotId: unknown, rawBbox: unknown, page: unknown) {
    const player = await this.player(identity);
    const pilot = await this.pilot(pilotId);
    const bbox = viewBox(rawBbox, pilot);
    const claims = typeof page === 'string'
      ? readCursor(this.config.cursorSecret, page, 'snapshot', player.id)
      : undefined;
    if (page !== undefined && (!claims || claims.expires < this.now() ||
        claims.pilot !== pilot.id || claims.bbox.some((coord, index) => coord !== bbox[index]))) {
      fail(410, 'cursor_expired', 'Reload the map snapshot to resume synchronization.');
    }
    const asOfRevision = claims?.revision ?? player.discovery_revision;
    const { rows } = await this.db.query<Cell>(
      `SELECT ${CELL_FIELDS_SQL} FROM discovered_cells d
       JOIN pilot_cells p ON p.pilot_id = d.pilot_id AND p.cell_id = d.cell_id
       WHERE d.player_id = $1 AND d.pilot_id = $2 AND d.revision <= $3
       AND ST_Intersects(p.boundary, ${VIEW_BOX_SQL}) AND d.cell_id > $8 ORDER BY d.cell_id LIMIT $9`,
      [player.id, pilot.id, asOfRevision, ...bbox, claims?.after ?? '', PAGE_SIZE + 1],
    );
    const cells = rows.slice(0, PAGE_SIZE);
    const nextPageToken = rows.length > PAGE_SIZE
      ? signCursor(this.config.cursorSecret, {
        kind: 'snapshot', player: player.id, pilot: pilot.id, bbox, revision: asOfRevision,
        after: cells.at(-1)!.cellId, expires: claims?.expires ?? this.now() + SNAPSHOT_TTL_MS,
      })
      : null;
    return { cells, asOfRevision, cursor: this.deltaCursor(player.id, asOfRevision), nextPageToken };
  }

  async changes(identity: Identity, rawCursor: unknown) {
    const player = await this.player(identity);
    const claims = typeof rawCursor === 'string'
      ? readCursor(this.config.cursorSecret, rawCursor, 'delta', player.id)
      : undefined;
    if (!claims || claims.revision > player.discovery_revision) {
      fail(410, 'cursor_expired', 'Reload the map snapshot to resume synchronization.');
    }
    const cutoff = new Date(this.now() - DELTA_RETENTION_MS);
    const { rows } = await this.db.query<Cell>(
      `SELECT ${CELL_FIELDS_SQL} FROM discovery_changes c
       JOIN discovered_cells d ON d.player_id = c.player_id AND d.revision = c.revision
       JOIN pilot_cells p ON p.pilot_id = d.pilot_id AND p.cell_id = d.cell_id
       WHERE c.player_id = $1 AND c.revision > $2 AND c.revision <= $3 AND c.created_at >= $4
       ORDER BY c.revision LIMIT $5`,
      [player.id, claims.revision, player.discovery_revision, cutoff, PAGE_SIZE + 1],
    );
    if (claims.revision !== player.discovery_revision && rows[0]?.revision !== claims.revision + 1) {
      fail(410, 'cursor_expired', 'Reload the map snapshot to resume synchronization.');
    }
    const cells = rows.slice(0, PAGE_SIZE);
    const asOfRevision = cells.at(-1)?.revision ?? claims.revision;
    return {
      cells, asOfRevision, cursor: this.deltaCursor(player.id, asOfRevision),
      hasMore: rows.length > PAGE_SIZE,
    };
  }

  async features(identity: Identity, pilotId: unknown, rawBbox: unknown, zoom: unknown) {
    const player = await this.player(identity);
    const pilot = await this.pilot(pilotId);
    const bbox = viewBox(rawBbox, pilot);
    if (zoom !== undefined && (typeof zoom !== 'string' || !zoom.trim() ||
        !Number.isFinite(Number(zoom)) || Number(zoom) < 0 || Number(zoom) > 22)) {
      fail(400, 'invalid_viewport', 'Invalid map zoom.');
    }
    const featureSql = pilot.source === 'osm'
      ? `SELECT jsonb_build_object(
           'type', 'Feature',
           'id', f.feature_id || ':' || p.cell_id || ':' || f.latitude_band || ':' || f.longitude_band,
           'properties', f.properties || jsonb_build_object('cellId', p.cell_id),
           'geometry', ST_AsGeoJSON(clipped.geometry, 12)::jsonb
         ) AS feature
         FROM discovered_cells d
         JOIN pilot_cells p ON p.pilot_id = d.pilot_id AND p.cell_id = d.cell_id
         JOIN real_map_features f ON ST_Intersects(f.geometry, p.boundary)
         CROSS JOIN LATERAL (SELECT ST_Multi(ST_CollectionExtract(ST_Intersection(f.geometry, p.boundary), 3)) AS geometry) clipped
         WHERE d.player_id = $1 AND d.pilot_id = $2 AND d.revision <= $3
         AND ST_Intersects(p.boundary, ${VIEW_BOX_SQL}) AND ST_Intersects(f.geometry, ${VIEW_BOX_SQL})
         AND NOT ST_IsEmpty(clipped.geometry)
         ORDER BY CASE f.properties->>'kind' WHEN 'forest' THEN 0 WHEN 'water' THEN 1 WHEN 'contour' THEN 2 ELSE 3 END,
           p.cell_id, f.feature_id, f.latitude_band, f.longitude_band LIMIT 500`
      : `SELECT jsonb_build_object('type', 'Feature', 'id', f.feature_id || ':' || f.cell_id,
         'properties', f.properties || jsonb_build_object('cellId', f.cell_id),
         'geometry', ST_AsGeoJSON(f.geometry, 12)::jsonb) AS feature
       FROM discovered_cells d JOIN cell_features f ON f.pilot_id = d.pilot_id AND f.cell_id = d.cell_id
       WHERE d.player_id = $1 AND d.pilot_id = $2 AND d.revision <= $3
       AND ST_Intersects(f.geometry, ${VIEW_BOX_SQL})
       ORDER BY f.cell_id, f.feature_id LIMIT 500`;
    const { rows } = await this.db.query<{ feature: Record<string, unknown> }>(
      featureSql,
      [player.id, pilot.id, player.discovery_revision, ...bbox],
    );
    return {
      type: 'FeatureCollection', features: rows.map((row) => row.feature),
      styleVersion: pilot.styleVersion, discoveryRevision: player.discovery_revision,
    };
  }

  async prune() {
    const now = this.now();
    await this.db.query(
      `UPDATE walk_sessions SET checkpoint = NULL, checkpoint_updated_at = NULL
       WHERE checkpoint IS NOT NULL AND (checkpoint_updated_at <= $1 OR upload_until < $2)`,
      [new Date(now - UPLOAD_GRACE_MS), new Date(now)],
    );
    await this.db.query('DELETE FROM terrain_intervals WHERE ends_at < $1', [new Date(now - UPLOAD_GRACE_MS)]);
    await this.db.query('DELETE FROM discovery_changes WHERE created_at < $1', [new Date(now - DELTA_RETENTION_MS)]);
  }
}
