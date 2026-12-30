// Error definitions for F16.S03.M02 (PS-131) Incident Records.
import { defineErrors } from '@classrup/kernel';

export const securityIncidentErrors = defineErrors({
  SECURITY_INCIDENT_SECRET_IN_TEXT: { status: 422, retryable: false },
  SECURITY_INCIDENT_CLOSE_BLOCKED: { status: 409, retryable: false },
});

export type SecurityIncidentErrorCode = keyof typeof securityIncidentErrors.codes;
