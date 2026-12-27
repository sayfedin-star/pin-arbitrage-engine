/**
 * src/modules/fanout/taxonomy-due-policy.mjs
 *
 * Shared Prong 3 (`taxonomy-harvester`) topic-pure 5-surface scope policy resolution,
 * 0.90x lower-bound SQL pre-filter, exact `[0.90, 1.10]` slug-jitter freshness evaluation,
 * and indexed pure-topic pin-universe builder (`< 390 LOC`, 0 SCCs).
 *
 * Canonical 5 pure topic surfaces: `all | active_serp | displaced_vault | newborn | related`.
 * Competitor Creators, Promoted Ads, and Personal Watchlist are 100% purged.
 * Imported by BOTH `src/modules/fanout/fanout-due-probes.mjs` and
 * `src/modules/keywords/taxonomy-harvester-queries.mjs` (never importing `scripts/` from `src/`).
 */

import { parseJsonObject } from '../../utils.mjs';
import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import {
  VALID_TAXONOMY_REFRESH_DAYS,
  WORKSPACE_OPERATIONAL_DEFAULTS,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyScopeIncludeRelated
} from '../workspaces/settings-helpers.mjs';
import { isInterestTaxonomyFresh } from '../keywords/trends-cache.mjs';
import {
  normalizeTaxonomySurface,
  buildSerpSurfaceConditionSql,
  buildTaxonomyProbePinsSql
} from './taxonomy-due-scope-sql.mjs';

export {
  normalizeTaxonomySurface,
  buildSerpSurfaceConditionSql,
  buildTaxonomyProbePinsSql
};

export function resolveTaxonomyScopePolicy(folderMetaRaw, wsSettingsRaw, { explicitIncludeRelated = undefined } = {}) {
  const fMeta = parseJsonObject(folderMetaRaw, { fallback: {} });
  const ws = (wsSettingsRaw && typeof wsSettingsRaw === 'object' && !Array.isArray(wsSettingsRaw)) ? wsSettingsRaw : {};
  let refreshDays = normalizeTaxonomyRefreshDays(ws.taxonomy_refresh_days, 7);
  const ov = fMeta.taxonomy_refresh_days;
  if (ov !== null && ov !== undefined && ov !== '' && typeof ov !== 'boolean' && Number.isInteger(Number(ov)) && VALID_TAXONOMY_REFRESH_DAYS.includes(Number(ov))) {
    refreshDays = Number(ov);
  }
  const annotationCooldownDays = WORKSPACE_OPERATIONAL_DEFAULTS.taxonomy_annotation_cooldown_days;
  const unmappedRetryDays = WORKSPACE_OPERATIONAL_DEFAULTS.taxonomy_unmapped_retry_days;
  const annMappedDays = refreshDays === 0 ? 0 : Math.max(refreshDays > 0 ? refreshDays : 7, annotationCooldownDays);
  const includeRelated = typeof explicitIncludeRelated === 'boolean'
    ? explicitIncludeRelated
    : (typeof fMeta.taxonomy_scope_include_related === 'boolean'
      ? fMeta.taxonomy_scope_include_related
      : normalizeTaxonomyScopeIncludeRelated(ws.taxonomy_scope_include_related, true));
  return {
    refreshDays, annotationCooldownDays, annMappedDays, unmappedRetryDays,
    minAnnotationPins: WORKSPACE_OPERATIONAL_DEFAULTS.taxonomy_min_annotation_pins,
    includeRelated
  };
}

export function pickMinActiveRefreshDays(a, b) {
  const na = Number(a || 0);
  const nb = Number(b || 0);
  return (na > 0 && nb > 0) ? Math.min(na, nb) : (na > 0 ? na : (nb > 0 ? nb : 0));
}

export function buildTaxonomyPreLimitDueFilterSql(sql, { forceRefresh = false, refreshDays = 7, refreshDaysSql = null, unmappedRetryDays = 30 } = {}) {
  if (forceRefresh) return sql`TRUE`;
  const parsedUnmapped = Number(unmappedRetryDays);
  const effUnmapped = (Number.isFinite(parsedUnmapped) && parsedUnmapped > 0) ? parsedUnmapped : 30;
  let daysExprSql = refreshDaysSql;
  if (!daysExprSql) {
    const days = Number(refreshDays);
    if (Number.isFinite(days) && days === 0) return sql`pit.slug IS NULL`;
    daysExprSql = sql`${(Number.isFinite(days) && days > 0) ? days : 7}`;
  }
  return sql`(pit.slug IS NULL OR pit.updated_at IS NULL OR pit.updated_at <= NOW() - make_interval(secs => (CASE WHEN pit.mapped = FALSE THEN ${effUnmapped} ELSE ${daysExprSql} END)::double precision * 77760.0))`;
}

