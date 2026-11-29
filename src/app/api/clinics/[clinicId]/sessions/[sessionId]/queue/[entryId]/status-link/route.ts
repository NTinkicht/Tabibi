import { z } from 'zod';
import {
  GuestAccessRejectedError,
  GuestAccessService,
} from '@/modules/guest-access';
import { getPool } from '@/platform/database/pool';
import { operationalJson } from '@/platform/http/operational-response';
import {
  SIGN_IN_RATE_WINDOW_SECONDS,
  consumeSignInBudget,
  keyDigest,
} from '@/platform/http/sign-in-rate-limit';
import {
  authenticatedClinicScope,
  requireSameOrigin,
} from '@/platform/http/staff-auth';

// TAB-P0-08 (#734): staff-assisted delivery of the single-use guest status
// link (#730 option A). Only an authenticated receptionist or clinic_admin of
// the same clinic can mint one (role and tenant checks live in
// GuestAccessService.issue). The link is returned once in the response body,
// never logged, and the response is no-store.
const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
  entryId: z.string().uuid(),
});

// TAB-P1-07 abuse bound: each call mints a fresh credential, so a staff
// session gets a per-actor budget plus a shared ingress budget.
const ACTOR_LIMIT = 30;
const INGRESS_LIMIT = 300;
const INGRESS_BUCKET = 'staff-status-link:ingress';

type Context = {
  params: Promise<{ clinicId: string; sessionId: string; entryId: string }>;
};

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    requireSameOrigin(request);
    const { clinicId, sessionId, entryId } = paramsSchema.parse(
      await context.params,
    );
    const scope = await authenticatedClinicScope(request, clinicId);
    // Actor budget first: a throttled account must be refused before it can
    // consume any of the deployment-wide ingress budget shared by all clinics.
    const withinActor = await consumeSignInBudget(
      `staff-status-link:actor:${keyDigest(scope.actorUserId)}`,
      ACTOR_LIMIT,
    );
    const withinSource =
      withinActor && (await consumeSignInBudget(INGRESS_BUCKET, INGRESS_LIMIT));
    if (!withinActor || !withinSource) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    // requireSameOrigin guarantees the Origin header matches this request's
    // own host, so the link can only point back at the serving deployment.
    const origin = new URL(request.headers.get('origin') ?? '');
    if (origin.protocol !== 'https:' && origin.hostname !== 'localhost')
      return {
        status: 409,
        body: {
          error: 'conflict',
          message: 'Status links require an HTTPS deployment',
          requestId,
        },
      };
    try {
      const issued = await new GuestAccessService(getPool()).issue(
        { clinicId, sessionId, queueEntryId: entryId },
        scope.actorUserId,
      );
      return {
        status: 201,
        body: {
          statusLink: {
            url: `${origin.origin}/api/guest/exchange/${issued.exchangeId}`,
            expiresAt: issued.expiresAt.toISOString(),
            singleUse: true,
          },
        },
      };
    } catch (error) {
      // Unknown entry, other clinic's entry, inactive entry/session and a
      // missing guest contact all return one indistinguishable response.
      if (error instanceof GuestAccessRejectedError)
        return {
          status: 409,
          body: {
            error: 'conflict',
            message: 'Guest status link unavailable',
            requestId,
          },
        };
      throw error;
    }
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
