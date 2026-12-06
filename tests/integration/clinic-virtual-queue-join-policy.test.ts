import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClinicService } from '@/modules/clinic';
import { AuthorizationError } from '@/modules/identity';
import { migrate } from '../../scripts/db/lib';

// TAB-P1-02 slice 1: a clinic admin sets the virtual queue join policy.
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
const policy = async (clinicId: string) =>
  (
    await pool.query<{ e: boolean; c: number | null }>(
      `SELECT virtual_queue_join_enabled AS e, virtual_queue_join_capacity AS c
         FROM clinics WHERE id=$1`,
      [clinicId],
    )
  ).rows[0];

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(
    'TRUNCATE audit_events, clinic_memberships, clinics, users CASCADE',
  );
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES
      ($1,'vj-admin','Admin'),($2,'vj-rec','Rec'),($3,'vj-admin-b','Admin B')`,
    [ids.admin, ids.reception, ids.adminB],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name) VALUES
      ($1,'vj-a','VJ A'),($2,'vj-b','VJ B')`,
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

describe('clinic virtual queue join policy', () => {
  it('defaults off with no capacity limit', async () => {
    const clinic = await svc().getClinic(adminScope);
    expect(clinic.virtualQueueJoinEnabled).toBe(false);
    expect(clinic.virtualQueueJoinCapacity).toBeNull();
  });

  it('lets a clinic admin enable, set and clear capacity, audited', async () => {
    const on = await svc().updateClinic(adminScope, {
      virtualQueueJoinEnabled: true,
      virtualQueueJoinCapacity: 25,
    });
    expect(on.virtualQueueJoinEnabled).toBe(true);
    expect(on.virtualQueueJoinCapacity).toBe(25);
    expect(await policy(ids.clinicA)).toEqual({ e: true, c: 25 });
    const cleared = await svc().updateClinic(adminScope, {
      virtualQueueJoinCapacity: null,
    });
    expect(cleared.virtualQueueJoinEnabled).toBe(true);
    expect(cleared.virtualQueueJoinCapacity).toBeNull();
    const off = await svc().updateClinic(adminScope, {
      virtualQueueJoinEnabled: false,
    });
    expect(off.virtualQueueJoinEnabled).toBe(false);
    const audit = await pool.query(
      `SELECT 1 FROM audit_events WHERE clinic_id=$1 AND action='clinic.updated'`,
      [ids.clinicA],
    );
    expect(audit.rowCount).toBe(3);
  });

  it('leaves the policy unchanged when the fields are omitted', async () => {
    await svc().updateClinic(adminScope, {
      virtualQueueJoinEnabled: true,
      virtualQueueJoinCapacity: 7,
    });
    const renamed = await svc().updateClinic(adminScope, { name: 'Renamed' });
    expect(renamed.virtualQueueJoinEnabled).toBe(true);
    expect(renamed.virtualQueueJoinCapacity).toBe(7);
  });

  it('does not touch the defer policy', async () => {
    await svc().updateClinic(adminScope, { virtualQueueJoinEnabled: true });
    expect((await svc().getClinic(adminScope)).queueDeferEnabled).toBe(false);
  });

  it('rejects a non-positive capacity at the database', async () => {
    await expect(
      pool.query(
        'UPDATE clinics SET virtual_queue_join_capacity = 0 WHERE id=$1',
        [ids.clinicA],
      ),
    ).rejects.toMatchObject({
      constraint: 'clinics_virtual_queue_join_capacity_positive',
    });
  });

  it('refuses non-admin staff and does not change the policy', async () => {
    await expect(
      svc().updateClinic(
        { clinicId: ids.clinicA, actorUserId: ids.reception },
        { virtualQueueJoinEnabled: true, virtualQueueJoinCapacity: 5 },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(await policy(ids.clinicA)).toEqual({ e: false, c: null });
  });

  it('refuses another clinic admin and leaves both clinics unchanged', async () => {
    await expect(
      svc().updateClinic(
        { clinicId: ids.clinicA, actorUserId: ids.adminB },
        { virtualQueueJoinEnabled: true },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
    expect(await policy(ids.clinicA)).toEqual({ e: false, c: null });
    expect(await policy(ids.clinicB)).toEqual({ e: false, c: null });
  });
});
