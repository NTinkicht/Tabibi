import { ConsultationTypeService } from '@/modules/scheduling';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  clinicIdSchema,
  consultationTypeActiveSchema,
} from '@/platform/http/scheduling-input';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';

type Context = {
  params: Promise<{ clinicId: string; consultationTypeId: string }>;
};

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
const ACTOR_LIMIT = 60;
const INGRESS_LIMIT = 600;

function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    {
      key: `consultation-type-update:actor:${keyDigest(actorUserId)}`,
      limit: ACTOR_LIMIT,
    },
    { key: 'consultation-type-update:ingress', limit: INGRESS_LIMIT },
  );
}

// Retire or restore a consultation type (#651, #661). A malformed, unknown or
// other-clinic id is the same 404, so the route is not a cross-tenant
// existence oracle; the service denies non-admins before the lookup.
export async function PATCH(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId, consultationTypeId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    const { active } = consultationTypeActiveSchema.parse(await request.json());
    const consultationType = await new ConsultationTypeService(
      getPool(),
    ).setActive(scope, { consultationTypeId, active });
    return { status: 200, body: { consultationType } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
