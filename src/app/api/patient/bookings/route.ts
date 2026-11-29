import { z } from 'zod';
import {
  PatientBookingRejectedError,
  PatientBookingService,
} from '@/modules/patient-booking';
import { PublicAvailabilitySelectionService } from '@/modules/public-availability-selection';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { authenticatedPatient } from '@/platform/http/patient-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import { requireSameOrigin } from '@/platform/http/staff-auth';

// TAB-P1-03 slice: same-origin, budgeted booking by the signed-in patient for
// self or an owned dependent. The owner is always the authenticated account.
const ACCOUNT_LIMIT = 20;
const INGRESS_LIMIT = 300;
const INGRESS_BUCKET = 'patient-booking:ingress';

const bodySchema = z
  .object({
    selectionReference: z.string().min(1).max(4096),
    dependentId: z.string().min(1).max(128).nullable().optional(),
    preferredLocale: z.enum(['ar', 'fr']),
  })
  .strict();

function selectionSecret(): string {
  const secret = process.env.PUBLIC_AVAILABILITY_SELECTION_SECRET;
  if (!secret || Buffer.byteLength(secret, 'utf8') < 32)
    throw new Error(
      'PUBLIC_AVAILABILITY_SELECTION_SECRET must be configured with at least 32 bytes',
    );
  return secret;
}

export async function POST(request: Request): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const patient = await authenticatedPatient(request);
    requireSameOrigin(request);
    const withinBudget = await consumeActorThenIngress(
      {
        key: `patient-booking:account:${keyDigest(patient.userId)}`,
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
      const pool = getPool();
      const booking = await new PatientBookingService(
        pool,
        new PublicAvailabilitySelectionService(pool, selectionSecret()),
      ).book({
        accountUserId: patient.userId,
        accountDisplayName: patient.displayName,
        selectionReference: parsed.data.selectionReference,
        dependentId: parsed.data.dependentId ?? null,
        preferredLocale: parsed.data.preferredLocale,
        idempotencyKey,
        correlationId,
      });
      return { status: 201, body: { booking } };
    } catch (error) {
      if (error instanceof PatientBookingRejectedError)
        return { status: 400, body: { error: 'rejected' } };
      throw error;
    }
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
