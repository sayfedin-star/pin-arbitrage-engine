/**
 * src/modules/fanout/taxonomy-due-policy.mjs
 *
 * Shared Prong 3 (`taxonomy-harvester`) topic-pure 5-surface scope policy resolution,
 * 0.90x lower-bound SQL pre-filter, exact `[0.90, 1.10]` slug-jitter freshness evaluation,
 * and indexed pure-topic pin-universe builder (`< 360 LOC`, 0 SCCs).
 *
 * Canonical 5 pure topic surfaces: `all | active_serp | displaced_vault | newborn | related`.
 * Competitor Creators, Promoted Ads, and Personal Watchlist are 100% purged.
 * Imported by BOTH `src/modules/fanout/fanout-due-probes.mjs` and
 * `scripts/lib/taxonomy-harvester-queries.mjs` (never importing `scripts/` from `src/`).
 */

import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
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
import { buildFolderNewbornOwnershipSql } from '../newborn/provenance-sql-helpers.mjs';
import { isInterestTaxonomyFresh } from '../keywords/trends-cache.mjs';

export const CANONICAL_TAXONOMY_SURFACES = Object.freeze([
  'all',
  'active_serp',
  'displaced_vault',
  'newborn',
  'related'
]);

const CANONICAL_SURFACE_SET = new Set(CANONICAL_TAXONOMY_SURFACES);

export function normalizeTaxonomySurface(raw, { defaultSurface = 'all' } = {}) {
  const fallback = CANONICAL_SURFACE_SET.has(defaultSurface) ? defaultSurface : 'all';
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, surface: fallback, requested: fallback };
  }
  if (typeof raw !== 'string') {
    return { valid: false, surface: null, requested: String(raw) };
  }
  const clean = raw.trim().toLowerCase();
  if (!clean) return { valid: true, surface: fallback, requested: fallback };
  if (CANONICAL_SURFACE_SET.has(clean)) {
    return { valid: true, surface: clean, requested: clean };
  }
  return { valid: false, surface: null, requested: clean };
}

function parseJsonObj(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return (p && typeof p === 'object' && !Array.isArray(p)) ? p : {}; } catch (_) { return {}; }
  }
  return {};
}

export function resolveTaxonomyScopePolicy(folderMetaRaw, wsTargetsRaw, { explicitIncludeRelated = undefined } = {}) {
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
  const wsIncludeRelated = normalizeTaxonomyScopeIncludeRelated(ws.taxonomy_scope_include_related, true);
  const folderIncludeRelated = typeof fMeta.taxonomy_scope_include_related === 'boolean'
    ? fMeta.taxonomy_scope_include_related
    : null;
  const includeRelated = typeof explicitIncludeRelated === 'boolean'
    ? explicitIncludeRelated
    : (folderIncludeRelated !== null ? folderIncludeRelated : wsIncludeRelated);
  return {
    refreshDays,
    annotationCooldownDays,
    annMappedDays,
    unmappedRetryDays,
    dailyHarvestLimit: normalizeTaxonomyDailyHarvestLimit(ws.taxonomy_daily_harvest_limit, 1500),
    interactiveSyncLimit: normalizeTaxonomyInteractiveSyncLimit(ws.taxonomy_interactive_sync_limit, 5000),
    minAnnotationPins: normalizeTaxonomyMinAnnotationPins(ws.taxonomy_min_annotation_pins, 1),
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
    hasNewbornPins: flag('has_newborn_pins'),
    hasTrackedPins: flag('has_tracked_pins'),
    hasExpansions: flag('has_expansions')
  };
}

function presenceSelectSql(sql, wid) {
  return sql`
    EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid}) AS has_ignored_pins,
    (EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.last_crawled_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.status = 'crawled')) AS has_crawled_seeds,
    EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded') AS has_newborn_pins,
    EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE) AS has_tracked_pins,
    EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed') AS has_expansions`;
}

function joinUnionAllSql(sql, parts) {
  if (!parts || parts.length === 0) return sql`(SELECT 0::int AS scope_key, NULL::varchar(64) AS pin_id WHERE FALSE)`;
  let acc = parts[0];
  for (let i = 1; i < parts.length; i += 1) acc = sql`${acc} UNION ALL ${parts[i]}`;
  return acc;
}

