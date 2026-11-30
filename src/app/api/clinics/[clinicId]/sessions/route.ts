import { z } from 'zod';
import { SessionService } from '@/modules/session';
import { getPool } from '@/platform/database/pool';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import { absoluteInstantSchema } from '@/platform/http/absolute-instant';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

const createSchema = z.object({
  doctorId: z.string().uuid(),
  serviceDate: z.string(),
  startsAt: absoluteInstantSchema,
  endsAt: absoluteInstantSchema,
});
type Context = { params: Promise<{ clinicId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
const ACTOR_LIMIT = 60;
const INGRESS_LIMIT = 600;

function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    {
      key: `session-create:actor:${keyDigest(actorUserId)}`,
      limit: ACTOR_LIMIT,
    },
    { key: 'session-create:ingress', limit: INGRESS_LIMIT },
  );
}
export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  return operationalJson(request, async () => {
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    const date = new URL(request.url).searchParams.get('date') ?? '';
    const sessions = await new SessionService(
      getPool(),
    ).listSessionsWithQueueCounts(scope, date);
    const clinic = await getPool().query<{ timezone: string }>(
      'SELECT timezone FROM clinics WHERE id = $1',
      [scope.clinicId],
    );
    return {
      status: 200,
      body: { sessions, timezone: clinic.rows[0]?.timezone ?? 'UTC' },
    };
  });
}
export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    requireSameOrigin(request);
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return {
        status: 429,
        body: { error: 'rate_limited', requestId: correlationId },
      };
    }
    const input = createSchema.parse(await request.json());
    const session = await new SessionService(getPool()).createManual(scope, {
      ...input,
      idempotencyKey: request.headers.get('idempotency-key') ?? '',
      correlationId,
    });
    return { status: 201, body: { session } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
