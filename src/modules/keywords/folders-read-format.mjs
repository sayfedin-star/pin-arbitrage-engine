/**
 * src/modules/keywords/folders-read-format.mjs
 *
 * Pure folder row normalization, canonical header count assembly, and slim selector
 * projection helpers extracted from `folders-read.mjs` (0 SQL imports, 0 SCC cycles).
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { parseJsonObject } from '../../utils.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import {
  VALID_TAXONOMY_REFRESH_DAYS,
  normalizeTaxonomyRefreshDays
} from '../workspaces/context.mjs';
import {
  normalizePinGraphRulesObject,
  stripGhostFolderMetadataKeys
} from './folders-crud-helpers.mjs';

function resolveFolderTaxonomyFields(r, meta) {
  const rawFolderTax = meta?.taxonomy_refresh_days;
  let folderTaxDays = null;
  if (rawFolderTax !== undefined && rawFolderTax !== null && rawFolderTax !== '' && typeof rawFolderTax !== 'boolean') {
    const n = Number(rawFolderTax);
    if (Number.isInteger(n) && VALID_TAXONOMY_REFRESH_DAYS.includes(n)) folderTaxDays = n;
  }
  const wsExt = parseJsonObject(r?.ws_extraction_targets ?? r?.extraction_targets, { fallback: {}, unwrapDoubleEncoded: true });
  const wsDefaultTaxDays = normalizeTaxonomyRefreshDays(wsExt?.taxonomy_refresh_days, 7);
  const wsIncludeRelated = wsExt?.taxonomy_scope_include_related !== false;
  const rawFolderIncRel = meta?.taxonomy_scope_include_related;
  const folderIncludeRelated = typeof rawFolderIncRel === 'boolean' ? rawFolderIncRel : null;
  const lastSyncedRaw = meta?.taxonomy_last_synced_at;
  const taxonomyLastSyncedAt = (typeof lastSyncedRaw === 'string' && lastSyncedRaw.trim()) ? lastSyncedRaw.trim() : null;
  const rawSqlTax = r?.taxonomy_terms_count;
  const rawTaxTotal = (rawSqlTax !== undefined && rawSqlTax !== null && rawSqlTax !== '' && Number.isFinite(Number(rawSqlTax)))
    ? rawSqlTax
    : meta?.taxonomy_sync_summary?.total;
  const taxonomyTermsCount = (rawTaxTotal !== undefined && rawTaxTotal !== null && rawTaxTotal !== '' && Number.isFinite(Number(rawTaxTotal)))
    ? Math.max(0, Math.round(Number(rawTaxTotal)))
    : null;
  return {
    taxonomy_refresh_days: folderTaxDays,
    effective_taxonomy_refresh_days: folderTaxDays !== null ? folderTaxDays : wsDefaultTaxDays,
    taxonomy_scope_include_related: folderIncludeRelated,
    effective_taxonomy_scope_include_related: folderIncludeRelated !== null ? folderIncludeRelated : wsIncludeRelated,
    taxonomy_last_synced_at: taxonomyLastSyncedAt,
    taxonomy_terms_count: taxonomyTermsCount
  };
}

function buildCanonicalHeaderCounts(row, taxFields, overrides = {}) {
  const uniquePins = Number(overrides.unique_pins_count ?? row?.unique_pins_count ?? row?.pin_count ?? 0);
  const promotedAds = Number(overrides.promoted_ads_count ?? row?.promoted_ads_count ?? 0);
  const keywordCount = Number(overrides.keyword_count ?? row?.keyword_count ?? 0);
  const rawTaxTerms = taxFields?.taxonomy_terms_count ?? row?.taxonomy_terms_count;
  const taxonomyTermsCount = rawTaxTerms !== null && rawTaxTerms !== undefined && Number.isFinite(Number(rawTaxTerms))
    ? Number(rawTaxTerms)
    : null;
  const discoveredCreators = Number(overrides.discovered_creator_count ?? row?.discovered_creator_count ?? 0);
  const domainCount = Number(overrides.domain_count ?? row?.domain_count ?? 0);
  const pinnedDomainCount = Number(overrides.pinned_domain_count ?? row?.pinned_domain_count ?? 0);
  const newbornInboxCount = Number(overrides.newborn_inbox_count ?? row?.newborn_inbox_count ?? 0);
  const pinGraphSeedsCount = Number(overrides.pin_graph_seeds_count ?? row?.pin_graph_seeds_count ?? 0);
  return {
    unique_pins_count: uniquePins,
    promoted_ads_count: promotedAds,
    keyword_count: keywordCount,
    taxonomy_terms_count: taxonomyTermsCount,
    discovered_creator_count: discoveredCreators,
    domain_count: domainCount,
    pinned_domain_count: pinnedDomainCount,
    newborn_inbox_count: newbornInboxCount,
    pin_graph_seeds_count: pinGraphSeedsCount
  };
}

export function formatFolderRow(r, wid) {
  const {
    ws_extraction_targets: _wsExt,
    items: _dropItems,
    _fss_dirty: _dropDirty,
    _total_count: _dropTotal,
    _dirty_folder_ids: _dropDirtyIds,
    _dirty_count: _dropDirtyCnt,
    _ws_total_folders: _dropWsFolders,
    _ws_total_keywords: _dropWsKw,
    _snap_dirty_version: _dropSnapVer,
    ...rest
  } = (r && typeof r === 'object') ? r : {};
  const rawTopN = rest.serp_top_n !== undefined && rest.serp_top_n !== null ? Number(rest.serp_top_n) : null;
  const effectiveTopN = Number(rest.effective_serp_top_n ?? rawTopN ?? 25);
  const rawSourceClusterId = rest.source_cluster_id !== undefined && rest.source_cluster_id !== null && rest.source_cluster_id !== ''
    ? Number(rest.source_cluster_id)
    : null;
  const sourceClusterId = Number.isInteger(rawSourceClusterId) && rawSourceClusterId > 0 ? rawSourceClusterId : null;
  const rawPreview = Array.isArray(rest.keywords_preview)
    ? rest.keywords_preview.slice(0, 3).map((k) => (k && typeof k === 'object'
      ? { ...k, keyword: k.keyword != null ? decodeHtmlEntities(String(k.keyword)) : k.keyword }
      : k))
    : undefined;
  const meta = stripGhostFolderMetadataKeys(normalizeFolderMetadata(rest.metadata));
  const taxFields = resolveFolderTaxonomyFields(r, meta);
  return {
    ...rest,
    ...(rest.name !== undefined ? { name: rest.name != null ? decodeHtmlEntities(String(rest.name)) : '' } : {}),
    ...(rest.description !== undefined ? { description: rest.description != null ? decodeHtmlEntities(String(rest.description)) : '' } : {}),
    ...(rawPreview !== undefined ? { keywords_preview: rawPreview } : {}),
    workspace_id: Number(rest.workspace_id || wid),
    source_cluster_id: sourceClusterId,
    serp_top_n: rawTopN,
    effective_serp_top_n: effectiveTopN,
    serp_crawl_enabled: rest.serp_crawl_enabled !== false,
    newborn_crawl_enabled: rest.newborn_crawl_enabled !== false,
    newborn_cadence_days: rest.newborn_cadence_days !== undefined && rest.newborn_cadence_days !== null ? Number(rest.newborn_cadence_days) : null,
    effective_newborn_cadence_days: Number(rest.effective_newborn_cadence_days ?? rest.newborn_cadence_days ?? 10),
    newborn_last_hunted_at: rest.newborn_last_hunted_at || null,
    newborn_next_hunt_at: rest.newborn_next_hunt_at || null,
    auto_track_serp_creators: rest.auto_track_serp_creators === null || rest.auto_track_serp_creators === undefined ? null : Boolean(rest.auto_track_serp_creators),
    velocity_tracking_enabled: rest.velocity_tracking_enabled !== false,
    pin_graph_rules: normalizePinGraphRulesObject(rest.pin_graph_rules),
    pin_graph_seeds_count: Number(rest.pin_graph_seeds_count || 0),
    ...taxFields,
    metadata: meta
  };
}

export function projectSlimFolderSelector(f) {
  if (!f || typeof f !== 'object') return null;
  return {
    id: Number(f.id),
    name: String(f.name || ''),
    color: String(f.color || '#ec4899'),
    icon: String(f.icon || 'folder'),
    keyword_count: Number(f.keyword_count || 0),
    creator_count: Number(f.creator_count || 0),
    effective_serp_top_n: Number(f.effective_serp_top_n ?? f.serp_top_n ?? 25),
    newborn_crawl_enabled: f.newborn_crawl_enabled !== false,
    pin_graph_seeds_count: Number(f.pin_graph_seeds_count || 0)
  };
}

export function mapHubFolderRow(r, wid, overrides = {}) {
  const formatted = formatFolderRow(r, wid);
  const headerCounts = buildCanonicalHeaderCounts(r, formatted, overrides);
  return {
    ...formatted,
    keyword_count: headerCounts.keyword_count,
    creator_count: Number(r.creator_count || 0),
    pinned_domain_count: headerCounts.pinned_domain_count,
    domain_count: headerCounts.domain_count,
    pin_count: Number(r.pin_count || r.unique_pins_count || 0),
    unique_pins_count: headerCounts.unique_pins_count,
    total_unique_pins: Number(r.total_unique_pins || r.pin_count || 0),
    active_pins_count: Number(r.active_pins_count || 0),
    vault_pins_count: Number(r.vault_pins_count || 0),
    discovered_creator_count: headerCounts.discovered_creator_count,
    newborn_inbox_count: headerCounts.newborn_inbox_count,
    promoted_ads_count: headerCounts.promoted_ads_count,
    pin_graph_seeds_count: headerCounts.pin_graph_seeds_count,
    header_counts: headerCounts
  };
}
