INSERT INTO pilots (id, name, bbox, h3_resolution, style_version, rules_version, fixture)
VALUES ('real-world', 'Real-world atlas', ARRAY[-180, -85, 180, 85]::double precision[], 10, 'osm-v1', 1, false);

ALTER TABLE discovered_cells DROP CONSTRAINT discovered_cells_pkey;
ALTER TABLE discovered_cells ADD PRIMARY KEY (player_id, pilot_id, cell_id);

CREATE TABLE real_map_regions (
    latitude_band smallint NOT NULL CHECK (latitude_band >= -1700 AND latitude_band < 1700),
    longitude_band smallint NOT NULL CHECK (longitude_band >= -3600 AND longitude_band < 3600),
    attempted_at timestamptz NOT NULL,
    imported_at timestamptz,
    observed_at timestamptz,
    attributions jsonb NOT NULL DEFAULT '[]'::jsonb,
    PRIMARY KEY (latitude_band, longitude_band)
);

CREATE TABLE real_map_features (
    latitude_band smallint NOT NULL,
    longitude_band smallint NOT NULL,
    feature_id text NOT NULL,
    properties jsonb NOT NULL,
    geometry geometry(MultiPolygon, 4326) NOT NULL,
    PRIMARY KEY (latitude_band, longitude_band, feature_id),
    FOREIGN KEY (latitude_band, longitude_band) REFERENCES real_map_regions (latitude_band, longitude_band) ON DELETE CASCADE
);

CREATE INDEX real_map_features_geometry_idx ON real_map_features USING gist (geometry);
