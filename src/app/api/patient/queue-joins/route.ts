import { z } from 'zod';
import {
  QueueJoinRefusedError,
  QueueJoinRejectedError,
  QueueJoinService,
} from '@/modules/queue/join';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { authenticatedPatient } from '@/platform/http/patient-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import { requireSameOrigin } from '@/platform/http/staff-auth';

// TAB-P1-02 slice 2: same-origin, budgeted virtual queue join by the signed-in
// patient for self or an owned dependent. Never a check-in or an appointment.
const ACCOUNT_LIMIT = 20;
const INGRESS_LIMIT = 300;
const INGRESS_BUCKET = 'patient-queue-join:ingress';

const bodySchema = z
  .object({
    sessionId: z.string().min(1).max(64),
    dependentId: z.string().min(1).max(128).nullable().optional(),
    preferredLocale: z.enum(['ar', 'fr']),
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const patient = await authenticatedPatient(request);
    requireSameOrigin(request);
    const withinBudget = await consumeActorThenIngress(
      {
        key: `patient-queue-join:account:${keyDigest(patient.userId)}`,
        limit: ACCOUNT_LIMIT,
      },
      { key: INGRESS_BUCKET, limit: INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited' } };
    }
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    const idempotencyKey = request.headers.get('idempotency-key') ?? '';
    if (!parsed.success || !idempotencyKey)
      return { status: 400, body: { error: 'invalid_request' } };
    try {
      const result = await new QueueJoinService(getPool()).join({
        accountUserId: patient.userId,
        accountDisplayName: patient.displayName,
        sessionId: parsed.data.sessionId,
        dependentId: parsed.data.dependentId ?? null,
        preferredLocale: parsed.data.preferredLocale,
        idempotencyKey,
        correlationId,
      });
      return { status: 201, body: { queueEntry: result.entry } };
    } catch (error) {
      if (error instanceof QueueJoinRejectedError)
        return { status: 400, body: { error: 'rejected' } };
      if (error instanceof QueueJoinRefusedError)
        return {
          status: 409,
          body: { error: 'join_refused', reason: error.refusal },
        };
      throw error;
    }
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
