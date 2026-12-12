/**
 * src/modules/fanout/fanout-taxonomy-due-sql.mjs
 *
 * Extracted Layer-L4a Taxonomy Due-Probe SQL CTE Builders & Jitter Evaluator
 * (`< 195 LOC`, 0 SCCs) imported by `src/modules/fanout/fanout-due-probes.mjs`.
 */

import {
  liveMasterPinPredicateSql,
  rawJsonbAnnotationTermsSql
} from '../../lib/live-pin-sql.mjs';
import { isTaxonomyCandidateDue } from './taxonomy-due-policy.mjs';

export function buildTaxonomyTermsCteSql(sql, { wid, fid, kid, plan }) {
  const hasExp = plan.presence?.hasExpansions !== false;
  if (fid !== null) {
    const base = sql`(SELECT tk.keyword AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid})`;
    if (!hasExp) return sql`raw_terms AS (${base})`;
    return sql`raw_terms AS (
      ${base}
      UNION ALL (SELECT ke.expanded_term AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.folder_id = ${fid} AND ke.routing_status <> 'dismissed')
      UNION ALL (SELECT ke.expanded_term AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_folder_items kfi2 JOIN keyword_expansions ke ON ke.workspace_id = ${wid} AND ke.folder_id IS NULL AND ke.seed_keyword_id = kfi2.keyword_id WHERE kfi2.workspace_id = ${wid} AND kfi2.folder_id = ${fid} AND ke.routing_status <> 'dismissed')
    )`;
  }
  if (kid !== null) {
    const base = sql`(SELECT tk.keyword AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM tracked_keywords tk WHERE tk.id = ${kid})`;
    if (!hasExp) return sql`raw_terms AS (${base})`;
    return sql`raw_terms AS (
      ${base}
      UNION ALL (SELECT ke.expanded_term AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed')
    )`;
  }
  const wsDays = plan.wsPolicy.refreshDays > 0 ? plan.wsPolicy.refreshDays : plan.minKwRefreshDays;
  const parts = [];
  if (plan.activeFolderIds.length > 0) {
    parts.push(sql`(SELECT tk.keyword AS term, af.refresh_days AS eff_days FROM active_folders af JOIN keyword_folder_items kfi ON kfi.workspace_id = ${wid} AND kfi.folder_id = af.fid JOIN tracked_keywords tk ON tk.id = kfi.keyword_id)`);
    if (hasExp) {
      parts.push(
        sql`(SELECT ke.expanded_term AS term, af.refresh_days AS eff_days FROM active_folders af JOIN keyword_expansions ke ON ke.workspace_id = ${wid} AND ke.folder_id = af.fid AND ke.routing_status <> 'dismissed')`,
        sql`(SELECT ke.expanded_term AS term, af.refresh_days AS eff_days FROM active_folders af JOIN keyword_folder_items kfi2 ON kfi2.workspace_id = ${wid} AND kfi2.folder_id = af.fid JOIN keyword_expansions ke ON ke.workspace_id = ${wid} AND ke.folder_id IS NULL AND ke.seed_keyword_id = kfi2.keyword_id AND ke.routing_status <> 'dismissed')`
      );
    }
  }
  if (plan.includeStandalone) {
    if (!Array.isArray(plan.standaloneKeywordIds) || plan.standaloneKeywordIds.length > 0) {
      parts.push(Array.isArray(plan.standaloneKeywordIds)
        ? (plan.standaloneKeywordIds.length === 1
          ? sql`(SELECT tk.keyword AS term, ${wsDays}::int AS eff_days FROM tracked_keywords tk WHERE tk.id = ${plan.standaloneKeywordIds[0]})`
          : sql`(SELECT tk.keyword AS term, ${wsDays}::int AS eff_days FROM tracked_keywords tk WHERE tk.id = ANY(${plan.standaloneKeywordIds}::int[]))`)
        : sql`(SELECT tk.keyword AS term, ${wsDays}::int AS eff_days FROM workspace_keywords wk JOIN tracked_keywords tk ON tk.id = wk.keyword_id WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id))`);
    }
    if (hasExp) {
      parts.push(sql`(SELECT ke.expanded_term AS term, ${wsDays}::int AS eff_days FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.folder_id IS NULL AND ke.routing_status <> 'dismissed')`);
    }
  }
  let unionSql = parts.length > 0 ? parts[0] : sql`(SELECT NULL::varchar(255) AS term, ${wsDays}::int AS eff_days WHERE FALSE)`;
  for (let i = 1; i < parts.length; i += 1) unionSql = sql`${unionSql} UNION ALL ${parts[i]}`;
  return sql`
    active_folders AS (SELECT f.fid, f.refresh_days FROM unnest(${plan.activeFolderIds}::int[], ${plan.activeFolderRefreshDays}::int[]) AS f(fid, refresh_days)),
    raw_terms AS (${unionSql})`;
}

