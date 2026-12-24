// CTR-CAP-001 CAP-8 (vault policy): incoming federated statements are accepted only when signed by a key that is
// role-authorized for the statement, else quarantined. This gate sits in front of the dedup decision path and
// delegates every authorization verdict to an injected port; it never reads role hints out of the statement.
import { type AppError, type Result, ok } from '@classrup/kernel';
import {
  authorizeStatement,
  type SignedFederationStatementRef,
  type StatementAuthzDeps,
  type StatementAuthzOutcome,
} from '@classrup/security';
import {
  decide,
  type ChainView,
  type DecideContext,
  type DedupDecision,
  type DedupVerifiedEnvelope,
} from '../dedup/index.ts';

export type IngestQuarantineReason = 'signer_role_invalid' | 'signer_key_revoked';

/** Why the gate quarantined without a clean authorizer verdict. Absent when the authorizer itself said Quarantine. */
export type IngestGateFailureDetail = 'authz_port_error' | 'authz_port_malformed' | 'authz_port_missing' | 'invalid_statement';

/**
 * Vault statement authorization port. The gate calls it exactly once per statement. Production wiring wraps
 * `authorizeStatement` (see {@link createStatementAuthzPort}); tests and other hosts may inject any implementation.
 */
export interface StatementAuthzPort {
  authorize(
    statement: SignedFederationStatementRef,
    untrustedContext: unknown,
  ): Promise<StatementAuthzOutcome> | StatementAuthzOutcome;
}

export interface IngestGateDeps {
  /** Required: there is deliberately no default port, so an unwired relay cannot accept by omission. */
  readonly authz: StatementAuthzPort;
  /** Relay or tenant scope the statement is ingested under; must be non-empty. */
  readonly tenantScope: string;
  readonly capability?: string;
  readonly ownerDid?: string;
  /** Caller-supplied facts (for example `listingAuthor`). Untrusted: the port decides what, if anything, to read. */
  readonly context?: unknown;
}

export type IngestGateDecision =
  | { readonly kind: 'accept'; readonly cid: string; readonly author: string }
  | {
      readonly kind: 'quarantine';
      readonly cid: string;
      readonly author: string;
      readonly statusReason: IngestQuarantineReason;
      readonly detail?: IngestGateFailureDetail;
    };

export type AuthorizedDedupResult =
  | { readonly kind: 'decided'; readonly decision: DedupDecision }
  | Extract<IngestGateDecision, { readonly kind: 'quarantine' }>;

/**
 * Wraps the real `authorizeStatement` policy (role, key status, key owner, statement role) as a gate port. A signing
 * key other than the author is refused when no key-owner lookup exists: nothing else ties it to the claimed author.
 */
export function createStatementAuthzPort(deps: StatementAuthzDeps): StatementAuthzPort {
  return {
    authorize: (statement, untrustedContext) =>
      statement.keyId !== statement.issuerDid && !deps.keyStatusPort.ownerDidForKey
        ? { outcome: 'Quarantine', statusReason: 'signer_role_invalid' }
        : authorizeStatement(statement, untrustedContext, deps),
  };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Builds the signed-statement reference from a verified envelope. The key id is `ext.signerKey` when the envelope
 * delegates signing to another did:key, otherwise the author did:key itself (the key the signature was checked against).
 */
export function statementRefFromEnvelope(
  envelope: DedupVerifiedEnvelope,
  options: Pick<IngestGateDeps, 'tenantScope' | 'capability' | 'ownerDid'>,
): SignedFederationStatementRef {
  const signerKey = envelope.ext?.['signerKey'];
  return {
    id: envelope.cid,
    type: envelope.type,
    issuerDid: envelope.author,
    keyId: nonEmpty(signerKey) ? signerKey : envelope.author,
    tenantScope: options.tenantScope,
    ...(options.capability !== undefined ? { capability: options.capability } : {}),
    ...(options.ownerDid !== undefined ? { ownerDid: options.ownerDid } : {}),
  };
}

function quarantine(
  envelope: Pick<DedupVerifiedEnvelope, 'cid' | 'author'> | undefined,
  statusReason: IngestQuarantineReason,
  detail?: IngestGateFailureDetail,
): Extract<IngestGateDecision, { readonly kind: 'quarantine' }> {
  return {
    kind: 'quarantine',
    cid: typeof envelope?.cid === 'string' ? envelope.cid : '',
    author: typeof envelope?.author === 'string' ? envelope.author : '',
    statusReason,
    ...(detail !== undefined ? { detail } : {}),
  };
}

/**
 * Decides whether a signature-verified statement may enter ingestion. Fails closed: a missing port, a port that throws
 * or rejects, and any outcome other than an exact `Accept` / well-formed `Quarantine` all quarantine the statement.
 */
export async function authorizeIngest(
  envelope: DedupVerifiedEnvelope,
  deps: IngestGateDeps,
): Promise<IngestGateDecision> {
  if (!envelope || !nonEmpty(envelope.author) || !nonEmpty(envelope.cid) || !nonEmpty(deps?.tenantScope)) {
    return quarantine(envelope, 'signer_role_invalid', 'invalid_statement');
  }
  const port = deps.authz as StatementAuthzPort | undefined;
  if (!port || typeof port.authorize !== 'function') {
    return quarantine(envelope, 'signer_role_invalid', 'authz_port_missing');
  }

  let outcome: StatementAuthzOutcome;
  try {
    outcome = await port.authorize(statementRefFromEnvelope(envelope, deps), deps.context ?? {});
  } catch {
    return quarantine(envelope, 'signer_role_invalid', 'authz_port_error');
  }

  if (outcome && typeof outcome === 'object') {
    if (outcome.outcome === 'Accept') {
      return { kind: 'accept', cid: envelope.cid, author: envelope.author };
    }
    if (
      outcome.outcome === 'Quarantine' &&
      (outcome.statusReason === 'signer_role_invalid' || outcome.statusReason === 'signer_key_revoked')
    ) {
      return quarantine(envelope, outcome.statusReason);
    }
  }
  return quarantine(envelope, 'signer_role_invalid', 'authz_port_malformed');
}

/**
 * Authorization first, dedup second. A quarantined statement never reaches `decide`, so it cannot anchor, extend or
 * buffer a chain, and a replay of a statement whose signer was revoked in the meantime is quarantined again instead of
 * being reported as a harmless duplicate.
 */
export async function decideWithAuthz(
  envelope: DedupVerifiedEnvelope,
  chain: ChainView,
  context: DecideContext,
  gate: IngestGateDeps,
): Promise<Result<AuthorizedDedupResult, AppError>> {
  const verdict = await authorizeIngest(envelope, gate);
  if (verdict.kind === 'quarantine') return ok(verdict);
  const decision = decide(envelope, chain, context);
  if (!decision.ok) return decision;
  return ok({ kind: 'decided', decision: decision.value });
}
