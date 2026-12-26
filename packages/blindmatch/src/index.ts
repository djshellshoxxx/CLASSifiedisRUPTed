// Experimental local foundation. No application activation or remote provider.
export * from './intents/local/index.ts';
export { MAX_LOCAL_MATCH_CANDIDATES, matchLocalCandidates, type LocalMatchSuggestion } from './local_matching/matcher/index.ts';
export * from './local_matching/session/index.ts';
export { intentExportSection } from './export.ts';
