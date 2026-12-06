import { z } from 'zod';
import {
  INVITABLE_ROLES,
  INVITE_MAX_TTL_SECONDS,
  StaffInviteService,
} from '@/modules/identity/staff-invites';
import { requireClinicRole } from '@/modules/identity';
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

type Context = { params: Promise<{ clinicId: string }> };

const createInviteSchema = z
  .object({
    email: z.string().min(3).max(320),
    role: z.enum(INVITABLE_ROLES),
    ttlSeconds: z.number().int().min(60).max(INVITE_MAX_TTL_SECONDS).optional(),
  })
  .strict();

// TAB-P1-07 abuse bound: each call mints a credential and a row, so a staff
// session gets a per-actor budget plus a shared ingress budget.
const ACTOR_LIMIT = 20;
const INGRESS_LIMIT = 200;
const INGRESS_BUCKET = 'staff-invite-create:ingress';
const LIST_ACTOR_LIMIT = 60;
const LIST_INGRESS_LIMIT = 600;

// G-18 (#824): a clinic_admin invites a doctor or receptionist. The token is
// in this one response only and never logged. `cache-control: no-store` is
// set by operationalJson on every response, success and error alike (asserted
// in staff-invite-http-api.test.ts); the
// admin's UI turns it into the one-time link /staff/invite#<token>, whose
// fragment never reaches the server.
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
    // Actor first: a throttled account must not drain the shared ingress budget.
    const withinBudget = await consumeActorThenIngress(
      {
        key: `staff-invite-create:actor:${keyDigest(scope.actorUserId)}`,
        limit: ACTOR_LIMIT,
      },
      { key: INGRESS_BUCKET, limit: INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    const input = createInviteSchema.parse(await request.json());
    const invite = await new StaffInviteService(getPool()).create(scope, input);
    return {
      status: 201,
      body: {
        invite: {
          inviteId: invite.inviteId,
          token: invite.token,
          expiresAt: invite.expiresAt.toISOString(),
        },
      },
    };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}

// G-18 (#824): the clinic's open invites (clinic admins only). Expired ones
// are listed too: they block a new invite for that email until revoked.
export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (requestId) => {
    const { clinicId } = await context.params;
    const scope = await authenticatedClinicScope(request, clinicId);
    clinicIdSchema.parse(scope.clinicId);
    // Role first so non-admins spend no budget, then actor before ingress.
    await requireClinicRole(getPool(), scope, ['clinic_admin']);
    const withinBudget = await consumeActorThenIngress(
      {
        key: `staff-invite-list:actor:${keyDigest(scope.actorUserId)}`,
        limit: LIST_ACTOR_LIMIT,
      },
      { key: 'staff-invite-list:ingress', limit: LIST_INGRESS_LIMIT },
    );
    if (!withinBudget) {
      rateLimited = true;
      return { status: 429, body: { error: 'rate_limited', requestId } };
    }
    const invites = await new StaffInviteService(getPool()).listOpen(scope);
    return {
      status: 200,
      body: {
        invites: invites.map((invite) => ({
          inviteId: invite.inviteId,
          email: invite.email,
          role: invite.role,
          status: invite.status,
          createdAt: invite.createdAt.toISOString(),
          expiresAt: invite.expiresAt.toISOString(),
        })),
      },
    };
  });
  if (rateLimited)
    response.headers.set('retry-after', String(SIGN_IN_RATE_WINDOW_SECONDS));
  return response;
}
