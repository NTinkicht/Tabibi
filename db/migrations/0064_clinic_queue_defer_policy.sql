-- TAB-P1-09 slice 2: clinic policy flag for the receptionist defer workflow.
-- Additive and default-off: no clinic can defer until an admin enables it.
ALTER TABLE clinics
  ADD COLUMN IF NOT EXISTS queue_defer_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN clinics.queue_defer_enabled IS
  'Clinic policy: receptionists may defer a checked-in or called queue entry to the eligibility tail. Default off.';
