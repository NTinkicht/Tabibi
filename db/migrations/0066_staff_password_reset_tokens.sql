-- TAB-P0-01 / TAB-P1-07 (#1119): staff password recovery tokens. Only the
-- SHA-256 verifier of the random token is stored, never the token itself. A
-- token is single use (used_at) and short lived (expires_at). issued_by and
-- host_user record which support operator issued it. Deleting the staff
-- credential removes its tokens.
CREATE TABLE staff_password_reset_tokens (
  verifier bytea PRIMARY KEY CHECK (length(verifier) = 32),
  user_id uuid NOT NULL REFERENCES staff_credentials(user_id) ON DELETE CASCADE,
  issued_by text NOT NULL CHECK (length(issued_by) BETWEEN 1 AND 120),
  host_user text CHECK (host_user IS NULL OR length(host_user) <= 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE INDEX staff_password_reset_tokens_user_idx
  ON staff_password_reset_tokens (user_id);
