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

export function buildTaxonomyAnnSlugsCtesSql(sql, { scopePinsSql, annScopeKeys, annScopeDays, plan, tagSlugSql, sampleLimit = null, surface = 'all' }) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true });
  const pinLiveGuardSql = surface === 'active_serp' ? sql` AND ${livePinSql}` : sql``;
  const vRawAnnSql = rawJsonbAnnotationTermsSql(sql, 'v.va');
  const dvaRawAnnSql = rawJsonbAnnotationTermsSql(sql, 'dva.va');
  const uniqueDays = Array.from(new Set(annScopeDays.map((d) => Number(d) || plan.minAnnMappedDays)));

  if (plan.minAnnotationPins > 1) {
    return sql`
      scoped_pins AS (${scopePinsSql}),
      scope_days AS (SELECT sd_u.scope_key, sd_u.ann_days FROM unnest(${annScopeKeys}::int[], ${annScopeDays}::int[]) AS sd_u(scope_key, ann_days)),
      distinct_scope_pins AS MATERIALIZED (
        SELECT DISTINCT sp.scope_key, sp.pin_id FROM scoped_pins sp WHERE sp.pin_id IS NOT NULL
      ),
      pin_ann_tags AS MATERIALIZED (
        SELECT DISTINCT dsp.scope_key, dsp.pin_id, LOWER(BTRIM(tag_txt.term)) AS raw_tag
        FROM distinct_scope_pins dsp
        JOIN universal_master_pins ump ON ump.pin_id = dsp.pin_id
        CROSS JOIN LATERAL (SELECT ump.visual_annotations AS va OFFSET 0) v
        CROSS JOIN LATERAL ${vRawAnnSql} AS tag_txt
        WHERE ump.is_repin IS NOT TRUE${pinLiveGuardSql}
          AND v.va IS NOT NULL AND pg_column_size(v.va) > 8
          AND tag_txt.term IS NOT NULL AND LENGTH(BTRIM(tag_txt.term)) >= 2
      ),
      distinct_raw_tags AS MATERIALIZED (SELECT DISTINCT pat.raw_tag FROM pin_ann_tags pat),
      raw_tag_slugs AS MATERIALIZED (SELECT drt.raw_tag, ${tagSlugSql} AS slug_val FROM distinct_raw_tags drt),
      ann_slugs AS MATERIALIZED (
        SELECT rts.slug_val AS slug, MIN(COALESCE(sd.ann_days, ${plan.minAnnMappedDays}::int))::int AS eff_days
        FROM pin_ann_tags pat
        JOIN raw_tag_slugs rts ON rts.raw_tag = pat.raw_tag AND LENGTH(rts.slug_val) >= 2
        LEFT JOIN scope_days sd ON sd.scope_key = pat.scope_key
        GROUP BY pat.scope_key, rts.slug_val
        HAVING COUNT(DISTINCT pat.pin_id) >= ${plan.minAnnotationPins}
      )`;
  }

  if (uniqueDays.length <= 1) {
    const uniformDays = uniqueDays[0] || plan.minAnnMappedDays;
    const hasSample = Number.isInteger(sampleLimit) && sampleLimit > 0;
    const distinctPinsCteSql = hasSample
      ? sql`distinct_scoped_pins AS MATERIALIZED (
        SELECT DISTINCT sp.pin_id FROM scoped_pins sp WHERE sp.pin_id IS NOT NULL ORDER BY sp.pin_id LIMIT ${sampleLimit}
      )`
      : sql`distinct_scoped_pins AS (
        SELECT DISTINCT sp.pin_id FROM scoped_pins sp WHERE sp.pin_id IS NOT NULL
      )`;
    return sql`
      scoped_pins AS (${scopePinsSql}),
      ${distinctPinsCteSql},
      distinct_va AS MATERIALIZED (
        SELECT ump.visual_annotations AS va
        FROM distinct_scoped_pins sp
        JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
        WHERE ump.is_repin IS NOT TRUE${pinLiveGuardSql}
          AND ump.visual_annotations IS NOT NULL AND pg_column_size(ump.visual_annotations) > 8
        GROUP BY ump.visual_annotations
      ),
      distinct_raw_tags AS MATERIALIZED (
        SELECT DISTINCT LOWER(BTRIM(tag_txt.term)) AS raw_tag, ${uniformDays}::int AS eff_days
        FROM distinct_va dva
        CROSS JOIN LATERAL ${dvaRawAnnSql} AS tag_txt
        WHERE tag_txt.term IS NOT NULL AND LENGTH(BTRIM(tag_txt.term)) >= 2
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
    distinct_scoped_pins AS (
      SELECT sp.pin_id, MIN(COALESCE(sd.ann_days, ${plan.minAnnMappedDays}::int))::int AS eff_days
      FROM scoped_pins sp
      LEFT JOIN scope_days sd ON sd.scope_key = sp.scope_key
      WHERE sp.pin_id IS NOT NULL
      GROUP BY sp.pin_id
    ),
    distinct_va AS MATERIALIZED (
      SELECT ump.visual_annotations AS va, MIN(sp.eff_days)::int AS eff_days
      FROM distinct_scoped_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE ump.is_repin IS NOT TRUE${pinLiveGuardSql}
        AND ump.visual_annotations IS NOT NULL AND pg_column_size(ump.visual_annotations) > 8
      GROUP BY ump.visual_annotations
    ),
    distinct_raw_tags AS MATERIALIZED (
      SELECT LOWER(BTRIM(tag_txt.term)) AS raw_tag, MIN(dva.eff_days)::int AS eff_days
      FROM distinct_va dva
      CROSS JOIN LATERAL ${dvaRawAnnSql} AS tag_txt
      WHERE tag_txt.term IS NOT NULL AND LENGTH(BTRIM(tag_txt.term)) >= 2
      GROUP BY 1
    ),
    tag_slugs AS MATERIALIZED (SELECT ${tagSlugSql} AS slug_val, drt.eff_days FROM distinct_raw_tags drt),
    ann_slugs AS MATERIALIZED (
      SELECT tgs.slug_val AS slug, MIN(tgs.eff_days)::int AS eff_days
      FROM tag_slugs tgs WHERE LENGTH(tgs.slug_val) >= 2 GROUP BY tgs.slug_val
    )`;
}

/**
 * Pure 0-annotation due-for-scrape pin CTE builder: strictly excludes confirmed 404/410
 * tombstoned pins across ALL surfaces (including Displaced Vault) so background re-scrape
 * queues and "0-Annotation Pins" unscraped counters never waste budget on dead pins.
 */
export function buildTaxonomyZeroAnnotationDuePinsCteSql(sql, { scopePinsSql }) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true });
  const rawAnnSql = rawJsonbAnnotationTermsSql(sql, 'ump.visual_annotations');
  return sql`
    scoped_pins AS (${scopePinsSql}),
    zero_annotation_due_pins AS (
      SELECT DISTINCT sp.pin_id
      FROM scoped_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE ump.is_repin IS NOT TRUE
        AND ${livePinSql}
        AND NOT EXISTS (
          SELECT 1 FROM ${rawAnnSql} AS za
          WHERE za.term IS NOT NULL AND BTRIM(za.term) <> ''
        )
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
