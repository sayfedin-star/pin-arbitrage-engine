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

const PROBE_CAP = 250;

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

export async function resolveTaxonomyProbePlan(sql, { wid, fid = null, kid = null } = {}) {
  const activeFolderFilter = activeCampaignFolderFilterSql(sql, 'kf');
  const buildSinglePlan = (policy, scopeKey, isFolder = false) => {
    if (policy.refreshDays === 0) return { active: false, reason: 'manual_policy' };
    return {
      active: true, reason: 'ok', includeStandalone: !isFolder, wsPolicy: policy,
      activeFolderIds: isFolder ? [scopeKey] : [], activeFolderRefreshDays: isFolder ? [policy.refreshDays] : [],
      scopeAnnDaysMap: new Map([[scopeKey, policy.annMappedDays]]),
      minKwRefreshDays: policy.refreshDays, minAnnMappedDays: policy.annMappedDays,
      unmappedRetryDays: policy.unmappedRetryDays, minAnnotationPins: policy.minAnnotationPins, includeRelated: policy.includeRelated
    };
  };

  if (fid !== null) {
    const rows = await sql`
      SELECT kf.id AS folder_id, kf.metadata AS folder_meta, ws.extraction_targets AS ws_targets
      FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid} AND kf.workspace_id = ${wid} AND ${activeFolderFilter} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { active: false, reason: 'inactive_folder' };
    const pol = isBareDueStubRow(row, ['folder_id', 'folder_meta', 'ws_targets'])
      ? resolveTaxonomyScopePolicy(null, null)
      : resolveTaxonomyScopePolicy(row.folder_meta, row.ws_targets);
    return buildSinglePlan(pol, fid, true);
  }

  if (kid !== null) {
    const rows = await sql`
      SELECT ws.extraction_targets AS ws_targets,
             (SELECT kf.metadata FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = ${kid} AND kf.workspace_id = ${wid} AND ${activeFolderFilter} ORDER BY kfi.folder_id ASC LIMIT 1) AS folder_meta
      FROM workspaces w LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id WHERE w.id = ${wid} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    const pol = (!row || isBareDueStubRow(row, ['ws_targets', 'folder_meta']))
      ? resolveTaxonomyScopePolicy(null, null)
      : resolveTaxonomyScopePolicy(row.folder_meta, row.ws_targets);
    return buildSinglePlan(pol, 0, false);
  }

  const [wsRows, folderRows] = await Promise.all([
    sql`SELECT ws.extraction_targets AS ws_targets FROM workspace_settings ws WHERE ws.workspace_id = ${wid} LIMIT 1;`,
    sql`SELECT kf.id AS folder_id, kf.metadata AS folder_meta FROM keyword_folders kf WHERE kf.workspace_id = ${wid} AND ${activeFolderFilter} ORDER BY kf.id ASC;`
  ]);
  const wsRow = Array.isArray(wsRows) ? wsRows[0] : null;
  if (isBareDueStubRow(wsRow, ['ws_targets'])) return buildSinglePlan(resolveTaxonomyScopePolicy(null, null), 0, false);
  const wsTargets = wsRow?.ws_targets ?? null;
  const wsPolicy = resolveTaxonomyScopePolicy(null, wsTargets);
  const includeStandalone = wsPolicy.refreshDays > 0;
  const activeFolderIds = [];
  const activeFolderRefreshDays = [];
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
    scopeAnnDaysMap.set(folderId, fPolicy.annMappedDays);
    minKwRefreshDays = pickMinActiveRefreshDays(minKwRefreshDays, fPolicy.refreshDays);
    minAnnMappedDays = pickMinActiveRefreshDays(minAnnMappedDays, fPolicy.annMappedDays);
  }
  if (!includeStandalone && activeFolderIds.length === 0) return { active: false, reason: 'manual_policy' };

  return {
    active: true, reason: 'ok', includeStandalone, wsPolicy, activeFolderIds, activeFolderRefreshDays,
    scopeAnnDaysMap, minKwRefreshDays: minKwRefreshDays || 7, minAnnMappedDays: minAnnMappedDays || 60,
    unmappedRetryDays: wsPolicy.unmappedRetryDays, minAnnotationPins: wsPolicy.minAnnotationPins, includeRelated: wsPolicy.includeRelated
  };
}

