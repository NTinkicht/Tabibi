import { ClinicService } from '@/modules/clinic';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  clinicIdSchema,
  doctorSpecialtiesSchema,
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

type Context = { params: Promise<{ clinicId: string; doctorId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
const ACTOR_LIMIT = 60;
const INGRESS_LIMIT = 600;

function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    {
      key: `doctor-specialties-update:actor:${keyDigest(actorUserId)}`,
      limit: ACTOR_LIMIT,
    },
    { key: 'doctor-specialties-update:ingress', limit: INGRESS_LIMIT },
  );
}

// TAB-P0-03 (#687, #669 Q2 = A): this clinic's specialty codes for one of its
// doctors. Authorization stays in ClinicService (clinic_admin only); a doctor
// not associated with this clinic is a 404, whatever clinic it works in.
export async function PATCH(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId, doctorId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    const { specialtyCodes } = doctorSpecialtiesSchema.parse(
      await request.json(),
    );
    const { doctor } = await new ClinicService(getPool()).setDoctorSpecialties(
      scope,
      doctorId,
      specialtyCodes,
    );
    return { status: 200, body: { doctor } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
