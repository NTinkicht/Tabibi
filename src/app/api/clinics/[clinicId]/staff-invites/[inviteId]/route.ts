import { StaffInviteService } from '@/modules/identity/staff-invites';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import { clinicIdSchema } from '@/platform/http/scheduling-input';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeActorThenIngress,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';

type Context = { params: Promise<{ clinicId: string; inviteId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
const ACTOR_LIMIT = 60;
const INGRESS_LIMIT = 600;
const INGRESS_BUCKET = 'staff-invite-revoke:ingress';

// G-18 (#824): revoke an open invite (clinic admins only). Unknown, malformed,
// another clinic's, already revoked and accepted invites are the same 404,
// answered only after non-admins were denied.
export async function DELETE(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId, inviteId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    const withinBudget = await consumeActorThenIngress(
      {
        key: `staff-invite-revoke:actor:${keyDigest(scope.actorUserId)}`,
        limit: ACTOR_LIMIT,
      },
      { key: INGRESS_BUCKET, limit: INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    await new StaffInviteService(getPool()).revoke(scope, inviteId);
    return { status: 200, body: { revoked: { inviteId } } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
