import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../../scripts/db/lib';
import {
  GuestQueueJoinService,
  type GuestQueueJoinRequest,
} from '@/modules/queue/guest-join';
import { signGuestQueueJoinTicket } from '@/modules/queue/guest-join-ticket';
import {
  QueueJoinRefusedError,
  QueueJoinRejectedError,
} from '@/modules/queue/join';

// TAB-P1-02 guest-capability join slice 1: signed single-use ticket.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const service = new GuestQueueJoinService(pool);
const NOW = new Date('2099-03-01T07:00:00Z');

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(`TRUNCATE guest_queue_join_ticket_uses, queue_join_receipts,
    audit_events, appointments, queue_entries, patient_operational_records,
    consultation_sessions, doctor_clinics, doctor_profiles, clinics, users CASCADE`);
});
afterAll(async () => pool.end());

async function seed(
  opts: { enabled?: boolean; capacity?: number | null; status?: string } = {},
) {
  const clinicId = randomUUID();
  const doctorId = randomUUID();
  const doctorUserId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_subject, display_name) VALUES ($1, $2, 'Dr')`,
    [doctorUserId, `gqj-doctor-${doctorUserId}`],
  );
  await pool.query(
    `INSERT INTO clinics (id, tenant_key, name, status, virtual_queue_join_enabled, virtual_queue_join_capacity)
     VALUES ($1, $2, 'C', 'active', $3, $4)`,
    [clinicId, `gqj-${clinicId}`, opts.enabled ?? true, opts.capacity ?? null],
  );
  await pool.query(
    `INSERT INTO doctor_profiles (id, user_id, display_name) VALUES ($1, $2, 'Dr')`,
    [doctorId, doctorUserId],
  );
  await pool.query(
    `INSERT INTO doctor_clinics (clinic_id, doctor_id) VALUES ($1, $2)`,
    [clinicId, doctorId],
  );
  await pool.query(
    `INSERT INTO consultation_sessions
       (id, clinic_id, doctor_id, service_date, starts_at, ends_at, status)
     VALUES ($1, $2, $3, '2099-03-01', '2099-03-01T08:00:00Z', '2099-03-01T09:00:00Z', $4)`,
    [sessionId, clinicId, doctorId, opts.status ?? 'planned'],
  );
  return { clinicId, sessionId };
}

function ticket(
  s: { clinicId: string; sessionId: string },
  over: { expiresAt?: Date; ticketId?: string } = {},
) {
  return signGuestQueueJoinTicket({
    ticketId: over.ticketId ?? randomUUID(),
    clinicId: s.clinicId,
    sessionId: s.sessionId,
    expiresAt: over.expiresAt ?? new Date('2099-03-01T09:00:00Z'),
  });
}

function req(
  t: string,
  sessionId: string,
  over: Partial<GuestQueueJoinRequest> = {},
): GuestQueueJoinRequest {
  return {
    ticket: t,
    sessionId,
    operationId: `op-${randomUUID()}`,
    displayName: 'Karim Guest',
    preferredLocale: 'fr',
    correlationId: 'corr-guest-join',
    now: NOW,
    ...over,
  };
}

async function counts() {
  const r = await pool.query<{ e: string; u: string; p: string }>(
    `SELECT (SELECT count(*) FROM queue_entries) AS e,
            (SELECT count(*) FROM guest_queue_join_ticket_uses) AS u,
            (SELECT count(*) FROM patient_operational_records) AS p`,
  );
  return r.rows[0];
}

describe('guest queue join with a signed ticket', () => {
  it('creates one anonymous waiting virtual entry and replays idempotently', async () => {
    const s = await seed();
    const t = ticket(s);
    const request = req(t, s.sessionId);
    const first = await service.join(request);
    expect(first.entry).toEqual({
      id: expect.any(String),
      sessionId: s.sessionId,
      state: 'waiting',
      publicDisplayLabel: expect.stringMatching(/^W-[A-F0-9]{10}$/),
    });
    expect(first.entry.publicDisplayLabel).not.toContain('Karim');
    const row = await pool.query(
      `SELECT e.source, e.state, e.eligibility_order, e.priority_order,
              e.dependent_id, p.account_user_id,
              (SELECT count(*) FROM appointments a WHERE a.queue_entry_id = e.id)::int AS appts
         FROM queue_entries e JOIN patient_operational_records p ON p.id = e.patient_id
        WHERE e.id = $1`,
      [first.entry.id],
    );
    expect(row.rows[0]).toEqual({
      source: 'virtual',
      state: 'waiting',
      eligibility_order: null,
      priority_order: null,
      dependent_id: null,
      account_user_id: null,
      appts: 0,
    });
    // Slice 3: only the ticket's first use carries a status exchange.
    expect(first.statusExchange?.exchangeId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const replay = await service.join(request);
    expect(replay).toEqual({ entry: first.entry });
    expect(await counts()).toEqual({ e: '1', u: '1', p: '1' });
    const exchanges = await pool.query(
      'SELECT queue_entry_id FROM guest_exchange_ids',
    );
    expect(exchanges.rows).toEqual([{ queue_entry_id: first.entry.id }]);
  });

  it('refuses reuse of a ticket with a different operation id', async () => {
    const s = await seed();
    const t = ticket(s);
    await service.join(req(t, s.sessionId));
    await expect(service.join(req(t, s.sessionId))).rejects.toBeInstanceOf(
      QueueJoinRejectedError,
    );
    expect(await counts()).toEqual({ e: '1', u: '1', p: '1' });
  });

  it('refuses forged, expired, wrong-clinic and wrong-session tickets with zero writes', async () => {
    const s = await seed();
    const other = await seed();
    const valid = ticket(s);
    const cases: GuestQueueJoinRequest[] = [
      req(
        `${valid.slice(0, -2)}${valid.endsWith('AA') ? 'BB' : 'AA'}`,
        s.sessionId,
      ),
      req(
        ticket(s, { expiresAt: new Date('2099-03-01T06:59:59Z') }),
        s.sessionId,
      ),
      req(
        ticket({ clinicId: other.clinicId, sessionId: s.sessionId }),
        s.sessionId,
      ),
      req(valid, other.sessionId),
      req(ticket(other), s.sessionId),
    ];
    for (const c of cases)
      await expect(service.join(c)).rejects.toBeInstanceOf(
        QueueJoinRejectedError,
      );
    expect(await counts()).toEqual({ e: '0', u: '0', p: '0' });
    // Positive control: the untampered ticket for the right session works.
    await expect(service.join(req(valid, s.sessionId))).resolves.toBeTruthy();
  });

  it('refuses cancelled and closed sessions generically', async () => {
    for (const status of ['cancelled', 'closed']) {
      const s = await seed({ status });
      await expect(
        service.join(req(ticket(s), s.sessionId)),
      ).rejects.toBeInstanceOf(QueueJoinRejectedError);
    }
    expect(await counts()).toEqual({ e: '0', u: '0', p: '0' });
  });

  it('honours the clinic policy flag and session capacity', async () => {
    const off = await seed({ enabled: false });
    await expect(
      service.join(req(ticket(off), off.sessionId)),
    ).rejects.toMatchObject({ refusal: 'policy_disabled' });
    const capped = await seed({ capacity: 1 });
    await service.join(req(ticket(capped), capped.sessionId));
    const refused = service.join(req(ticket(capped), capped.sessionId));
    await expect(refused).rejects.toBeInstanceOf(QueueJoinRefusedError);
    await expect(refused).rejects.toMatchObject({
      refusal: 'capacity_reached',
    });
    expect(await counts()).toEqual({ e: '1', u: '1', p: '1' });
  });

  it('admits exactly one entry for concurrent first use of one ticket', async () => {
    const s = await seed();
    const t = ticket(s);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => service.join(req(t, s.sessionId))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results)
      if (r.status === 'rejected')
        expect(r.reason).toBeInstanceOf(QueueJoinRejectedError);
    expect(await counts()).toEqual({ e: '1', u: '1', p: '1' });
  });

  it('serialises with a concurrent staff session close', async () => {
    const s = await seed({ status: 'open' });
    const staff = await pool.connect();
    try {
      await staff.query('BEGIN');
      await staff.query(
        `SELECT id FROM consultation_sessions WHERE id = $1 FOR UPDATE`,
        [s.sessionId],
      );
      const pending = service.join(req(ticket(s), s.sessionId));
      await new Promise((resolve) => setTimeout(resolve, 150));
      await staff.query(
        `UPDATE consultation_sessions SET status = 'closed' WHERE id = $1`,
        [s.sessionId],
      );
      await staff.query('COMMIT');
      await expect(pending).rejects.toBeInstanceOf(QueueJoinRejectedError);
    } finally {
      staff.release();
    }
    expect(await counts()).toEqual({ e: '0', u: '0', p: '0' });
  });
});
