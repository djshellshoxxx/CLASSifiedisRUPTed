export * from './search/index.ts';
export {
  DEFAULT_RANKING_CONFIG, deduplicateRankedCandidates, distanceBucketBetweenCells, explainComponents,
  rankCandidates, rankWithApproximateMatch, rankingConfigDefinitions, rankingConfigVaultDefinitions,
  readRankingConfigStatement, score, scoreTextRelevance, toScoringConfig,
  type ApproximateRankCandidate, type ApproximateScoredCandidate, type DistanceBucket, type RankCandidate,
  type RankingConfigOptions, type RankingConfigView, type RankingParams, type RankingStatementPayload,
  type RegionPort, type ScoredCandidate, type ScoreContext, type ScoreExplanation, type ScoringConfig,
  type TermMatch, type TextBm25Config, type TextDocument, type TextFieldName, type TextMatchKind,
  type TextRelevanceResult,
} from './ranking/relevance/index.ts';
export {
  auditPage, EXPLAIN_KEYS, FAIRNESS_CONSTANTS, fairnessErrors, newAuthorSlotPositions, rerank, rerankWindowed,
  type ExplainEntry, type FairnessAuditOptions, type FairnessAuditReport, type FairnessAuditSummary,
  type FairnessAuditViolation, type FairnessAuditViolationCode, type FairnessCandidate, type FairnessStats,
  type PageParams, type RerankedItem, type RerankOptions, type RerankResult, type WindowCarry,
  type WindowedPageParams, type WindowedRerankResult,
} from './ranking/fairness/index.ts';
export {
  assertPublicCell, bucketBetween, cellsForRadius, decode, discoveryGeoErrors, encode,
  isCell, neighbors, snap, type Cell, type DecodedCell, type Level, type RadiusKm,
} from './geoprivacy/coarse/index.ts';
export {
  canonicalize as canonicalizeFilter, compileFilter, discoveryFilterErrors, filterCacheKey, validateFilter,
  type CompiledFilter, type Filter, type FilterPorts, type ValidatedFilter,
} from './search/filter/index.ts';
export { localSearchOptionsSchema, type LocalSearchOptions } from './search/local-options.ts';
export { locationDefinitions, locationBackupCodecs, locationSettingRepo, locationSettingSchema, locationUpdated,
  publicLocationCell, type LocationSetting, type LocationView, type PublicLocationLevel } from './geoprivacy/location/index.ts';
export { locationExportSection, peerListingExportSection } from './export.ts';
