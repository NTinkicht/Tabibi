import type { Pool } from 'pg';
import {
  DEFAULT_MATERIAL_ESTIMATE_CHANGE_THRESHOLDS,
  type MaterialEstimateChangeThresholds,
} from '@/modules/queue-eta-estimator/material-change';

export const ETA_POLICY_BOUNDS = {
  midpointMinutes: { min: 1, max: 120 },
  uncertaintyMinutes: { min: 1, max: 120 },
  queuePlaces: { min: 1, max: 50 },
} as const;

export class ClinicEtaPolicyValidationError extends Error {
  constructor(field: string) {
    super(`ETA material-change policy field out of range: ${field}`);
    this.name = 'ClinicEtaPolicyValidationError';
  }
}

/** Throws unless every threshold is an integer inside its documented bounds. */
export function assertValidEtaPolicy(
  t: MaterialEstimateChangeThresholds,
): void {
  for (const key of Object.keys(
    ETA_POLICY_BOUNDS,
  ) as (keyof typeof ETA_POLICY_BOUNDS)[]) {
    const v = t[key];
    const { min, max } = ETA_POLICY_BOUNDS[key];
    if (!Number.isInteger(v) || v < min || v > max) {
      throw new ClinicEtaPolicyValidationError(key);
    }
  }
}

export interface ClinicEtaPolicyStore {
  /** Clinic thresholds, or the product defaults when none is configured. */
  load(clinicId: string): Promise<MaterialEstimateChangeThresholds>;
}

/** Clinic-scoped PostgreSQL policy store; every statement filters by clinic. */
export class PgClinicEtaPolicyStore implements ClinicEtaPolicyStore {
  constructor(private readonly pool: Pool) {}

  async load(clinicId: string): Promise<MaterialEstimateChangeThresholds> {
    const r = await this.pool.query<{
      midpoint_minutes: number;
      uncertainty_minutes: number;
      queue_places: number;
    }>(
      `SELECT midpoint_minutes, uncertainty_minutes, queue_places
         FROM clinic_eta_notification_policies WHERE clinic_id = $1`,
      [clinicId],
    );
    const row = r.rows[0];
    if (!row) return { ...DEFAULT_MATERIAL_ESTIMATE_CHANGE_THRESHOLDS };
    return {
      midpointMinutes: row.midpoint_minutes,
      uncertaintyMinutes: row.uncertainty_minutes,
      queuePlaces: row.queue_places,
    };
  }

  async upsert(
    clinicId: string,
    thresholds: MaterialEstimateChangeThresholds,
  ): Promise<void> {
    assertValidEtaPolicy(thresholds);
    await this.pool.query(
      `INSERT INTO clinic_eta_notification_policies
         (clinic_id, midpoint_minutes, uncertainty_minutes, queue_places)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (clinic_id) DO UPDATE
          SET midpoint_minutes = EXCLUDED.midpoint_minutes,
              uncertainty_minutes = EXCLUDED.uncertainty_minutes,
              queue_places = EXCLUDED.queue_places,
              updated_at = now()`,
      [
        clinicId,
        thresholds.midpointMinutes,
        thresholds.uncertaintyMinutes,
        thresholds.queuePlaces,
      ],
    );
  }
}