export function isTaxonomyCandidateDue({
  updatedAt, mapped = true, slug = '', refreshDays = 7,
  unmappedRetryDays = 30, forceRefresh = false, applyJitter = true, nowMs = Date.now()
} = {}) {
  if (forceRefresh || updatedAt === null || updatedAt === undefined || updatedAt === '') return true;
  return !isInterestTaxonomyFresh(updatedAt, refreshDays, {
    nowMs, mapped: mapped !== false, unmappedRefreshDays: unmappedRetryDays, jitterSlug: applyJitter ? String(slug || '') : ''
  });
}

function isBareDueStubRow(row, expectedKeys) {
  return Boolean(row && typeof row === 'object' && Object.prototype.hasOwnProperty.call(row, 'has_due') && expectedKeys.every((k) => row[k] === undefined));
}

function readPresenceFlags(row) {
  const f = (k) => (row && typeof row[k] === 'boolean' ? row[k] : true);
  return {
    hasIgnoredPins: f('has_ignored_pins'),
    hasDismissedPins: f('has_dismissed_pins'),
    hasCrawledSeeds: f('has_crawled_seeds'),
    hasNewbornPins: f('has_newborn_pins'),
    hasTrackedPins: f('has_tracked_pins'),
    hasExpansions: f('has_expansions')
  };
}

function presenceSelectSql(sql, wid) {
  return sql`
    EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid}) AS has_ignored_pins,
    EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = ${wid}) AS has_dismissed_pins,
    (EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.last_crawled_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.status = 'crawled')) AS has_crawled_seeds,
    EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded') AS has_newborn_pins,
    EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE) AS has_tracked_pins,
    EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed') AS has_expansions`;
}

function parsePositiveIntIds(arr) {
  return Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
}

