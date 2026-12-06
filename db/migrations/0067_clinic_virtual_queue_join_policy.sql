-- TAB-P1-02 slice 1: clinic policy for patient-initiated virtual queue joining.
-- Additive and default-off: no clinic accepts virtual joins until an admin
-- enables it. A null capacity means no per-session limit beyond the session.
ALTER TABLE clinics
  ADD COLUMN IF NOT EXISTS virtual_queue_join_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS virtual_queue_join_capacity integer
    CONSTRAINT clinics_virtual_queue_join_capacity_positive
    CHECK (virtual_queue_join_capacity IS NULL OR virtual_queue_join_capacity > 0);

COMMENT ON COLUMN clinics.virtual_queue_join_enabled IS
  'Clinic policy: authenticated patients may join a session queue remotely. Default off. Joining is never a check-in.';
COMMENT ON COLUMN clinics.virtual_queue_join_capacity IS
  'Maximum active queue entries per session for virtual joins, or null for no limit.';
