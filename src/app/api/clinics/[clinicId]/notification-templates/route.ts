import { requireClinicRole } from '@/modules/identity';
import { notificationTemplateCatalogue } from '@/modules/notification-templates/catalogue';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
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
    {
      key: `notification-templates:actor:${keyDigest(actorUserId)}`,
      limit: 60,
    },
    { key: 'notification-templates:ingress', limit: 600 },
  );
}

// TAB-P1-06 slice 1: read-only. The wording is global, versioned code, so the
// clinic path only scopes who may read it; nothing here is clinic or patient data.
export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    await requireClinicRole(getPool(), scope, ['clinic_admin', 'receptionist']);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return {
        status: 429,
        body: { error: 'rate_limited', requestId: correlationId },
      };
    }
    return {
      status: 200,
      body: { templates: notificationTemplateCatalogue() },
    };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
