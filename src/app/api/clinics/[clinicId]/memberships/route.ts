import { ClinicService } from '@/modules/clinic';
import { requireClinicRole } from '@/modules/identity';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { clinicIdSchema } from '@/platform/http/scheduling-input';
import { authenticatedClinicScope } from '@/platform/http/staff-auth';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';

type Context = { params: Promise<{ clinicId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    { key: `clinic-memberships:actor:${keyDigest(actorUserId)}`, limit: 60 },
    { key: 'clinic-memberships:ingress', limit: 600 },
  );
}

// TAB-P0-02 (#663): staff assignments of the clinic (clinic admins only; the
// route checks the role before spending budget and ClinicService re-checks).
export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    await requireClinicRole(getPool(), scope, ['clinic_admin']);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return {
        status: 429,
        body: { error: 'rate_limited', requestId: correlationId },
      };
    }
    const memberships = await new ClinicService(getPool()).listMemberships(
      scope,
    );
    return { status: 200, body: { memberships } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
