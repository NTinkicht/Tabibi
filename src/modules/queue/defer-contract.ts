import type { SessionStatus } from '@/modules/session';
import type { QueueEntryState } from '@/modules/queue/lifecycle-contract';

/**
 * Pure receptionist defer contract (TAB-P1-09, slice 1). Database-free: the
 * transactional service that later consumes it owns the lock, CAS and audit.
 *
 * A defer keeps an eligible `checked_in` entry `checked_in` (or returns a
 * `called` entry to `checked_in`) and gives it a fresh eligibility tail. It is
 * never a no-show, never silently preserves a priority slot or a called slot,
 * and is refused for every other state.
 */
export const QUEUE_DEFER_CONTRACT_VERSION = 'queue-defer/v1' as const;

export const QUEUE_DEFER_REASON_MAX_LENGTH = 500;

export type QueueDeferRefusal =
  | 'policy_disabled'
  | 'actor_not_permitted'
  | 'reason_required'
  | 'reason_too_long'
  | 'session_not_open'
  | 'state_not_deferrable'
  | 'invalid_eligibility_tail';

export interface QueueDeferInput {
  state: QueueEntryState;
  /** Current priority slot of the entry, or null when it holds none. */
  priorityOrder: number | null;
  sessionStatus: SessionStatus;
  /** Clinic policy enables the defer workflow. */
  policyEnabled: boolean;
  /** The server-side authorization check for the actor already passed. */
  actorPermitted: boolean;
  reason: string;
  /** Highest committed eligibility order in the session (0 when none). */
  eligibilityTail: number;
}

export type QueueDeferPlan =
  | {
      ok: true;
      contractVersion: typeof QUEUE_DEFER_CONTRACT_VERSION;
      fromState: 'checked_in' | 'called';
      targetState: 'checked_in';
      eligibilityOrder: number;
      /** A previous priority slot is always cleared, never preserved. */
      priorityOrder: null;
      clearsPriority: boolean;
      clearsCalledSlot: boolean;
      /** The linked appointment stays `checked_in`; never a no-show. */
      appointmentState: 'checked_in';
      reason: string;
      requiresEtaSourceEpochBump: true;
    }
  | { ok: false; refusal: QueueDeferRefusal };

export function planQueueDeferral(input: QueueDeferInput): QueueDeferPlan {
  if (!input.policyEnabled) return { ok: false, refusal: 'policy_disabled' };
  if (!input.actorPermitted)
    return { ok: false, refusal: 'actor_not_permitted' };
  const reason = input.reason.trim();
  if (!reason) return { ok: false, refusal: 'reason_required' };
  if (reason.length > QUEUE_DEFER_REASON_MAX_LENGTH)
    return { ok: false, refusal: 'reason_too_long' };
  if (input.sessionStatus !== 'open')
    return { ok: false, refusal: 'session_not_open' };
  if (input.state !== 'checked_in' && input.state !== 'called')
    return { ok: false, refusal: 'state_not_deferrable' };
  if (!Number.isSafeInteger(input.eligibilityTail) || input.eligibilityTail < 0)
    return { ok: false, refusal: 'invalid_eligibility_tail' };
  return {
    ok: true,
    contractVersion: QUEUE_DEFER_CONTRACT_VERSION,
    fromState: input.state,
    targetState: 'checked_in',
    eligibilityOrder: input.eligibilityTail + 1,
    priorityOrder: null,
    clearsPriority: input.priorityOrder !== null,
    clearsCalledSlot: input.state === 'called',
    appointmentState: 'checked_in',
    reason,
    requiresEtaSourceEpochBump: true,
  };
}
