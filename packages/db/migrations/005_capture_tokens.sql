-- 005_capture_tokens.sql — short-lived, ingest-only tokens for the browser capture.
-- The admin token must never enter the WhoScored page's JavaScript context; the capture script
-- carries one of these instead. Only the SHA-256 of a token is stored; the token itself is shown once.

CREATE TABLE capture_tokens (
  id            BIGSERIAL PRIMARY KEY,
  token_sha256  TEXT NOT NULL UNIQUE,
  label         TEXT,
  scope         TEXT NOT NULL DEFAULT 'ingest' CHECK (scope IN ('ingest')),
  expires_at    TIMESTAMPTZ NOT NULL,
  max_uses      INTEGER NOT NULL CHECK (max_uses > 0),
  used_count    INTEGER NOT NULL DEFAULT 0,
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Which token (if any) delivered each raw payload: part of the import audit trail.
ALTER TABLE raw_match_data ADD COLUMN capture_token_id BIGINT REFERENCES capture_tokens(id);
