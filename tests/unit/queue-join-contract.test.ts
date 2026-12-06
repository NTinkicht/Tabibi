import { describe, expect, it } from 'vitest';
import {
  planQueueJoin,
  QUEUE_JOIN_ACTIVE_STATES,
  QUEUE_JOIN_CAPACITY_MAX,
  QUEUE_JOIN_CONTRACT_VERSION,
  QUEUE_JOIN_SESSION_STATUSES,
  type QueueJoinInput,
} from '@/modules/queue/join-contract';
import {
  QUEUE_ENTRY_STATES,
  type QueueEntryState,
} from '@/modules/queue/lifecycle-contract';
import { SESSION_STATUSES } from '@/modules/session/lifecycle-contract';

const base = (over: Partial<QueueJoinInput> = {}): QueueJoinInput =>
  Object.freeze({
    policyEnabled: true,
    capacity: 10,
    sessionStatus: 'open',
    existingEntryStates: [],
    activeEntryCount: 3,
    ...over,
  }) as QueueJoinInput;

const OK = {
  ok: true,
  contractVersion: QUEUE_JOIN_CONTRACT_VERSION,
  targetState: 'waiting',
  source: 'virtual',
  eligibilityOrder: null,
  priorityOrder: null,
  createsAppointment: false,
  checksIn: false,
};

describe('planQueueJoin (queue-join/v1)', () => {
  it('plans a waiting, not-checked-in entry with no appointment effect', () => {
    expect(planQueueJoin(base())).toEqual(OK);
  });

  it('refuses when the clinic policy is disabled, whatever else holds', () => {
    expect(planQueueJoin(base({ policyEnabled: false }))).toEqual({
      ok: false,
      refusal: 'policy_disabled',
    });
  });

  it.each(SESSION_STATUSES)(
    'session state %s x policy on/off follows the joinable table',
    (sessionStatus) => {
      const joinable = QUEUE_JOIN_SESSION_STATUSES.includes(sessionStatus);
      expect(planQueueJoin(base({ sessionStatus }))).toEqual(
        joinable ? OK : { ok: false, refusal: 'session_not_joinable' },
      );
      expect(
        planQueueJoin(base({ sessionStatus, policyEnabled: false })),
      ).toEqual({ ok: false, refusal: 'policy_disabled' });
    },
  );

  it('refuses closed and cancelled sessions explicitly', () => {
    for (const sessionStatus of ['closed', 'cancelled'] as const)
      expect(planQueueJoin(base({ sessionStatus }))).toEqual({
        ok: false,
        refusal: 'session_not_joinable',
      });
  });

  it.each(QUEUE_ENTRY_STATES)(
    'an existing %s entry for the same patient is a duplicate unless cancelled',
    (state: QueueEntryState) => {
      expect(planQueueJoin(base({ existingEntryStates: [state] }))).toEqual(
        state === 'cancelled' ? OK : { ok: false, refusal: 'duplicate_entry' },
      );
    },
  );

  it('refuses when any one existing entry is not cancelled', () => {
    expect(
      planQueueJoin(
        base({ existingEntryStates: ['cancelled', 'no_show', 'cancelled'] }),
      ),
    ).toEqual({ ok: false, refusal: 'duplicate_entry' });
  });

  it('enforces capacity at the boundary and treats null as unlimited', () => {
    expect(planQueueJoin(base({ capacity: 4, activeEntryCount: 3 }))).toEqual(
      OK,
    );
    expect(planQueueJoin(base({ capacity: 3, activeEntryCount: 3 }))).toEqual({
      ok: false,
      refusal: 'capacity_reached',
    });
    expect(planQueueJoin(base({ capacity: 3, activeEntryCount: 9 }))).toEqual({
      ok: false,
      refusal: 'capacity_reached',
    });
    expect(
      planQueueJoin(base({ capacity: null, activeEntryCount: 100000 })),
    ).toEqual(OK);
  });

  it('counts only non-terminal states toward capacity', () => {
    expect([...QUEUE_JOIN_ACTIVE_STATES].sort()).toEqual([
      'called',
      'checked_in',
      'in_consultation',
      'waiting',
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN, QUEUE_JOIN_CAPACITY_MAX + 1])(
    'refuses invalid capacity %s fail-closed',
    (capacity) => {
      expect(planQueueJoin(base({ capacity }))).toEqual({
        ok: false,
        refusal: 'invalid_capacity',
      });
    },
  );

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses invalid active entry count %s fail-closed',
    (activeEntryCount) => {
      expect(planQueueJoin(base({ activeEntryCount }))).toEqual({
        ok: false,
        refusal: 'invalid_active_entry_count',
      });
    },
  );

  it('does not mutate its input', () => {
    const input = base({ existingEntryStates: ['cancelled'] });
    planQueueJoin(input);
    expect(input.existingEntryStates).toEqual(['cancelled']);
  });
});
