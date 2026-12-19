import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  signGuestQueueJoinTicket,
  verifyGuestQueueJoinTicket,
} from '@/modules/queue/guest-join-ticket';
import { bearerSignature } from '@/modules/guest-access';

// TAB-P1-02 guest join slice 1: signed, expiring, scoped join tickets.
const now = new Date('2099-03-01T07:00:00Z');
const claims = {
  ticketId: randomUUID(),
  clinicId: randomUUID(),
  sessionId: randomUUID(),
  expiresAt: new Date('2099-03-01T08:00:00Z'),
};

describe('guest queue join ticket', () => {
  it('round-trips valid claims (positive control)', () => {
    const verified = verifyGuestQueueJoinTicket(
      signGuestQueueJoinTicket(claims),
      now,
    );
    expect(verified).toEqual(claims);
  });

  it('refuses expired tickets', () => {
    const ticket = signGuestQueueJoinTicket(claims);
    expect(verifyGuestQueueJoinTicket(ticket, claims.expiresAt)).toBeNull();
  });

  it('refuses a tampered payload or signature', () => {
    const ticket = signGuestQueueJoinTicket(claims);
    const [v, , sig] = ticket.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify([
        claims.ticketId,
        claims.clinicId,
        randomUUID(),
        Math.floor(claims.expiresAt.getTime() / 1000),
      ]),
    ).toString('base64url');
    expect(
      verifyGuestQueueJoinTicket(`${v}.${forgedPayload}.${sig}`, now),
    ).toBeNull();
    const flipped = `${ticket.slice(0, -2)}${ticket.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(verifyGuestQueueJoinTicket(flipped, now)).toBeNull();
    expect(verifyGuestQueueJoinTicket(`x${ticket}`, now)).toBeNull();
    expect(verifyGuestQueueJoinTicket('', now)).toBeNull();
    expect(verifyGuestQueueJoinTicket('a'.repeat(600), now)).toBeNull();
  });

  it('is domain-separated from the guest bearer signature', () => {
    const ticket = signGuestQueueJoinTicket(claims);
    const [v, payload] = ticket.split('.');
    const bearerMac = bearerSignature(v!, payload!);
    expect(
      verifyGuestQueueJoinTicket(`${v}.${payload}.${bearerMac}`, now),
    ).toBeNull();
  });

  it('refuses a validly signed ticket with malformed claims', () => {
    const bad = signGuestQueueJoinTicket({
      ...claims,
      sessionId: 'not-a-uuid',
    });
    expect(verifyGuestQueueJoinTicket(bad, now)).toBeNull();
  });
});
