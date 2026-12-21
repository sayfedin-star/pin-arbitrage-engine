/**
 * scripts/lib/taxonomy-set-based-queries.mjs
 *
 * Single set-based Stage-0 SQL query replacing the sequential `for (const scope of scopes)`
 * loop across all active campaign, workspace-standalone, and keyword scopes (`<= 280 NL`).
 * Preserves pure 5-surface topic isolation (zero creators, promoted ads, or watchlist),
 * single-pass annotation extraction, and strict `Tier 1 -> Tier 2 -> Tier 3 -> Tier 4` ordering.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { liveMasterPinPredicateSql, rawJsonbAnnotationTermsSql } from '../../src/lib/live-pin-sql.mjs';
import { interestSlugPgExprSql, slugifyInterestTerm } from '../../src/domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../src/domain/normalizers.mjs';
import { normalizeTaxonomyAnnotationCooldownDays } from '../../src/modules/workspaces/context.mjs';
import {
  normalizeTaxonomySurface,
  pickMinActiveRefreshDays,
  buildTaxonomyPreLimitDueFilterSql,
  isTaxonomyCandidateDue
} from '../../src/modules/fanout/taxonomy-due-policy.mjs';
import { clampInt } from './fleet-matrix.mjs';

const normalizeCountry = (raw, fallback = 'US') => {
  const cc = String(raw || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(cc)) return cc;
  const fb = String(fallback || 'US').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(fb) ? fb : 'US';
};

function joinSqlBranches(sql, branches, emptySql) {
  if (!branches || branches.length === 0) return emptySql;
  let acc = branches[0];
  for (let i = 1; i < branches.length; i += 1) acc = sql`${acc} UNION ALL ${branches[i]}`;
  return acc;
}

function buildScopeInputs(scopes, { isAutomatedDue, minAnnotationPins }) {
  return scopes.map((scope, idx) => {
    const refreshDays = Number.isFinite(Number(scope.refreshDays)) ? Number(scope.refreshDays) : 7;
    const annotationCooldownDays = normalizeTaxonomyAnnotationCooldownDays(scope.annotationCooldownDays, 60);
    const unmappedRetryDays = Number(scope.unmappedRetryDays ?? 30) || 30;
    const annMappedDays = refreshDays === 0 ? 0 : Math.max(refreshDays > 0 ? refreshDays : 7, annotationCooldownDays);
    const effectiveMinPins = clampInt(
      isAutomatedDue ? (minAnnotationPins ?? scope.minAnnotationPins ?? 1) : (minAnnotationPins ?? 1),
      1, 1
    );
    const normSurf = normalizeTaxonomySurface(scope.surface || 'all');
    if (!normSurf.valid) {
      throw Object.assign(new Error(`Invalid taxonomy surface "${normSurf.requested}".`), { status: 400 });
    }
    return {
      scope_idx: idx,
      kind: scope.kind,
      workspace_id: Number(scope.workspaceId),
      folder_id: scope.folderId ? Number(scope.folderId) : null,
      keyword_id: scope.keywordId ? Number(scope.keywordId) : null,
      keyword_lower: String(scope.keywordText || '').trim().toLowerCase(),
      refresh_days: refreshDays,
      ann_mapped_days: annMappedDays,
      annotation_cooldown_days: annotationCooldownDays,
      unmapped_retry_days: unmappedRetryDays,
      min_annotation_pins: effectiveMinPins,
      include_related: scope.includeRelated !== false,
      surface: normSurf.surface
    };
  });
}

function buildSetBasedScopedPinsSql(sql, { hasCampaign, hasStandalone, hasKeyword, anyIncludeRelated }) {
  const baseBranches = [];
  if (hasCampaign) {
    baseBranches.push(sql`
      SELECT ss.scope_idx, ss.workspace_id, ss.folder_id, ss.kind, ss.include_related, ksp.pin_id
      FROM scope_specs ss
      JOIN keyword_folder_items kfi ON ss.kind = 'campaign' AND kfi.folder_id = ss.folder_id AND kfi.workspace_id = ss.workspace_id
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ss.workspace_id AND ksp.keyword_id = kfi.keyword_id
      WHERE (
          (ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))
          OR (ksp.is_displaced = TRUE AND NOT EXISTS (
            SELECT 1 FROM campaign_dismissed_pins cdp
            WHERE cdp.workspace_id = ss.workspace_id AND cdp.folder_id = ss.folder_id AND cdp.pin_id = ksp.pin_id
          ))
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ss.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
    `);
    baseBranches.push(sql`
      SELECT ss.scope_idx, ss.workspace_id, ss.folder_id, ss.kind, ss.include_related, wnp.pin_id
      FROM scope_specs ss
      JOIN workspace_newborn_pins wnp ON ss.kind = 'campaign' AND wnp.workspace_id = ss.workspace_id AND COALESCE(wnp.stage, '') <> 'discarded'
        AND (wnp.folder_id = ss.folder_id OR (wnp.folder_id IS NULL AND EXISTS (
          SELECT 1 FROM keyword_folder_items kfi WHERE kfi.folder_id = ss.folder_id AND kfi.workspace_id = ss.workspace_id AND kfi.keyword_id = wnp.source_keyword_id
        )))
      WHERE NOT EXISTS (
        SELECT 1 FROM campaign_dismissed_pins cdp
        WHERE cdp.workspace_id = ss.workspace_id AND cdp.folder_id = ss.folder_id AND cdp.pin_id = wnp.pin_id
      )
    `);
    baseBranches.push(sql`
      SELECT ss.scope_idx, ss.workspace_id, ss.folder_id, ss.kind, ss.include_related, ctp.pin_id
      FROM scope_specs ss
      JOIN campaign_tracked_pins ctp ON ss.kind = 'campaign' AND ctp.workspace_id = ss.workspace_id AND ctp.folder_id = ss.folder_id AND ctp.is_active = TRUE
      WHERE (ss.include_related = TRUE OR ctp.source_type <> 'related')
        AND NOT EXISTS (
          SELECT 1 FROM campaign_dismissed_pins cdp
          WHERE cdp.workspace_id = ss.workspace_id AND cdp.folder_id = ss.folder_id AND cdp.pin_id = ctp.pin_id
        )
    `);
  }
  if (hasStandalone) {
    baseBranches.push(sql`
      SELECT ss.scope_idx, ss.workspace_id, ss.folder_id, ss.kind, ss.include_related, wnp.pin_id
      FROM scope_specs ss
      JOIN workspace_newborn_pins wnp ON ss.kind = 'workspace_standalone' AND wnp.workspace_id = ss.workspace_id
        AND wnp.folder_id IS NULL AND COALESCE(wnp.stage, '') <> 'discarded'
    `);
  }
  if (hasKeyword) {
    baseBranches.push(sql`
      SELECT ss.scope_idx, ss.workspace_id, ss.folder_id, ss.kind, ss.include_related, ksp.pin_id
      FROM scope_specs ss
      JOIN keyword_serp_positions ksp ON ss.kind = 'keyword' AND ksp.workspace_id = ss.workspace_id AND ksp.keyword_id = ss.keyword_id
      WHERE NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ss.workspace_id AND kip.keyword_id = ss.keyword_id AND kip.pin_id = ksp.pin_id
      )
    `);
    baseBranches.push(sql`
      SELECT ss.scope_idx, ss.workspace_id, ss.folder_id, ss.kind, ss.include_related, wnp.pin_id
      FROM scope_specs ss
      JOIN workspace_newborn_pins wnp ON ss.kind = 'keyword' AND wnp.workspace_id = ss.workspace_id AND COALESCE(wnp.stage, '') <> 'discarded'
        AND (wnp.source_keyword_id = ss.keyword_id OR (ss.keyword_lower <> '' AND (
          LOWER(BTRIM(COALESCE(wnp.seed_query, ''))) = ss.keyword_lower
          OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = ss.keyword_lower)
        )))
    `);
  }
  const emptyBase = sql`SELECT NULL::int AS scope_idx, NULL::int AS workspace_id, NULL::int AS folder_id, NULL::text AS kind, FALSE AS include_related, NULL::varchar(64) AS pin_id WHERE FALSE`;
  const baseSql = joinSqlBranches(sql, baseBranches, emptyBase);
  if (!anyIncludeRelated) {
    return { baseSql, relSql: sql`SELECT NULL::int AS scope_idx, NULL::varchar(64) AS pin_id WHERE FALSE` };
  }
  const relBranches = [sql`
    SELECT spb.scope_idx, cgn.candidate_pin_id AS pin_id
    FROM scoped_pins_base spb
    JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = spb.pin_id
    WHERE spb.include_related = TRUE
      AND (
        EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = spb.pin_id AND cs.last_crawled_at IS NOT NULL)
        OR (spb.kind = 'keyword' AND EXISTS (
          SELECT 1 FROM campaign_pin_graph_seeds cpgs
          WHERE cpgs.workspace_id = spb.workspace_id AND cpgs.seed_pin_id = spb.pin_id AND cpgs.status = 'crawled'
        ))
      )
      AND (spb.kind <> 'campaign' OR NOT EXISTS (
        SELECT 1 FROM campaign_dismissed_pins cdp
        WHERE cdp.workspace_id = spb.workspace_id AND cdp.folder_id = spb.folder_id AND cdp.pin_id = cgn.candidate_pin_id
      ))
  `];
  if (hasCampaign) {
    relBranches.push(sql`
      SELECT ss.scope_idx, cgn.candidate_pin_id AS pin_id
      FROM scope_specs ss
      JOIN campaign_pin_graph_seeds cpgs ON ss.kind = 'campaign' AND ss.include_related = TRUE
        AND cpgs.folder_id = ss.folder_id AND cpgs.workspace_id = ss.workspace_id
      JOIN candidate_graph_nodes cgn ON cgn.seed_pin_id = cpgs.seed_pin_id
      WHERE (cpgs.status = 'crawled' OR EXISTS (SELECT 1 FROM cluster_seeds cs WHERE cs.pin_id = cpgs.seed_pin_id AND cs.last_crawled_at IS NOT NULL))
        AND NOT EXISTS (
          SELECT 1 FROM campaign_dismissed_pins cdp
          WHERE cdp.workspace_id = ss.workspace_id AND cdp.folder_id = ss.folder_id AND cdp.pin_id = cgn.candidate_pin_id
        )
    `);
  }
  return { baseSql, relSql: joinSqlBranches(sql, relBranches, sql`SELECT NULL::int AS scope_idx, NULL::varchar(64) AS pin_id WHERE FALSE`) };
}

async function queryCountryScopesSetBased(sql, groupScopes, { effCountry, forceRefresh, isAutomatedDue, minAnnotationPins }) {
  const scopeInputs = buildScopeInputs(groupScopes, { isAutomatedDue, minAnnotationPins });
  const hasCampaign = scopeInputs.some((s) => s.kind === 'campaign');
  const hasStandalone = scopeInputs.some((s) => s.kind === 'workspace_standalone');
  const hasKeyword = scopeInputs.some((s) => s.kind === 'keyword');
  const anyIncludeRelated = scopeInputs.some((s) => s.include_related);

  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const activeSurfaceGuardSql = sql`(${livePinSql} OR (ump.pin_status IN ('archived_404', 'deleted_404') AND jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 0))`;
  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const expSlugSql = interestSlugPgExprSql(sql, 'ke.expanded_term');
  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const rawAnnSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  const { baseSql, relSql } = buildSetBasedScopedPinsSql(sql, { hasCampaign, hasStandalone, hasKeyword, anyIncludeRelated });
  const minUnmappedRetryDays = scopeInputs.reduce(
    (acc, s) => Math.min(acc, s.unmapped_retry_days || 30),
    scopeInputs[0]?.unmapped_retry_days || 30
  );
  const duePrelimFilterSql = buildTaxonomyPreLimitDueFilterSql(sql, {
    forceRefresh: Boolean(forceRefresh),
    refreshDaysSql: sql`NULLIF(CASE WHEN mc.tier >= 3 THEN mc.ann_mapped_days ELSE mc.refresh_days END, 0)`,
    unmappedRetryDays: minUnmappedRetryDays
  });

  const kwBranches = [];
  if (hasCampaign) {
    kwBranches.push(sql`
      SELECT ${kwSlugSql} AS slug, tk.keyword AS term, 1::int AS tier, ss.workspace_id, ss.folder_id, tk.id::int AS keyword_id,
             ss.refresh_days, ss.ann_mapped_days, ss.annotation_cooldown_days, ss.unmapped_retry_days, 0::int AS pin_count, 0::double precision AS velocity_sum, 0::bigint AS max_saves
      FROM scope_specs ss
      JOIN keyword_folder_items kfi ON ss.kind = 'campaign' AND kfi.folder_id = ss.folder_id AND kfi.workspace_id = ss.workspace_id
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    `);
  }
  if (hasKeyword) {
    kwBranches.push(sql`
      SELECT ${kwSlugSql} AS slug, tk.keyword AS term, 1::int AS tier, ss.workspace_id, NULL::int AS folder_id, tk.id::int AS keyword_id,
             ss.refresh_days, ss.ann_mapped_days, ss.annotation_cooldown_days, ss.unmapped_retry_days, 0::int AS pin_count, 0::double precision AS velocity_sum, 0::bigint AS max_saves
      FROM scope_specs ss JOIN tracked_keywords tk ON ss.kind = 'keyword' AND tk.id = ss.keyword_id
    `);
  }
  const emptyCand = sql`SELECT NULL::text AS slug, NULL::text AS term, 1::int AS tier, NULL::int AS workspace_id, NULL::int AS folder_id, NULL::int AS keyword_id, 7::int AS refresh_days, 60::int AS ann_mapped_days, 60::int AS annotation_cooldown_days, 30::int AS unmapped_retry_days, 0::int AS pin_count, 0::double precision AS velocity_sum, 0::bigint AS max_saves WHERE FALSE`;
  const tier1Sql = joinSqlBranches(sql, kwBranches, emptyCand);
  const scopedPinsCte = anyIncludeRelated
    ? sql`SELECT DISTINCT scope_idx, pin_id FROM scoped_pins_base UNION SELECT DISTINCT scope_idx, pin_id FROM (${relSql}) rel_p WHERE rel_p.pin_id IS NOT NULL`
    : sql`SELECT DISTINCT scope_idx, pin_id FROM scoped_pins_base`;

  return await sql`
    WITH scope_specs AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${jsonbParam(sql, scopeInputs)}) AS s(
        scope_idx int, kind text, workspace_id int, folder_id int, keyword_id int, keyword_lower text,
        refresh_days int, ann_mapped_days int, annotation_cooldown_days int, unmapped_retry_days int,
        min_annotation_pins int, include_related boolean, surface text
      )
    ),
    scoped_pins_base AS MATERIALIZED (${baseSql}),
    scoped_pins AS MATERIALIZED (${scopedPinsCte}),
    distinct_pins AS MATERIALIZED (SELECT DISTINCT pin_id FROM scoped_pins WHERE pin_id IS NOT NULL),
    pin_tags AS MATERIALIZED (
      SELECT DISTINCT ON (dp.pin_id, sl.slug_val) dp.pin_id, ump.save_count,
             CASE WHEN ${livePinSql} THEN ump.daily_save_velocity ELSE NULL::double precision END AS live_velocity,
             t.raw_tag, sl.slug_val
      FROM distinct_pins dp JOIN universal_master_pins ump ON ump.pin_id = dp.pin_id
      CROSS JOIN LATERAL ${rawAnnSql} AS t_raw
      CROSS JOIN LATERAL (SELECT LOWER(BTRIM(t_raw.term)) AS raw_tag) t
      CROSS JOIN LATERAL (SELECT ${tagSlugSql} AS slug_val) sl
      WHERE ${activeSurfaceGuardSql} AND t_raw.term IS NOT NULL AND LENGTH(t.raw_tag) >= 2 AND sl.slug_val <> ''
      ORDER BY dp.pin_id, sl.slug_val, LENGTH(t.raw_tag) ASC
    ),
    grouped_tags AS (
      SELECT pt.slug_val AS slug, MIN(pt.raw_tag) AS term,
             CASE WHEN COUNT(DISTINCT sp.pin_id) >= 2 THEN 3 ELSE 4 END::int AS tier,
             ss.workspace_id, ss.folder_id, NULL::int AS keyword_id,
             ss.refresh_days, ss.ann_mapped_days, ss.annotation_cooldown_days, ss.unmapped_retry_days,
             COUNT(DISTINCT sp.pin_id)::int AS pin_count,
             COALESCE(SUM(GREATEST(0, COALESCE(pt.live_velocity, 0))), 0)::double precision AS velocity_sum,
             COALESCE(MAX(pt.save_count), 0)::bigint AS max_saves
      FROM pin_tags pt
      JOIN scoped_pins sp ON sp.pin_id = pt.pin_id
      JOIN scope_specs ss ON ss.scope_idx = sp.scope_idx
      WHERE pt.slug_val <> ''
      GROUP BY sp.scope_idx, pt.slug_val, ss.workspace_id, ss.folder_id, ss.refresh_days,
               ss.ann_mapped_days, ss.annotation_cooldown_days, ss.unmapped_retry_days, ss.min_annotation_pins
      HAVING COUNT(DISTINCT pt.pin_id) >= ss.min_annotation_pins
    ),
    tier2_exp AS (
      SELECT ${expSlugSql} AS slug, ke.expanded_term AS term, 2::int AS tier, ss.workspace_id, ss.folder_id, NULL::int AS keyword_id,
             ss.refresh_days, ss.ann_mapped_days, ss.annotation_cooldown_days, ss.unmapped_retry_days,
             0::int AS pin_count, 0::double precision AS velocity_sum, 0::bigint AS max_saves
      FROM scope_specs ss
      JOIN keyword_expansions ke ON ke.workspace_id = ss.workspace_id AND ke.routing_status <> 'dismissed'
        AND (
          (ss.kind = 'campaign' AND (ke.folder_id = ss.folder_id OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi WHERE kfi.folder_id = ss.folder_id AND kfi.workspace_id = ss.workspace_id AND kfi.keyword_id = ke.seed_keyword_id
          )))
          OR (ss.kind = 'workspace_standalone' AND ke.folder_id IS NULL)
          OR (ss.kind = 'keyword' AND ke.seed_keyword_id = ss.keyword_id)
        )
    ),
    raw_candidates AS (
      ${tier1Sql}
      UNION ALL SELECT * FROM tier2_exp
      UNION ALL SELECT * FROM grouped_tags
    ),
    merged_candidates AS (
      SELECT rc.slug, MIN(rc.tier)::int AS tier,
             (ARRAY_AGG(rc.term ORDER BY rc.tier ASC, rc.pin_count DESC, rc.velocity_sum DESC, rc.max_saves DESC, LENGTH(rc.term) ASC))[1] AS term,
             CASE WHEN COUNT(DISTINCT rc.workspace_id) = 1 THEN MIN(rc.workspace_id)::int ELSE NULL::int END AS workspace_id,
             COALESCE(ARRAY_REMOVE(ARRAY_AGG(DISTINCT rc.folder_id), NULL), ARRAY[]::int[]) AS folder_ids,
             MIN(rc.keyword_id)::int AS keyword_id,
             COALESCE(MIN(NULLIF(rc.refresh_days, 0)), 0)::int AS refresh_days,
             COALESCE(MIN(NULLIF(rc.ann_mapped_days, 0)), 0)::int AS ann_mapped_days,
             MIN(rc.annotation_cooldown_days)::int AS annotation_cooldown_days,
             MIN(rc.unmapped_retry_days)::int AS unmapped_retry_days,
             MAX(rc.pin_count)::int AS pin_count, MAX(rc.velocity_sum)::double precision AS velocity_sum, MAX(rc.max_saves)::bigint AS max_saves
      FROM raw_candidates rc
      WHERE rc.slug IS NOT NULL AND LENGTH(rc.slug) >= 2
      GROUP BY rc.slug
    ),
    candidate_totals AS (SELECT COUNT(*)::int AS total_candidates FROM merged_candidates),
    due_prelim AS (
      SELECT mc.*, pit.mapped AS pit_mapped, pit.updated_at AS pit_updated_at
      FROM merged_candidates mc
      LEFT JOIN pinterest_interest_taxonomy pit ON pit.country = ${effCountry} AND pit.slug = mc.slug
      WHERE ${duePrelimFilterSql}
    )
    SELECT ct.total_candidates, dp.slug, dp.term, dp.tier, dp.workspace_id, dp.folder_ids, dp.keyword_id,
           dp.refresh_days, dp.ann_mapped_days, dp.annotation_cooldown_days, dp.unmapped_retry_days,
           dp.pin_count, dp.velocity_sum, dp.max_saves, dp.pit_mapped, dp.pit_updated_at
    FROM candidate_totals ct
    LEFT JOIN due_prelim dp ON TRUE
    ORDER BY dp.tier ASC NULLS LAST, (dp.pin_count >= 2) DESC NULLS LAST,
             dp.pin_count DESC NULLS LAST, dp.velocity_sum DESC NULLS LAST,
             dp.max_saves DESC NULLS LAST, dp.slug ASC NULLS LAST;`;
}

/**
 * Executes 1 set-based Stage-0 SQL query across all active non-cluster scopes (per distinct country),
 * applying exact `[0.90, 1.10]` slug-jitter freshness evaluation and strict `Tier 1 -> 4` ordering.
 */
