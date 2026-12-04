\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE fixture_reset_players ON COMMIT DROP AS
  SELECT id FROM players WHERE issuer = :'fixture_issuer' AND subject IN ('fixture-ada', 'fixture-rowan');
SELECT id FROM players WHERE id IN (SELECT id FROM fixture_reset_players) ORDER BY id FOR UPDATE;
DELETE FROM discovery_changes WHERE player_id IN (SELECT id FROM fixture_reset_players);
DELETE FROM discovered_cells WHERE player_id IN (SELECT id FROM fixture_reset_players);
DELETE FROM walk_sessions WHERE player_id IN (SELECT id FROM fixture_reset_players);
DELETE FROM idempotent_operations WHERE player_id IN (SELECT id FROM fixture_reset_players);
UPDATE players SET discovery_revision = 0, consent_epoch = consent_epoch + 1 WHERE id IN (SELECT id FROM fixture_reset_players);
COMMIT;
