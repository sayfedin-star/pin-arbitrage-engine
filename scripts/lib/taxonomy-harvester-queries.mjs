/**
 * scripts/lib/taxonomy-harvester-queries.mjs
 *
 * Zero-Cookie SQL Scope Resolution, Topic-Pure 5-Surface Priority Term Collection (up to 5,000),
 * Set-Based Domain Table Back-Sync, True Folder Totals & Folder Metadata Stamping (`< 470 LOC`).
 * Canonical 5 pure topic surfaces: `all | active_serp | displaced_vault | newborn | related`.
 * Competitor Creators, Promoted Ads, and Personal Watchlist are 100% purged.
 * Strictly NEVER reads cookie tables or encryption keys.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { activeCampaignFolderFilterSql } from '../../src/lib/sql-guards.mjs';
import { liveMasterPinPredicateSql, rawJsonbAnnotationTermsSql } from '../../src/lib/live-pin-sql.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../src/domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../src/domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import { normalizeTaxonomyAnnotationCooldownDays } from '../../src/modules/workspaces/context.mjs';
import { buildFolderNewbornOwnershipSql } from '../../src/modules/newborn/provenance-sql-helpers.mjs';
import { getInterestTaxonomyCacheEntries, isPgProgrammingError } from '../../src/modules/keywords/trends-cache.mjs';
import { buildCanonicalTaxonomyChain } from '../../src/modules/keywords/taxonomy-service.mjs';
import {
  normalizeTaxonomySurface,
  resolveTaxonomyScopePolicy,
  pickMinActiveRefreshDays,
  buildTaxonomyPreLimitDueFilterSql,
  isTaxonomyCandidateDue,
  buildSerpSurfaceConditionSql
} from '../../src/modules/fanout/taxonomy-due-policy.mjs';

function fnv1a32(str) {
  const s = String(str || ''); let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

function isAutomatedDueMode(cleanMode, triggerSource) {
  return cleanMode === 'scheduled_due' || String(triggerSource || '').trim().toLowerCase() === 'fanout';
}

function joinUnionSql(sql, parts) {
  if (!parts || parts.length === 0) return sql`SELECT NULL::varchar(64) AS pin_id WHERE FALSE`;
  let acc = parts[0];
  for (let i = 1; i < parts.length; i += 1) acc = sql`${acc} UNION ${parts[i]}`;
  return acc;
}

export async function resolveHarvestScopes(sql, { mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, triggerSource = '' } = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const isAutomatedDue = isAutomatedDueMode(cleanMode, triggerSource);
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : null;
  const fid = (Number.isInteger(Number(folderId)) && Number(folderId) > 0) ? Number(folderId) : null;
  const kid = (Number.isInteger(Number(keywordId)) && Number(keywordId) > 0) ? Number(keywordId) : null;
  const activeFilterSql = activeCampaignFolderFilterSql(sql, 'kf');
  const folderActiveGateSql = isAutomatedDue ? activeFilterSql : sql`TRUE`;

  if (cleanMode === 'keyword_sync' && kid) {
    const rows = await sql`
      SELECT tk.id AS keyword_id, tk.keyword, COALESCE(${wid}, wk.workspace_id, 1)::int AS workspace_id, ws.extraction_targets AS ws_targets,
             (SELECT kf.metadata FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}) AND ${folderActiveGateSql} ORDER BY kfi.folder_id ASC LIMIT 1) AS folder_meta
      FROM tracked_keywords tk LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id AND (${wid}::int IS NULL OR wk.workspace_id = ${wid})
      LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(${wid}, wk.workspace_id, 1) WHERE tk.id = ${kid} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { scopes: [], skippedManual: 0 };
    const policy = resolveTaxonomyScopePolicy(row.folder_meta, row.ws_targets);
    if (isAutomatedDue && policy.refreshDays === 0) return { scopes: [], skippedManual: 1 };
    return {
      scopes: [{ kind: 'keyword', workspaceId: Number(row.workspace_id || wid || 1), folderId: null, keywordId: Number(row.keyword_id), keywordText: String(row.keyword || '').trim(), label: `keyword:${row.keyword_id}`, ...policy }],
      skippedManual: 0
    };
  }

  if (cleanMode === 'campaign_sync' && fid) {
    const rows = await sql`
      SELECT kf.id AS folder_id, kf.workspace_id, kf.name, kf.metadata, ws.extraction_targets AS ws_targets
      FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid} AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}) AND ${folderActiveGateSql} LIMIT 1;`;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { scopes: [], skippedManual: 0 };
    const policy = resolveTaxonomyScopePolicy(row.metadata, row.ws_targets);
    if (isAutomatedDue && policy.refreshDays === 0) return { scopes: [], skippedManual: 1 };
    return {
      scopes: [{ kind: 'campaign', workspaceId: Number(row.workspace_id), folderId: Number(row.folder_id), keywordId: null, label: `folder:${row.folder_id}`, ...policy }],
      skippedManual: 0
    };
  }

  const [folderRows, wsRows] = await Promise.all([
    sql`SELECT kf.id AS folder_id, kf.workspace_id, kf.name, kf.metadata, ws.extraction_targets AS ws_targets
        FROM keyword_folders kf LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
        WHERE (${wid}::int IS NULL OR kf.workspace_id = ${wid}) AND ${activeFilterSql} ORDER BY kf.workspace_id ASC, kf.id ASC;`,
    sql`SELECT w.id AS workspace_id, ws.extraction_targets AS ws_targets FROM workspaces w LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
        WHERE (${wid}::int IS NULL OR w.id = ${wid}) AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = w.id AND wk.is_active = TRUE
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = w.id AND kfi.keyword_id = wk.keyword_id))
          OR EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.workspace_id = w.id AND ke.folder_id IS NULL AND ke.routing_status <> 'dismissed')
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = w.id AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded')
        ) ORDER BY w.id ASC;`
  ]);

  const scopes = []; let skippedManual = 0;
  for (const r of (Array.isArray(folderRows) ? folderRows : [])) {
    const policy = resolveTaxonomyScopePolicy(r.metadata, r.ws_targets);
    if (isAutomatedDue && policy.refreshDays === 0) { skippedManual += 1; continue; }
    scopes.push({ kind: 'campaign', workspaceId: Number(r.workspace_id), folderId: Number(r.folder_id), keywordId: null, label: `folder:${r.folder_id}`, ...policy });
  }
  for (const w of (Array.isArray(wsRows) ? wsRows : [])) {
    const policy = resolveTaxonomyScopePolicy(null, w.ws_targets);
    if (isAutomatedDue && policy.refreshDays === 0) { skippedManual += 1; continue; }
    scopes.push({ kind: 'workspace_standalone', workspaceId: Number(w.workspace_id), folderId: null, keywordId: null, label: `ws:${w.workspace_id}:standalone`, ...policy });
  }
  return { scopes, skippedManual };
}

export function buildScopePinsUnionSql(sql, scope) {
  const { kind, workspaceId: wid, folderId: fid, keywordId: kid, keywordText = '', includeRelated = true, surface = 'all' } = scope;
  const normSurf = normalizeTaxonomySurface(surface);
  if (!normSurf.valid) {
    throw Object.assign(new Error(`Invalid taxonomy surface "${normSurf.requested}".`), { status: 400 });
  }
  const effSurf = normSurf.surface;
  const wantSerp = effSurf === 'all' || effSurf === 'active_serp' || effSurf === 'displaced_vault';
  const wantNewborn = effSurf === 'all' || effSurf === 'newborn';
  const wantRelated = (effSurf === 'all' || effSurf === 'related') && includeRelated !== false;
  const serpWhereSql = buildSerpSurfaceConditionSql(sql, effSurf);

  if (kind === 'keyword' && kid) {
    const lowerKw = String(keywordText || '').trim().toLowerCase();
    const nbMatchSql = lowerKw
      ? sql`(wnp.source_keyword_id = ${kid} OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = ${lowerKw}) OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ${lowerKw}))`
      : sql`wnp.source_keyword_id = ${kid}`;
    const serpPart = sql`SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND ${serpWhereSql} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)`;
    const nbPart = sql`SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbMatchSql}`;
    if (!wantRelated) {
      return joinUnionSql(sql, [...(wantSerp ? [serpPart] : []), ...(wantNewborn ? [nbPart] : [])]);
    }
    const seedCoreSql = joinUnionSql(sql, [
      sql`SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ksp.keyword_id = ${kid} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ${kid} AND kip.pin_id = ksp.pin_id)`,
      nbPart
    ]);
    const relPart = sql`SELECT cgn.candidate_pin_id AS pin_id FROM (${seedCoreSql}) kw_seeds JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = kw_seeds.pin_id WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = kw_seeds.pin_id AND cs.last_crawled_at IS NOT NULL) OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id IN (kw_seeds.pin_id, 'seed:' || kw_seeds.pin_id) AND cpgs.status = 'crawled')`;
    return effSurf === 'related' ? relPart : joinUnionSql(sql, [seedCoreSql, relPart]);
  }

  if (kind === 'campaign' && fid) {
    const nbOwnSql = buildFolderNewbornOwnershipSql(sql, wid, fid);
    const serpPart = sql`SELECT ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND ${serpWhereSql} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
    const nbPart = sql`SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND ${nbOwnSql}`;
    const ctpNbPart = sql`SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'newborn'`;
    const ctpNonRelPart = sql`SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type IN ('search', 'newborn')`;
    if (!wantRelated) {
      const parts = [];
      if (wantSerp) parts.push(serpPart);
      if (wantNewborn) parts.push(nbPart, effSurf === 'newborn' ? ctpNbPart : ctpNonRelPart);
      return joinUnionSql(sql, parts);
    }
    const seedCoreSql = joinUnionSql(sql, [
      sql`SELECT ksp.pin_id FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`,
      nbPart,
      ctpNonRelPart
    ]);
    const relParts = [
      sql`SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.source_type = 'related'`,
      sql`SELECT cgn.candidate_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') WHERE cpgs.folder_id = ${fid} AND cpgs.workspace_id = ${wid} AND (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs_c WHERE cs_c.pin_id = REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '') AND cs_c.last_crawled_at IS NOT NULL))`,
      sql`SELECT cgn.candidate_pin_id AS pin_id FROM (${seedCoreSql}) camp_seeds JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = camp_seeds.pin_id WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = camp_seeds.pin_id AND cs.last_crawled_at IS NOT NULL)`
    ];
    return effSurf === 'related' ? joinUnionSql(sql, relParts) : joinUnionSql(sql, [seedCoreSql, ...relParts]);
  }

  const wsSerpPart = sql`SELECT ksp.pin_id FROM workspace_keywords wk JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND ${serpWhereSql} AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  const wsNbPart = sql`SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded'`;
  if (!wantRelated) {
    return joinUnionSql(sql, [...(wantSerp ? [wsSerpPart] : []), ...(wantNewborn ? [wsNbPart] : [])]);
  }
  const wsSeedCoreSql = joinUnionSql(sql, [
    sql`SELECT ksp.pin_id FROM workspace_keywords wk JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`,
    wsNbPart
  ]);
  const wsRelPart = sql`SELECT cgn.candidate_pin_id AS pin_id FROM (${wsSeedCoreSql}) ws_seeds JOIN candidate_graph_nodes cgn ON REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '') = ws_seeds.pin_id WHERE EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = ws_seeds.pin_id AND cs.last_crawled_at IS NOT NULL)`;
  return effSurf === 'related' ? wsRelPart : joinUnionSql(sql, [wsSeedCoreSql, wsRelPart]);
}

export async function collectPriorityTermsForScope(sql, scope, { forceRefresh = false, limit = 5000, mode = null, triggerSource = '', minAnnotationPins = null } = {}) {
  const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 5000));
  const cleanMode = String(mode || '').trim().toLowerCase();
  const isAutomatedDue = isAutomatedDueMode(cleanMode, triggerSource);
  const effectiveMinPins = isAutomatedDue ? Math.max(1, Number(minAnnotationPins ?? scope.minAnnotationPins ?? 1) || 1) : Math.max(1, Number(minAnnotationPins ?? 1) || 1);
  const refreshDays = Number.isFinite(Number(scope.refreshDays)) ? Number(scope.refreshDays) : 7;
  const annotationCooldownDays = normalizeTaxonomyAnnotationCooldownDays(scope.annotationCooldownDays, 60);
  const unmappedRetryDays = Number(scope.unmappedRetryDays ?? 30) || 30;
  const annMappedDays = refreshDays === 0 ? 0 : Math.max(refreshDays > 0 ? refreshDays : 7, annotationCooldownDays);
  const annUnmappedDays = unmappedRetryDays;

  const { kind, workspaceId: wid, folderId: fid, keywordId: kid } = scope;
  const normSurf = normalizeTaxonomySurface(scope.surface || 'all');
  if (!normSurf.valid) {
    throw Object.assign(new Error(`Invalid taxonomy surface "${normSurf.requested}".`), { status: 400 });
  }
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const activeSurfaceGuardSql = normSurf.surface === 'active_serp' ? sql` AND ${livePinSql}` : sql``;
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  const scopePinsSql = buildScopePinsUnionSql(sql, { ...scope, surface: normSurf.surface });
  const activeDueSql = buildTaxonomyPreLimitDueFilterSql(sql, { forceRefresh, refreshDays, unmappedRetryDays });
  const annDueSql = buildTaxonomyPreLimitDueFilterSql(sql, { forceRefresh, refreshDays: annMappedDays, unmappedRetryDays: annUnmappedDays });
  const expLimit = Math.max(400, Math.min(5000, safeLimit * 2));
  const annLimit = Math.max(1500, Math.min(5000, safeLimit * 2));

  const kwPromise = kind === 'keyword' && kid
    ? sql`SELECT id, keyword AS term FROM tracked_keywords WHERE id = ${kid};`
    : (kind === 'campaign' && fid
      ? sql`SELECT tk.id, tk.keyword AS term FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} ORDER BY tk.search_volume DESC NULLS LAST, tk.id ASC;`
      : sql`SELECT tk.id, tk.keyword AS term FROM workspace_keywords wk JOIN tracked_keywords tk ON tk.id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id) ORDER BY tk.id ASC;`);

  const expPromise = kind === 'keyword' && kid
    ? sql`SELECT ke.expanded_term AS term FROM keyword_expansions ke LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = LOWER(TRIM(${expSlugSql})) WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed' AND ${activeDueSql} ORDER BY ke.expansion_score DESC LIMIT ${expLimit};`
    : (kind === 'campaign' && fid
      ? sql`SELECT ke.expanded_term AS term FROM keyword_expansions ke LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = LOWER(TRIM(${expSlugSql})) WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed' AND (ke.folder_id = ${fid} OR ke.seed_keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fid} AND workspace_id = ${wid})) AND ${activeDueSql} ORDER BY ke.expansion_score DESC LIMIT ${expLimit};`
      : sql`SELECT ke.expanded_term AS term FROM keyword_expansions ke LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = LOWER(TRIM(${expSlugSql})) WHERE ke.workspace_id = ${wid} AND ke.folder_id IS NULL AND ke.routing_status <> 'dismissed' AND ${activeDueSql} ORDER BY ke.expansion_score DESC LIMIT ${expLimit};`);

  const annPromise = sql`
    WITH scoped_pins AS (${scopePinsSql}),
    pin_tags AS (
      SELECT DISTINCT ON (sp.pin_id, sl.slug_val) sp.pin_id, ump.save_count,
             CASE WHEN ${livePinSql} THEN ump.daily_save_velocity ELSE NULL::double precision END AS live_velocity,
             t.raw_tag, sl.slug_val
      FROM scoped_pins sp JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      CROSS JOIN LATERAL ${rawAnnTermsSql} AS t_raw
      CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
      CROSS JOIN LATERAL (SELECT ${tagSlugSql} AS slug_val) sl
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE${activeSurfaceGuardSql} AND t_raw.term IS NOT NULL AND LENGTH(t.raw_tag) >= 2 AND sl.slug_val <> ''
      ORDER BY sp.pin_id, sl.slug_val, LENGTH(t.raw_tag) ASC
    ),
    grouped_tags AS (
      SELECT slug_val AS slug, MIN(raw_tag) AS term, COUNT(DISTINCT pin_id)::int AS pin_count,
             COALESCE(SUM(GREATEST(0, COALESCE(live_velocity, 0))), 0)::double precision AS velocity_sum, COALESCE(MAX(save_count), 0)::bigint AS max_saves
      FROM pin_tags WHERE slug_val <> '' GROUP BY slug_val HAVING COUNT(DISTINCT pin_id) >= ${effectiveMinPins}
    )
    SELECT gt.slug, gt.term, gt.pin_count, gt.velocity_sum, gt.max_saves
    FROM grouped_tags gt LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = LOWER(TRIM(gt.slug))
    WHERE ${annDueSql}
    ORDER BY (gt.pin_count >= 2) DESC, CASE WHEN gt.pin_count >= 2 THEN gt.pin_count ELSE 0 END DESC,
             CASE WHEN gt.pin_count >= 2 THEN gt.velocity_sum ELSE 0 END DESC, gt.max_saves DESC LIMIT ${annLimit};`;

  const [kwRows, expRows, annRows] = await Promise.all([kwPromise, expPromise, annPromise]);
  const bySlug = new Map();
  const addCandidate = (rawTerm, tier, meta = {}) => {
    const rawStr = toSafePrimitiveString(rawTerm).trim();
    const slug = slugifyInterestTerm(rawStr);
    if (!slug || slug.length < 2 || bySlug.has(slug)) return;
    const clean = decodeHtmlEntities(rawStr).replace(/\s+/g, ' ').trim() || rawStr;
    bySlug.set(slug, { slug, term: clean, tier, workspaceId: wid, folderId: fid ?? null, refreshDays, annotationCooldownDays, unmappedRetryDays, pinCount: 0, velocitySum: 0, maxSaves: 0, ...meta });
  };
  for (const r of (Array.isArray(kwRows) ? kwRows : [])) addCandidate(r.term, 1, { keywordId: r.id });
  for (const r of (Array.isArray(expRows) ? expRows : [])) addCandidate(r.term, 2);
  for (const r of (Array.isArray(annRows) ? annRows : [])) {
    const pinCount = Number(r.pin_count || 0);
    if (pinCount < effectiveMinPins) continue;
    addCandidate(r.term || r.slug, pinCount >= 2 ? 3 : 4, { pinCount, velocitySum: Number(r.velocity_sum || 0), maxSaves: Number(r.max_saves || 0) });
  }

  const allCandidates = Array.from(bySlug.values());
  const existingMap = allCandidates.length > 0 ? await getInterestTaxonomyCacheEntries(sql, allCandidates.map((c) => c.slug), { country: 'US' }) : new Map();
  const due = []; let freshSkipped = 0;
  for (const cand of allCandidates) {
    const cached = existingMap.get(cand.slug);
    const isAnn = cand.tier >= 3;
    const isDue = isTaxonomyCandidateDue({
      updatedAt: cached?.hit ? cached.updated_at : null,
      mapped: cached?.payload?.mapped !== false,
      slug: cand.slug,
      refreshDays: isAnn ? annMappedDays : refreshDays,
      unmappedRetryDays: isAnn ? annUnmappedDays : unmappedRetryDays,
      forceRefresh,
      applyJitter: isAutomatedDue
    });
    if (!isDue) { freshSkipped += 1; continue; }
    due.push(cand);
    if (due.length >= safeLimit) break;
  }
  return { due, totalCandidates: allCandidates.length, freshSkipped };
}

export async function collectShardedGlobalDueTerms(sql, { mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, forceRefresh = false, maxTerms = null, triggerSource = '', workerIndex = 0, workerTotal = 1 } = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase() || 'scheduled_due';
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  const { scopes, skippedManual } = await resolveHarvestScopes(sql, { mode: cleanMode, workspaceId, folderId, keywordId, triggerSource });
  if (scopes.length === 0) return { scopes: [], skippedManual, totalCandidates: 0, freshSkipped: 0, globalDueCount: 0, shardDue: [], workerIndex: safeIndex, workerTotal: safeTotal };

  const hasExplicitMax = maxTerms !== null && maxTerms !== undefined && maxTerms !== '' && Number.isFinite(Number(maxTerms)) && Number(maxTerms) > 0;
  const wsDailyLimits = new Map();
  for (const s of scopes) if (!wsDailyLimits.has(s.workspaceId)) wsDailyLimits.set(s.workspaceId, s.dailyHarvestLimit || 1500);
  const isCampaignSync = cleanMode === 'campaign_sync';
  const isKeywordSync = cleanMode === 'keyword_sync';
  const defaultBudget = isCampaignSync ? 5000 : (isKeywordSync ? (scopes[0]?.interactiveSyncLimit || 5000) : Math.min(5000, Array.from(wsDailyLimits.values()).reduce((acc, n) => acc + n, 0) || 1500));
  const globalBudget = hasExplicitMax ? Math.max(1, Math.min(5000, Math.trunc(Number(maxTerms)))) : Math.max(1, Math.min(5000, defaultBudget));

  const mergedBySlug = new Map(); let totalCandidates = 0; let freshSkipped = 0;
  for (const scope of scopes) {
    const scopeLimit = hasExplicitMax ? globalBudget : Math.min(globalBudget, isCampaignSync ? 5000 : (isKeywordSync ? (scope.interactiveSyncLimit || 5000) : (scope.dailyHarvestLimit || 1500)));
    const collected = await collectPriorityTermsForScope(sql, scope, { forceRefresh, limit: scopeLimit, mode: cleanMode, triggerSource });
    totalCandidates += collected.totalCandidates; freshSkipped += collected.freshSkipped;
    for (const item of collected.due) {
      const prev = mergedBySlug.get(item.slug);
      if (!prev) { mergedBySlug.set(item.slug, { ...item, folderIds: scope.folderId ? [scope.folderId] : [] }); continue; }
      prev.tier = Math.min(prev.tier, item.tier);
      if (prev.workspaceId !== item.workspaceId) prev.workspaceId = null;
      prev.refreshDays = pickMinActiveRefreshDays(prev.refreshDays, item.refreshDays);
      prev.annotationCooldownDays = Math.min(prev.annotationCooldownDays || 60, item.annotationCooldownDays || 60);
      prev.unmappedRetryDays = Math.min(prev.unmappedRetryDays || 30, item.unmappedRetryDays || 30);
      prev.pinCount = Math.max(prev.pinCount || 0, item.pinCount || 0);
      prev.velocitySum = Math.max(prev.velocitySum || 0, item.velocitySum || 0);
      prev.maxSaves = Math.max(prev.maxSaves || 0, item.maxSaves || 0);
      if (scope.folderId && !prev.folderIds.includes(scope.folderId)) prev.folderIds.push(scope.folderId);
    }
  }

  const ordered = Array.from(mergedBySlug.values()).sort((a, b) => (
    (a.tier - b.tier) || ((b.pinCount >= 2 ? 1 : 0) - (a.pinCount >= 2 ? 1 : 0)) ||
    ((b.pinCount || 0) - (a.pinCount || 0)) || ((b.velocitySum || 0) - (a.velocitySum || 0)) ||
    ((b.maxSaves || 0) - (a.maxSaves || 0)) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
  )).slice(0, globalBudget);
  const shardDue = safeTotal === 1 ? ordered : ordered.filter((item) => (fnv1a32(item.slug) % safeTotal) === safeIndex);
  return { scopes, skippedManual, totalCandidates, freshSkipped, globalDueCount: ordered.length, shardDue, workerIndex: safeIndex, workerTotal: safeTotal };
}

function buildDomainSyncPayload({ slug, term, mappedData, workspaceId = null } = {}) {
  const interestId = toSafePrimitiveString(mappedData?.interest_id || mappedData?.id || '').trim() || null;
  const rawVol = mappedData?.internal_search_count !== undefined ? mappedData.internal_search_count : mappedData?.search_volume;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0) ? Math.round(Number(rawVol)) : null;
  const vol = (parsedVol === 0 && mappedData?.has_explicit_volume !== true) ? null : parsedVol;
  const ideaUrl = sanitizeHttpUrl(toSafePrimitiveString(mappedData?.canonical_url || ''), { pinterestBase: true }) || null;
  const rawCrumbs = Array.isArray(mappedData?.seo_breadcrumb_links) && mappedData.seo_breadcrumb_links.length > 0 ? mappedData.seo_breadcrumb_links : (Array.isArray(mappedData?.seo_breadcrumbs) ? mappedData.seo_breadcrumbs : []);
  const chain = buildCanonicalTaxonomyChain(rawCrumbs, { keyword: mappedData?.name || term || '', interestId, searchVolume: vol });
  const wid = (Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0) ? Number(workspaceId) : null;
  return { slug: String(slug || '').trim(), vol, interestId, ideaUrl, chain, wid };
}

export async function syncMappedTaxonomyToDomainTables(sql, { slug, term, mappedData, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !slug || !mappedData) return { keywordsUpdated: 0, expansionsUpdated: 0 };
  const p = buildDomainSyncPayload({ slug, term, mappedData, workspaceId });
  const kwSlugSql = interestSlugPgExprSql(sql, 'keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'expanded_term');
  try {
    const chainParam = jsonbParam(sql, p.chain);
    const [kwRes, expRes] = await Promise.all([
      sql`UPDATE tracked_keywords
          SET search_volume = COALESCE(${p.vol}, search_volume), interest_id = COALESCE(${p.interestId}, interest_id),
              seo_breadcrumbs = CASE WHEN ${p.chain.length > 0} THEN ${chainParam} ELSE seo_breadcrumbs END,
              taxonomy_checked_at = NOW(), updated_at = NOW()
          WHERE ${kwSlugSql} = ${p.slug}
            AND (COALESCE(${p.vol}, search_volume) IS DISTINCT FROM search_volume OR COALESCE(${p.interestId}, interest_id) IS DISTINCT FROM interest_id
              OR (CASE WHEN ${p.chain.length > 0} THEN ${chainParam} ELSE seo_breadcrumbs END) IS DISTINCT FROM seo_breadcrumbs
              OR taxonomy_checked_at IS NULL OR taxonomy_checked_at <= NOW() - INTERVAL '15 minutes')
          RETURNING id;`,
      sql`UPDATE keyword_expansions
          SET search_volume = COALESCE(${p.vol}, search_volume), interest_id = COALESCE(${p.interestId}, interest_id),
              idea_url = COALESCE(${p.ideaUrl}, idea_url), has_taxonomy = TRUE, updated_at = NOW()
          WHERE ${expSlugSql} = ${p.slug} AND (${p.wid}::int IS NULL OR workspace_id = ${p.wid})
            AND (COALESCE(${p.vol}, search_volume) IS DISTINCT FROM search_volume OR COALESCE(${p.interestId}, interest_id) IS DISTINCT FROM interest_id
              OR COALESCE(${p.ideaUrl}, idea_url) IS DISTINCT FROM idea_url OR has_taxonomy IS DISTINCT FROM TRUE)
          RETURNING id;`
    ]);
    return { keywordsUpdated: Array.isArray(kwRes) ? kwRes.length : 0, expansionsUpdated: Array.isArray(expRes) ? expRes.length : 0 };
  } catch (err) { if (isPgProgrammingError(err)) throw err; return { keywordsUpdated: 0, expansionsUpdated: 0 }; }
}

export async function syncMappedTaxonomyBatchToDomainTables(sql, mappedItems = [], { workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(mappedItems) || mappedItems.length === 0) return { keywordsUpdated: 0, expansionsUpdated: 0 };
  const bySlug = new Map();
  for (const item of mappedItems) {
    if (!item?.slug || !item?.mappedData) continue;
    const p = buildDomainSyncPayload({ ...item, workspaceId: item.workspaceId ?? workspaceId });
    if (p.slug) bySlug.set(p.slug, p);
  }
  if (bySlug.size === 0) return { keywordsUpdated: 0, expansionsUpdated: 0 };
  const sorted = Array.from(bySlug.values()).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const kwRows = sorted.map((p) => ({ slug: p.slug, search_volume: p.vol, interest_id: p.interestId, seo_breadcrumbs: p.chain.length > 0 ? p.chain : null }));
  const expRows = sorted.map((p) => ({ slug: p.slug, search_volume: p.vol, interest_id: p.interestId, idea_url: p.ideaUrl, workspace_id: p.wid }));
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  try {
    const [kwRes, expRes] = await Promise.all([
      sql`WITH incoming AS (
            SELECT slug, search_volume, interest_id, seo_breadcrumbs
            FROM jsonb_to_recordset(${jsonbParam(sql, kwRows)}) AS r(slug text, search_volume bigint, interest_id text, seo_breadcrumbs jsonb)
          )
          UPDATE tracked_keywords tk
          SET search_volume = COALESCE(inc.search_volume, tk.search_volume), interest_id = COALESCE(inc.interest_id, tk.interest_id),
              seo_breadcrumbs = CASE WHEN inc.seo_breadcrumbs IS NOT NULL AND jsonb_array_length(inc.seo_breadcrumbs) > 0 THEN inc.seo_breadcrumbs ELSE tk.seo_breadcrumbs END,
              taxonomy_checked_at = NOW(), updated_at = NOW()
          FROM incoming inc
          WHERE ${kwSlugSql} = inc.slug
            AND (COALESCE(inc.search_volume, tk.search_volume) IS DISTINCT FROM tk.search_volume OR COALESCE(inc.interest_id, tk.interest_id) IS DISTINCT FROM tk.interest_id
              OR (CASE WHEN inc.seo_breadcrumbs IS NOT NULL AND jsonb_array_length(inc.seo_breadcrumbs) > 0 THEN inc.seo_breadcrumbs ELSE tk.seo_breadcrumbs END) IS DISTINCT FROM tk.seo_breadcrumbs
              OR tk.taxonomy_checked_at IS NULL OR tk.taxonomy_checked_at <= NOW() - INTERVAL '15 minutes')
          RETURNING tk.id;`,
      sql`WITH incoming AS (
            SELECT slug, search_volume, interest_id, idea_url, workspace_id
            FROM jsonb_to_recordset(${jsonbParam(sql, expRows)}) AS r(slug text, search_volume bigint, interest_id text, idea_url text, workspace_id integer)
          )
          UPDATE keyword_expansions ke
          SET search_volume = COALESCE(inc.search_volume, ke.search_volume), interest_id = COALESCE(inc.interest_id, ke.interest_id),
              idea_url = COALESCE(inc.idea_url, ke.idea_url), has_taxonomy = TRUE, updated_at = NOW()
          FROM incoming inc
          WHERE ${expSlugSql} = inc.slug AND (inc.workspace_id IS NULL OR ke.workspace_id = inc.workspace_id)
            AND (COALESCE(inc.search_volume, ke.search_volume) IS DISTINCT FROM ke.search_volume OR COALESCE(inc.interest_id, ke.interest_id) IS DISTINCT FROM ke.interest_id
              OR COALESCE(inc.idea_url, ke.idea_url) IS DISTINCT FROM ke.idea_url OR ke.has_taxonomy IS DISTINCT FROM TRUE)
          RETURNING ke.id;`
    ]);
    return { keywordsUpdated: Array.isArray(kwRes) ? kwRes.length : 0, expansionsUpdated: Array.isArray(expRes) ? expRes.length : 0 };
  } catch (err) { if (isPgProgrammingError(err)) throw err; return { keywordsUpdated: 0, expansionsUpdated: 0 }; }
}

export async function queryFolderTaxonomyTotals(sql, { workspaceId, folderId, includeRelated = true, surface = 'all' } = {}) {
  const wid = Number(workspaceId); const fid = Number(folderId);
  const empty = { total: 0, mapped: 0, standalone: 0, unmapped: 0, pending: 0 };
  if (typeof sql !== 'function' || !Number.isInteger(wid) || wid <= 0 || !Number.isInteger(fid) || fid <= 0) return empty;
  const normSurf = normalizeTaxonomySurface(surface);
  if (!normSurf.valid) {
    throw Object.assign(new Error(`Invalid taxonomy surface "${normSurf.requested}".`), { status: 400 });
  }
  const scopePinsSql = buildScopePinsUnionSql(sql, { kind: 'campaign', workspaceId: wid, folderId: fid, includeRelated, surface: normSurf.surface });
  const activeGuardSql = normSurf.surface === 'active_serp' ? sql` AND ${liveMasterPinPredicateSql(sql, 'ump')}` : sql``;
  const rawAnnTermsSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const firstCrumbSlugSql = interestSlugPgExprSql(sql, "COALESCE(tc.payload->'seo_breadcrumb_links'->0->>'name', tc.payload->'seo_breadcrumbs'->0->>'name', tc.payload->'seo_breadcrumbs'->>0, '')");
  const rows = await sql`
    WITH scoped_pins AS (${scopePinsSql}),
    all_slugs AS (
      SELECT ${kwSlugSql} AS slug FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
      UNION SELECT ${expSlugSql} AS slug FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.routing_status <> 'dismissed'
        AND (ke.folder_id = ${fid} OR ke.seed_keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fid} AND workspace_id = ${wid}))
      UNION SELECT DISTINCT ${tagSlugSql} AS slug FROM scoped_pins sp JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
        CROSS JOIN LATERAL ${rawAnnTermsSql} AS t_raw
        CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE${activeGuardSql} AND t_raw.term IS NOT NULL AND LENGTH(t.raw_tag) >= 2
    ),
    valid_slugs AS (SELECT DISTINCT slug FROM all_slugs WHERE LENGTH(slug) >= 2),
    classified AS (
      SELECT vs.slug, (tc.filter_key IS NULL) AS is_pending,
             (tc.filter_key IS NOT NULL AND LOWER(COALESCE(tc.payload->>'mapped', 'false')) = 'false') AS is_unmapped,
             (tc.filter_key IS NOT NULL AND LOWER(COALESCE(tc.payload->>'mapped', 'false')) <> 'false') AS is_mapped,
             CASE WHEN tc.filter_key IS NULL OR LOWER(COALESCE(tc.payload->>'mapped', 'false')) = 'false' THEN FALSE
                  WHEN COALESCE(CASE WHEN jsonb_typeof(tc.payload->'seo_breadcrumb_links') = 'array' AND jsonb_array_length(tc.payload->'seo_breadcrumb_links') > 0 THEN jsonb_array_length(tc.payload->'seo_breadcrumb_links')
                                     WHEN jsonb_typeof(tc.payload->'seo_breadcrumbs') = 'array' THEN jsonb_array_length(tc.payload->'seo_breadcrumbs') ELSE 0 END, 0) = 0 THEN TRUE
                  WHEN COALESCE(CASE WHEN jsonb_typeof(tc.payload->'seo_breadcrumb_links') = 'array' AND jsonb_array_length(tc.payload->'seo_breadcrumb_links') > 0 THEN jsonb_array_length(tc.payload->'seo_breadcrumb_links')
                                     WHEN jsonb_typeof(tc.payload->'seo_breadcrumbs') = 'array' THEN jsonb_array_length(tc.payload->'seo_breadcrumbs') ELSE 0 END, 0) = 1 THEN (${firstCrumbSlugSql} = vs.slug)
                  ELSE FALSE END AS is_standalone
      FROM valid_slugs vs LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = LOWER(TRIM(vs.slug))
    )
    SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_mapped)::int AS mapped, COUNT(*) FILTER (WHERE is_standalone)::int AS standalone,
           COUNT(*) FILTER (WHERE is_unmapped)::int AS unmapped, COUNT(*) FILTER (WHERE is_pending)::int AS pending FROM classified;`;
  const r = Array.isArray(rows) ? rows[0] : null;
  return { total: Number(r?.total || 0), mapped: Number(r?.mapped || 0), standalone: Number(r?.standalone || 0), unmapped: Number(r?.unmapped || 0), pending: Number(r?.pending || 0) };
}

export async function stampFolderTaxonomySyncMetadata(sql, { workspaceId, folderId, summary = {} } = {}) {
  const wid = Number(workspaceId); const fid = Number(folderId);
  if (typeof sql !== 'function' || !Number.isInteger(wid) || wid <= 0 || !Number.isInteger(fid) || fid <= 0) return false;
  const patch = {
    taxonomy_last_synced_at: new Date().toISOString(),
    taxonomy_sync_summary: {
      processed: Number(summary.processed || 0), mapped: Number(summary.mapped || 0),
      ...(summary.standalone !== undefined ? { standalone: Number(summary.standalone || 0) } : {}),
      unmapped: Number(summary.unmapped || 0),
      ...(summary.pending !== undefined ? { pending: Number(summary.pending || 0) } : {}),
      ...(summary.total !== undefined ? { total: Number(summary.total || 0) } : {}),
      transient_errors: Number(summary.transient_errors || 0), rate_limited: Boolean(summary.rate_limited)
    }
  };
  await sql`UPDATE keyword_folders SET metadata = COALESCE(metadata, '{}'::jsonb) || ${jsonbParam(sql, patch)}, updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
  return true;
}