export async function resolveTaxonomyProbePlan(sql, { wid, fid = null, kid = null, explicitIncludeRelated = undefined, includeStandalone: _ignoredIncludeStandalone = false } = {}) {
  const activeFolderFilter = activeCampaignFolderFilterSql(sql, 'kf');
  const presenceSql = presenceSelectSql(sql, wid);
  const buildSinglePlan = (policy, scopeKey, isFolder = false, presence = null) => (policy.refreshDays === 0
    ? { active: false, reason: 'manual_policy' }
    : {
      active: true, reason: 'ok', includeStandalone: !isFolder, wsPolicy: policy,
      activeFolderIds: isFolder ? [scopeKey] : [],
      activeFolderRefreshDays: isFolder ? [policy.refreshDays] : [],
      activeFolderRelatedIds: isFolder && policy.includeRelated ? [scopeKey] : [],
      standaloneIncludeRelated: !isFolder && policy.includeRelated,
      scopeAnnDaysMap: new Map([[scopeKey, policy.annMappedDays]]),
      minKwRefreshDays: policy.refreshDays, minAnnMappedDays: policy.annMappedDays,
      unmappedRetryDays: policy.unmappedRetryDays, minAnnotationPins: policy.minAnnotationPins, includeRelated: policy.includeRelated,
      ...(presence ? { presence } : {})
    });

  if (fid !== null) {
    const rows = await sql`
      SELECT kf.id AS folder_id, kf.metadata AS folder_meta, ws.taxonomy_refresh_days, ws.taxonomy_scope_include_related,
             (SELECT COALESCE(ARRAY_AGG(kfi.keyword_id), ARRAY[]::int[]) FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = kf.id) AS folder_keyword_ids,
             ${presenceSql}
      FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid} AND kf.workspace_id = ${wid} AND ${activeFolderFilter} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { active: false, reason: 'inactive_folder' };
    const bare = isBareDueStubRow(row, ['folder_id', 'folder_meta', 'taxonomy_refresh_days', 'taxonomy_scope_include_related']);
    const wsCfg = bare ? null : { taxonomy_refresh_days: row.taxonomy_refresh_days, taxonomy_scope_include_related: row.taxonomy_scope_include_related };
    const pol = resolveTaxonomyScopePolicy(bare ? null : row.folder_meta, wsCfg, { explicitIncludeRelated });
    const plan = buildSinglePlan(pol, fid, true, readPresenceFlags(row));
    const folderKwIds = parsePositiveIntIds(row.folder_keyword_ids);
    if (folderKwIds !== null) plan.folderKeywordIds = folderKwIds;
    return plan;
  }

  if (kid !== null) {
    const rows = await sql`
      SELECT ws.taxonomy_refresh_days, ws.taxonomy_scope_include_related,
             (SELECT kf.metadata FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = ${kid} AND kf.workspace_id = ${wid} AND ${activeFolderFilter} ORDER BY kfi.folder_id ASC LIMIT 1) AS folder_meta,
             ${presenceSql}
      FROM workspaces w LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id WHERE w.id = ${wid} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    const bare = !row || isBareDueStubRow(row, ['taxonomy_refresh_days', 'taxonomy_scope_include_related', 'folder_meta']);
    const wsCfg = bare ? null : { taxonomy_refresh_days: row.taxonomy_refresh_days, taxonomy_scope_include_related: row.taxonomy_scope_include_related };
    const pol = resolveTaxonomyScopePolicy(bare ? null : row.folder_meta, wsCfg, { explicitIncludeRelated });
    return buildSinglePlan(pol, 0, false, readPresenceFlags(row));
  }

  const [wsRows, folderRows] = await Promise.all([
    sql`SELECT ws.taxonomy_refresh_days, ws.taxonomy_scope_include_related,
               ${presenceSql}
        FROM workspace_settings ws WHERE ws.workspace_id = ${wid} LIMIT 1;`,
    sql`SELECT kf.id AS folder_id, kf.metadata AS folder_meta,
               (SELECT COALESCE(ARRAY_AGG(kfi.keyword_id), ARRAY[]::int[]) FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = kf.id) AS folder_keyword_ids
        FROM keyword_folders kf WHERE kf.workspace_id = ${wid} AND ${activeFolderFilter} ORDER BY kf.id ASC;`
  ]);
  const wsRow = Array.isArray(wsRows) ? wsRows[0] : null;
  if (isBareDueStubRow(wsRow, ['taxonomy_refresh_days', 'taxonomy_scope_include_related'])) return buildSinglePlan(resolveTaxonomyScopePolicy(null, null, { explicitIncludeRelated }), 0, false);
  const presence = readPresenceFlags(wsRow);
  const wsCfg = wsRow ? { taxonomy_refresh_days: wsRow.taxonomy_refresh_days, taxonomy_scope_include_related: wsRow.taxonomy_scope_include_related } : null;
  const wsPolicy = resolveTaxonomyScopePolicy(null, wsCfg, { explicitIncludeRelated });
  const includeStandalone = wsPolicy.refreshDays > 0;
  const activeFolderIds = [];
  const activeFolderRefreshDays = [];
  const activeFolderRelatedIds = [];
  const activeFolderKwIdSet = new Set();
  const scopeAnnDaysMap = new Map(includeStandalone ? [[0, wsPolicy.annMappedDays]] : []);
  let hasFolderKwIds = true;
  let minKwRefreshDays = includeStandalone ? wsPolicy.refreshDays : 0;
  let minAnnMappedDays = includeStandalone ? wsPolicy.annMappedDays : 0;

  for (const fr of (Array.isArray(folderRows) ? folderRows : [])) {
    const folderId = Number(fr?.folder_id);
    if (!Number.isInteger(folderId) || folderId <= 0) continue;
    const fPolicy = resolveTaxonomyScopePolicy(fr.folder_meta, wsCfg, { explicitIncludeRelated });
    if (fPolicy.refreshDays === 0) continue;
    activeFolderIds.push(folderId);
    activeFolderRefreshDays.push(fPolicy.refreshDays);
    if (fPolicy.includeRelated) activeFolderRelatedIds.push(folderId);
    const folderKwIds = parsePositiveIntIds(fr.folder_keyword_ids);
    if (folderKwIds !== null) for (const n of folderKwIds) activeFolderKwIdSet.add(n);
    else hasFolderKwIds = false;
    scopeAnnDaysMap.set(folderId, fPolicy.annMappedDays);
    minKwRefreshDays = pickMinActiveRefreshDays(minKwRefreshDays, fPolicy.refreshDays);
    minAnnMappedDays = pickMinActiveRefreshDays(minAnnMappedDays, fPolicy.annMappedDays);
  }
  if (!includeStandalone && activeFolderIds.length === 0) return { active: false, reason: 'manual_policy' };

  const standaloneIncludeRelated = includeStandalone && wsPolicy.includeRelated;
  return {
    active: true, reason: 'ok', includeStandalone, wsPolicy, activeFolderIds, activeFolderRefreshDays, activeFolderRelatedIds,
    standaloneIncludeRelated, presence,
    ...(hasFolderKwIds && activeFolderIds.length > 0 ? { activeFolderKeywordIds: Array.from(activeFolderKwIdSet) } : {}),
    scopeAnnDaysMap, minKwRefreshDays: minKwRefreshDays || 7, minAnnMappedDays: minAnnMappedDays || 60,
    unmappedRetryDays: wsPolicy.unmappedRetryDays, minAnnotationPins: wsPolicy.minAnnotationPins,
    includeRelated: standaloneIncludeRelated || activeFolderRelatedIds.length > 0
  };
}

/**
 * Builds a deterministic UTC-day `trends_cache.filter_key` for bounded auto-resume chaining
 * (zero extra GitHub Actions workflow inputs required).
 */
export function buildTaxonomyAutoResumeKey({
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null,
  country = 'US', utcDate = new Date().toISOString().slice(0, 10)
} = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'scheduled_due';
  const scopeTag = clusterId ? `c${clusterId}`
    : (folderId ? `f${folderId}`
      : (keywordId ? `k${keywordId}` : (workspaceId ? `w${workspaceId}` : 'all')));
  const rawCc = String(country || '').trim().toUpperCase();
  const cc = /^[A-Z]{2}$/.test(rawCc) ? rawCc : 'US';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(utcDate || '')) ? String(utcDate) : new Date().toISOString().slice(0, 10);
  return `resume:${cleanMode}:${scopeTag}:${cc}:${day}`.slice(0, 255);
}
