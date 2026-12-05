import type { Pool } from 'pg';
import { purgeExpiredGuestExchangeArtifacts } from '@/modules/guest-access/retention';
import { purgeExpiredVisitInboxItems } from '@/modules/notification-inbox/retention';
import { purgeExpiredPatientAuthArtifacts } from '@/modules/identity/patient-auth-retention';
import { scrubExpiredBookingReceipts } from '@/modules/public-guest-booking';
import { purgeStaleGuestRateLimitBuckets } from '@/modules/guest-access/rate-limit-retention';
import { purgeStaleSignInRateLimitBuckets } from '@/modules/identity/rate-limit-retention';
import { purgeRevokedPushBindings } from '@/modules/guest-push/retention';
import { purgeExpiredGuestCheckInOperations } from '@/modules/public-guest-booking-check-in/retention';
import {
  purgeExpiredQueueCommandReceipts,
  purgeExpiredQueueReorderReceipts,
} from '@/modules/queue/receipt-retention';
import { purgeExpiredStaffAuthArtifacts } from '@/modules/identity/staff-auth-retention';

// TAB-P0-15 retention runner. Each purge function deletes at most one bounded
// batch per call, only verifier-class or throttling rows past their grace; this
// runner calls them all with one shared clock. A failing task never stops the
// others and is reported by task name only (no error text, rows or identifiers).
export type RetentionTaskName =
  | 'patient_auth'
  | 'staff_auth'
  | 'sign_in_rate_limit'
  | 'guest_rate_limit'
  | 'guest_exchange'
  | 'booking_receipt_scrub'
  | 'visit_inbox'
  | 'push_binding'
  | 'guest_check_in_operation'
  | 'queue_command_receipt'
  | 'queue_reorder_receipt';

export interface RetentionSweepResult {
  /** Rows deleted per task that completed. */
  deleted: Partial<Record<RetentionTaskName, number>>;
  failed: RetentionTaskName[];
}

const sum = (counts: Record<string, number>): number =>
  Object.values(counts).reduce((total, value) => total + value, 0);

export async function runRetentionSweep(
  pool: Pool,
  now: Date = new Date(),
): Promise<RetentionSweepResult> {
  const tasks: Array<[RetentionTaskName, () => Promise<number>]> = [
    [
      'patient_auth',
      async () =>
        sum({ ...(await purgeExpiredPatientAuthArtifacts(pool, now)) }),
    ],
    [
      'staff_auth',
      async () => sum({ ...(await purgeExpiredStaffAuthArtifacts(pool, now)) }),
    ],
    ['sign_in_rate_limit', () => purgeStaleSignInRateLimitBuckets(pool, now)],
    ['guest_rate_limit', () => purgeStaleGuestRateLimitBuckets(pool, now)],
    [
      'guest_exchange',
      async () =>
        sum({ ...(await purgeExpiredGuestExchangeArtifacts(pool, now)) }),
    ],
    ['booking_receipt_scrub', () => scrubExpiredBookingReceipts(pool, now)],
    ['visit_inbox', () => purgeExpiredVisitInboxItems(pool, now)],
    ['push_binding', () => purgeRevokedPushBindings(pool, now)],
    [
      'guest_check_in_operation',
      () => purgeExpiredGuestCheckInOperations(pool, now),
    ],
    [
      'queue_command_receipt',
      () => purgeExpiredQueueCommandReceipts(pool, now),
    ],
    [
      'queue_reorder_receipt',
      () => purgeExpiredQueueReorderReceipts(pool, now),
    ],
  ];
  const result: RetentionSweepResult = { deleted: {}, failed: [] };
  for (const [name, run] of tasks) {
    try {
      result.deleted[name] = await run();
    } catch {
      result.failed.push(name);
    }
  }
  return result;
}
