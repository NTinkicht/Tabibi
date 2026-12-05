import { z } from 'zod';
import { ReceptionistDashboardService } from '@/modules/receptionist-dashboard';
import { getPool } from '@/platform/database/pool';
import { authenticatedClinicScope } from '@/platform/http/staff-auth';
import { operationalJson } from '@/platform/http/operational-response';
import { consumeSessionReadBudget } from '@/platform/http/session-read-budget';
import {
  rateLimitedResponse,
  withRetryAfter,
} from '@/platform/http/queue-entry-budget';

const paramsSchema = z.object({
  clinicId: z.string().uuid(),
  sessionId: z.string().uuid(),
});
type Context = { params: Promise<{ clinicId: string; sessionId: string }> };

export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  let rateLimited = false;
  const response = await operationalJson(request, async (correlationId) => {
    const { clinicId, sessionId } = paramsSchema.parse(await context.params);
    const scope = await authenticatedClinicScope(request, clinicId);
    if (
      !(await consumeSessionReadBudget(
        'session-dashboard-read',
        scope.actorUserId,
      ))
    ) {
      rateLimited = true;
      return rateLimitedResponse(correlationId);
    }
    const dashboard = await new ReceptionistDashboardService(
      getPool(),
    ).getSnapshot(scope, sessionId);
    const clinic = await getPool().query<{
      timezone: string;
      queue_defer_enabled: boolean;
    }>('SELECT timezone, queue_defer_enabled FROM clinics WHERE id = $1', [
      scope.clinicId,
    ]);
    return {
      status: 200,
      body: {
        ...dashboard,
        timezone: clinic.rows[0]?.timezone ?? 'UTC',
        deferEnabled: clinic.rows[0]?.queue_defer_enabled === true,
      },
    };
  });
  return rateLimited ? withRetryAfter(response) : response;
}
