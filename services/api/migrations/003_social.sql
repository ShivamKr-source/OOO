CREATE TABLE social_profiles (
    player_id uuid PRIMARY KEY REFERENCES players (id),
    alias text NOT NULL CHECK (char_length(alias) BETWEEN 2 AND 40),
    listed boolean NOT NULL DEFAULT false,
    suspended_at timestamptz
);

CREATE TABLE parcels (
    id text PRIMARY KEY,
    pilot_id text NOT NULL REFERENCES pilots (id),
    name text NOT NULL,
    description text NOT NULL,
    access_zone geometry(MultiPolygon, 4326) NOT NULL,
    eligible boolean NOT NULL DEFAULT true,
    fixture boolean NOT NULL DEFAULT false,
    UNIQUE (id, pilot_id)
);
CREATE INDEX parcels_access_idx ON parcels USING gist (access_zone);

CREATE TABLE parcel_defs (
    id text PRIMARY KEY,
    parcel_id text NOT NULL,
    pilot_id text NOT NULL,
    cell_id text NOT NULL,
    eligible boolean NOT NULL DEFAULT true,
    contestable boolean NOT NULL DEFAULT true,
    FOREIGN KEY (parcel_id, pilot_id) REFERENCES parcels (id, pilot_id),
    FOREIGN KEY (pilot_id, cell_id) REFERENCES pilot_cells (pilot_id, cell_id),
    UNIQUE (pilot_id, cell_id)
);

CREATE TABLE parcel_ownership (
    subplot_id text PRIMARY KEY REFERENCES parcel_defs (id),
    player_id uuid REFERENCES players (id),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL
);
CREATE INDEX parcel_owner_idx ON parcel_ownership (player_id);

CREATE TABLE parcel_visits (
    player_id uuid NOT NULL REFERENCES players (id),
    parcel_id text NOT NULL REFERENCES parcels (id),
    qualified_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (player_id, parcel_id),
    CHECK (qualified_at < expires_at)
);
CREATE INDEX parcel_visits_expiry_idx ON parcel_visits (expires_at);

CREATE TABLE territory_claims (
    id uuid PRIMARY KEY,
    player_id uuid NOT NULL REFERENCES players (id),
    parcel_id text NOT NULL REFERENCES parcels (id),
    subplot_ids text[] NOT NULL,
    claimed_at timestamptz NOT NULL
);
CREATE INDEX territory_claimant_idx ON territory_claims (player_id, claimed_at DESC);

CREATE TABLE social_blocks (
    player_id uuid NOT NULL REFERENCES players (id),
    blocked_id uuid NOT NULL REFERENCES players (id),
    PRIMARY KEY (player_id, blocked_id),
    CHECK (player_id <> blocked_id)
);

CREATE TABLE chat_threads (
    id uuid PRIMARY KEY,
    first_player_id uuid NOT NULL REFERENCES players (id),
    second_player_id uuid NOT NULL REFERENCES players (id),
    created_at timestamptz NOT NULL,
    UNIQUE (first_player_id, second_player_id),
    CHECK (first_player_id < second_player_id)
);

CREATE TABLE thread_members (
    thread_id uuid NOT NULL REFERENCES chat_threads (id),
    player_id uuid NOT NULL REFERENCES players (id),
    muted boolean NOT NULL DEFAULT false,
    PRIMARY KEY (thread_id, player_id)
);
CREATE INDEX thread_member_player_idx ON thread_members (player_id);

CREATE TABLE chat_requests (
    id uuid PRIMARY KEY,
    requester_id uuid NOT NULL REFERENCES players (id),
    recipient_id uuid NOT NULL REFERENCES players (id),
    parcel_id text REFERENCES parcels (id),
    status text NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'canceled')),
    created_at timestamptz NOT NULL,
    answered_at timestamptz,
    thread_id uuid REFERENCES chat_threads (id),
    CHECK (requester_id <> recipient_id)
);
CREATE INDEX chat_request_recipient_idx ON chat_requests (recipient_id, created_at DESC);
CREATE UNIQUE INDEX chat_one_pending_pair ON chat_requests
    (LEAST(requester_id, recipient_id), GREATEST(requester_id, recipient_id))
    WHERE status = 'pending';

CREATE TABLE chat_messages (
    id uuid PRIMARY KEY,
    thread_id uuid NOT NULL REFERENCES chat_threads (id),
    author_id uuid REFERENCES players (id),
    text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL,
    removed_at timestamptz
);
CREATE INDEX thread_history_idx ON chat_messages (thread_id, created_at DESC, id DESC);
CREATE INDEX chat_message_author_idx ON chat_messages (author_id, created_at DESC);

