// CTR-UX-001 UX-2 / CTR-ERR-001 ERR-2: errors reach the screen only through a messageKey in the user's locale.
import type { AppError } from '../../../packages/kernel/src/index.ts';
import type { Params } from '../../../packages/i18n/src/index.ts';
import { englishText, hasShellKey, t, type ShellKey } from './ui-text.ts';

export interface UiErrorOptions {
  readonly params?: Params;
  /** True when trying the same request again could succeed without the user changing anything. */
  readonly retryable?: boolean;
}

export class UiError extends Error {
  readonly messageKey: ShellKey;
  readonly params: Params | undefined;
  readonly retryable: boolean;
  constructor(messageKey: ShellKey, options: UiErrorOptions = {}) {
    super(englishText(messageKey, options.params));
    this.name = 'UiError';
    this.messageKey = messageKey;
    this.params = options.params;
    this.retryable = options.retryable ?? false;
  }
}

const scalars = (params: Readonly<Record<string, unknown>> | undefined): Params => Object.fromEntries(
  Object.entries(params ?? {}).filter((entry): entry is [string, string | number] => typeof entry[1] === 'string' || typeof entry[1] === 'number'));

/**
 * ERR-2: a refused command or query in the user's language. `code` names a more exact reason than the error's own code
 * when there is one. A code without a message of its own falls back to `fallback`, which names the code.
 */
export function refusedError(error: { readonly code: string; readonly retryable: boolean; readonly params?: Readonly<Record<string, unknown>> },
  fallback: ShellKey, code: string = error.code): UiError {
  const key = [code, error.code].map((name) => `error.${name.toLowerCase()}`).find(hasShellKey);
  return new UiError((key as ShellKey | undefined) ?? fallback, { params: { ...scalars(error.params), code }, retryable: error.retryable });
}

interface Classified { readonly messageKey: ShellKey; readonly params?: Params | undefined; readonly retryable: boolean }

// The vault, identity and federation libraries throw plain Errors. Their fixed messages are only
// used to choose a catalog key here; the text itself is never displayed.
export const LIBRARY_ERRORS: readonly (readonly [RegExp, ShellKey])[] = [
  [/^Incorrect passphrase or damaged encrypted data$/, 'error.passphrase'],
  [/^(Use a passphrase of |Invalid passphrase$)/, 'error.passphrase_length'],
  [/^Vault already exists$/, 'error.vault_exists'],
  [/^Vault does not exist$/, 'error.vault_missing'],
  [/^Vault session already open$/, 'error.vault_open'],
  [/^(Vault locked|Vault closed|Vault storage locked|Identity locked)$/, 'error.vault_locked'],
  [/^(Vault storage rotating|Vault passphrase rotation conflict)$/, 'error.passphrase_rotate_conflict'],
  [/^Restore requires a new empty vault$/, 'error.restore_not_empty'],
  [/^Backup too large$/, 'error.backup_too_large'],
  [/^Backup record limit exceeded$/, 'error.backup_record_limit'],
  [/^Backup (contains unsupported record types|record type limit exceeded)/, 'error.backup_unsupported_export'],
  [/belongs to another/, 'error.backup_other_owner'],
  [/^(Invalid or unsupported backup scope|Backup (identity|principal) mismatch|Invalid backup record|Unsupported backup record type|Duplicate backup record|Backup record key mismatch|Backup restore conflict|Invalid vault identity|Invalid encrypted data|Unsupported encrypted format|Invalid identity|Identity key mismatch)$/, 'error.backup_invalid'],
  [/^(Invalid signature|Invalid signature encoding|CID mismatch|Invalid envelope fields|Invalid sequence|Invalid extensions|Wrong statement type|Unauthorized author|Not a JSON value|Not a JSON object)$/, 'error.signed_file'],
  [/^(Envelope too large|JSON complexity exceeded)$/, 'error.signed_file_too_large'],
  [/^Statement outside validity window$/, 'error.signed_file_time'],
  [/^(Invalid|Missing) encrypted storage|^Encrypted storage/, 'error.storage_damaged'],
];

// The check kernel's isAppError makes. Importing it would pull the whole kernel into the initial JavaScript (OBS-5).
function isAppError(value: unknown): value is AppError {
  if (typeof value !== 'object' || value === null) return false;
  const found = value as Record<string, unknown>;
  return typeof found['code'] === 'string' && typeof found['status'] === 'number' && typeof found['retryable'] === 'boolean' && typeof found['messageKey'] === 'string';
}

function classify(error: unknown): Classified {
  if (error instanceof UiError) return error;
  if (error !== null && typeof error === 'object') {
    const problem = 'error' in error ? error.error : error;
    if (isAppError(problem)) {
      return { messageKey: hasShellKey(problem.messageKey) ? problem.messageKey : 'error.operation_failed', params: scalars(problem.params), retryable: problem.retryable };
    }
    const { name, message, stage, code } = error as { name?: unknown; message?: unknown; stage?: unknown; code?: unknown };
    if (name === 'IdentityCryptoError') return { messageKey: 'error.browser_crypto', params: { stage: String(stage) }, retryable: false };
    if (name === 'QuotaExceededError') return { messageKey: 'error.storage_full', retryable: true };
    if (name === 'ZodError') return { messageKey: 'error.invalid_data', retryable: false };
    if (name === 'MatchingWorkerError') {
      return code === 'UNAVAILABLE' ? { messageKey: 'error.matching_unavailable', retryable: false }
        : { messageKey: 'error.matching_failed', retryable: true };
    }
    if (typeof message === 'string') {
      const known = LIBRARY_ERRORS.find(([pattern]) => pattern.test(message));
      if (known) return { messageKey: known[1], retryable: false };
    }
  }
  return { messageKey: 'error.operation_failed', retryable: true };
}

/** Text for the alert region in the current locale, and whether a retry control makes sense. */
export function describeError(error: unknown): { readonly text: string; readonly retryable: boolean } {
  const found = classify(error);
  return { text: t(found.messageKey, found.params), retryable: found.retryable };
}
