/**
 * src/modules/fanout/taxonomy-due-policy.mjs
 *
 * Shared Prong 3 (`taxonomy-harvester`) scope policy resolution, 0.90x lower-bound SQL
 * pre-filter, exact `[0.90, 1.10]` slug-jitter freshness evaluation, and indexed scope
 * pin-universe builder (`< 300 LOC`, 0 SCCs).
 *
 * Imported by BOTH `src/modules/fanout/fanout-due-probes.mjs` and
 * `scripts/lib/taxonomy-harvester-queries.mjs` (never importing `scripts/` from `src/`).
 */

import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import {
  VALID_TAXONOMY_REFRESH_DAYS,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyDailyHarvestLimit,
  normalizeTaxonomyInteractiveSyncLimit,
  normalizeTaxonomyMinAnnotationPins,
  normalizeTaxonomyScopeIncludeRelated
} from '../workspaces/settings-helpers.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import { buildFolderNewbornOwnershipSql } from '../newborn/provenance-sql-helpers.mjs';
import { isInterestTaxonomyFresh } from '../keywords/trends-cache.mjs';

function parseJsonObj(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return (p && typeof p === 'object' && !Array.isArray(p)) ? p : {}; } catch (_) { return {}; }
  }
  return {};
}

export function resolveTaxonomyScopePolicy(folderMetaRaw, wsTargetsRaw) {
  const fMeta = parseJsonObj(folderMetaRaw);
  const ws = parseJsonObj(wsTargetsRaw);
  let refreshDays = normalizeTaxonomyRefreshDays(ws.taxonomy_refresh_days, 7);
  const ov = fMeta.taxonomy_refresh_days;
  if (ov !== null && ov !== undefined && ov !== '' && typeof ov !== 'boolean' && Number.isInteger(Number(ov)) && VALID_TAXONOMY_REFRESH_DAYS.includes(Number(ov))) {
    refreshDays = Number(ov);
  }
  const annotationCooldownDays = normalizeTaxonomyAnnotationCooldownDays(ws.taxonomy_annotation_cooldown_days, 60);
  const unmappedRetryDays = normalizeTaxonomyUnmappedRetryDays(ws.taxonomy_unmapped_retry_days, 30);
  const annMappedDays = refreshDays === 0 ? 0 : Math.max(refreshDays > 0 ? refreshDays : 7, annotationCooldownDays);
  return {
    refreshDays,
    annotationCooldownDays,
    annMappedDays,
    unmappedRetryDays,
    dailyHarvestLimit: normalizeTaxonomyDailyHarvestLimit(ws.taxonomy_daily_harvest_limit, 1500),
    interactiveSyncLimit: normalizeTaxonomyInteractiveSyncLimit(ws.taxonomy_interactive_sync_limit, 5000),
    minAnnotationPins: normalizeTaxonomyMinAnnotationPins(ws.taxonomy_min_annotation_pins, 1),
    includeRelated: normalizeTaxonomyScopeIncludeRelated(ws.taxonomy_scope_include_related, true)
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
  if (refreshDaysSql) {
    return sql`(tc.filter_key IS NULL OR tc.updated_at IS NULL OR tc.updated_at <= NOW() - make_interval(secs => (CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false' THEN ${effUnmapped} ELSE ${refreshDaysSql} END)::double precision * 77760.0))`;
  }
  const days = Number(refreshDays);
  if (Number.isFinite(days) && days === 0) return sql`tc.filter_key IS NULL`;
  const effDays = (Number.isFinite(days) && days > 0) ? days : 7;
  return sql`(tc.filter_key IS NULL OR tc.updated_at IS NULL OR tc.updated_at <= NOW() - make_interval(secs => (CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false' THEN ${effUnmapped} ELSE ${effDays} END)::double precision * 77760.0))`;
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
  const flag = (k) => (row && typeof row[k] === 'boolean' ? row[k] : true);
  return {
    hasIgnoredPins: flag('has_ignored_pins'),
    hasCrawledSeeds: flag('has_crawled_seeds'),
    hasPromotedPins: flag('has_promoted_pins'),
    hasNewbornPins: flag('has_newborn_pins'),
    hasTrackedPins: flag('has_tracked_pins'),
    hasWatchlistPins: flag('has_watchlist_pins'),
    hasExpansions: flag('has_expansions')
  };
}

function presenceSelectSql(sql, wid) {
  return sql`
    EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid}) AS has_ignored_pins,
    (EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.last_crawled_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.status = 'crawled')) AS has_crawled_seeds,
    EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${wid} AND kspp.pin_id IS NOT NULL) AS has_promoted_pins,
    EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded') AS has_newborn_pins,
    EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE) AS has_tracked_pins,
    EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin') AS has_watchlist_pins,
    EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed') AS has_expansions`;
}

function joinUnionAllSql(sql, parts) {
  if (!parts || parts.length === 0) return sql`(SELECT 0::int AS scope_key, NULL::varchar(64) AS pin_id WHERE FALSE)`;
  let acc = parts[0];
  for (let i = 1; i < parts.length; i += 1) acc = sql`${acc} UNION ALL ${parts[i]}`;
  return acc;
}

export async function resolveTaxonomyProbePlan(sql, { wid, fid = null, kid = null } = {}) {
  const activeFolderFilter = activeCampaignFolderFilterSql(sql, 'kf');
  const presenceSql = presenceSelectSql(sql, wid);
  const buildSinglePlan = (policy, scopeKey, isFolder = false, presence = null) => {
    if (policy.refreshDays === 0) return { active: false, reason: 'manual_policy' };
    return {
      active: true, reason: 'ok', includeStandalone: !isFolder, wsPolicy: policy,
      activeFolderIds: isFolder ? [scopeKey] : [], activeFolderRefreshDays: isFolder ? [policy.refreshDays] : [],
      scopeAnnDaysMap: new Map([[scopeKey, policy.annMappedDays]]),
      minKwRefreshDays: policy.refreshDays, minAnnMappedDays: policy.annMappedDays,
      unmappedRetryDays: policy.unmappedRetryDays, minAnnotationPins: policy.minAnnotationPins, includeRelated: policy.includeRelated,
      ...(presence ? { presence } : {})
    };
  };

  if (fid !== null) {
    const rows = await sql`
      SELECT kf.id AS folder_id, kf.metadata AS folder_meta, ws.extraction_targets AS ws_targets,
             (SELECT COALESCE(ARRAY_AGG(kfi.keyword_id), ARRAY[]::int[]) FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = kf.id) AS folder_keyword_ids,
             ${presenceSql}
      FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid} AND kf.workspace_id = ${wid} AND ${activeFolderFilter} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { active: false, reason: 'inactive_folder' };
    const pol = isBareDueStubRow(row, ['folder_id', 'folder_meta', 'ws_targets'])
      ? resolveTaxonomyScopePolicy(null, null)
      : resolveTaxonomyScopePolicy(row.folder_meta, row.ws_targets);
    const plan = buildSinglePlan(pol, fid, true, readPresenceFlags(row));
    if (Array.isArray(row.folder_keyword_ids)) {
      plan.folderKeywordIds = row.folder_keyword_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    }
    return plan;
  }

  if (kid !== null) {
    const rows = await sql`
      SELECT ws.extraction_targets AS ws_targets,
             (SELECT kf.metadata FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = ${kid} AND kf.workspace_id = ${wid} AND ${activeFolderFilter} ORDER BY kfi.folder_id ASC LIMIT 1) AS folder_meta,
             ${presenceSql}
      FROM workspaces w LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id WHERE w.id = ${wid} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    const pol = (!row || isBareDueStubRow(row, ['ws_targets', 'folder_meta']))
      ? resolveTaxonomyScopePolicy(null, null)
      : resolveTaxonomyScopePolicy(row.folder_meta, row.ws_targets);
    return buildSinglePlan(pol, 0, false, readPresenceFlags(row));
  }

  const [wsRows, folderRows] = await Promise.all([
    sql`SELECT ws.extraction_targets AS ws_targets,
               (SELECT COALESCE(ARRAY_AGG(wk.keyword_id), ARRAY[]::int[])
                FROM workspace_keywords wk
                WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE
                  AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id)) AS standalone_keyword_ids,
               ${presenceSql}
        FROM workspace_settings ws WHERE ws.workspace_id = ${wid} LIMIT 1;`,
    sql`SELECT kf.id AS folder_id, kf.metadata AS folder_meta,
               (SELECT COALESCE(ARRAY_AGG(kfi.keyword_id), ARRAY[]::int[]) FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = kf.id) AS folder_keyword_ids
        FROM keyword_folders kf WHERE kf.workspace_id = ${wid} AND ${activeFolderFilter} ORDER BY kf.id ASC;`
  ]);
  const wsRow = Array.isArray(wsRows) ? wsRows[0] : null;
  if (isBareDueStubRow(wsRow, ['ws_targets'])) return buildSinglePlan(resolveTaxonomyScopePolicy(null, null), 0, false);
  const presence = readPresenceFlags(wsRow);
  const standaloneKeywordIds = Array.isArray(wsRow?.standalone_keyword_ids)
    ? wsRow.standalone_keyword_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : null;
  const wsTargets = wsRow?.ws_targets ?? null;
  const wsPolicy = resolveTaxonomyScopePolicy(null, wsTargets);
  const includeStandalone = wsPolicy.refreshDays > 0;
  const activeFolderIds = [];
  const activeFolderRefreshDays = [];
  const activeFolderKwIdSet = new Set();
  let hasFolderKwIds = true;
  const scopeAnnDaysMap = new Map();
  let minKwRefreshDays = includeStandalone ? wsPolicy.refreshDays : 0;
  let minAnnMappedDays = includeStandalone ? wsPolicy.annMappedDays : 0;
  if (includeStandalone) scopeAnnDaysMap.set(0, wsPolicy.annMappedDays);

  for (const fr of (Array.isArray(folderRows) ? folderRows : [])) {
    const folderId = Number(fr?.folder_id);
    if (!Number.isInteger(folderId) || folderId <= 0) continue;
    const fPolicy = resolveTaxonomyScopePolicy(fr.folder_meta, wsTargets);
    if (fPolicy.refreshDays === 0) continue;
    activeFolderIds.push(folderId);
    activeFolderRefreshDays.push(fPolicy.refreshDays);
    if (Array.isArray(fr.folder_keyword_ids)) {
      for (const kidVal of fr.folder_keyword_ids) {
        const n = Number(kidVal);
        if (Number.isInteger(n) && n > 0) activeFolderKwIdSet.add(n);
      }
    } else {
      hasFolderKwIds = false;
    }
    scopeAnnDaysMap.set(folderId, fPolicy.annMappedDays);
    minKwRefreshDays = pickMinActiveRefreshDays(minKwRefreshDays, fPolicy.refreshDays);
    minAnnMappedDays = pickMinActiveRefreshDays(minAnnMappedDays, fPolicy.annMappedDays);
  }
  if (!includeStandalone && activeFolderIds.length === 0) return { active: false, reason: 'manual_policy' };

  return {
    active: true, reason: 'ok', includeStandalone, wsPolicy, activeFolderIds, activeFolderRefreshDays, presence,
    ...(hasFolderKwIds && activeFolderIds.length > 0 ? { activeFolderKeywordIds: Array.from(activeFolderKwIdSet) } : {}),
    ...(standaloneKeywordIds !== null ? { standaloneKeywordIds } : {}),
    scopeAnnDaysMap, minKwRefreshDays: minKwRefreshDays || 7, minAnnMappedDays: minAnnMappedDays || 60,
    unmappedRetryDays: wsPolicy.unmappedRetryDays, minAnnotationPins: wsPolicy.minAnnotationPins, includeRelated: wsPolicy.includeRelated
  };
}

export function buildTaxonomyProbePinsSql(sql, { wid, fid = null, kid = null, plan }) {
  const p = plan.presence || {};
  const hasIgnored = p.hasIgnoredPins !== false;
  const hasSeeds = p.hasCrawledSeeds !== false;
  const hasPromoted = p.hasPromotedPins !== false;
  const hasNewborn = p.hasNewbornPins !== false;
  const hasTracked = p.hasTrackedPins !== false;
  const hasWatchlist = p.hasWatchlistPins !== false;
  const useRelated = Boolean(plan.includeRelated && hasSeeds);
  const notIgnoredSql = (kwExpr, pinExpr) => (hasIgnored
    ? sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kwExpr} AND kip.pin_id = ${pinExpr})`
    : sql`TRUE`);

  if (fid !== null) {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    const hasFolderKws = Array.isArray(plan.folderKeywordIds);
    const seedParts = [];
    if (!hasFolderKws || plan.folderKeywordIds.length > 0) {
      seedParts.push(hasFolderKws
        ? (plan.folderKeywordIds.length === 1
          ? sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${plan.folderKeywordIds[0]} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`
          : sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ANY(${plan.folderKeywordIds}::int[]) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
        : sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if (hasNewborn) seedParts.push(sql`(SELECT ${fid}::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbOwnSql})`);
    if (hasTracked) seedParts.push(sql`(SELECT ${fid}::int AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE)`);
    const extraParts = [];
    if (hasWatchlist) extraParts.push(sql`(SELECT ${fid}::int AS scope_key, ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.added_from_folder_id = ${fid})`);
    if (hasPromoted) extraParts.push(sql`(SELECT ${fid}::int AS scope_key, kspp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_promoted_pins kspp ON kspp.workspace_id = ${wid} AND kspp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND kspp.pin_id IS NOT NULL)`);
    if (!useRelated) return joinUnionAllSql(sql, [...seedParts, ...extraParts]);
    const seedCoreSql = joinUnionAllSql(sql, seedParts);
    const surfacesSql = joinUnionAllSql(sql, [
      sql`SELECT scope_key, pin_id FROM seed_core`,
      ...extraParts,
      sql`(SELECT ${fid}::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid} AND cpgs.status = 'crawled')`,
      sql`(SELECT ${fid}::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cs.pin_id WHERE cs.last_crawled_at IS NOT NULL AND EXISTS (SELECT 1 FROM seed_core sc WHERE sc.pin_id = cs.pin_id))`
    ]);
    return sql`WITH seed_core AS (${seedCoreSql}) ${surfacesSql}`;
  }

  if (kid !== null) {
    const baseParts = [
      sql`(SELECT 0::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ${notIgnoredSql(sql`${kid}::int`, sql`ksp.pin_id`)})`
    ];
    if (hasNewborn) baseParts.push(sql`(SELECT 0::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND wnp.source_keyword_id = ${kid})`);
    if (hasPromoted) baseParts.push(sql`(SELECT 0::int AS scope_key, kspp.pin_id FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${wid} AND kspp.keyword_id = ${kid} AND kspp.pin_id IS NOT NULL)`);
    const baseKwSql = joinUnionAllSql(sql, baseParts);
    if (!useRelated) return baseKwSql;
    const ownsCrawledSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'kc.pin_id');
    return sql`WITH kw_core AS MATERIALIZED (${baseKwSql})
      SELECT scope_key, pin_id FROM kw_core
      UNION ALL (SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id
        FROM (SELECT DISTINCT kc.pin_id FROM kw_core kc WHERE ${ownsCrawledSql}) kw_seeds
        JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = kw_seeds.pin_id)`;
  }

  const folderIds = plan.activeFolderIds;
  const ctes = [];
  if (hasPromoted) ctes.push(sql`ws_kspp AS MATERIALIZED (SELECT keyword_id, pin_id FROM keyword_serp_promoted_pins WHERE workspace_id = ${wid} AND pin_id IS NOT NULL)`);
  const parts = [];
  if (folderIds.length > 0) {
    const canUseFlatKwIds = Array.isArray(plan.activeFolderKeywordIds)
      && plan.minAnnotationPins <= 1
      && new Set(Array.from(plan.scopeAnnDaysMap?.values() || [])).size <= 1;
    const fCoreParts = [];
    if (!canUseFlatKwIds || plan.activeFolderKeywordIds.length > 0) {
      fCoreParts.push(canUseFlatKwIds
        ? (plan.activeFolderKeywordIds.length === 1
          ? sql`(SELECT ${folderIds[0]}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${plan.activeFolderKeywordIds[0]} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`
          : sql`(SELECT ${folderIds[0]}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ANY(${plan.activeFolderKeywordIds}::int[]) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
        : sql`(SELECT kfi.folder_id AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ANY(${folderIds}::int[]) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if (hasNewborn) fCoreParts.push(sql`(SELECT COALESCE(wnp.folder_id, kfi_n.folder_id) AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp LEFT JOIN keyword_folder_items kfi_n ON wnp.folder_id IS NULL AND kfi_n.workspace_id = ${wid} AND kfi_n.keyword_id = wnp.source_keyword_id AND kfi_n.folder_id = ANY(${folderIds}::int[]) WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (wnp.folder_id = ANY(${folderIds}::int[]) OR kfi_n.folder_id IS NOT NULL))`);
    if (hasTracked) fCoreParts.push(sql`(SELECT ctp.folder_id AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.folder_id = ANY(${folderIds}::int[]))`);
    const fExtra = [];
    if (hasWatchlist) fExtra.push(sql`(SELECT ww.added_from_folder_id AS scope_key, ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.added_from_folder_id = ANY(${folderIds}::int[]))`);
    if (hasPromoted) fExtra.push(sql`(SELECT kfi.folder_id AS scope_key, kspp.pin_id FROM keyword_folder_items kfi JOIN ws_kspp kspp ON kspp.keyword_id = kfi.keyword_id WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ANY(${folderIds}::int[]))`);
    if (!useRelated) {
      parts.push(...fCoreParts, ...fExtra);
    } else {
      ctes.push(sql`f_core AS (${joinUnionAllSql(sql, fCoreParts)})`);
      parts.push(
        sql`SELECT scope_key, pin_id FROM f_core`,
        ...fExtra,
        sql`(SELECT cpgs.folder_id AS scope_key, cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id WHERE cpgs.workspace_id = ${wid} AND cpgs.folder_id = ANY(${folderIds}::int[]) AND cpgs.status = 'crawled')`,
        sql`(SELECT fc.scope_key, cgn.candidate_pin_id AS pin_id FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cs.pin_id JOIN (SELECT DISTINCT scope_key, pin_id FROM f_core) fc ON fc.pin_id = cs.pin_id WHERE cs.last_crawled_at IS NOT NULL)`
      );
    }
  }
  if (plan.includeStandalone) {
    const hasStandaloneKws = Array.isArray(plan.standaloneKeywordIds);
    const wsCoreParts = [];
    if (!hasStandaloneKws || plan.standaloneKeywordIds.length > 0) {
      wsCoreParts.push(hasStandaloneKws
        ? (plan.standaloneKeywordIds.length === 1
          ? sql`(SELECT 0::int AS scope_key, ksp.pin_id, TRUE AS is_seed_owner FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${plan.standaloneKeywordIds[0]} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`
          : sql`(SELECT 0::int AS scope_key, ksp.pin_id, TRUE AS is_seed_owner FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ANY(${plan.standaloneKeywordIds}::int[]) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
        : sql`(SELECT 0::int AS scope_key, ksp.pin_id, TRUE AS is_seed_owner FROM workspace_keywords wk JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if (hasNewborn) wsCoreParts.push(sql`(SELECT 0::int AS scope_key, wnp.pin_id, TRUE AS is_seed_owner FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded')`);
    if (hasTracked) wsCoreParts.push(sql`(SELECT 0::int AS scope_key, ctp.pin_id, TRUE AS is_seed_owner FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.folder_id IS NULL AND ctp.is_active = TRUE)`);
    if (hasWatchlist) wsCoreParts.push(sql`(SELECT 0::int AS scope_key, ww.entity_key AS pin_id, (ww.is_paused = FALSE OR ww.last_swept_at IS NOT NULL) AS is_seed_owner FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin')`);
    if (hasPromoted && (!hasStandaloneKws || plan.standaloneKeywordIds.length > 0)) {
      wsCoreParts.push(hasStandaloneKws
        ? sql`(SELECT 0::int AS scope_key, kspp.pin_id, FALSE AS is_seed_owner FROM ws_kspp kspp WHERE kspp.keyword_id = ANY(${plan.standaloneKeywordIds}::int[]))`
        : sql`(SELECT 0::int AS scope_key, kspp.pin_id, FALSE AS is_seed_owner FROM workspace_keywords wk JOIN ws_kspp kspp ON kspp.keyword_id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id))`);
    }
    if (wsCoreParts.length > 0) {
      if (!useRelated) {
        parts.push(sql`SELECT scope_key, pin_id FROM (${joinUnionAllSql(sql, wsCoreParts)}) ws_flat`);
      } else {
        ctes.push(sql`ws_core AS (${joinUnionAllSql(sql, wsCoreParts)})`);
        parts.push(
          sql`SELECT scope_key, pin_id FROM ws_core`,
          sql`(SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id
            FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cs.pin_id
            WHERE cs.last_crawled_at IS NOT NULL
              AND EXISTS (SELECT 1 FROM ws_core wc WHERE wc.pin_id = cs.pin_id AND wc.is_seed_owner = TRUE))`
        );
      }
    }
  }
  const unionSql = joinUnionAllSql(sql, parts);
  if (ctes.length === 0) return unionSql;
  let cteListSql = ctes[0];
  for (let i = 1; i < ctes.length; i += 1) cteListSql = sql`${cteListSql}, ${ctes[i]}`;
  return sql`WITH ${cteListSql} ${unionSql}`;
}
