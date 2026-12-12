import {
  AccountDependentNotFoundError,
  AccountDependentValidationError,
} from '@/modules/account-dependent';
import {
  AppointmentConflictError,
  AppointmentValidationError,
} from '@/modules/appointment';
import {
  ClinicDoctorNotFoundError,
  DoctorMembershipRequiresAssociationError,
  InvalidClinicTimezoneError,
  LastClinicAdminError,
  MembershipNotFoundError,
  MembershipUserNotFoundError,
} from '@/modules/clinic';
import { AuthorizationError } from '@/modules/identity';
import { NotificationDeadLetterNotFoundError } from '@/modules/notification-outbox/observability';
import { PasswordPolicyError } from '@/modules/identity/staff-credentials';
import {
  InviteConflictError,
  InviteInputError,
  InviteLimitError,
  InviteNotFoundError,
  InviteRejectedError,
} from '@/modules/identity/staff-invites';
import { StatisticsWindowError } from '@/modules/clinic-statistics';
import { QueueConflictError, QueueValidationError } from '@/modules/queue';
import {
  QueueJoinWithdrawalConflictError,
  QueueJoinWithdrawalNotFoundError,
} from '@/modules/queue/join-withdrawal';
import {
  PatientVisitCancellationConflictError,
  PatientVisitHistoryValidationError,
  PatientVisitNotFoundError,
} from '@/modules/patient-visit-history';
import {
  PatientVisitRescheduleConflictError,
  PatientVisitRescheduleTargetError,
} from '@/modules/patient-visit-history/reschedule';
import {
  SavedDoctorLimitError,
  SavedDoctorNotFoundError,
  SavedDoctorValidationError,
} from '@/modules/saved-doctor';
import { ReceptionistDashboardNotFoundError } from '@/modules/receptionist-dashboard';
import {
  ClinicClosureConflictError,
  ConsultationTypeConflictError,
  ConsultationTypeNotFoundError,
  DoctorAbsenceConflictError,
  ScheduleCollisionError,
  ScheduleTemplateNotFoundError,
  ScheduleTemplateOccurrenceConflictError,
} from '@/modules/scheduling';
import {
  SessionConflictError,
  SessionValidationError,
} from '@/modules/session';
import { getLogger } from '@/platform/observability/logger';
import { ZodError } from 'zod';
import { correlationId } from './request-context';
import { StaffAuthenticationError, StaffCsrfError } from './staff-auth';

function isPostgresCheckConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '23514'
  );
}

export async function operationalJson(
  request: Request,
  handler: (requestId: string) => Promise<{ status: number; body: unknown }>,
): Promise<Response> {
  const requestId = correlationId(request);
  try {
    const result = await handler(requestId);
    return Response.json(result.body, {
      status: result.status,
      headers: { 'x-request-id': requestId, 'cache-control': 'no-store' },
    });
  } catch (error) {
    let status = 500;
    let code = 'internal_error';
    if (error instanceof StaffAuthenticationError) {
      status = 401;
      code = 'authentication_required';
    } else if (error instanceof AuthorizationError) {
      status = 403;
      code = 'forbidden';
    } else if (error instanceof StaffCsrfError) {
      status = 403;
      code = 'csrf_rejected';
    } else if (
      error instanceof ReceptionistDashboardNotFoundError ||
      error instanceof ScheduleTemplateNotFoundError ||
      error instanceof ConsultationTypeNotFoundError ||
      error instanceof MembershipNotFoundError ||
      error instanceof MembershipUserNotFoundError ||
      error instanceof ClinicDoctorNotFoundError ||
      error instanceof InviteNotFoundError ||
      error instanceof NotificationDeadLetterNotFoundError ||
      error instanceof AccountDependentNotFoundError ||
      error instanceof SavedDoctorNotFoundError ||
      error instanceof PatientVisitNotFoundError ||
      error instanceof QueueJoinWithdrawalNotFoundError
    ) {
      status = 404;
      code = 'not_found';
    } else if (
      error instanceof AppointmentValidationError ||
      error instanceof SessionValidationError ||
      error instanceof QueueValidationError ||
      error instanceof StatisticsWindowError ||
      error instanceof InvalidClinicTimezoneError ||
      // G-18: one generic answer for every unusable invite token.
      error instanceof InviteRejectedError ||
      error instanceof InviteInputError ||
      error instanceof PasswordPolicyError ||
      error instanceof AccountDependentValidationError ||
      error instanceof SavedDoctorValidationError ||
      error instanceof PatientVisitHistoryValidationError ||
      error instanceof ZodError ||
      error instanceof SyntaxError
    ) {
      status = 400;
      code = 'invalid_request';
    } else if (
      error instanceof AppointmentConflictError ||
      error instanceof SessionConflictError ||
      error instanceof QueueConflictError ||
      error instanceof QueueJoinWithdrawalConflictError ||
      error instanceof ScheduleCollisionError ||
      error instanceof ScheduleTemplateOccurrenceConflictError ||
      error instanceof ClinicClosureConflictError ||
      error instanceof DoctorAbsenceConflictError ||
      error instanceof ConsultationTypeConflictError ||
      error instanceof LastClinicAdminError ||
      error instanceof DoctorMembershipRequiresAssociationError ||
      error instanceof InviteConflictError ||
      error instanceof InviteLimitError ||
      error instanceof SavedDoctorLimitError ||
      error instanceof PatientVisitCancellationConflictError ||
      error instanceof PatientVisitRescheduleConflictError ||
      error instanceof PatientVisitRescheduleTargetError ||
      isPostgresCheckConflict(error)
    ) {
      status = 409;
      code = 'conflict';
    }
    if (status === 500)
      getLogger().error(
        { err: error, requestId },
        'operational request failed',
      );
    return Response.json(
      {
        error: code,
        message:
          status === 500 ? 'Unexpected server error' : (error as Error).message,
        requestId,
      },
      {
        status,
        headers: { 'x-request-id': requestId, 'cache-control': 'no-store' },
      },
    );
  }
}
