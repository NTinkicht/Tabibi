-- TAB-P1-02 slice 2: patient-initiated virtual queue joins.
-- Adds the 'virtual' queue source, an optional dependent subject on the entry
-- (one active entry per dependent per session) and idempotency receipts keyed
-- by the authenticated patient account.
ALTER TABLE queue_entries
  ADD CONSTRAINT queue_entries_source_check_virtual_tmp
    CHECK (source IN ('walk_in', 'appointment', 'virtual')) NOT VALID;

ALTER TABLE queue_entries
  DROP CONSTRAINT IF EXISTS queue_entries_source_check;

ALTER TABLE queue_entries
  VALIDATE CONSTRAINT queue_entries_source_check_virtual_tmp;

ALTER TABLE queue_entries
  RENAME CONSTRAINT queue_entries_source_check_virtual_tmp
  TO queue_entries_source_check;

ALTER TABLE queue_entries
  ADD COLUMN dependent_id uuid REFERENCES patient_dependents(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX queue_entries_session_dependent_active_uq
  ON queue_entries (session_id, dependent_id)
  WHERE dependent_id IS NOT NULL AND state <> 'cancelled';

CREATE TABLE queue_join_receipts (
  account_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  request_fingerprint text NOT NULL CHECK (length(request_fingerprint) = 64),
  clinic_id uuid NOT NULL,
  queue_entry_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_user_id, idempotency_key),
  FOREIGN KEY (queue_entry_id, clinic_id)
    REFERENCES queue_entries(id, clinic_id) ON DELETE RESTRICT
);
