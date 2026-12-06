import type { SessionStatus } from '@/modules/session';
import type { QueueEntryState } from '@/modules/queue/lifecycle-contract';

/**
 * Pure patient-initiated virtual queue join contract (TAB-P1-02, slice 1).
 * Database-free: the transactional service that later consumes it owns the
 * session lock, the duplicate/capacity reads and the audit.
 *
 * A join creates a `waiting` entry. It is never a check-in (no eligibility
 * order, no priority slot) and never creates or changes an appointment.
 */
export const QUEUE_JOIN_CONTRACT_VERSION = 'queue-join/v1' as const;

export const QUEUE_JOIN_CAPACITY_MAX = 1000;

export type QueueJoinRefusal =
  | 'policy_disabled'
  | 'session_not_joinable'
  | 'duplicate_entry'
  | 'capacity_reached'
  | 'invalid_capacity'
  | 'invalid_active_entry_count';

/** Session states that still accept a join (`open` and not-yet-open ones). */
export const QUEUE_JOIN_SESSION_STATUSES: readonly SessionStatus[] = [
  'planned',
  'open',
  'paused',
];

/** Entry states that count toward the per-session capacity. */
export const QUEUE_JOIN_ACTIVE_STATES: readonly QueueEntryState[] = [
  'waiting',
  'checked_in',
  'called',
  'in_consultation',
];

export interface QueueJoinInput {
  /** Clinic policy enables virtual joining. */
  policyEnabled: boolean;
  /** Per-session limit on active entries, or null for none. */
  capacity: number | null;
  sessionStatus: SessionStatus;
  /** States of this patient's/dependent's existing entries in this session. */
  existingEntryStates: readonly QueueEntryState[];
  /** Entries in this session currently in QUEUE_JOIN_ACTIVE_STATES. */
  activeEntryCount: number;
}

export type QueueJoinPlan =
  | {
      ok: true;
      contractVersion: typeof QUEUE_JOIN_CONTRACT_VERSION;
      targetState: 'waiting';
      source: 'virtual';
      /** A join is never a check-in: no eligibility or priority slot. */
      eligibilityOrder: null;
      priorityOrder: null;
      /** Never creates, changes or checks in an appointment. */
      createsAppointment: false;
      checksIn: false;
    }
  | { ok: false; refusal: QueueJoinRefusal };

export function planQueueJoin(input: QueueJoinInput): QueueJoinPlan {
  if (!input.policyEnabled) return { ok: false, refusal: 'policy_disabled' };
  if (
    input.capacity !== null &&
    (!Number.isSafeInteger(input.capacity) ||
      input.capacity < 1 ||
      input.capacity > QUEUE_JOIN_CAPACITY_MAX)
  )
    return { ok: false, refusal: 'invalid_capacity' };
  if (
    !Number.isSafeInteger(input.activeEntryCount) ||
    input.activeEntryCount < 0
  )
    return { ok: false, refusal: 'invalid_active_entry_count' };
  if (!QUEUE_JOIN_SESSION_STATUSES.includes(input.sessionStatus))
    return { ok: false, refusal: 'session_not_joinable' };
  // Only the patient's own withdrawal frees the slot to join again; a
  // completed, no-show or still-active entry is a duplicate.
  if (input.existingEntryStates.some((state) => state !== 'cancelled'))
    return { ok: false, refusal: 'duplicate_entry' };
  if (input.capacity !== null && input.activeEntryCount >= input.capacity)
    return { ok: false, refusal: 'capacity_reached' };
  return {
    ok: true,
    contractVersion: QUEUE_JOIN_CONTRACT_VERSION,
    targetState: 'waiting',
    source: 'virtual',
    eligibilityOrder: null,
    priorityOrder: null,
    createsAppointment: false,
    checksIn: false,
  };
}
