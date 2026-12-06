import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  ClinicEtaPolicyValidationError,
  PgClinicEtaPolicyStore,
} from '@/modules/notification-domain/clinic-eta-policy';

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const store = new PgClinicEtaPolicyStore(pool);
const clinicA = randomUUID();
const clinicB = randomUUID();
const defaults = {
  midpointMinutes: 10,
  uncertaintyMinutes: 15,
  queuePlaces: 2,
};

beforeAll(async () => migrate());
afterAll(async () => pool.end());
beforeEach(async () => {
  await pool.query('TRUNCATE clinic_eta_notification_policies');
  for (const [id, key] of [
    [clinicA, 'cep-a'],
    [clinicB, 'cep-b'],
  ] as const) {
    await pool.query(
      `INSERT INTO clinics(id,tenant_key,name) VALUES($1,$2,$2)
       ON CONFLICT (id) DO NOTHING`,
      [id, key],
    );
  }
});

describe('clinic ETA policy store, real PostgreSQL (#1115)', () => {
  it('returns product defaults when a clinic has no policy', async () => {
    expect(await store.load(clinicA)).toEqual(defaults);
  });

  it('persists, updates and isolates per clinic', async () => {
    await store.upsert(clinicA, {
      midpointMinutes: 5,
      uncertaintyMinutes: 8,
      queuePlaces: 1,
    });
    expect(await store.load(clinicA)).toEqual({
      midpointMinutes: 5,
      uncertaintyMinutes: 8,
      queuePlaces: 1,
    });
    expect(await store.load(clinicB)).toEqual(defaults);
    await store.upsert(clinicA, { ...defaults, queuePlaces: 7 });
    expect((await store.load(clinicA)).queuePlaces).toBe(7);
  });

  it('rejects out-of-range values in code and the database CHECKs', async () => {
    await expect(
      store.upsert(clinicA, { ...defaults, midpointMinutes: 0 }),
    ).rejects.toBeInstanceOf(ClinicEtaPolicyValidationError);
    for (const [col, bad] of [
      ['midpoint_minutes', 121],
      ['uncertainty_minutes', 0],
      ['queue_places', 51],
    ] as const) {
      const vals = {
        midpoint_minutes: 10,
        uncertainty_minutes: 15,
        queue_places: 2,
        [col]: bad,
      };
      await expect(
        pool.query(
          `INSERT INTO clinic_eta_notification_policies
             (clinic_id, midpoint_minutes, uncertainty_minutes, queue_places)
           VALUES ($1,$2,$3,$4)`,
          [
            clinicA,
            vals.midpoint_minutes,
            vals.uncertainty_minutes,
            vals.queue_places,
          ],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }
    expect(await store.load(clinicA)).toEqual(defaults);
  });
});