export function buildTaxonomyAnnSlugsCtesSql(sql, { scopePinsSql, annScopeKeys, annScopeDays, plan, tagSlugSql }) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true });
  const daaRawAnnSql = rawJsonbAnnotationTermsSql(sql, 'daa.visual_annotations');
  const uniqueDays = Array.from(new Set(annScopeDays.map((d) => Number(d) || plan.minAnnMappedDays)));

  if (plan.minAnnotationPins > 1) {
    return sql`
      scoped_pins AS (${scopePinsSql}),
      scope_days AS (SELECT sd_u.scope_key, sd_u.ann_days FROM unnest(${annScopeKeys}::int[], ${annScopeDays}::int[]) AS sd_u(scope_key, ann_days)),
      distinct_scope_pins AS (SELECT DISTINCT sp.scope_key, sp.pin_id FROM scoped_pins sp),
      scope_ann_arrays AS MATERIALIZED (
        SELECT dsp.scope_key, ump.visual_annotations, COUNT(*)::int AS pin_cnt
        FROM distinct_scope_pins dsp
        JOIN universal_master_pins ump ON ump.pin_id = dsp.pin_id
        WHERE ump.is_repin IS NOT TRUE AND ${livePinSql} AND ump.visual_annotations IS NOT NULL
        GROUP BY dsp.scope_key, ump.visual_annotations
      ),
      distinct_ann_arrays AS MATERIALIZED (
        SELECT DISTINCT saa.visual_annotations FROM scope_ann_arrays saa
        WHERE jsonb_typeof(saa.visual_annotations) = 'array' AND saa.visual_annotations <> '[]'::jsonb
      ),
      array_raw_tags AS MATERIALIZED (
        SELECT DISTINCT daa.visual_annotations, LOWER(BTRIM(tag_txt.term)) AS raw_tag
        FROM distinct_ann_arrays daa CROSS JOIN LATERAL ${daaRawAnnSql} AS tag_txt
        WHERE tag_txt.term IS NOT NULL AND LENGTH(BTRIM(tag_txt.term)) >= 2
      ),
      distinct_raw_tags AS MATERIALIZED (SELECT DISTINCT art.raw_tag FROM array_raw_tags art),
      raw_tag_slugs AS MATERIALIZED (SELECT drt.raw_tag, ${tagSlugSql} AS slug_val FROM distinct_raw_tags drt),
      array_slugs AS MATERIALIZED (
        SELECT DISTINCT art.visual_annotations, rts.slug_val
        FROM array_raw_tags art JOIN raw_tag_slugs rts ON rts.raw_tag = art.raw_tag AND LENGTH(rts.slug_val) >= 2
      ),
      ann_slugs AS MATERIALIZED (
        SELECT asl.slug_val AS slug, MIN(COALESCE(sd.ann_days, ${plan.minAnnMappedDays}::int))::int AS eff_days
        FROM scope_ann_arrays saa
        JOIN array_slugs asl ON asl.visual_annotations = saa.visual_annotations
        LEFT JOIN scope_days sd ON sd.scope_key = saa.scope_key
        GROUP BY saa.scope_key, asl.slug_val
        HAVING SUM(saa.pin_cnt) >= ${plan.minAnnotationPins}
      )`;
  }

  if (uniqueDays.length <= 1) {
    const uniformDays = uniqueDays[0] || plan.minAnnMappedDays;
    return sql`
      scoped_pins AS (${scopePinsSql}),
      distinct_ann_arrays AS MATERIALIZED (
        SELECT ump.visual_annotations, ${uniformDays}::int AS eff_days
        FROM scoped_pins sp
        JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
        WHERE ump.is_repin IS NOT TRUE AND ${livePinSql} AND ump.visual_annotations IS NOT NULL
        GROUP BY ump.visual_annotations
      ),
      distinct_raw_tags AS MATERIALIZED (
        SELECT LOWER(BTRIM(tag_txt.term)) AS raw_tag, MIN(daa.eff_days)::int AS eff_days
        FROM distinct_ann_arrays daa CROSS JOIN LATERAL ${daaRawAnnSql} AS tag_txt
        WHERE jsonb_typeof(daa.visual_annotations) = 'array' AND daa.visual_annotations <> '[]'::jsonb
          AND tag_txt.term IS NOT NULL AND LENGTH(BTRIM(tag_txt.term)) >= 2
        GROUP BY 1
      ),
      tag_slugs AS MATERIALIZED (SELECT ${tagSlugSql} AS slug_val, drt.eff_days FROM distinct_raw_tags drt),
      ann_slugs AS MATERIALIZED (
        SELECT tgs.slug_val AS slug, MIN(tgs.eff_days)::int AS eff_days
        FROM tag_slugs tgs WHERE LENGTH(tgs.slug_val) >= 2 GROUP BY tgs.slug_val
      )`;
  }

  return sql`
    scoped_pins AS (${scopePinsSql}),
    scope_days AS (SELECT sd_u.scope_key, sd_u.ann_days FROM unnest(${annScopeKeys}::int[], ${annScopeDays}::int[]) AS sd_u(scope_key, ann_days)),
    distinct_ann_arrays AS MATERIALIZED (
      SELECT ump.visual_annotations, MIN(COALESCE(sd.ann_days, ${plan.minAnnMappedDays}::int))::int AS eff_days
      FROM scoped_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      LEFT JOIN scope_days sd ON sd.scope_key = sp.scope_key
      WHERE ump.is_repin IS NOT TRUE AND ${livePinSql} AND ump.visual_annotations IS NOT NULL
      GROUP BY ump.visual_annotations
    ),
    distinct_raw_tags AS MATERIALIZED (
      SELECT LOWER(BTRIM(tag_txt.term)) AS raw_tag, MIN(daa.eff_days)::int AS eff_days
      FROM distinct_ann_arrays daa CROSS JOIN LATERAL ${daaRawAnnSql} AS tag_txt
      WHERE jsonb_typeof(daa.visual_annotations) = 'array' AND daa.visual_annotations <> '[]'::jsonb
        AND tag_txt.term IS NOT NULL AND LENGTH(BTRIM(tag_txt.term)) >= 2
      GROUP BY 1
    ),
    tag_slugs AS MATERIALIZED (SELECT ${tagSlugSql} AS slug_val, drt.eff_days FROM distinct_raw_tags drt),
    ann_slugs AS MATERIALIZED (
      SELECT tgs.slug_val AS slug, MIN(tgs.eff_days)::int AS eff_days
      FROM tag_slugs tgs WHERE LENGTH(tgs.slug_val) >= 2 GROUP BY tgs.slug_val
    )`;
}

export function findFirstDueTaxonomyRow(rows, plan, nowMs, defaultKind) {
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const isAnn = r?.kind === 'ann' || (r?.kind == null && (r?.scope_key !== undefined || defaultKind === 'ann'));
    const reason = isAnn ? 'annotations_due' : 'tracked_keywords_due';
    if (r?.has_due === true && !r?.slug) return { due: 1, has_due: true, reason };
    const slug = String(r?.slug || '').trim();
    if (slug.length < 2) continue;
    const fallbackDays = isAnn
      ? (plan.scopeAnnDaysMap.get(Number(r?.scope_key)) || plan.minAnnMappedDays)
      : plan.minKwRefreshDays;
    const rowDays = Number(r?.days) > 0
      ? Number(r.days)
      : (Number(r?.eff_days) > 0 ? Number(r.eff_days) : fallbackDays);
    if (isTaxonomyCandidateDue({
      updatedAt: r.updated_at,
      mapped: r.is_mapped !== false,
      slug,
      refreshDays: rowDays,
      unmappedRetryDays: plan.unmappedRetryDays,
      applyJitter: true,
      nowMs
    })) {
      return { due: 1, has_due: true, reason };
    }
  }
  return null;
}
