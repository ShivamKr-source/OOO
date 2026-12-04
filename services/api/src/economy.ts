import { createHash, randomUUID } from 'node:crypto';
import { decodeDraft, replay, shapeStats } from '@field-atlas/craft-core';
import type { Draft, Material } from '@field-atlas/craft-core';
import type { PoolClient } from 'pg';
import { Atlas } from './atlas.js';
import type { Config } from './config.js';
import { Database } from './db.js';
import { grantInventory, MATERIALS } from './economy-ledger.js';
import { fail } from './errors.js';
import type { Identity } from './identity.js';
import { lockSocial } from './social.js';

export { purgeEconomy } from './economy-ledger.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[a-zA-Z0-9_.:-]{1,128}$/;
const MAX_MESH_FACES = 26_000;
const MAX_VOXELS = 38_000;
const MAX_CRAFTS = 100;

const RECIPES = [
  { id: 'wood-sculpture', name: 'Wood sculpture', material: 'wood', quantity: 2 },
  { id: 'rock-sculpture', name: 'Stone sculpture', material: 'rock', quantity: 2 },
  { id: 'water-impression', name: 'Water impression', material: 'water', quantity: 1 },
] as const;

type RecipeId = typeof RECIPES[number]['id'];
type Visibility = 'private' | 'shared';

interface CraftPayload {
  recipeId: RecipeId;
  draft: Draft;
  title: string;
  craftId: string | null;
  baseVersionId: string | null;
}

interface CraftJob {
  id: string;
  status: 'queued' | 'complete' | 'failed';
  craftId: string | null;
  versionId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

const JOB_FIELDS = `id,status,craft_id AS "craftId",version_id AS "versionId",
  error_code AS "errorCode",error_message AS "errorMessage"`;

const CRAFT_QUERY = `
 SELECT c.id,c.title,c.material,c.visibility,c.created_at AS "createdAt",
        p.display_name AS "ownerName",
        jsonb_build_object('id',v.id,'revision',v.revision,'shapeHash',v.shape_hash,
          'draft',v.draft,'stats',v.stats,'createdAt',v.created_at) AS version
 FROM crafts c JOIN players p ON p.id = c.player_id
 JOIN LATERAL (SELECT * FROM craft_versions WHERE craft_id=c.id ORDER BY revision DESC LIMIT 1) v ON true`;

function body(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(400, 'invalid_request', 'Expected an object.');
  }
  return raw as Record<string, unknown>;
}

function uuid(value: unknown, code: string) {
  if (typeof value !== 'string' || !UUID.test(value)) fail(404, code, 'That craft or version is unavailable.');
  return value;
}

function parsePayload(raw: unknown): CraftPayload {
  const input = body(raw);
  const recipe = RECIPES.find(({ id }) => id === input.recipeId);
  if (!recipe) fail(400, 'invalid_recipe', 'Choose a recipe available in this workshop.');
  const title = typeof input.title === 'string' ? input.title.trim().normalize('NFC') : '';
  if (!title || [...title].length > 60 || /[\p{Cc}\p{Cf}]/u.test(title)) {
    fail(400, 'invalid_title', 'Enter a craft name between 1 and 60 characters.');
  }
  let draft: Draft;
  try {
    draft = decodeDraft(input.draft);
  } catch (error) {
    fail(400, 'invalid_draft', error instanceof Error ? error.message : 'The draft could not be read.');
  }
  if (draft.material !== recipe.material) fail(400, 'invalid_recipe', 'The selected recipe uses a different material.');
  if (Boolean(input.craftId) !== Boolean(input.baseVersionId)) {
    fail(400, 'invalid_craft_version', 'Supply both the craft and the original version when updating a craft.');
  }
  return {
    recipeId: recipe.id, draft, title,
    craftId: input.craftId ? uuid(input.craftId, 'craft_not_found') : null,
    baseVersionId: input.baseVersionId ? uuid(input.baseVersionId, 'craft_not_found') : null,
  };
}

