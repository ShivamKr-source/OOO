CREATE TABLE deleted_accounts (
    identity_fingerprint bytea PRIMARY KEY,
    deleted_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION prevent_deleted_identity_reuse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.issuer || chr(10) || NEW.subject, 106125));
  IF EXISTS (
    SELECT 1 FROM deleted_accounts
    WHERE identity_fingerprint = sha256(convert_to(NEW.issuer || chr(10) || NEW.subject, 'UTF8'))
  ) THEN
    RAISE EXCEPTION 'Deleted account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER check_deleted_identity BEFORE INSERT ON players
FOR EACH ROW EXECUTE FUNCTION prevent_deleted_identity_reuse();
