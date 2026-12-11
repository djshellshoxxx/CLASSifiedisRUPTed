// Error registry for F16.S01.M01 (PS-126) authorization and audit log.
import { defineErrors } from '@classrup/kernel';

export const securityAuthorizationErrors = defineErrors({
  SECURITY_APPROVAL_REQUIRED: { status: 422, retryable: false },
  SECURITY_LAST_ADMIN: { status: 409, retryable: false },
  SECURITY_LAST_OPERATOR: { status: 409, retryable: false },
  SECURITY_BOOTSTRAP_REFUSED: { status: 409, retryable: false },
});

export type SecurityAuthorizationErrorCode = keyof typeof securityAuthorizationErrors.codes;
