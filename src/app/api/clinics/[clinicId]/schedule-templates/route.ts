import { z } from 'zod';
import { SchedulingService } from '@/modules/scheduling';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  clinicIdSchema,
  createTemplateSchema,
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

type Context = { params: Promise<{ clinicId: string }> };

// TAB-P1-07 abuse bound: actor budget first, then a shared ingress budget.
const ACTOR_LIMIT = 60;
const INGRESS_LIMIT = 600;

function withinBudget(actorUserId: string): Promise<boolean> {
  return consumeActorThenIngress(
    {
      key: `schedule-template-create:actor:${keyDigest(actorUserId)}`,
      limit: ACTOR_LIMIT,
    },
    { key: 'schedule-template-create:ingress', limit: INGRESS_LIMIT },
  );
}

export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  return operationalJson(request, async () => {
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    const doctorId = z
      .string()
      .uuid()
      .parse(new URL(request.url).searchParams.get('doctorId'));
    const templates = await new SchedulingService(getPool()).listTemplates(
      scope,
      doctorId,
    );
    return { status: 200, body: { templates } };
  });
}

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    if (!(await withinBudget(scope.actorUserId))) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    const input = createTemplateSchema.parse(await request.json());
    const template = await new SchedulingService(getPool()).createTemplate(
      scope,
      input,
    );
    return { status: 201, body: { template } };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