function presentJob(job: CraftJob) {
  return {
    id: job.id, status: job.status, craftId: job.craftId, versionId: job.versionId,
    ...(job.errorCode && { error: { code: job.errorCode, message: job.errorMessage } }),
  };
}

export class Economy {
  private readonly atlas: Atlas;

  constructor(
    private readonly db: Database,
    config: Config,
    private readonly now: () => number = Date.now,
  ) {
    this.atlas = new Atlas(db, config, now);
  }

  private async player(identity: Identity) {
    return (await this.atlas.profile(identity)).playerId;
  }

  private async playerWrite<T>(
    identity: Identity, action: (db: PoolClient, playerId: string) => Promise<T>, social = false,
  ) {
    const playerId = await this.player(identity);
    return this.db.transaction(async (db) => {
      if (social) await lockSocial(db);
      const player = await db.query('SELECT id FROM players WHERE id = $1 AND subject = $2 FOR UPDATE', [playerId, identity.sub]);
      if (!player.rowCount) fail(401, 'account_unavailable', 'This account is no longer available.');
      return action(db, playerId);
    });
  }

  async progress(identity: Identity) {
    const playerId = await this.player(identity);
    const { rows: [progress] } = await this.db.pool.query<{
      xp: number; equippedTitle: string | null; discoveredCells: number;
    }>(
      `SELECT COALESCE(g.xp,0) AS xp,g.equipped_title AS "equippedTitle",p.discovery_revision AS "discoveredCells"
       FROM players p LEFT JOIN player_progress g ON g.player_id=p.id WHERE p.id=$1`,
      [playerId],
    );
    const { rows: titles } = await this.db.pool.query<{
      id: string; name: string; threshold: number; earned: boolean; earnedAt: Date | null;
    }>(
      `SELECT d.*,t.earned_at AS "earnedAt",t.earned_at IS NOT NULL AS earned
       FROM title_definitions d LEFT JOIN player_titles t ON t.title_id = d.id AND t.player_id=$1
       ORDER BY d.threshold`,
      [playerId],
    );
    const { rows: recent } = await this.db.pool.query(
      `SELECT xp,reason,created_at AS "createdAt" FROM xp_ledger WHERE player_id=$1
       ORDER BY created_at DESC,source_key LIMIT 20`,
      [playerId],
    );
    const nextTitle = titles.find((item) => !item.earned) ?? null;
    return { ...progress, titles, nextTitle, recent };
  }

  async equipTitle(identity: Identity, raw: unknown) {
    const { titleId } = body(raw);
    if (titleId !== null && typeof titleId !== 'string') {
      fail(400, 'invalid_title', 'Choose an earned title or clear the equipped title.');
    }
    await this.playerWrite(identity, async (db, playerId) => {
      if (titleId !== null) {
        const earned = await db.query('SELECT 1 FROM player_titles WHERE player_id = $1 AND title_id = $2', [playerId, titleId]);
        if (!earned.rowCount) fail(403, 'title_locked', 'Discover more cells to earn this title.');
      }
      await db.query(
        `INSERT INTO player_progress (player_id,equipped_title) VALUES ($1,$2)
         ON CONFLICT(player_id) DO UPDATE SET equipped_title = EXCLUDED.equipped_title`,
        [playerId, titleId],
      );
    });
    return this.progress(identity);
  }

  async inventory(identity: Identity) {
    const playerId = await this.player(identity);
    const { rows } = await this.db.pool.query<{
      resource: Material; quantity: number; carry_ms: number; credited_ms: string;
    }>(
      'SELECT resource,quantity,carry_ms,credited_ms FROM inventory_balances WHERE player_id = $1',
      [playerId],
    );
    const resources = MATERIALS.map((id) => {
      const row = rows.find((item) => item.resource === id);
      return { id, quantity: row?.quantity ?? 0, carryMs: row?.carry_ms ?? 0, creditedMs: Number(row?.credited_ms ?? 0) };
    });
    return { resources };
  }

  recipes() {
    return {
      recipes: RECIPES.map(({ id, name, material, quantity }) => ({ id, name, material, cost: { [material]: quantity } })),
    };
  }

