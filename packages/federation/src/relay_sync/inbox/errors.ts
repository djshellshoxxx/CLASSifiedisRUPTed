import { defineErrors } from '@classrup/kernel';

export const FEDERATION_INBOX_ERRORS = defineErrors({
  /** Generic refusal: never says which block rule or policy matched. */
  FEDERATION_NOT_ACCEPTED: { status: 403, retryable: false },
  FEDERATION_BATCH_TOO_LARGE: { status: 413, retryable: false },
  /** A batch id or request nonce was reused for something other than a retry of the same batch. */
  FEDERATION_BATCH_REPLAYED: { status: 409, retryable: false },
  FEDERATION_RECORD_TIME_INVALID: { status: 422, retryable: false },
  FEDERATION_TOMBSTONED: { status: 410, retryable: false },
  FEDERATION_TOMBSTONE_UNAUTHORIZED: { status: 403, retryable: false },
  FEDERATION_CHAIN_FORK: { status: 409, retryable: false },
} as const);

export type FederationInboxErrorCode = keyof typeof FEDERATION_INBOX_ERRORS.codes;
