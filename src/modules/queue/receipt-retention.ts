import type { Pool } from 'pg';

// TAB-P0-15 data retention: queue_command_receipts is the idempotency ledger of the
// staff queue commands (command, restore, transfer, defer). Its `response` column
// keeps the full staff entry snapshot, including the patient's private display name,
// only so an exact retry can be answered without re-running the command. A retry
// arrives within seconds to minutes, so an old receipt is retained personal data
// and nothing else ever deleted these rows. Nothing references a receipt.
export const QUEUE_COMMAND_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const PURGE_BATCH = 500;

/**
 * Deletes at most one bounded batch of receipts created at least the retention
 * period ago; rows locked by a concurrent retry are skipped for the next run.
 * Returns the number of rows deleted.
 */
export async function purgeExpiredQueueCommandReceipts(
  pool: Pool,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - QUEUE_COMMAND_RECEIPT_RETENTION_MS);
  const result = await pool.query(
    `DELETE FROM queue_command_receipts receipt
      WHERE (receipt.clinic_id, receipt.actor_user_id, receipt.idempotency_key) IN (
        SELECT r.clinic_id, r.actor_user_id, r.idempotency_key
          FROM queue_command_receipts r
         WHERE r.created_at <= $1
         ORDER BY r.created_at, r.clinic_id, r.actor_user_id, r.idempotency_key
         LIMIT $2
           FOR UPDATE OF r SKIP LOCKED)`,
    [cutoff, PURGE_BATCH],
  );
  return result.rowCount ?? 0;
}

// queue_reorder_receipts (priority insert/move) has the same retention problem: its
// `response` embeds the moved entry snapshot including the private display name,
// kept only so an exact retry can be answered. Nothing references a receipt.
export async function purgeExpiredQueueReorderReceipts(
  pool: Pool,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - QUEUE_COMMAND_RECEIPT_RETENTION_MS);
  const result = await pool.query(
    `DELETE FROM queue_reorder_receipts receipt
      WHERE (receipt.clinic_id, receipt.actor_user_id, receipt.idempotency_key) IN (
        SELECT r.clinic_id, r.actor_user_id, r.idempotency_key
          FROM queue_reorder_receipts r
         WHERE r.created_at <= $1
         ORDER BY r.created_at, r.clinic_id, r.actor_user_id, r.idempotency_key
         LIMIT $2
           FOR UPDATE OF r SKIP LOCKED)`,
    [cutoff, PURGE_BATCH],
  );
  return result.rowCount ?? 0;
}
