import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { migrate } from '../../scripts/db/lib';

const actorFor = vi.hoisted(() => ({ id: '' }));
vi.mock('@/platform/http/staff-auth', async (original) => ({
  ...(await original<typeof import('@/platform/http/staff-auth')>()),
  authenticatedClinicScope: async (_request: Request, clinicId: string) => ({
    clinicId,
    actorUserId: actorFor.id,
  }),
}));
import { POST as issueRoute } from '@/app/api/clinics/[clinicId]/sessions/[sessionId]/guest-join-tickets/route';
import { POST as joinRoute } from '@/app/api/public/queue-joins/route';
import { GET as exchangeRoute } from '@/app/api/guest/exchange/[exchangeId]/route';
import { signGuestQueueJoinTicket } from '@/modules/queue/guest-join-ticket';

// TAB-P1-02 guest-capability join slice 2: staff ticket issuance route and
// public guest join route against the real database.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ORIGIN = 'https://tabibi.test';

async function seedClinic(
  tag: string,
  opts: { enabled?: boolean; capacity?: number | null; status?: string } = {},
) {
  const ids = {
    clinic: randomUUID(),
    doctorUser: randomUUID(),
    doctor: randomUUID(),
    session: randomUUID(),
  };
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES ($1,$2,'Dr')`,
    [ids.doctorUser, `gqjr-doc-${tag}-${ids.doctorUser}`],
  );
  await pool.query(
    `INSERT INTO clinics(id,tenant_key,name,status,virtual_queue_join_enabled,virtual_queue_join_capacity)
     VALUES ($1,$2,'C','active',$3,$4)`,
    [
      ids.clinic,
      `gqjr-${ids.clinic}`,
      opts.enabled ?? true,
      opts.capacity ?? null,
    ],
  );
  await pool.query(
    `INSERT INTO doctor_profiles(id,user_id,display_name) VALUES($1,$2,'Dr')`,
    [ids.doctor, ids.doctorUser],
  );
  await pool.query(
    `INSERT INTO doctor_clinics(clinic_id,doctor_id) VALUES($1,$2)`,
    [ids.clinic, ids.doctor],
  );
  await pool.query(
    `INSERT INTO consultation_sessions(id,clinic_id,doctor_id,service_date,starts_at,ends_at,status)
     VALUES($1,$2,$3,'2099-03-01','2099-03-01T08:00:00Z','2099-03-01T09:00:00Z',$4)`,
    [ids.session, ids.clinic, ids.doctor, opts.status ?? 'open'],
  );
  return ids;
}

async function seedStaff(clinicId: string, role: string) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users(id,auth_subject,display_name) VALUES ($1,$2,'Staff')`,
    [id, `gqjr-staff-${id}`],
  );
  await pool.query(
    `INSERT INTO clinic_memberships(clinic_id,user_id,role) VALUES($1,$2,$3)`,
    [clinicId, id, role],
  );
  return id;
}

function issue(clinicId: string, sessionId: string) {
  return issueRoute(
    new Request(
      `${ORIGIN}/api/clinics/${clinicId}/sessions/${sessionId}/guest-join-tickets`,
      { method: 'POST', headers: { origin: ORIGIN } },
    ),
    { params: Promise.resolve({ clinicId, sessionId }) },
  );
}

