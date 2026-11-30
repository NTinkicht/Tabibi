import { ClinicService } from '@/modules/clinic';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  clinicIdSchema,
  membershipRoleSchema,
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

type Context = { params: Promise<{ clinicId: string; userId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
const ACTOR_LIMIT = 60;
const INGRESS_LIMIT = 600;

function withinBudget(
  bucket: 'membership-role' | 'membership-remove',
  actorUserId: string,
): Promise<boolean> {
  return consumeActorThenIngress(
    { key: `${bucket}:actor:${keyDigest(actorUserId)}`, limit: ACTOR_LIMIT },
    { key: `${bucket}:ingress`, limit: INGRESS_LIMIT },
  );
}

// Change an existing member's role (#653 integrity rules, #663). Never adds a
// member: an unknown, malformed or other-clinic user is the same 404, checked
// by the service under the clinic lock after it has denied non-admins.
export async function PATCH(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId, userId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    if (!(await withinBudget('membership-role', scope.actorUserId))) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    const { role } = membershipRoleSchema.parse(await request.json());
    await new ClinicService(getPool()).setMembership(scope, userId, role, {
      existingMemberOnly: true,
    });
    return { status: 200, body: { membership: { userId, role } } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}

// Remove a member's access to this clinic (gap register G-19, TAB-P1-07).
// clinic_admin only; unknown, malformed or other-clinic users are the same
// 404; the last clinic_admin is a 409.
export async function DELETE(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId, userId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    if (!(await withinBudget('membership-remove', scope.actorUserId))) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    await new ClinicService(getPool()).removeMembership(scope, userId);
    return { status: 200, body: { removed: { userId } } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
