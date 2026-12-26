export {
  authorizeIngest,
  createStatementAuthzPort,
  decideWithAuthz,
  statementRefFromEnvelope,
  type AuthorizedDedupResult,
  type IngestGateDecision,
  type IngestGateDeps,
  type IngestGateFailureDetail,
  type IngestQuarantineReason,
  type StatementAuthzPort,
} from './gate.ts';