export function buildTaxonomyProbePinsSql(sql, { wid, fid = null, kid = null, plan }) {
  if (kid !== null) {
    const baseKwSql = sql`
      (SELECT 0::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp
       WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid}
         AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND wnp.source_keyword_id = ${kid} LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, kspp.pin_id FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${wid} AND kspp.keyword_id = ${kid} AND kspp.pin_id IS NOT NULL LIMIT ${PROBE_CAP})`;
    if (!plan.includeRelated) return baseKwSql;
    const ownsCrawledSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id');
    return sql`${baseKwSql} UNION ALL (SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM (${baseKwSql}) kw_seeds JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = kw_seeds.pin_id WHERE ${ownsCrawledSql} LIMIT ${PROBE_CAP})`;
  }

  if (fid !== null) {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    const seedCoreSql = sql`
      (SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
       WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ${fid}::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbOwnSql} LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ${fid}::int AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE LIMIT ${PROBE_CAP})`;
    const surfacesSql = sql`${seedCoreSql}
      UNION ALL (SELECT ${fid}::int AS scope_key, cbp.pin_id FROM folder_competitor_items fci JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ${fid}::int AS scope_key, wctp.pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND (wctp.source_folder_id = ${fid} OR wctp.competitor_id IN (SELECT fci2.competitor_id FROM folder_competitor_items fci2 WHERE fci2.folder_id = ${fid} AND fci2.workspace_id = ${wid} AND fci2.is_active = TRUE)) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ${fid}::int AS scope_key, ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.added_from_folder_id = ${fid} LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ${fid}::int AS scope_key, kspp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_promoted_pins kspp ON kspp.workspace_id = ${wid} AND kspp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND kspp.pin_id IS NOT NULL LIMIT ${PROBE_CAP})`;
    if (!plan.includeRelated) return surfacesSql;
    return sql`${surfacesSql}
      UNION ALL (SELECT ${fid}::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid} AND cpgs.status = 'crawled' LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ${fid}::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM (${seedCoreSql}) camp_seeds JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = camp_seeds.pin_id WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cgn.seed_pin_id AND cs.last_crawled_at IS NOT NULL) LIMIT ${PROBE_CAP})`;
  }

  const folderIds = plan.activeFolderIds;
  const parts = [];
  if (folderIds.length > 0) {
    const fCoreSql = sql`
      (SELECT kfi.folder_id AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
       WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ANY(${folderIds}::int[]) AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT COALESCE(wnp.folder_id, kfi_n.folder_id) AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp LEFT JOIN keyword_folder_items kfi_n ON wnp.folder_id IS NULL AND kfi_n.workspace_id = ${wid} AND kfi_n.keyword_id = wnp.source_keyword_id AND kfi_n.folder_id = ANY(${folderIds}::int[])
       WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (wnp.folder_id = ANY(${folderIds}::int[]) OR kfi_n.folder_id IS NOT NULL) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ctp.folder_id AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.folder_id = ANY(${folderIds}::int[]) LIMIT ${PROBE_CAP})`;
    let fPart = sql`${fCoreSql}
      UNION ALL (SELECT fci.folder_id AS scope_key, cbp.pin_id FROM folder_competitor_items fci JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id WHERE fci.workspace_id = ${wid} AND fci.is_active = TRUE AND fci.folder_id = ANY(${folderIds}::int[]) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT wctp.source_folder_id AS scope_key, wctp.pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND wctp.source_folder_id = ANY(${folderIds}::int[]) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT ww.added_from_folder_id AS scope_key, ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.added_from_folder_id = ANY(${folderIds}::int[]) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT kfi.folder_id AS scope_key, kspp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_promoted_pins kspp ON kspp.workspace_id = ${wid} AND kspp.keyword_id = kfi.keyword_id WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ANY(${folderIds}::int[]) AND kspp.pin_id IS NOT NULL LIMIT ${PROBE_CAP})`;
    if (plan.includeRelated) {
      fPart = sql`${fPart}
        UNION ALL (SELECT cpgs.folder_id AS scope_key, cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id WHERE cpgs.workspace_id = ${wid} AND cpgs.folder_id = ANY(${folderIds}::int[]) AND cpgs.status = 'crawled' LIMIT ${PROBE_CAP})
        UNION ALL (SELECT fs.scope_key, cgn.candidate_pin_id AS pin_id FROM (${fCoreSql}) fs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = fs.pin_id WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cgn.seed_pin_id AND cs.last_crawled_at IS NOT NULL) LIMIT ${PROBE_CAP})`;
    }
    parts.push(fPart);
  }
  if (plan.includeStandalone) {
    const wsCoreSql = sql`
      (SELECT 0::int AS scope_key, ksp.pin_id FROM workspace_keywords wk JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wk.keyword_id
       WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded' LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.folder_id IS NULL AND ctp.is_active = TRUE LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, wctp.pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, cbp.pin_id FROM workspace_watchlist ww JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww.entity_key) JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' LIMIT ${PROBE_CAP})
      UNION ALL (SELECT 0::int AS scope_key, kspp.pin_id FROM workspace_keywords wk JOIN keyword_serp_promoted_pins kspp ON kspp.workspace_id = ${wid} AND kspp.keyword_id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND kspp.pin_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) LIMIT ${PROBE_CAP})`;
    let wsPart = wsCoreSql;
    if (plan.includeRelated) {
      const ownsWsSeedSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id');
      wsPart = sql`${wsCoreSql} UNION ALL (SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM (${wsCoreSql}) ws_seeds JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = ws_seeds.pin_id WHERE ${ownsWsSeedSql} LIMIT ${PROBE_CAP})`;
    }
    parts.push(wsPart);
  }
  return parts.length === 2 ? sql`${parts[0]} UNION ALL ${parts[1]}` : parts[0];
}