function join(body: unknown, key: string | null = `op-${randomUUID()}`) {
  return joinRoute(
    new Request(`${ORIGIN}/api/public/queue-joins`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

const joinBody = (ticket: string, sessionId: string) => ({
  ticket,
  sessionId,
  displayName: 'Karim Guest',
  preferredLocale: 'fr',
});

async function mintTicket(clinicId: string, sessionId: string) {
  const response = await issue(clinicId, sessionId);
  expect(response.status).toBe(201);
  return (await response.json()).guestJoinTicket.ticket as string;
}

async function counts() {
  const r = await pool.query<{ e: string; u: string; p: string; x: string }>(
    `SELECT (SELECT count(*) FROM queue_entries) AS e,
            (SELECT count(*) FROM guest_queue_join_ticket_uses) AS u,
            (SELECT count(*) FROM patient_operational_records) AS p,
            (SELECT count(*) FROM guest_exchange_ids) AS x`,
  );
  return r.rows[0];
}

beforeAll(async () => migrate());
beforeEach(async () => {
  await pool.query(
    `DELETE FROM staff_sign_in_rate_limit_buckets WHERE bucket_key LIKE 'guest-%'`,
  );
  await pool.query(`TRUNCATE guest_queue_join_ticket_uses, queue_join_receipts,
    audit_events, appointments, queue_entries, patient_operational_records,
    consultation_sessions, doctor_clinics, doctor_profiles, clinic_memberships,
    clinics, users CASCADE`);
});
afterAll(async () => pool.end());

describe('guest join ticket issuance route', () => {
  it('issues a bounded ticket to same-clinic staff, audits without the ticket or patient data', async () => {
    const s = await seedClinic('a');
    const tickets: string[] = [];
    for (const role of ['receptionist', 'clinic_admin']) {
      actorFor.id = await seedStaff(s.clinic, role);
      const response = await issue(s.clinic, s.session);
      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json();
      expect(Object.keys(body)).toEqual(['guestJoinTicket']);
      expect(Object.keys(body.guestJoinTicket).sort()).toEqual([
        'expiresAt',
        'sessionId',
        'singleUse',
        'ticket',
      ]);
      const ttl = Date.parse(body.guestJoinTicket.expiresAt) - Date.now();
      expect(ttl).toBeGreaterThan(14 * 60_000);
      expect(ttl).toBeLessThanOrEqual(15 * 60_000);
      tickets.push(body.guestJoinTicket.ticket);
    }
    const audit = await pool.query(
      `SELECT * FROM audit_events WHERE action='guest_queue_join_ticket_issued'`,
    );
    expect(audit.rowCount).toBe(2);
    for (const ticket of tickets)
      expect(JSON.stringify(audit.rows)).not.toContain(ticket);
  });

  it('refuses non-issuing roles, cross-tenant sessions and closed sessions with no ticket and no audit', async () => {
    const s = await seedClinic('b');
    const other = await seedClinic('c');
    const closed = await seedClinic('d', { status: 'closed' });
    const receptionist = await seedStaff(s.clinic, 'receptionist');
    const doctorStaff = await seedStaff(s.clinic, 'doctor');
    const foreignAdmin = await seedStaff(other.clinic, 'clinic_admin');
    const closedAdmin = await seedStaff(closed.clinic, 'clinic_admin');
    const audited = async () =>
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM audit_events WHERE action='guest_queue_join_ticket_issued'`,
        )
      ).rows[0].n as number;

    actorFor.id = doctorStaff;
    expect((await issue(s.clinic, s.session)).status).toBe(403);
    actorFor.id = foreignAdmin;
    expect((await issue(s.clinic, s.session)).status).toBe(403);
    // Staff of the right clinic, session belonging to another clinic.
    actorFor.id = receptionist;
    expect((await issue(s.clinic, other.session)).status).toBe(409);
    expect((await issue(s.clinic, randomUUID())).status).toBe(409);
    actorFor.id = closedAdmin;
    expect((await issue(closed.clinic, closed.session)).status).toBe(409);
    expect(await audited()).toBe(0);
    // Positive control: the same receptionist and clinic succeed for the own open session.
    actorFor.id = receptionist;
    expect((await issue(s.clinic, s.session)).status).toBe(201);
    expect(await audited()).toBe(1);
  });
});

describe('public guest join route', () => {
  it('joins with an issued ticket, exposes only the anonymous allow-list and replays idempotently', async () => {
    const s = await seedClinic('e');
    actorFor.id = await seedStaff(s.clinic, 'receptionist');
    const ticket = await mintTicket(s.clinic, s.session);
    const key = `op-${randomUUID()}`;
    const first = await join(joinBody(ticket, s.session), key);
    expect(first.status).toBe(201);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('referrer-policy')).toBe('no-referrer');
    const text = await first.text();
    const body = JSON.parse(text);
    expect(Object.keys(body)).toEqual(['queueEntry', 'statusLink']);
    expect(Object.keys(body.statusLink).sort()).toEqual([
      'expiresAt',
      'path',
      'singleUse',
    ]);
    expect(body.statusLink.singleUse).toBe(true);
    expect(body.statusLink.path).toMatch(
      /^\/api\/guest\/exchange\/[A-Za-z0-9_-]{20,}$/,
    );
    const ttl = Date.parse(body.statusLink.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(10 * 60 * 1_000);
    expect(Object.keys(body.queueEntry).sort()).toEqual([
      'id',
      'publicDisplayLabel',
      'sessionId',
      'state',
    ]);
    expect(body.queueEntry).toMatchObject({
      sessionId: s.session,
      state: 'waiting',
    });
    expect(text).not.toContain('Karim');
    const replay = await join(joinBody(ticket, s.session), key);
    expect(replay.status).toBe(201);
    const replayBody = await replay.json();
    expect(replayBody.queueEntry.id).toBe(body.queueEntry.id);
    // Slice 3: a retry never mints a second status exchange.
    expect(Object.keys(replayBody)).toEqual(['queueEntry']);
    expect(await counts()).toEqual({ e: '1', u: '1', p: '1', x: '1' });
    const exchange = await pool.query<{
      queue_entry_id: string;
      issued_by_user_id: string | null;
      contact_kind: string;
    }>(
      'SELECT queue_entry_id, issued_by_user_id, contact_kind FROM guest_exchange_ids',
    );
    expect(exchange.rows).toEqual([
      {
        queue_entry_id: body.queueEntry.id,
        issued_by_user_id: null,
        contact_kind: 'guest_join',
      },
    ]);
    const exchangeId = body.statusLink.path.split('/').pop() as string;
    const audit = await pool.query<{ text: string }>(
      `SELECT metadata::text AS text FROM audit_events
        WHERE action = 'guest_exchange_issued' AND entity_id = $1`,
      [body.queueEntry.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].text).toContain('guest_join');
    expect(audit.rows[0].text).not.toContain(exchangeId);
    expect(audit.rows[0].text).not.toContain('Karim');

    // The link yields a status credential for exactly this entry, once.
    const consume = () =>
      exchangeRoute(new Request(`${ORIGIN}${body.statusLink.path}`), {
        params: Promise.resolve({ exchangeId }),
      });
    const followed = await consume();
    expect(followed.status).toBe(303);
    expect(followed.headers.get('location')).toBe('/guest/status');
    expect(followed.headers.get('set-cookie')).toMatch(/^__Host-tabibi_guest=/);
    const credentials = await pool.query<{ queue_entry_id: string }>(
      `SELECT queue_entry_id FROM guest_credentials WHERE revoked_at IS NULL`,
    );
    expect(credentials.rows).toEqual([{ queue_entry_id: body.queueEntry.id }]);
    expect((await consume()).status).toBe(400);
  });

  it('answers every rejected ticket identically with zero writes, and a valid ticket still joins', async () => {
    const s = await seedClinic('f');
    const other = await seedClinic('g');
    actorFor.id = await seedStaff(s.clinic, 'receptionist');
    const good = await mintTicket(s.clinic, s.session);
    const used = await mintTicket(s.clinic, s.session);
    expect((await join(joinBody(used, s.session))).status).toBe(201);
    const before = await counts();
    const exp = new Date('2000-01-01T00:00:00Z');
    const cases: Record<string, Response> = {
      forged: await join(joinBody('gqj1.AAAA.AAAA', s.session)),
      tampered: await join(joinBody(`${good.slice(0, -2)}xx`, s.session)),
      expired: await join(
        joinBody(
          signGuestQueueJoinTicket({
            ticketId: randomUUID(),
            clinicId: s.clinic,
            sessionId: s.session,
            expiresAt: exp,
          }),
          s.session,
        ),
      ),
      wrongSession: await join(joinBody(good, other.session)),
      reused: await join(joinBody(used, s.session)),
    };
    const texts = new Set<string>();
    for (const [name, response] of Object.entries(cases)) {
      expect(response.status, name).toBe(404);
      texts.add(await response.text());
    }
    expect([...texts]).toEqual([
      JSON.stringify({ error: 'guest_join_unavailable' }),
    ]);
    expect(await counts()).toEqual(before);
    // Positive control: the untouched ticket joins.
    expect((await join(joinBody(good, s.session))).status).toBe(201);
  });

  it('maps policy and capacity refusals to their public codes with zero writes', async () => {
    const off = await seedClinic('h', { enabled: false });
    const full = await seedClinic('i', { capacity: 1 });
    const offActor = await seedStaff(off.clinic, 'receptionist');
    const fullActor = await seedStaff(full.clinic, 'receptionist');
    actorFor.id = offActor;
    const offTicket = await mintTicket(off.clinic, off.session);
    actorFor.id = fullActor;
    const t1 = await mintTicket(full.clinic, full.session);
    const t2 = await mintTicket(full.clinic, full.session);
    const disabled = await join(joinBody(offTicket, off.session));
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toEqual({
      error: 'join_refused',
      reason: 'policy_disabled',
    });
    expect((await join(joinBody(t1, full.session))).status).toBe(201);
    const before = await counts();
    const capped = await join(joinBody(t2, full.session));
    expect(capped.status).toBe(409);
    expect(await capped.json()).toEqual({
      error: 'join_refused',
      reason: 'capacity_reached',
    });
    expect(await counts()).toEqual(before);
  });

  it('rejects malformed bodies and a missing idempotency key without writes', async () => {
    const s = await seedClinic('j');
    actorFor.id = await seedStaff(s.clinic, 'receptionist');
    const ticket = await mintTicket(s.clinic, s.session);
    expect(
      (await join({ ...joinBody(ticket, s.session), extra: 1 })).status,
    ).toBe(400);
    expect((await join(joinBody(ticket, s.session), null)).status).toBe(400);
    expect((await join('not an object')).status).toBe(400);
    expect(await counts()).toEqual({ e: '0', u: '0', p: '0', x: '0' });
    expect((await join(joinBody(ticket, s.session))).status).toBe(201);
  });

  it('rate limits per verified ticket while other tickets keep joining', async () => {
    const s = await seedClinic('k');
    actorFor.id = await seedStaff(s.clinic, 'receptionist');
    const noisy = await mintTicket(s.clinic, s.session);
    const other = await mintTicket(s.clinic, s.session);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1)
      statuses.push((await join(joinBody(noisy, s.session), `op-${i}`)).status);
    expect(statuses.slice(0, 10)).not.toContain(429);
    expect(statuses[10]).toBe(429);
    const limited = await join(joinBody(noisy, s.session), 'op-x');
    expect(limited.headers.get('retry-after')).toBe('900');
    expect((await join(joinBody(other, s.session))).status).toBe(201);
  });
});
