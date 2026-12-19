-- TAB-P1-02 guest-capability virtual queue join, slice 1.
-- Records the single use of a signed guest join ticket. The ticket id is the
-- primary key so a ticket can create at most one queue entry. The operation id
-- lets the same holder replay the original result idempotently.
CREATE TABLE guest_queue_join_ticket_uses (
  ticket_id uuid PRIMARY KEY,
  operation_id text NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 128),
  clinic_id uuid NOT NULL REFERENCES clinics(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL,
  queue_entry_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (queue_entry_id, clinic_id)
    REFERENCES queue_entries(id, clinic_id) ON DELETE RESTRICT
);
