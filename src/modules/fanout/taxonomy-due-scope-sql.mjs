/**
 * src/modules/fanout/taxonomy-due-scope-sql.mjs
 *
 * K1-Unified Topic-Pure 5-Surface Pin-Universe Builder for Prong 3 (`taxonomy-harvester`),
 * honoring `taxonomy_scope_include_related` ONLY for Taxonomy, purging legacy
 * `dismissed_folder_ids` onto `campaign_dismissed_pins`, preserving annotated-tombstone
 * 404 Taxonomy coverage while `dueForScrapeOnly: true` scrapes live-only, and skipping
 * empty-table branches / scanning flat `keyword_serp_positions` when workspace presence permits
 * (`< 230 LOC`).
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { buildCampaignNotDismissedPinSql } from '../workspaces/campaign-dismissals-sql.mjs';

const CANONICAL_TAXONOMY_SURFACES = Object.freeze([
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

function joinSqlList(sql, parts, sepSql) {
  let acc = parts[0];
  for (let i = 1; i < parts.length; i += 1) acc = sql`${acc}${sepSql}${parts[i]}`;
  return acc;
}

function joinUnionAllSql(sql, parts) {
  if (!parts || parts.length === 0) return sql`(SELECT 0::int AS scope_key, NULL::varchar(64) AS pin_id WHERE FALSE)`;
  return joinSqlList(sql, parts, sql` UNION ALL `);
}

function buildFlatSerpKwBranchSql(sql, { scopeKeySql, wid, keywordIds, condSql, notIgnoredSql, notDismissedSql = null }) {
  if (!Array.isArray(keywordIds) || keywordIds.length === 0) {
    return sql`(SELECT 0::int AS scope_key, NULL::varchar(64) AS pin_id WHERE FALSE)`;
  }
  const kwMatchSql = keywordIds.length === 1
    ? sql`ksp.keyword_id = ${keywordIds[0]}`
    : sql`ksp.keyword_id = ANY(${keywordIds}::int[])`;
  const extraCondSql = condSql ? sql`AND ${condSql}` : sql``;
  const dismissedSql = notDismissedSql ? sql`AND ${notDismissedSql}` : sql``;
  return sql`(SELECT ${scopeKeySql} AS scope_key, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${kwMatchSql} ${extraCondSql} AND ${notIgnoredSql(sql`ksp.keyword_id`, sql`ksp.pin_id`)} ${dismissedSql})`;
}

export function buildSerpSurfaceConditionSql(sql, surface, { dueForScrapeOnly = false } = {}) {
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump_s');
  if (surface === 'active_serp') {
    return sql`ksp.is_displaced = FALSE AND EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND ${liveUmpSql})`;
  }
  if (surface === 'displaced_vault') {
    return dueForScrapeOnly
      ? sql`ksp.is_displaced = TRUE AND EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND ${liveUmpSql})`
      : sql`(ksp.is_displaced = TRUE OR EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = ksp.pin_id AND NOT ${liveUmpSql}))`;
  }
  return sql`ksp.is_displaced IN (FALSE, TRUE)`;
}

function buildK1CampaignScopeSql(sql, {
  wid, fid = null, scopedFoldersCte = null, effSurf, wantRelated, dueForScrapeOnly, skipOpts
}) {
  const baseOpts = { wid, ...skipOpts, ...(fid !== null ? { fid } : { scopedFoldersCte }) };
  const wrapK1 = (unionSql) => sql`(WITH membership_union AS MATERIALIZED (${unionSql}) SELECT k1.folder_id AS scope_key, k1.pin_id FROM membership_union k1)`;

  if (effSurf === 'active_serp') {
    const unionSql = buildCampaignPinMembershipUnionSql(sql, { ...baseOpts, surface: 'active_serp', includeRelated: false, includeTrackedSearch: false });
    return sql`(WITH membership_union AS MATERIALIZED (${unionSql}) SELECT k1.folder_id AS scope_key, k1.pin_id FROM membership_union k1 JOIN universal_master_pins ump_live ON ump_live.pin_id = k1.pin_id WHERE ${liveMasterPinPredicateSql(sql, 'ump_live')})`;
  }
  if (effSurf === 'displaced_vault') {
    if (dueForScrapeOnly) {
      const unionSql = buildCampaignPinMembershipUnionSql(sql, { ...baseOpts, surface: 'displaced_vault', includeRelated: false, includeTrackedSearch: false });
      return sql`(WITH membership_union AS MATERIALIZED (${unionSql}) SELECT k1.folder_id AS scope_key, k1.pin_id FROM membership_union k1 JOIN universal_master_pins ump_live ON ump_live.pin_id = k1.pin_id WHERE ${liveMasterPinPredicateSql(sql, 'ump_live')})`;
    }
    const unionSql = buildCampaignPinMembershipUnionSql(sql, { ...baseOpts, surface: 'all', includeRelated: false, includeTrackedSearch: false, skipNewborn: true, skipTracked: true });
    const liveS = liveMasterPinPredicateSql(sql, 'ump_s');
    return sql`(WITH membership_union AS MATERIALIZED (${unionSql}) SELECT k1.folder_id AS scope_key, k1.pin_id FROM membership_union k1 WHERE k1.surface_name = 'displaced_vault' OR (k1.surface_name = 'active_serp' AND EXISTS (SELECT 1 FROM universal_master_pins ump_s WHERE ump_s.pin_id = k1.pin_id AND NOT (${liveS}))))`;
  }
  if (effSurf === 'newborn') {
    return wrapK1(buildCampaignPinMembershipUnionSql(sql, { ...baseOpts, surface: 'newborn', includeRelated: false, includeTrackedSearch: false }));
  }
  if (effSurf === 'related') {
    if (!wantRelated) return sql`(SELECT 0::int AS scope_key, NULL::varchar(64) AS pin_id WHERE FALSE)`;
    return wrapK1(buildCampaignPinMembershipUnionSql(sql, { ...baseOpts, surface: 'related', includeRelated: true, includeTrackedSearch: false }));
  }
  return wrapK1(buildCampaignPinMembershipUnionSql(sql, { ...baseOpts, surface: 'all', includeRelated: wantRelated, includeTrackedSearch: true }));
}

export function buildTaxonomyProbePinsSql(sql, { wid, fid = null, kid = null, plan, surface = 'all', dueForScrapeOnly = false } = {}) {
  const normSurf = normalizeTaxonomySurface(surface);
  if (!normSurf.valid) {
    throw Object.assign(new Error(`Invalid taxonomy surface "${normSurf.requested}".`), { status: 400 });
  }
  const effSurf = normSurf.surface;
  const p = plan?.presence || {};
  const [hasIgnored, hasDismissed, hasSeeds, hasNewborn, hasTracked] = [
    p.hasIgnoredPins !== false,
    p.hasDismissedPins !== false,
    p.hasCrawledSeeds !== false,
    p.hasNewbornPins !== false,
    p.hasTrackedPins !== false
  ];
  const skipOpts = {
    skipIgnoredPins: !hasIgnored,
    skipDismissed: !hasDismissed,
    skipNewborn: !hasNewborn,
    skipTracked: !hasTracked,
    skipRelatedSeeds: !hasSeeds
  };
  const wantSerp = effSurf === 'all' || effSurf === 'active_serp' || effSurf === 'displaced_vault';
  const wantNewborn = effSurf === 'all' || effSurf === 'newborn';
  const wantRelated = (effSurf === 'all' || effSurf === 'related') && Boolean(plan?.includeRelated);
  const serpCondSql = buildSerpSurfaceConditionSql(sql, effSurf, { dueForScrapeOnly });
  const notIgnoredSql = (kwExpr, pinExpr) => (hasIgnored
    ? sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kwExpr} AND kip.pin_id = ${pinExpr})`
    : sql`TRUE`);
  const wrapIfDueOnly = (innerSql) => (!dueForScrapeOnly ? innerSql
    : sql`SELECT raw_sp.scope_key, raw_sp.pin_id FROM (${innerSql}) raw_sp JOIN universal_master_pins ump_live ON ump_live.pin_id = raw_sp.pin_id WHERE ${liveMasterPinPredicateSql(sql, 'ump_live')}`);

  if (fid !== null) {
    if (Array.isArray(plan?.folderKeywordIds) && !hasNewborn && !hasTracked && (!wantRelated || !hasSeeds)) {
      if (effSurf === 'newborn' || effSurf === 'related') {
        return sql`(SELECT 0::int AS scope_key, NULL::varchar(64) AS pin_id WHERE FALSE)`;
      }
      const notDism = (effSurf === 'displaced_vault' || effSurf === 'all') && hasDismissed
        ? (effSurf === 'displaced_vault' && dueForScrapeOnly
          ? buildCampaignNotDismissedPinSql(sql, { workspaceId: wid, folderId: fid, pinIdExpr: 'ksp.pin_id' })
          : sql`(ksp.is_displaced = FALSE OR ${buildCampaignNotDismissedPinSql(sql, { workspaceId: wid, folderId: fid, pinIdExpr: 'ksp.pin_id' })})`)
        : null;
      return wrapIfDueOnly(buildFlatSerpKwBranchSql(sql, {
        scopeKeySql: sql`${fid}::int`,
        wid,
        keywordIds: plan.folderKeywordIds,
        condSql: serpCondSql,
        notIgnoredSql,
        notDismissedSql: notDism
      }));
    }
    const campaignSql = buildK1CampaignScopeSql(sql, { wid, fid, effSurf, wantRelated, dueForScrapeOnly, skipOpts });
    return (dueForScrapeOnly && effSurf !== 'active_serp' && effSurf !== 'displaced_vault')
      ? wrapIfDueOnly(campaignSql)
      : campaignSql;
  }

  if (kid !== null) {
    const serpPart = buildFlatSerpKwBranchSql(sql, { scopeKeySql: sql`0::int`, wid, keywordIds: [kid], condSql: serpCondSql, notIgnoredSql });
    const nbPart = hasNewborn
      ? sql`(SELECT 0::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND wnp.source_keyword_id = ${kid})`
      : null;
    if (!wantRelated) return wrapIfDueOnly(joinUnionAllSql(sql, [...(wantSerp ? [serpPart] : []), ...(wantNewborn && nbPart ? [nbPart] : [])]));
    const kwSeedParts = [buildFlatSerpKwBranchSql(sql, { scopeKeySql: sql`0::int`, wid, keywordIds: [kid], condSql: null, notIgnoredSql }), ...(nbPart ? [nbPart] : [])];
    const relBranch = hasSeeds
      ? sql`(SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id
          FROM (SELECT DISTINCT kc.pin_id FROM kw_core kc
            WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = kc.pin_id AND cs.last_crawled_at IS NOT NULL)
               OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = kc.pin_id AND cpgs.status = 'crawled')) kw_seeds
          JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = kw_seeds.pin_id)`
      : null;
    const outParts = effSurf === 'related' ? (relBranch ? [relBranch] : []) : [sql`SELECT scope_key, pin_id FROM kw_core`, ...(relBranch ? [relBranch] : [])];
    return wrapIfDueOnly(sql`WITH kw_core AS MATERIALIZED (${joinUnionAllSql(sql, kwSeedParts)}) ${joinUnionAllSql(sql, outParts)}`);
  }

  const folderIds = Array.isArray(plan?.activeFolderIds) ? plan.activeFolderIds : [];
  const relatedFolderIds = Array.isArray(plan?.activeFolderRelatedIds)
    ? plan.activeFolderRelatedIds
    : (plan?.includeRelated ? folderIds : []);
  const relatedSet = new Set(relatedFolderIds);
  const nonRelatedFolderIds = folderIds.filter((id) => !relatedSet.has(id));
  const standaloneRel = plan?.standaloneIncludeRelated !== undefined ? Boolean(plan.standaloneIncludeRelated) : Boolean(plan?.includeRelated);
  const ctes = [];
  const parts = [];

  if (folderIds.length > 0) {
    const canUseFlatKwIds = Array.isArray(plan?.activeFolderKeywordIds)
      && (plan.minAnnotationPins ?? 1) <= 1
      && (relatedFolderIds.length === 0 || relatedFolderIds.length === folderIds.length)
      && new Set(Array.from(plan.scopeAnnDaysMap?.values() || [])).size <= 1
      && !hasNewborn
      && !hasTracked
      && (!wantRelated || !hasSeeds)
      && (!hasDismissed || folderIds.length === 1);

    if (canUseFlatKwIds) {
      if (plan.activeFolderKeywordIds.length > 0 && effSurf !== 'newborn' && effSurf !== 'related') {
        const notDism = (effSurf === 'displaced_vault' || effSurf === 'all') && hasDismissed
          ? (effSurf === 'displaced_vault' && dueForScrapeOnly
            ? buildCampaignNotDismissedPinSql(sql, { workspaceId: wid, folderId: folderIds[0], pinIdExpr: 'ksp.pin_id' })
            : sql`(ksp.is_displaced = FALSE OR ${buildCampaignNotDismissedPinSql(sql, { workspaceId: wid, folderId: folderIds[0], pinIdExpr: 'ksp.pin_id' })})`)
          : null;
        parts.push(buildFlatSerpKwBranchSql(sql, {
          scopeKeySql: sql`${folderIds[0]}::int`,
          wid,
          keywordIds: plan.activeFolderKeywordIds,
          condSql: serpCondSql,
          notIgnoredSql,
          notDismissedSql: notDism
        }));
      }
    } else if (wantRelated && relatedFolderIds.length > 0 && nonRelatedFolderIds.length > 0) {
      ctes.push(sql`scoped_rel_folders AS (SELECT UNNEST(${relatedFolderIds}::int[]) AS id)`);
      parts.push(buildK1CampaignScopeSql(sql, { wid, scopedFoldersCte: 'scoped_rel_folders', effSurf, wantRelated: true, dueForScrapeOnly, skipOpts }));
      if (effSurf !== 'related') {
        ctes.push(sql`scoped_norel_folders AS (SELECT UNNEST(${nonRelatedFolderIds}::int[]) AS id)`);
        parts.push(buildK1CampaignScopeSql(sql, { wid, scopedFoldersCte: 'scoped_norel_folders', effSurf, wantRelated: false, dueForScrapeOnly, skipOpts }));
      }
    } else if (effSurf !== 'related' || (wantRelated && relatedFolderIds.length > 0)) {
      const targetFolders = effSurf === 'related' ? relatedFolderIds : folderIds;
      ctes.push(sql`scoped_tax_folders AS (SELECT UNNEST(${targetFolders}::int[]) AS id)`);
      parts.push(buildK1CampaignScopeSql(sql, {
        wid,
        scopedFoldersCte: 'scoped_tax_folders',
        effSurf,
        wantRelated: wantRelated && relatedFolderIds.length > 0,
        dueForScrapeOnly,
        skipOpts
      }));
    }
  }

  if (plan?.includeStandalone) {
    const wsCoreParts = [];
    if ((wantNewborn || (wantRelated && standaloneRel)) && hasNewborn) {
      wsCoreParts.push(sql`(SELECT 0::int AS scope_key, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND wnp.folder_id IS NULL)`);
    }
    if (wsCoreParts.length > 0) {
      if (wantRelated && standaloneRel && hasSeeds) {
        ctes.push(sql`ws_core AS (${joinUnionAllSql(sql, wsCoreParts)})`);
        if (effSurf !== 'related') parts.push(sql`SELECT scope_key, pin_id FROM ws_core`);
        parts.push(sql`(SELECT 0::int AS scope_key, cgn.candidate_pin_id AS pin_id FROM cluster_seeds cs JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cs.pin_id WHERE cs.last_crawled_at IS NOT NULL AND EXISTS (SELECT 1 FROM ws_core wc WHERE wc.pin_id = cs.pin_id))`);
      } else if (effSurf !== 'related') {
        parts.push(...wsCoreParts);
      }
    }
  }

  const unionSql = joinUnionAllSql(sql, parts);
  const fullSql = ctes.length === 0 ? unionSql : sql`WITH ${joinSqlList(sql, ctes, sql`, `)} ${unionSql}`;
  return wrapIfDueOnly(fullSql);
}