  async finalize(identity: Identity, raw: unknown, key: unknown) {
    if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) {
      fail(400, 'invalid_request', 'Craft finalization requires an Idempotency-Key.');
    }
    const payload = parsePayload(raw);
    const payloadHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const job = await this.playerWrite(identity, async (db, playerId) => {
      const { rows: [previous] } = await db.query<CraftJob & { payload_hash: string }>(
        `SELECT ${JOB_FIELDS},payload_hash FROM craft_jobs WHERE player_id=$1 AND idem_key=$2`,
        [playerId, key],
      );
      if (previous) {
        if (previous.payload_hash !== payloadHash) fail(409, 'idempotency_conflict', 'This request key was used for another draft.');
        return previous;
      }
      const { rows: [created] } = await db.query<CraftJob>(
        `INSERT INTO craft_jobs (id,player_id,idem_key,payload_hash,payload,created_at)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${JOB_FIELDS}`,
        [randomUUID(), playerId, key, payloadHash, payload, new Date(this.now())],
      );
      return created;
    });
    if (job.status === 'queued') await this.processCraftJobs(1, job.id);
    return this.craftJob(identity, job.id);
  }

  async processCraftJobs(limit = 1, jobId?: string) {
    const { rows } = await this.db.pool.query<{ id: string; player_id: string }>(
      `SELECT id,player_id FROM craft_jobs WHERE status='queued' AND ($1::uuid IS NULL OR id=$1)
       ORDER BY created_at,id LIMIT $2`,
      [jobId ?? null, limit],
    );
    for (const candidate of rows) {
      await this.db.transaction(async (db) => {
        await db.query('SELECT id FROM players WHERE id=$1 FOR UPDATE', [candidate.player_id]);
        const { rows: [job] } = await db.query<{ payload: CraftPayload }>(
          "SELECT payload FROM craft_jobs WHERE id=$1 AND status='queued' FOR UPDATE",
          [candidate.id],
        );
        if (job) await this.runCraftJob(db, candidate.id, candidate.player_id, job.payload);
      });
    }
  }

  private async runCraftJob(db: PoolClient, id: string, playerId: string, payload: CraftPayload) {
    const reject = (code: string, message: string) => db.query(
      "UPDATE craft_jobs SET status='failed',error_code=$2,error_message=$3,payload=NULL WHERE id=$1",
      [id, code, message],
    );
    const recipe = RECIPES.find(({ id }) => id === payload.recipeId)!;
    const volume = replay(payload.draft);
    const stats = shapeStats(volume);
    if (!stats.occupied || stats.occupied > MAX_VOXELS || stats.surfaceFaces > MAX_MESH_FACES) {
      await reject('invalid_shape', 'Adjust your sculpture so it fits the workshop volume and surface limits.');
      return;
    }
    const shapeHash = createHash('sha256').update(volume).digest('hex');
    let revision = 1;
    if (payload.craftId) {
      const { rows: [current] } = await db.query<{ id: string; revision: number; material: Material }>(
        `SELECT v.id,v.revision,c.material FROM crafts c JOIN craft_versions v ON v.craft_id=c.id
         WHERE c.id=$1 AND c.player_id=$2 ORDER BY v.revision DESC LIMIT 1`,
        [payload.craftId, playerId],
      );
      if (!current || current.id !== payload.baseVersionId || current.material !== recipe.material) {
        await reject('stale_craft_version', 'Reopen the current craft version before saving a new one.');
        return;
      }
      revision += current.revision;
    } else {
      const { rows: [{ count }] } = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM crafts WHERE player_id=$1', [playerId],
      );
      if (count >= MAX_CRAFTS) {
        await reject('gallery_full', 'Your gallery reached its current storage limit.');
        return;
      }
    }
    const now = new Date(this.now());
    const debit = await grantInventory(db, playerId, recipe.material, `craft:${id}`, 'craft_cost', -recipe.quantity, 0, now);
    if (debit === null) {
      await reject('insufficient_materials', 'Gather more material and keep editing this draft.');
      return;
    }

    const craftId = payload.craftId ?? randomUUID();
    const versionId = randomUUID();
    if (payload.craftId) {
      await db.query("UPDATE crafts SET title=$2,visibility='private' WHERE id=$1", [craftId, payload.title]);
    } else {
      await db.query(
        'INSERT INTO crafts (id,player_id,title,material,created_at) VALUES ($1,$2,$3,$4,$5)',
        [craftId, playerId, payload.title, payload.draft.material, now],
      );
    }
    await db.query(
      'INSERT INTO craft_versions (id,craft_id,revision,draft,shape_hash,stats,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [versionId, craftId, revision, payload.draft, shapeHash, stats, now],
    );
    await db.query(
      "UPDATE craft_jobs SET status='complete',craft_id=$2,version_id=$3,payload=NULL WHERE id=$1",
      [id, craftId, versionId],
    );
  }

  async craftJob(identity: Identity, id: string) {
    const playerId = await this.player(identity);
    const { rows: [job] } = await this.db.pool.query<CraftJob>(
      `SELECT ${JOB_FIELDS} FROM craft_jobs WHERE id=$1 AND player_id=$2`,
      [uuid(id, 'craft_job_not_found'), playerId],
    );
    if (!job) fail(404, 'craft_job_not_found', 'This craft job is unavailable.');
    return presentJob(job);
  }

  async crafts(identity: Identity) {
    const playerId = await this.player(identity);
    const { rows } = await this.db.pool.query(
      `${CRAFT_QUERY} WHERE c.player_id=$1 ORDER BY c.created_at DESC,c.id LIMIT 100`, [playerId],
    );
    return { crafts: rows };
  }

  async sharedCrafts(identity: Identity) {
    const playerId = await this.player(identity);
    const { rows } = await this.db.pool.query(
      `${CRAFT_QUERY} WHERE c.visibility='shared'
         AND NOT EXISTS (SELECT 1 FROM moderated_crafts m WHERE m.craft_id=c.id) AND NOT EXISTS (
         SELECT 1 FROM social_blocks b WHERE (b.player_id=$1 AND b.blocked_id=c.player_id)
                                    OR (b.player_id=c.player_id AND b.blocked_id=$1)
       ) ORDER BY c.created_at DESC,c.id LIMIT 50`, [playerId],
    );
    return { crafts: rows };
  }

  async craft(identity: Identity, id: string) {
    const playerId = await this.player(identity);
    const { rows: [craft] } = await this.db.pool.query(
      `${CRAFT_QUERY} WHERE c.id=$2 AND (c.player_id=$1 OR (
          c.visibility='shared'
          AND NOT EXISTS (SELECT 1 FROM moderated_crafts m WHERE m.craft_id=c.id) AND NOT EXISTS (
            SELECT 1 FROM social_blocks b WHERE (b.player_id=$1 AND b.blocked_id=c.player_id)
                                       OR (b.player_id=c.player_id AND b.blocked_id=$1)
          )
        ))`,
      [playerId, uuid(id, 'craft_not_found')],
    );
    if (!craft) fail(404, 'craft_not_found', 'This craft is unavailable.');
    return { craft };
  }

  async shareCraft(identity: Identity, id: string, raw: unknown) {
    id = uuid(id, 'craft_not_found');
    const { visibility } = body(raw);
    if (visibility !== 'private' && visibility !== 'shared') {
      fail(400, 'invalid_visibility', 'Choose private or shared.');
    }
    await this.playerWrite(identity, async (db, playerId) => {
      if (visibility === 'shared') {
        const moderated = await db.query(
          'SELECT 1 FROM moderated_crafts m JOIN crafts c ON c.id=m.craft_id WHERE c.id=$1 AND c.player_id=$2',
          [id, playerId],
        );
        if (moderated.rowCount) fail(409, 'craft_removed', 'This craft is unavailable for sharing.');
      }
      const { rowCount } = await db.query(
        'UPDATE crafts SET visibility=$3 WHERE id=$1 AND player_id=$2', [id, playerId, visibility as Visibility],
      );
      if (!rowCount) fail(404, 'craft_not_found', 'This craft is unavailable.');
    }, true);
    return this.craft(identity, id);
  }
}
