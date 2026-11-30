import { z } from 'zod';
import {
  ClinicStatisticsRepository,
  ownDoctorId,
} from '@/modules/clinic-statistics';
import { requireClinicRole } from '@/modules/identity';
import { getPool } from '@/platform/database/pool';
import { authenticatedClinicScope } from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

const querySchema = z.object({ from: z.string(), to: z.string() });

type Context = { params: Promise<{ clinicId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    { key: `clinic-statistics:actor:${keyDigest(actorUserId)}`, limit: 60 },
    { key: 'clinic-statistics:ingress', limit: 600 },
  );
}

export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    const pool = getPool();

    const role = await requireClinicRole(pool, scope, [
      'clinic_admin',
      'doctor',
    ]);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return {
        status: 429,
        body: { error: 'rate_limited', requestId: correlationId },
      };
    }
    // A doctor sees only their own figures; the id never comes from the request.
    const doctorId =
      role === 'doctor' ? await ownDoctorId(pool, scope) : undefined;

    const params = new URL(request.url).searchParams;
    const { from, to } = querySchema.parse({
      from: params.get('from') ?? undefined,
      to: params.get('to') ?? undefined,
    });
    const statistics = await new ClinicStatisticsRepository(pool).forWindow({
      clinicId: scope.clinicId,
      from,
      to,
      doctorId,
    });
    return { status: 200, body: statistics };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