CREATE TABLE alliances (
    id uuid PRIMARY KEY,
    name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 60),
    owner_id uuid NOT NULL REFERENCES players (id),
    created_at timestamptz NOT NULL,
    closed_at timestamptz
);

CREATE TABLE alliance_members (
    alliance_id uuid NOT NULL REFERENCES alliances (id),
    player_id uuid NOT NULL REFERENCES players (id),
    joined_at timestamptz NOT NULL,
    PRIMARY KEY (alliance_id, player_id)
);
CREATE INDEX alliance_member_player_idx ON alliance_members (player_id);

CREATE TABLE alliance_invitations (
    id uuid PRIMARY KEY,
    alliance_id uuid NOT NULL REFERENCES alliances (id),
    inviter_id uuid NOT NULL REFERENCES players (id),
    recipient_id uuid NOT NULL REFERENCES players (id),
    status text NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'canceled')),
    created_at timestamptz NOT NULL,
    CHECK (inviter_id <> recipient_id)
);
CREATE UNIQUE INDEX alliance_one_pending_invite ON alliance_invitations (alliance_id, recipient_id) WHERE status = 'pending';

CREATE TABLE craft_use_grants (
    id uuid PRIMARY KEY,
    alliance_id uuid NOT NULL REFERENCES alliances (id),
    owner_id uuid NOT NULL REFERENCES players (id),
    version_id uuid NOT NULL REFERENCES craft_versions (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL,
    expires_at timestamptz,
    revoked_at timestamptz
);
CREATE UNIQUE INDEX craft_use_one_active_grant ON craft_use_grants (alliance_id, version_id) WHERE revoked_at IS NULL;

CREATE TABLE craft_challenges (
    id uuid PRIMARY KEY,
    subplot_id text NOT NULL REFERENCES parcel_defs (id),
    challenger_id uuid NOT NULL REFERENCES players (id),
    defender_id uuid NOT NULL REFERENCES players (id),
    ownership_version integer NOT NULL,
    theme text NOT NULL DEFAULT 'bridge-v1',
    status text NOT NULL CHECK (status IN ('proposed', 'accepted', 'locked', 'settled', 'declined', 'expired', 'canceled')),
    created_at timestamptz NOT NULL,
    deadline timestamptz NOT NULL,
    closed_at timestamptz,
    reason text,
    CHECK (challenger_id <> defender_id)
);
CREATE UNIQUE INDEX craft_challenge_one_active_subplot ON craft_challenges (subplot_id)
    WHERE status IN ('proposed', 'accepted', 'locked');
CREATE INDEX craft_challenge_challenger_idx ON craft_challenges (challenger_id, created_at DESC);
CREATE INDEX craft_challenge_defender_idx ON craft_challenges (defender_id, created_at DESC);

CREATE TABLE challenge_submissions (
    challenge_id uuid NOT NULL REFERENCES craft_challenges (id),
    player_id uuid NOT NULL REFERENCES players (id),
    version_id uuid REFERENCES craft_versions (id) ON DELETE SET NULL,
    grant_id uuid REFERENCES craft_use_grants (id) ON DELETE SET NULL,
    submitted_at timestamptz NOT NULL,
    PRIMARY KEY (challenge_id, player_id)
);

CREATE TABLE challenge_settlements (
    challenge_id uuid PRIMARY KEY REFERENCES craft_challenges (id),
    result jsonb NOT NULL,
    settled_at timestamptz NOT NULL
);

CREATE TABLE social_reports (
    id uuid PRIMARY KEY,
    reporter_id uuid NOT NULL REFERENCES players (id),
    target_owner_id uuid REFERENCES players (id),
    kind text NOT NULL CHECK (kind IN ('place', 'player', 'message', 'craft')),
    target_id text NOT NULL,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 8 AND 500),
    status text NOT NULL CHECK (status IN ('open', 'dismissed', 'removed', 'appealed')),
    appeal text,
    created_at timestamptz NOT NULL
);
CREATE INDEX social_report_reporter_idx ON social_reports (reporter_id, created_at DESC);

CREATE TABLE social_moderation_actions (
    id uuid PRIMARY KEY,
    report_id uuid NOT NULL REFERENCES social_reports (id),
    operator_subject text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('dismissed', 'removed')),
    note text NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE TABLE moderated_crafts (
    craft_id uuid PRIMARY KEY REFERENCES crafts (id) ON DELETE CASCADE,
    removed_at timestamptz NOT NULL
);
