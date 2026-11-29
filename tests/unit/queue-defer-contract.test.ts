import { describe, expect, it } from 'vitest';
import {
  planQueueDeferral,
  QUEUE_DEFER_CONTRACT_VERSION,
  QUEUE_DEFER_REASON_MAX_LENGTH,
  type QueueDeferInput,
} from '@/modules/queue/defer-contract';
import {
  QUEUE_ENTRY_STATES,
  type QueueEntryState,
} from '@/modules/queue/lifecycle-contract';
import type { SessionStatus } from '@/modules/session';

const base = (over: Partial<QueueDeferInput> = {}): QueueDeferInput =>
  Object.freeze({
    state: 'checked_in',
    priorityOrder: null,
    sessionStatus: 'open',
    policyEnabled: true,
    actorPermitted: true,
    reason: 'patient stepped out',
    eligibilityTail: 4,
    ...over,
  }) as QueueDeferInput;

describe('planQueueDeferral (queue-defer/v1)', () => {
  it('defers a checked_in entry to a fresh tail', () => {
    expect(planQueueDeferral(base())).toEqual({
      ok: true,
      contractVersion: QUEUE_DEFER_CONTRACT_VERSION,
      fromState: 'checked_in',
      targetState: 'checked_in',
      eligibilityOrder: 5,
      priorityOrder: null,
      clearsPriority: false,
      clearsCalledSlot: false,
      appointmentState: 'checked_in',
      reason: 'patient stepped out',
      requiresEtaSourceEpochBump: true,
    });
  });

  it('returns a called entry to checked_in and clears the called slot', () => {
    const plan = planQueueDeferral(base({ state: 'called' }));
    expect(plan).toMatchObject({
      ok: true,
      fromState: 'called',
      targetState: 'checked_in',
      clearsCalledSlot: true,
      eligibilityOrder: 5,
    });
  });

  it('never preserves a previous priority slot', () => {
    for (const state of ['checked_in', 'called'] as const) {
      const plan = planQueueDeferral(base({ state, priorityOrder: 2 }));
      expect(plan).toMatchObject({
        ok: true,
        priorityOrder: null,
        clearsPriority: true,
      });
    }
  });

  it('trims the recorded reason and accepts the 500 character maximum', () => {
    const plan = planQueueDeferral(base({ reason: '  late  ' }));
    expect(plan).toMatchObject({ ok: true, reason: 'late' });
    const max = 'x'.repeat(QUEUE_DEFER_REASON_MAX_LENGTH);
    expect(planQueueDeferral(base({ reason: max }))).toMatchObject({
      ok: true,
      reason: max,
    });
  });

  it('accepts an empty session tail of 0 as the first eligibility slot', () => {
    expect(planQueueDeferral(base({ eligibilityTail: 0 }))).toMatchObject({
      ok: true,
      eligibilityOrder: 1,
    });
  });

  it('refuses every state other than checked_in and called', () => {
    const refused: QueueEntryState[] = QUEUE_ENTRY_STATES.filter(
      (s) => s !== 'checked_in' && s !== 'called',
    );
    expect(refused).toEqual([
      'waiting',
      'in_consultation',
      'completed',
      'cancelled',
      'no_show',
    ]);
    for (const state of refused)
      expect(planQueueDeferral(base({ state }))).toEqual({
        ok: false,
        refusal: 'state_not_deferrable',
      });
  });

  it('refuses every session status other than open', () => {
    const statuses: SessionStatus[] = [
      'planned',
      'paused',
      'closed',
      'cancelled',
    ];
    for (const sessionStatus of statuses)
      expect(planQueueDeferral(base({ sessionStatus }))).toEqual({
        ok: false,
        refusal: 'session_not_open',
      });
  });

  it('refuses when the clinic policy is disabled', () => {
    expect(planQueueDeferral(base({ policyEnabled: false }))).toEqual({
      ok: false,
      refusal: 'policy_disabled',
    });
  });

  it('refuses an unauthorized actor', () => {
    expect(planQueueDeferral(base({ actorPermitted: false }))).toEqual({
      ok: false,
      refusal: 'actor_not_permitted',
    });
  });

  it('refuses empty, whitespace-only and over-long reasons', () => {
    for (const reason of ['', '   ', '\n\t'])
      expect(planQueueDeferral(base({ reason }))).toEqual({
        ok: false,
        refusal: 'reason_required',
      });
    expect(
      planQueueDeferral(
        base({ reason: 'x'.repeat(QUEUE_DEFER_REASON_MAX_LENGTH + 1) }),
      ),
    ).toEqual({ ok: false, refusal: 'reason_too_long' });
  });

  it('refuses an invalid eligibility tail', () => {
    for (const eligibilityTail of [-1, 1.5, Number.NaN, Infinity])
      expect(planQueueDeferral(base({ eligibilityTail }))).toEqual({
        ok: false,
        refusal: 'invalid_eligibility_tail',
      });
  });

  it('reports the first failing gate in a fixed order', () => {
    const worst = base({
      policyEnabled: false,
      actorPermitted: false,
      reason: '',
      sessionStatus: 'closed',
      state: 'waiting',
      eligibilityTail: -1,
    });
    expect(planQueueDeferral(worst)).toMatchObject({
      refusal: 'policy_disabled',
    });
    expect(planQueueDeferral({ ...worst, policyEnabled: true })).toMatchObject({
      refusal: 'actor_not_permitted',
    });
    expect(
      planQueueDeferral({
        ...worst,
        policyEnabled: true,
        actorPermitted: true,
      }),
    ).toMatchObject({ refusal: 'reason_required' });
    expect(
      planQueueDeferral({
        ...worst,
        policyEnabled: true,
        actorPermitted: true,
        reason: 'r',
      }),
    ).toMatchObject({ refusal: 'session_not_open' });
  });

  it('is deterministic and does not mutate its input', () => {
    const input = base({ state: 'called', priorityOrder: 1 });
    const snapshot = JSON.stringify(input);
    expect(planQueueDeferral(input)).toEqual(planQueueDeferral(input));
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});