export function buildSerpSurfaceConditionSql(sql, surface, { dueForScrapeOnly = false } = {}) {
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump_s');
  if (surface === 'active_serp') {
    return sql`ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) AND EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND ${liveUmpSql})`;
  }
  if (surface === 'displaced_vault') {
    if (dueForScrapeOnly) {
      return sql`ksp.is_displaced = TRUE AND EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND ${liveUmpSql})`;
    }
    return sql`(ksp.is_displaced = TRUE OR EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND NOT ${liveUmpSql}))`;
  }
  return sql`(ksp.is_displaced = TRUE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)`;
}

export async function resolveTaxonomyProbePlan(sql, { wid, fid = null, kid = null, explicitIncludeRelated = undefined } = {}) {
  const activeFolderFilter = activeCampaignFolderFilterSql(sql, 'kf');
  const presenceSql = presenceSelectSql(sql, wid);
  const buildSinglePlan = (policy, scopeKey, isFolder = false, presence = null) => {
    if (policy.refreshDays === 0) return { active: false, reason: 'manual_policy' };
    return {
      active: true, reason: 'ok', includeStandalone: !isFolder, wsPolicy: policy,
      activeFolderIds: isFolder ? [scopeKey] : [],
      activeFolderRefreshDays: isFolder ? [policy.refreshDays] : [],
      activeFolderRelatedIds: isFolder && policy.includeRelated ? [scopeKey] : [],
      standaloneIncludeRelated: !isFolder && policy.includeRelated,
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
      ? resolveTaxonomyScopePolicy(null, null, { explicitIncludeRelated })
      : resolveTaxonomyScopePolicy(row.folder_meta, row.ws_targets, { explicitIncludeRelated });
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
      ? resolveTaxonomyScopePolicy(null, null, { explicitIncludeRelated })
      : resolveTaxonomyScopePolicy(row.folder_meta, row.ws_targets, { explicitIncludeRelated });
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
  if (isBareDueStubRow(wsRow, ['ws_targets'])) return buildSinglePlan(resolveTaxonomyScopePolicy(null, null, { explicitIncludeRelated }), 0, false);
  const presence = readPresenceFlags(wsRow);
  const standaloneKeywordIds = Array.isArray(wsRow?.standalone_keyword_ids)
    ? wsRow.standalone_keyword_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : null;
  const wsTargets = wsRow?.ws_targets ?? null;
  const wsPolicy = resolveTaxonomyScopePolicy(null, wsTargets, { explicitIncludeRelated });
  const includeStandalone = wsPolicy.refreshDays > 0;
  const activeFolderIds = [];
  const activeFolderRefreshDays = [];
  const activeFolderRelatedIds = [];
  const activeFolderKwIdSet = new Set();
  let hasFolderKwIds = true;
  const scopeAnnDaysMap = new Map();
  let minKwRefreshDays = includeStandalone ? wsPolicy.refreshDays : 0;
  let minAnnMappedDays = includeStandalone ? wsPolicy.annMappedDays : 0;
  if (includeStandalone) scopeAnnDaysMap.set(0, wsPolicy.annMappedDays);

  for (const fr of (Array.isArray(folderRows) ? folderRows : [])) {
    const folderId = Number(fr?.folder_id);
    if (!Number.isInteger(folderId) || folderId <= 0) continue;
    const fPolicy = resolveTaxonomyScopePolicy(fr.folder_meta, wsTargets, { explicitIncludeRelated });
    if (fPolicy.refreshDays === 0) continue;
    activeFolderIds.push(folderId);
    activeFolderRefreshDays.push(fPolicy.refreshDays);
    if (fPolicy.includeRelated) activeFolderRelatedIds.push(folderId);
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

  const standaloneIncludeRelated = includeStandalone && wsPolicy.includeRelated;
  return {
    active: true, reason: 'ok', includeStandalone, wsPolicy, activeFolderIds, activeFolderRefreshDays, activeFolderRelatedIds,
    standaloneIncludeRelated, presence,
    ...(hasFolderKwIds && activeFolderIds.length > 0 ? { activeFolderKeywordIds: Array.from(activeFolderKwIdSet) } : {}),
    ...(standaloneKeywordIds !== null ? { standaloneKeywordIds } : {}),
    scopeAnnDaysMap, minKwRefreshDays: minKwRefreshDays || 7, minAnnMappedDays: minAnnMappedDays || 60,
    unmappedRetryDays: wsPolicy.unmappedRetryDays, minAnnotationPins: wsPolicy.minAnnotationPins,
    includeRelated: standaloneIncludeRelated || activeFolderRelatedIds.length > 0
  };
}

export function buildTaxonomyProbePinsSql(sql, { wid, fid = null, kid = null, plan, surface = 'all', dueForScrapeOnly = false } = {}) {
  const normSurf = normalizeTaxonomySurface(surface);
  if (!normSurf.valid) {
    throw Object.assign(new Error(`Invalid taxonomy surface "${normSurf.requested}".`), { status: 400 });
  }
  const effSurf = normSurf.surface;
  const p = plan?.presence || {};
  const hasIgnored = p.hasIgnoredPins !== false;
  const hasSeeds = p.hasCrawledSeeds !== false;
  const hasNewborn = p.hasNewbornPins !== false;
  const hasTracked = p.hasTrackedPins !== false;
  const wantSerp = effSurf === 'all' || effSurf === 'active_serp' || effSurf === 'displaced_vault';
  const wantNewborn = effSurf === 'all' || effSurf === 'newborn';
  const wantRelated = (effSurf === 'all' || effSurf === 'related') && Boolean(plan?.includeRelated);
  const serpCondSql = buildSerpSurfaceConditionSql(sql, effSurf, { dueForScrapeOnly });
  const notIgnoredSql = (kwExpr, pinExpr) => (hasIgnored
    ? sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kwExpr} AND kip.pin_id = ${pinExpr})`
    : sql`TRUE`);

  const wrapIfDueOnly = (innerSql) => {
    if (!dueForScrapeOnly) return innerSql;
    const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump_live');
    return sql`SELECT raw_sp.scope_key, raw_sp.pin_id FROM (${innerSql}) raw_sp JOIN universal_master_pins ump_live ON ump_live.pin_id = raw_sp.pin_id WHERE COALESCE(ump_live.is_repin, FALSE) = FALSE AND ${liveUmpSql}`;
  };

  if (fid !== null) {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    const hasFolderKws = Array.isArray(plan?.folderKeywordIds);
    const serpPart = (!hasFolderKws || plan.folderKeywordIds.length > 0)
      ? (hasFolderKws
        ? (plan.folderKeywordIds.length === 1
          ? sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${plan.folderKeywordIds[0]} AND ${serpCondSql} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`
          : sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ANY(${plan.folderKeywordIds}::int[]) AND ${serpCondSql} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
        : sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND ${serpCondSql} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
      : null;
    const nbPart = hasNewborn
      ? sql`(SELECT ${fid}::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbOwnSql})`
      : null;
    const ctpNonRelPart = hasTracked
      ? (effSurf === 'newborn'
        ? sql`(SELECT ${fid}::int AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn')`
        : (effSurf === 'all'
          ? sql`(SELECT ${fid}::int AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn'))`
          : null))
      : null;
    const ctpRelPart = (hasTracked && wantRelated)
      ? sql`(SELECT ${fid}::int AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related')`
      : null;

    if (!wantRelated) {
      const directParts = [
        ...(wantSerp && serpPart ? [serpPart] : []),
        ...(wantNewborn && nbPart ? [nbPart] : []),
        ...(ctpNonRelPart ? [ctpNonRelPart] : [])
      ];
      return wrapIfDueOnly(joinUnionAllSql(sql, directParts));
    }

    const seedCoreParts = [];
    if (!hasFolderKws || plan.folderKeywordIds.length > 0) {
      seedCoreParts.push(hasFolderKws
        ? (plan.folderKeywordIds.length === 1
          ? sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${plan.folderKeywordIds[0]} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`
          : sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ANY(${plan.folderKeywordIds}::int[]) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
        : sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if (nbPart) seedCoreParts.push(nbPart);
    if (hasTracked) {
      seedCoreParts.push(sql`(SELECT ${fid}::int AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn'))`);
    }
    const relParts = [...(ctpRelPart ? [ctpRelPart] : [])];
    if (hasSeeds) {
      relParts.push(
        sql`(SELECT ${fid}::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid} AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND cs_c.last_crawled_at IS NOT NULL)))`,
        sql`(SELECT ${fid}::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = cs.pin_id WHERE cs.last_crawled_at IS NOT NULL AND EXISTS (SELECT 1 FROM seed_core sc WHERE sc.pin_id = cs.pin_id))`
      );
    }
    const outParts = effSurf === 'related' ? relParts : [sql`SELECT scope_key, pin_id FROM seed_core`, ...relParts];
    return wrapIfDueOnly(sql`WITH seed_core AS (${joinUnionAllSql(sql, seedCoreParts)}) ${joinUnionAllSql(sql, outParts)}`);
  }

  if (kid !== null) {
    const serpPart = sql`(SELECT 0::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ${serpCondSql} AND ${notIgnoredSql(sql`${kid}::int`, sql`ksp.pin_id`)})`;
    const nbPart = hasNewborn
      ? sql`(SELECT 0::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND wnp.source_keyword_id = ${kid})`
      : null;
    if (!wantRelated) {
      const directParts = [...(wantSerp ? [serpPart] : []), ...(wantNewborn && nbPart ? [nbPart] : [])];
      return wrapIfDueOnly(joinUnionAllSql(sql, directParts));
    }
    const kwSeedParts = [
      sql`(SELECT 0::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ${notIgnoredSql(sql`${kid}::int`, sql`ksp.pin_id`)})`,
      ...(nbPart ? [nbPart] : [])
    ];
    const relBranch = hasSeeds
      ? sql`(SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id
          FROM (SELECT DISTINCT kc.pin_id FROM kw_core kc
            WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = kc.pin_id AND cs.last_crawled_at IS NOT NULL)
               OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id IN (kc.pin_id, 'seed:' || kc.pin_id) AND cpgs.status = 'crawled')) kw_seeds
          JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = kw_seeds.pin_id)`
      : null;
    const outParts = effSurf === 'related' ? (relBranch ? [relBranch] : []) : [sql`SELECT scope_key, pin_id FROM kw_core`, ...(relBranch ? [relBranch] : [])];
    return wrapIfDueOnly(sql`WITH kw_core AS MATERIALIZED (${joinUnionAllSql(sql, kwSeedParts)}) ${joinUnionAllSql(sql, outParts)}`);
  }

  const folderIds = Array.isArray(plan?.activeFolderIds) ? plan.activeFolderIds : [];
  const relatedFolderIds = Array.isArray(plan?.activeFolderRelatedIds)
    ? plan.activeFolderRelatedIds
    : (plan?.includeRelated ? folderIds : []);
  const standaloneRel = plan?.standaloneIncludeRelated !== undefined ? Boolean(plan.standaloneIncludeRelated) : Boolean(plan?.includeRelated);
  const ctes = [];
  const parts = [];
  if (folderIds.length > 0) {
    const canUseFlatKwIds = Array.isArray(plan?.activeFolderKeywordIds)
      && (plan.minAnnotationPins ?? 1) <= 1
      && (relatedFolderIds.length === 0 || relatedFolderIds.length === folderIds.length)
      && new Set(Array.from(plan.scopeAnnDaysMap?.values() || [])).size <= 1;
    const fCoreParts = [];
    if ((wantSerp || wantRelated) && (!canUseFlatKwIds || plan.activeFolderKeywordIds.length > 0)) {
      const fSerpCond = effSurf === 'related' ? sql`TRUE` : serpCondSql;
      fCoreParts.push(canUseFlatKwIds
        ? (plan.activeFolderKeywordIds.length === 1
          ? sql`(SELECT ${folderIds[0]}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${plan.activeFolderKeywordIds[0]} AND ${fSerpCond} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`
          : sql`(SELECT ${folderIds[0]}::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ANY(${plan.activeFolderKeywordIds}::int[]) AND ${fSerpCond} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
        : sql`(SELECT kfi.folder_id AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ANY(${folderIds}::int[]) AND ${fSerpCond} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if ((wantNewborn || wantRelated) && hasNewborn) {
      fCoreParts.push(sql`(SELECT COALESCE(wnp.folder_id, kfi_n.folder_id) AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp LEFT JOIN keyword_folder_items kfi_n ON wnp.folder_id IS NULL AND kfi_n.workspace_id = ${wid} AND kfi_n.keyword_id = wnp.source_keyword_id AND kfi_n.folder_id = ANY(${folderIds}::int[]) WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (wnp.folder_id = ANY(${folderIds}::int[]) OR kfi_n.folder_id IS NOT NULL) AND NOT COALESCE(jsonb_typeof(wnp.metadata) = 'object' AND jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array' AND ((wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(COALESCE(wnp.folder_id, kfi_n.folder_id)) OR (wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(COALESCE(wnp.folder_id, kfi_n.folder_id)::text)), FALSE))`);
    }
    if (hasTracked && (effSurf === 'all' || effSurf === 'newborn' || effSurf === 'related')) {
      const ctpSrcCond = effSurf === 'newborn' ? sql`ctp.source_type = 'newborn'` : sql`ctp.source_type IN ('search', 'newborn')`;
      if (effSurf !== 'related' || hasSeeds) {
        fCoreParts.push(sql`(SELECT ctp.folder_id AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.folder_id = ANY(${folderIds}::int[]) AND ${ctpSrcCond})`);
      }
    }
    const useFolderRelated = wantRelated && relatedFolderIds.length > 0;
    const fRelParts = [];
    if (useFolderRelated && hasTracked) {
      fRelParts.push(sql`(SELECT ctp.folder_id AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.folder_id = ANY(${relatedFolderIds}::int[]) AND ctp.source_type = 'related')`);
    }
    if (useFolderRelated && hasSeeds) {
      ctes.push(sql`f_core AS (${joinUnionAllSql(sql, fCoreParts)})`);
      fRelParts.push(
        sql`(SELECT cpgs.folder_id AS scope_key, cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') WHERE cpgs.workspace_id = ${wid} AND cpgs.folder_id = ANY(${relatedFolderIds}::int[]) AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND cs_c.last_crawled_at IS NOT NULL)))`,
        sql`(SELECT fc.scope_key, cgn.candidate_pin_id AS pin_id FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = cs.pin_id JOIN (SELECT DISTINCT scope_key, pin_id FROM f_core WHERE scope_key = ANY(${relatedFolderIds}::int[])) fc ON fc.pin_id = cs.pin_id WHERE cs.last_crawled_at IS NOT NULL)`
      );
      if (effSurf !== 'related') parts.push(sql`SELECT scope_key, pin_id FROM f_core`);
      parts.push(...fRelParts);
    } else if (effSurf === 'related') {
      parts.push(...fRelParts);
    } else {
      parts.push(...fCoreParts, ...fRelParts);
    }
  }
  if (plan?.includeStandalone) {
    const hasStandaloneKws = Array.isArray(plan.standaloneKeywordIds);
    const wsCoreParts = [];
    if ((wantSerp || (wantRelated && standaloneRel)) && (!hasStandaloneKws || plan.standaloneKeywordIds.length > 0)) {
      const wsSerpCond = effSurf === 'related' ? sql`TRUE` : serpCondSql;
      wsCoreParts.push(hasStandaloneKws
        ? (plan.standaloneKeywordIds.length === 1
          ? sql`(SELECT 0::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${plan.standaloneKeywordIds[0]} AND ${wsSerpCond} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`
          : sql`(SELECT 0::int AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ANY(${plan.standaloneKeywordIds}::int[]) AND ${wsSerpCond} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
        : sql`(SELECT 0::int AS scope_key, ksp.pin_id FROM workspace_keywords wk JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND ${wsSerpCond} AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if ((wantNewborn || (wantRelated && standaloneRel)) && hasNewborn) {
      wsCoreParts.push(sql`(SELECT 0::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded')`);
    }
    if (wsCoreParts.length > 0) {
      if (wantRelated && standaloneRel && hasSeeds) {
        ctes.push(sql`ws_core AS (${joinUnionAllSql(sql, wsCoreParts)})`);
        if (effSurf !== 'related') parts.push(sql`SELECT scope_key, pin_id FROM ws_core`);
        parts.push(
          sql`(SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id
            FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = cs.pin_id
            WHERE cs.last_crawled_at IS NOT NULL AND EXISTS (SELECT 1 FROM ws_core wc WHERE wc.pin_id = cs.pin_id))`
        );
      } else if (effSurf !== 'related') {
        parts.push(...wsCoreParts);
      }
    }
  }
  const unionSql = joinUnionAllSql(sql, parts);
  if (ctes.length === 0) return wrapIfDueOnly(unionSql);
  let cteListSql = ctes[0];
  for (let i = 1; i < ctes.length; i += 1) cteListSql = sql`${cteListSql}, ${ctes[i]}`;
  return wrapIfDueOnly(sql`WITH ${cteListSql} ${unionSql}`);
}
