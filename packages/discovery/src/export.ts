// F10.S01.M03 export sections of discovery (CTR-IOX-001 IOX-5): location preference and retained peer listings.
import { dataExport } from '@classrup/privacy';
import { locationSettingRepo } from './geoprivacy/location/index.ts';
import { listingQuarantineRepo, retainedListingRepo } from './search/index.ts';

export const locationExportSection = dataExport.recordSection({
  name: 'discovery.location_setting', moduleId: 'F06.S02.M02',
  records: [{ repo: locationSettingRepo, schema: 'classrup.discovery.location_setting/v1', class: 'P3', mine: (data, { ownerDid }) => data['ownerDid'] === ownerDid }],
  excluded: {
    'discovery.location_share': 'ephemeral time-boxed location shares (F06.S02.M02)',
    'discovery.location_share_key': 'ephemeral per-share crypto-shredding keys (F06.S02.M02)',
    'discovery.location_share_marker': 'ephemeral 8-day location share replay markers (F06.S02.M02)',
  },
});

// Peer listings are public projections (P0) the owner chose to keep; when and how they were seen is the owner's own.
export const peerListingExportSection = dataExport.recordSection({
  name: 'discovery.peer_listings', moduleId: 'F06.S01.M01',
  records: [{ repo: retainedListingRepo, schema: 'classrup.discovery.retained_listing/v1', class: 'P0',
    classes: { observedAt: 'P2', conflicted: 'P2', evidenceCids: 'P2' } },
    { repo: listingQuarantineRepo, schema: 'classrup.discovery.intake_quarantine/v1', class: 'P2' }],
  excluded: {
    'discovery.ranking_config': 'public relay configuration',
    'discovery.ranking_config_statement': 'public relay configuration',
    'discovery.search_document': 'derived search index rebuilt from retained signed projections',
    'discovery.search_doc_stub': 'derived 180-day search index refusal stubs',
    'discovery.author_seen': 'derived search index first-seen anchor',
    'discovery.doc_view': 'local P3 eviction recency cache',
    'discovery.promotion_statement': 'relay-local signed promotion statements',
    'discovery.rebuild_state': 'local search index rebuild operational state',
    'discovery.saved_search': 'local saved-search configuration managed by F06.S01.M02',
    'discovery.saved_search_match': 'local saved-search alert deduplication state',
    'discovery.pull_state': 'local saved-search relay pull schedule state',
  },
});

dataExport.registerExportSection(locationExportSection);
dataExport.registerExportSection(peerListingExportSection);
