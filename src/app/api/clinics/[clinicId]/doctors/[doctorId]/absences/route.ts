import { SchedulingService } from '@/modules/scheduling';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  absenceSchema,
  clinicIdSchema,
  doctorIdSchema,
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
      key: `doctor-absence-add:actor:${keyDigest(actorUserId)}`,
      limit: ACTOR_LIMIT,
    },
    { key: 'doctor-absence-add:ingress', limit: INGRESS_LIMIT },
  );
}

// TAB-P0-02 (#659): per-doctor absence days over the staff boundary.
// Authorization stays in SchedulingService (#655).
export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  return operationalJson(request, async () => {
    const { clinicId, doctorId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    const doctor = doctorIdSchema.parse(doctorId);
    const absences = await new SchedulingService(getPool()).listDoctorAbsences(
      scope,
      doctor,
    );
    return { status: 200, body: { absences } };
  });
}

export async function POST(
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
    const doctor = doctorIdSchema.parse(doctorId);
    const { absenceDate } = absenceSchema.parse(await request.json());
    const result = await new SchedulingService(getPool()).addDoctorAbsence(
      scope,
      { doctorId: doctor, absenceDate },
    );
    return { status: result.created ? 201 : 200, body: result };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
