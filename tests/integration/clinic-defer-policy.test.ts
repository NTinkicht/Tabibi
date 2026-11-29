import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClinicService } from '@/modules/clinic';
import { AuthorizationError } from '@/modules/identity';
import { migrate } from '../../scripts/db/lib';

// TAB-P1-09 slice 5: a clinic admin enables the defer policy.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ids = {
  clinicA: randomUUID(),
  clinicB: randomUUID(),
  admin: randomUUID(),
  reception: randomUUID(),
  adminB: randomUUID(),
};
const adminScope = { clinicId: ids.clinicA, actorUserId: ids.admin };
const svc = () => new ClinicService(pool);
const flag = async (clinicId: string) =>
  (
    await pool.query<{ f: boolean }>(
      'SELECT queue_defer_enabled AS f FROM clinics WHERE id=$1',
      [clinicId],
    )
  ).rows[0]?.f;

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(
    'TRUNCATE audit_events, clinic_memberships, clinics, users CASCADE',
  );
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
      ($1,'dp-admin','Admin'),($2,'dp-rec','Rec'),($3,'dp-admin-b','Admin B')`,
    [ids.admin, ids.reception, ids.adminB],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES
      ($1,'dp-a','DP A'),($2,'dp-b','DP B')`,
    [ids.clinicA, ids.clinicB],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES
      ($1,$2,'clinic_admin'),($1,$3,'receptionist'),($4,$5,'clinic_admin')`,
    [ids.clinicA, ids.admin, ids.reception, ids.clinicB, ids.adminB],
  );
});
afterAll(async () => {
  await pool.query('TRUNCATE audit_events, clinics, users CASCADE');
  await pool.end();
});

describe('clinic queue-defer policy', () => {
  it('defaults off, toggles on and off for a clinic admin and is audited', async () => {
    expect((await svc().getClinic(adminScope)).queueDeferEnabled).toBe(false);
    const on = await svc().updateClinic(adminScope, {
      queueDeferEnabled: true,
    });
    expect(on.queueDeferEnabled).toBe(true);
    expect(await flag(ids.clinicA)).toBe(true);
    const off = await svc().updateClinic(adminScope, {
      queueDeferEnabled: false,
    });
    expect(off.queueDeferEnabled).toBe(false);
    expect(await flag(ids.clinicA)).toBe(false);
    const audit = await pool.query(
      `SELECT 1 FROM audit_events WHERE clinic_id=$1 AND action='clinic.updated'`,
      [ids.clinicA],
    );
    expect(audit.rowCount).toBe(2);
  });

  it('leaves the flag unchanged when the field is omitted', async () => {
    await svc().updateClinic(adminScope, { queueDeferEnabled: true });
    const renamed = await svc().updateClinic(adminScope, { name: 'Renamed' });
    expect(renamed.name).toBe('Renamed');
    expect(renamed.queueDeferEnabled).toBe(true);
  });

  it('refuses non-admin staff and does not change the flag', async () => {
    await expect(
      svc().updateClinic(
        { clinicId: ids.clinicA, actorUserId: ids.reception },
        { queueDeferEnabled: true },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(await flag(ids.clinicA)).toBe(false);
  });

  it('refuses another clinic admin and leaves both clinics unchanged', async () => {
    await expect(
      svc().updateClinic(
        { clinicId: ids.clinicA, actorUserId: ids.adminB },
        { queueDeferEnabled: true },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(await flag(ids.clinicA)).toBe(false);
    expect(await flag(ids.clinicB)).toBe(false);
  });
});
