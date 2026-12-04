CREATE TABLE title_definitions (
    id text PRIMARY KEY,
    name text NOT NULL,
    threshold int NOT NULL CHECK (threshold > 0),
    UNIQUE (threshold)
);

INSERT INTO title_definitions (id, name, threshold) VALUES
  ('beginner', 'Beginner', 10), ('explorer', 'Explorer', 100), ('trailblazer', 'Trailblazer', 500);

CREATE TABLE player_progress (
    player_id uuid PRIMARY KEY REFERENCES players (id),
    xp int NOT NULL DEFAULT 0 CHECK (xp >= 0),
    equipped_title text REFERENCES title_definitions (id)
);

CREATE TABLE xp_ledger (
    player_id uuid NOT NULL REFERENCES players (id),
    source_key text NOT NULL,
    reason text NOT NULL,
    xp int NOT NULL CHECK (xp <> 0),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (player_id, source_key)
);
CREATE INDEX xp_ledger_timeline ON xp_ledger (player_id, created_at DESC);

CREATE TABLE player_titles (
    player_id uuid NOT NULL REFERENCES players (id),
    title_id text NOT NULL REFERENCES title_definitions (id),
    earned_at timestamptz NOT NULL,
    PRIMARY KEY (player_id, title_id)
);

-- Existing atlas discoveries retain their value when upgrading from Stage 1.
INSERT INTO xp_ledger (player_id, source_key, reason, xp, created_at)
  SELECT player_id, 'first-cell:' || cell_id, 'first_discovery', 10, discovered_at FROM discovered_cells;
INSERT INTO player_progress (player_id, xp)
  SELECT player_id, sum(xp) FROM xp_ledger GROUP BY player_id;
INSERT INTO player_titles (player_id, title_id, earned_at)
  SELECT c.player_id, d.id, c.discovered_at
    FROM discovered_cells c JOIN title_definitions d ON c.revision = (d.threshold + 9) / 10;

CREATE TABLE terrain_zones (
    pilot_id text NOT NULL REFERENCES pilots (id),
    id text NOT NULL,
    name text NOT NULL,
    resource text NOT NULL CHECK (resource IN ('wood', 'water', 'rock')),
    priority integer NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    boundary geometry(Polygon, 4326) NOT NULL,
    PRIMARY KEY (pilot_id, id)
);
CREATE INDEX terrain_zones_boundary ON terrain_zones USING gist (boundary);

CREATE TABLE terrain_exclusions (
    pilot_id text NOT NULL REFERENCES pilots (id),
    id text NOT NULL,
    boundary geometry(Polygon, 4326) NOT NULL,
    PRIMARY KEY (pilot_id, id)
);
CREATE INDEX terrain_exclusions_boundary ON terrain_exclusions USING gist (boundary);

CREATE TABLE inventory_balances (
    player_id uuid NOT NULL REFERENCES players (id),
    resource text NOT NULL CHECK (resource IN ('wood', 'water', 'rock')),
    quantity integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
    carry_ms integer NOT NULL DEFAULT 0 CHECK (carry_ms >= 0 AND carry_ms < 60000),
    credited_ms bigint NOT NULL DEFAULT 0 CHECK (credited_ms >= 0),
    PRIMARY KEY (player_id, resource)
);

CREATE TABLE inventory_ledger (
    player_id uuid NOT NULL REFERENCES players (id),
    resource text NOT NULL CHECK (resource IN ('wood', 'water', 'rock')),
    source_key text NOT NULL,
    reason text NOT NULL,
    delta integer NOT NULL,
    credited_ms integer NOT NULL DEFAULT 0 CHECK (credited_ms >= 0),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (player_id, resource, source_key),
    CHECK (delta <> 0 OR credited_ms > 0)
);

CREATE TABLE terrain_daily_credit (
    player_id uuid NOT NULL REFERENCES players (id),
    captured_day date NOT NULL,
    credited_ms integer NOT NULL CHECK (credited_ms >= 0 AND credited_ms <= 1800000),
    PRIMARY KEY (player_id, captured_day)
);

-- Sequence and time fingerprints prevent overlapping terrain credit across leases.
-- These records are short-lived and contain no coordinates or zone identifiers.
CREATE TABLE terrain_intervals (
    player_id uuid NOT NULL REFERENCES players (id),
    session_id uuid NOT NULL REFERENCES walk_sessions (id) ON DELETE CASCADE,
    sample_seq int NOT NULL CHECK (sample_seq > 0),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    PRIMARY KEY (session_id, sample_seq),
    CHECK (starts_at < ends_at)
);
CREATE INDEX terrain_interval_overlap ON terrain_intervals (player_id, starts_at, ends_at);
CREATE INDEX terrain_interval_retention ON terrain_intervals (ends_at);

CREATE TABLE crafts (
    id uuid PRIMARY KEY,
    player_id uuid NOT NULL REFERENCES players (id),
    title text NOT NULL,
    material text NOT NULL CHECK (material IN ('wood', 'water', 'rock')),
    visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared')),
    created_at timestamptz NOT NULL
);
CREATE INDEX crafts_owner ON crafts (player_id, created_at DESC);

CREATE TABLE craft_versions (
    id uuid PRIMARY KEY,
    craft_id uuid NOT NULL REFERENCES crafts (id) ON DELETE CASCADE,
    revision int NOT NULL CHECK (revision > 0),
    draft jsonb NOT NULL,
    shape_hash text NOT NULL,
    stats jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (craft_id, revision)
);

CREATE TABLE craft_jobs (
    id uuid PRIMARY KEY,
    player_id uuid NOT NULL REFERENCES players (id),
    idem_key text NOT NULL,
    payload_hash text NOT NULL,
    payload jsonb,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'complete', 'failed')),
    craft_id uuid REFERENCES crafts (id) ON DELETE SET NULL,
    version_id uuid REFERENCES craft_versions (id) ON DELETE SET NULL,
    error_code text,
    error_message text,
    created_at timestamptz NOT NULL,
    UNIQUE (player_id, idem_key)
);
CREATE INDEX craft_jobs_queue ON craft_jobs (created_at, id) WHERE status = 'queued';
