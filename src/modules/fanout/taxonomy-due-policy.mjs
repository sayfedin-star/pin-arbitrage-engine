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
  'all', 'active_serp', 'displaced_vault', 'newborn', 'related'
]);

const CANONICAL_SURFACE_SET = new Set(CANONICAL_TAXONOMY_SURFACES);

export function normalizeTaxonomySurface(raw, { defaultSurface = 'all' } = {}) {
  const fallback = CANONICAL_SURFACE_SET.has(defaultSurface) ? defaultSurface : 'all';
  if (raw === undefined || raw === null || raw === '') return { valid: true, surface: fallback, requested: fallback };
  if (typeof raw !== 'string') return { valid: false, surface: null, requested: String(raw) };
  const clean = raw.trim().toLowerCase();
  if (!clean) return { valid: true, surface: fallback, requested: fallback };
  return CANONICAL_SURFACE_SET.has(clean)
    ? { valid: true, surface: clean, requested: clean }
    : { valid: false, surface: null, requested: clean };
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
  const includeRelated = typeof explicitIncludeRelated === 'boolean'
    ? explicitIncludeRelated
    : (typeof fMeta.taxonomy_scope_include_related === 'boolean'
      ? fMeta.taxonomy_scope_include_related
      : normalizeTaxonomyScopeIncludeRelated(ws.taxonomy_scope_include_related, true));
  return {
    refreshDays, annotationCooldownDays, annMappedDays, unmappedRetryDays,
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
  let daysExprSql = refreshDaysSql;
  if (!daysExprSql) {
    const days = Number(refreshDays);
    if (Number.isFinite(days) && days === 0) return sql`tc.filter_key IS NULL`;
    daysExprSql = sql`${(Number.isFinite(days) && days > 0) ? days : 7}`;
  }
  return sql`(tc.filter_key IS NULL OR tc.updated_at IS NULL OR tc.updated_at <= NOW() - make_interval(secs => (CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false' THEN ${effUnmapped} ELSE ${daysExprSql} END)::double precision * 77760.0))`;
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
  return { hasIgnoredPins: f('has_ignored_pins'), hasCrawledSeeds: f('has_crawled_seeds'), hasNewbornPins: f('has_newborn_pins'), hasTrackedPins: f('has_tracked_pins'), hasExpansions: f('has_expansions') };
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

function joinSqlList(sql, parts, sepSql) {
  let acc = parts[0];
  for (let i = 1; i < parts.length; i += 1) acc = sql`${acc}${sepSql}${parts[i]}`;
  return acc;
}

function joinUnionAllSql(sql, parts) {
  if (!parts || parts.length === 0) return sql`(SELECT 0::int AS scope_key, NULL::varchar(64) AS pin_id WHERE FALSE)`;
  return joinSqlList(sql, parts, sql` UNION ALL `);
}

function buildFlatSerpKwBranchSql(sql, { scopeKeySql, wid, keywordIds, condSql, notIgnoredSql }) {
  const kwMatchSql = keywordIds.length === 1
    ? sql`ksp.keyword_id = ${keywordIds[0]}`
    : sql`ksp.keyword_id = ANY(${keywordIds}::int[])`;
  const extraCondSql = condSql ? sql`AND ${condSql}` : sql``;
  return sql`(SELECT ${scopeKeySql} AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${kwMatchSql} ${extraCondSql} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`;
}

function parsePositiveIntIds(arr) {
  return Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
}

function buildClusterSeedCandidatesBranchSql(sql, { scopeKeySql, seedMatchSql }) {
  return sql`(SELECT ${scopeKeySql} AS scope_key, cgn.candidate_pin_id AS pin_id FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = cs.pin_id WHERE cs.last_crawled_at IS NOT NULL AND ${seedMatchSql})`;
}

function buildNewbornPinsBranchSql(sql, { scopeKeySql, wid, extraCondSql }) {
  return sql`(SELECT ${scopeKeySql} AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${extraCondSql})`;
}

function buildTrackedPinsBranchSql(sql, { scopeKeySql, wid, folderCondSql, srcCondSql }) {
  return sql`(SELECT ${scopeKeySql} AS scope_key, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ${folderCondSql} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ${srcCondSql})`;
}

function buildGraphSeedCandidatesBranchSql(sql, { scopeKeySql, wid, folderFilterSql }) {
  return sql`(SELECT ${scopeKeySql} AS scope_key, cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') WHERE ${folderFilterSql} AND cpgs.workspace_id = ${wid} AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND cs_c.last_crawled_at IS NOT NULL)))`;
}

export function buildSerpSurfaceConditionSql(sql, surface, { dueForScrapeOnly = false } = {}) {
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump_s');
  if (surface === 'active_serp') {
    return sql`ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) AND EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND ${liveUmpSql})`;
  }
  if (surface === 'displaced_vault') {
    return dueForScrapeOnly
      ? sql`ksp.is_displaced = TRUE AND EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND ${liveUmpSql})`
      : sql`(ksp.is_displaced = TRUE OR EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND NOT ${liveUmpSql}))`;
  }
  return sql`(ksp.is_displaced = TRUE OR ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)`;
}

export async function resolveTaxonomyProbePlan(sql, { wid, fid = null, kid = null, explicitIncludeRelated = undefined } = {}) {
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
      SELECT kf.id AS folder_id, kf.metadata AS folder_meta, ws.extraction_targets AS ws_targets,
             (SELECT COALESCE(ARRAY_AGG(kfi.keyword_id), ARRAY[]::int[]) FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = kf.id) AS folder_keyword_ids,
             ${presenceSql}
      FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid} AND kf.workspace_id = ${wid} AND ${activeFolderFilter} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { active: false, reason: 'inactive_folder' };
    const bare = isBareDueStubRow(row, ['folder_id', 'folder_meta', 'ws_targets']);
    const pol = resolveTaxonomyScopePolicy(bare ? null : row.folder_meta, bare ? null : row.ws_targets, { explicitIncludeRelated });
    const plan = buildSinglePlan(pol, fid, true, readPresenceFlags(row));
    const folderKwIds = parsePositiveIntIds(row.folder_keyword_ids);
    if (folderKwIds !== null) plan.folderKeywordIds = folderKwIds;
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
    const bare = !row || isBareDueStubRow(row, ['ws_targets', 'folder_meta']);
    const pol = resolveTaxonomyScopePolicy(bare ? null : row.folder_meta, bare ? null : row.ws_targets, { explicitIncludeRelated });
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
  const standaloneKeywordIds = parsePositiveIntIds(wsRow?.standalone_keyword_ids);
  const wsPolicy = resolveTaxonomyScopePolicy(null, wsRow?.ws_targets ?? null, { explicitIncludeRelated });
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
    const fPolicy = resolveTaxonomyScopePolicy(fr.folder_meta, wsRow?.ws_targets ?? null, { explicitIncludeRelated });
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
  const [hasIgnored, hasSeeds, hasNewborn, hasTracked] = [p.hasIgnoredPins !== false, p.hasCrawledSeeds !== false, p.hasNewbornPins !== false, p.hasTrackedPins !== false];
  const wantSerp = effSurf === 'all' || effSurf === 'active_serp' || effSurf === 'displaced_vault';
  const wantNewborn = effSurf === 'all' || effSurf === 'newborn';
  const wantRelated = (effSurf === 'all' || effSurf === 'related') && Boolean(plan?.includeRelated);
  const serpCondSql = buildSerpSurfaceConditionSql(sql, effSurf, { dueForScrapeOnly });
  const notIgnoredSql = (kwExpr, pinExpr) => (hasIgnored
    ? sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kwExpr} AND kip.pin_id = ${pinExpr})`
    : sql`TRUE`);
  const wrapIfDueOnly = (innerSql) => (!dueForScrapeOnly ? innerSql
    : sql`SELECT raw_sp.scope_key, raw_sp.pin_id FROM (${innerSql}) raw_sp JOIN universal_master_pins ump_live ON ump_live.pin_id = raw_sp.pin_id WHERE COALESCE(ump_live.is_repin, FALSE) = FALSE AND ${liveMasterPinPredicateSql(sql, 'ump_live')}`);

  if (fid !== null) {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    const hasFolderKws = Array.isArray(plan?.folderKeywordIds);
    const folderSerpBranch = (condSql) => ((!hasFolderKws || plan.folderKeywordIds.length > 0)
      ? (hasFolderKws
        ? buildFlatSerpKwBranchSql(sql, { scopeKeySql: sql`${fid}::int`, wid, keywordIds: plan.folderKeywordIds, condSql, notIgnoredSql })
        : sql`(SELECT ${fid}::int AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} ${condSql ? sql`AND ${condSql}` : sql``} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`)
      : null);
    const serpPart = folderSerpBranch(serpCondSql);
    const nbPart = hasNewborn ? buildNewbornPinsBranchSql(sql, { scopeKeySql: sql`${fid}::int`, wid, extraCondSql: nbOwnSql }) : null;
    const ctpBranch = (srcCondSql) => buildTrackedPinsBranchSql(sql, { scopeKeySql: sql`${fid}::int`, wid, folderCondSql: sql`ctp.folder_id = ${fid}`, srcCondSql });
    const ctpNonRelPart = hasTracked
      ? (effSurf === 'newborn' ? ctpBranch(sql`ctp.source_type = 'newborn'`) : (effSurf === 'all' ? ctpBranch(sql`ctp.source_type IN ('search', 'newborn')`) : null))
      : null;
    const ctpRelPart = (hasTracked && wantRelated) ? ctpBranch(sql`ctp.source_type = 'related'`) : null;

    if (!wantRelated) {
      return wrapIfDueOnly(joinUnionAllSql(sql, [
        ...(wantSerp && serpPart ? [serpPart] : []),
        ...(wantNewborn && nbPart ? [nbPart] : []),
        ...(ctpNonRelPart ? [ctpNonRelPart] : [])
      ]));
    }

    const seedCoreParts = [
      ...(folderSerpBranch(null) ? [folderSerpBranch(null)] : []),
      ...(nbPart ? [nbPart] : []),
      ...(hasTracked ? [ctpBranch(sql`ctp.source_type IN ('search', 'newborn')`)] : [])
    ];
    const relParts = [...(ctpRelPart ? [ctpRelPart] : [])];
    if (hasSeeds) {
      relParts.push(
        buildGraphSeedCandidatesBranchSql(sql, { scopeKeySql: sql`${fid}::int`, wid, folderFilterSql: sql`cpgs.folder_id = ${fid}` }),
        buildClusterSeedCandidatesBranchSql(sql, { scopeKeySql: sql`${fid}::int`, seedMatchSql: sql`EXISTS (SELECT 1 FROM seed_core sc WHERE sc.pin_id = cs.pin_id)` })
      );
    }
    const outParts = effSurf === 'related' ? relParts : [sql`SELECT scope_key, pin_id FROM seed_core`, ...relParts];
    return wrapIfDueOnly(sql`WITH seed_core AS (${joinUnionAllSql(sql, seedCoreParts)}) ${joinUnionAllSql(sql, outParts)}`);
  }

  if (kid !== null) {
    const serpPart = buildFlatSerpKwBranchSql(sql, { scopeKeySql: sql`0::int`, wid, keywordIds: [kid], condSql: serpCondSql, notIgnoredSql });
    const nbPart = hasNewborn ? buildNewbornPinsBranchSql(sql, { scopeKeySql: sql`0::int`, wid, extraCondSql: sql`wnp.source_keyword_id = ${kid}` }) : null;
    if (!wantRelated) return wrapIfDueOnly(joinUnionAllSql(sql, [...(wantSerp ? [serpPart] : []), ...(wantNewborn && nbPart ? [nbPart] : [])]));
    const kwSeedParts = [buildFlatSerpKwBranchSql(sql, { scopeKeySql: sql`0::int`, wid, keywordIds: [kid], condSql: null, notIgnoredSql }), ...(nbPart ? [nbPart] : [])];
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
        ? buildFlatSerpKwBranchSql(sql, { scopeKeySql: sql`${folderIds[0]}::int`, wid, keywordIds: plan.activeFolderKeywordIds, condSql: fSerpCond, notIgnoredSql })
        : sql`(SELECT kfi.folder_id AS scope_key, ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ANY(${folderIds}::int[]) AND ${fSerpCond} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if ((wantNewborn || wantRelated) && hasNewborn) {
      fCoreParts.push(sql`(SELECT COALESCE(wnp.folder_id, kfi_n.folder_id) AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp LEFT JOIN keyword_folder_items kfi_n ON wnp.folder_id IS NULL AND kfi_n.workspace_id = ${wid} AND kfi_n.keyword_id = wnp.source_keyword_id AND kfi_n.folder_id = ANY(${folderIds}::int[]) WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (wnp.folder_id = ANY(${folderIds}::int[]) OR kfi_n.folder_id IS NOT NULL) AND NOT COALESCE(jsonb_typeof(wnp.metadata) = 'object' AND jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array' AND ((wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(COALESCE(wnp.folder_id, kfi_n.folder_id)) OR (wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(COALESCE(wnp.folder_id, kfi_n.folder_id)::text)), FALSE))`);
    }
    if (hasTracked && (effSurf === 'all' || effSurf === 'newborn' || effSurf === 'related')) {
      const ctpSrcCond = effSurf === 'newborn' ? sql`ctp.source_type = 'newborn'` : sql`ctp.source_type IN ('search', 'newborn')`;
      if (effSurf !== 'related' || hasSeeds) {
        fCoreParts.push(buildTrackedPinsBranchSql(sql, { scopeKeySql: sql`ctp.folder_id`, wid, folderCondSql: sql`ctp.folder_id = ANY(${folderIds}::int[])`, srcCondSql: ctpSrcCond }));
      }
    }
    const useFolderRelated = wantRelated && relatedFolderIds.length > 0;
    const fRelParts = [];
    if (useFolderRelated && hasTracked) {
      fRelParts.push(buildTrackedPinsBranchSql(sql, { scopeKeySql: sql`ctp.folder_id`, wid, folderCondSql: sql`ctp.folder_id = ANY(${relatedFolderIds}::int[])`, srcCondSql: sql`ctp.source_type = 'related'` }));
    }
    if (useFolderRelated && hasSeeds) {
      ctes.push(sql`f_core AS (${joinUnionAllSql(sql, fCoreParts)})`);
      fRelParts.push(
        buildGraphSeedCandidatesBranchSql(sql, { scopeKeySql: sql`cpgs.folder_id`, wid, folderFilterSql: sql`cpgs.folder_id = ANY(${relatedFolderIds}::int[])` }),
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
        ? buildFlatSerpKwBranchSql(sql, { scopeKeySql: sql`0::int`, wid, keywordIds: plan.standaloneKeywordIds, condSql: wsSerpCond, notIgnoredSql })
        : sql`(SELECT 0::int AS scope_key, ksp.pin_id FROM workspace_keywords wk JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND ${wsSerpCond} AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)})`);
    }
    if ((wantNewborn || (wantRelated && standaloneRel)) && hasNewborn) {
      wsCoreParts.push(buildNewbornPinsBranchSql(sql, { scopeKeySql: sql`0::int`, wid, extraCondSql: sql`wnp.folder_id IS NULL` }));
    }
    if (wsCoreParts.length > 0) {
      if (wantRelated && standaloneRel && hasSeeds) {
        ctes.push(sql`ws_core AS (${joinUnionAllSql(sql, wsCoreParts)})`);
        if (effSurf !== 'related') parts.push(sql`SELECT scope_key, pin_id FROM ws_core`);
        parts.push(buildClusterSeedCandidatesBranchSql(sql, {
          scopeKeySql: sql`0::int`,
          seedMatchSql: sql`EXISTS (SELECT 1 FROM ws_core wc WHERE wc.pin_id = cs.pin_id)`
        }));
      } else if (effSurf !== 'related') {
        parts.push(...wsCoreParts);
      }
    }
  }
  const unionSql = joinUnionAllSql(sql, parts);
  if (ctes.length === 0) return wrapIfDueOnly(unionSql);
  return wrapIfDueOnly(sql`WITH ${joinSqlList(sql, ctes, sql`, `)} ${unionSql}`);
}