export async function collectAllScopesTermsSetBased(sql, scopes = [], {
  forceRefresh = false, isAutomatedDue = false, minAnnotationPins = null, fallbackCountry = 'US'
} = {}) {
  const byCountry = new Map();
  for (const s of (Array.isArray(scopes) ? scopes : [])) {
    const cc = normalizeCountry(s.country || fallbackCountry);
    if (!byCountry.has(cc)) byCountry.set(cc, []);
    byCountry.get(cc).push(s);
  }
  const mergedBySlug = new Map();
  let totalCandidates = 0;
  let dueAfterFilter = 0;

  for (const [effCountry, groupScopes] of byCountry.entries()) {
    const rows = await queryCountryScopesSetBased(sql, groupScopes, {
      effCountry, forceRefresh, isAutomatedDue, minAnnotationPins
    });
    const list = Array.isArray(rows) ? rows : [];
    const sqlTotal = Number(list[0]?.total_candidates || 0);
    let seenInGroup = 0;
    for (const r of list) {
      const rawTerm = toSafePrimitiveString(r?.term || r?.slug).trim();
      const slug = slugifyInterestTerm(rawTerm) || String(r?.slug || '').trim();
      if (!slug || slug.length < 2) continue;
      seenInGroup += 1;
      const tier = Math.max(1, Math.min(4, Math.trunc(Number(r.tier || (Number(r.pin_count || 0) >= 2 ? 3 : 1)))));
      const refreshDays = Number.isFinite(Number(r.refresh_days)) ? Number(r.refresh_days) : 7;
      const annMappedDays = Number.isFinite(Number(r.ann_mapped_days)) ? Number(r.ann_mapped_days) : 60;
      const unmappedRetryDays = Number(r.unmapped_retry_days ?? 30) || 30;
      const hasPit = r.pit_mapped === true || r.pit_mapped === false || Boolean(r.pit_updated_at);
      const isDue = isTaxonomyCandidateDue({
        updatedAt: hasPit ? r.pit_updated_at : null,
        mapped: r.pit_mapped !== false,
        slug,
        refreshDays: tier >= 3 ? annMappedDays : refreshDays,
        unmappedRetryDays,
        forceRefresh,
        applyJitter: isAutomatedDue
      });
      if (!isDue) continue;
      const cleanTerm = decodeHtmlEntities(rawTerm).replace(/\s+/g, ' ').trim() || rawTerm || slug;
      const fids = Array.isArray(r.folder_ids) ? r.folder_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
      const item = {
        slug, term: cleanTerm, tier,
        workspaceId: r.workspace_id != null ? Number(r.workspace_id) : null,
        folderId: fids.length === 1 ? fids[0] : null,
        folderIds: fids,
        ...(r.keyword_id != null ? { keywordId: Number(r.keyword_id) } : {}),
        country: effCountry, refreshDays,
        annotationCooldownDays: Number(r.annotation_cooldown_days ?? 60) || 60,
        unmappedRetryDays,
        pinCount: Number(r.pin_count || 0),
        velocitySum: Number(r.velocity_sum || 0),
        maxSaves: Number(r.max_saves || 0)
      };
      const prev = mergedBySlug.get(slug);
      if (!prev) { mergedBySlug.set(slug, item); dueAfterFilter += 1; continue; }
      prev.tier = Math.min(prev.tier, item.tier);
      if (prev.workspaceId !== item.workspaceId) prev.workspaceId = null;
      prev.refreshDays = pickMinActiveRefreshDays(prev.refreshDays, item.refreshDays);
      prev.annotationCooldownDays = Math.min(prev.annotationCooldownDays || 60, item.annotationCooldownDays || 60);
      prev.unmappedRetryDays = Math.min(prev.unmappedRetryDays || 30, item.unmappedRetryDays || 30);
      prev.pinCount = Math.max(prev.pinCount || 0, item.pinCount || 0);
      prev.velocitySum = Math.max(prev.velocitySum || 0, item.velocitySum || 0);
      prev.maxSaves = Math.max(prev.maxSaves || 0, item.maxSaves || 0);
      for (const fid of fids) if (!prev.folderIds.includes(fid)) prev.folderIds.push(fid);
    }
    totalCandidates += Math.max(sqlTotal, seenInGroup);
  }
  const ordered = Array.from(mergedBySlug.values()).sort((a, b) => (
    (a.tier - b.tier) || ((b.pinCount >= 2 ? 1 : 0) - (a.pinCount >= 2 ? 1 : 0)) ||
    ((b.pinCount || 0) - (a.pinCount || 0)) || ((b.velocitySum || 0) - (a.velocitySum || 0)) ||
    ((b.maxSaves || 0) - (a.maxSaves || 0)) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
  ));
  return { ordered, totalCandidates, freshSkipped: Math.max(0, totalCandidates - dueAfterFilter) };
}
