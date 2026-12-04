CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE players (
    id uuid PRIMARY KEY,
    issuer text NOT NULL,
    subject text NOT NULL,
    display_name text NOT NULL,
    consent_epoch integer NOT NULL DEFAULT 0,
    discovery_revision integer NOT NULL DEFAULT 0,
    UNIQUE (issuer, subject)
);

CREATE TABLE devices (
    player_id uuid NOT NULL REFERENCES players (id),
    id text NOT NULL,
    PRIMARY KEY (player_id, id)
);

CREATE TABLE pilots (
    id text PRIMARY KEY,
    name text NOT NULL,
    bbox double precision[] NOT NULL CHECK (cardinality(bbox) = 4),
    h3_resolution smallint NOT NULL CHECK (h3_resolution = 10),
    style_version text NOT NULL,
    rules_version integer NOT NULL CHECK (rules_version = 1),
    fixture boolean NOT NULL DEFAULT false
);

CREATE TABLE pilot_cells (
    pilot_id text NOT NULL REFERENCES pilots (id),
    cell_id text NOT NULL,
    boundary geometry(Polygon, 4326) NOT NULL,
    PRIMARY KEY (pilot_id, cell_id)
);
CREATE INDEX pilot_cells_boundary_idx ON pilot_cells USING gist (boundary);

CREATE TABLE cell_features (
    pilot_id text NOT NULL,
    cell_id text NOT NULL,
    feature_id text NOT NULL,
    properties jsonb NOT NULL,
    geometry geometry(MultiPolygon, 4326) NOT NULL,
    PRIMARY KEY (pilot_id, cell_id, feature_id),
    FOREIGN KEY (pilot_id, cell_id) REFERENCES pilot_cells (pilot_id, cell_id)
);
CREATE INDEX cell_features_geometry_idx ON cell_features USING gist (geometry);

CREATE TABLE walk_sessions (
    id uuid PRIMARY KEY,
    player_id uuid NOT NULL REFERENCES players (id),
    device_id text NOT NULL,
    pilot_id text NOT NULL REFERENCES pilots (id),
    consent_epoch integer NOT NULL,
    rules_version integer NOT NULL,
    source text NOT NULL CHECK (source IN ('native', 'fixture')),
    started_at timestamptz NOT NULL,
    capture_until timestamptz NOT NULL,
    upload_until timestamptz NOT NULL,
    ended_at timestamptz,
    last_seq integer CHECK (last_seq >= 0),
    revoked_at timestamptz,
    watermark integer NOT NULL DEFAULT 0 CHECK (watermark >= 0),
    checkpoint bytea,
    checkpoint_updated_at timestamptz,
    FOREIGN KEY (player_id, device_id) REFERENCES devices (player_id, id)
);
CREATE INDEX sessions_player_idx ON walk_sessions (player_id, capture_until);
CREATE INDEX sessions_checkpoint_idx ON walk_sessions (checkpoint_updated_at) WHERE checkpoint IS NOT NULL;

CREATE TABLE discovered_cells (
    player_id uuid NOT NULL REFERENCES players (id),
    pilot_id text NOT NULL,
    cell_id text NOT NULL,
    discovered_at timestamptz NOT NULL,
    revision integer NOT NULL,
    PRIMARY KEY (player_id, cell_id),
    UNIQUE (player_id, revision),
    FOREIGN KEY (pilot_id, cell_id) REFERENCES pilot_cells (pilot_id, cell_id)
);
CREATE INDEX discovered_view_idx ON discovered_cells (player_id, pilot_id, cell_id);

CREATE TABLE discovery_changes (
    player_id uuid NOT NULL,
    revision integer NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (player_id, revision),
    FOREIGN KEY (player_id, revision) REFERENCES discovered_cells (player_id, revision)
);
CREATE INDEX changes_created_at_idx ON discovery_changes (created_at);

CREATE TABLE idempotent_operations (
    player_id uuid NOT NULL REFERENCES players (id),
    operation text NOT NULL,
    key text NOT NULL,
    payload_hash text NOT NULL,
    response jsonb NOT NULL,
    PRIMARY KEY (player_id, operation, key)
);
