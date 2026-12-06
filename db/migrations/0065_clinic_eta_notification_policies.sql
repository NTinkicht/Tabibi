-- TAB-P0-13 (#1115): clinic-configurable ETA material-change thresholds.
-- Additive. A clinic without a row keeps the product defaults (10 / 15 / 2),
-- so no behaviour changes until a clinic policy is written.
CREATE TABLE clinic_eta_notification_policies (
  clinic_id uuid PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  midpoint_minutes integer NOT NULL
    CONSTRAINT clinic_eta_policy_midpoint_range CHECK (midpoint_minutes BETWEEN 1 AND 120),
  uncertainty_minutes integer NOT NULL
    CONSTRAINT clinic_eta_policy_uncertainty_range CHECK (uncertainty_minutes BETWEEN 1 AND 120),
  queue_places integer NOT NULL
    CONSTRAINT clinic_eta_policy_places_range CHECK (queue_places BETWEEN 1 AND 50),
  updated_at timestamptz NOT NULL DEFAULT now()
);
