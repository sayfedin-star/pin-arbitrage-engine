/**
 * Indexed <10ms Post-Crawl Due-Probes (`src/modules/fanout/fanout-due-probes.mjs`)
 *
 * Layer L4a Leaf (`< 360 LOC`, 0 SCCs) executing non-starving short-circuiting indexed due-probes
 * with strict 1-to-1 predicate parity against the 3 zero-cookie operational fan-out prongs:
 *   - Prong 1 (`creators`): Shares `buildCreatorProfileDueWhereSql` (20h refresh, 60m attempt
 *     cooldown, `'creator_profile_neg'` negative cache), enforces live-pin quarantine & excludes `candidate_graph_nodes`
 *   - Prong 2 (`domains`): Reuses `buildWhoisDueWhereFrag` and `buildAdsDueWhereFrag({ retryFailedDays: 14 })`,
 *     materialized `surface_pins`, canonical external FQDN+IDN parity, live-pin quarantine & pin-backed rollup freshness
 *   - Prong 3 (`taxonomy`): Shares `resolveTaxonomyScopePolicy`, unified `(fid, kid)` precedence,
 *     single-pass raw JSONB annotations -> `interestSlugPgExprSql`, uncached-first priority,
 *     and independent `kw` / `ann` evaluation with exact JS `[0.90, 1.10]` `jitterSlug` verification
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import {
  LIVE_MASTER_PIN_PREDICATE_SQL,
  liveMasterPinPredicateSql,
  rawJsonbAnnotationTermsSql
} from '../../lib/live-pin-sql.mjs';
import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import {
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql
} from '../domains/domain-constants.mjs';
import {
  sqlFrag,
  execComposedSql,
  buildNotDismissedInFolderFrag
} from '../domains/rollup-workspace-scope.mjs';
import { buildWhoisDueWhereFrag, buildAdsDueWhereFrag } from '../domains/enrichment-scope-sql.mjs';
import {
  buildValidCreatorHandleWhereSql,
  buildCreatorProfileDueWhereSql
} from './creator-metrics-due-sql.mjs';
import {
  isTaxonomyCandidateDue,
  resolveTaxonomyProbePlan,
  buildTaxonomyProbePinsSql
} from './taxonomy-due-policy.mjs';

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);
const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const UMP_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ump.clean_domain')]);
const FPD_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('fpd.domain')]);
const WW_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ww.entity_key')]);
const ELIGIBLE_ED_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('ed.domain')]);
const FAST_UMP_DOMAIN_FRAG = sqlFrag`CASE WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND LEFT(ump.clean_domain, 4) <> 'www.' AND ump.clean_domain ~ '^[a-z0-9][a-z0-9.-]*[a-z0-9]$' THEN ump.clean_domain::text ELSE ${UMP_CANON_DOMAIN_FRAG} END`;
const FAST_FPD_DOMAIN_FRAG = sqlFrag`CASE WHEN fpd.domain IS NOT NULL AND fpd.domain <> '' AND LEFT(fpd.domain, 4) <> 'www.' AND fpd.domain ~ '^[a-z0-9][a-z0-9.-]*[a-z0-9]$' THEN fpd.domain::text ELSE ${FPD_CANON_DOMAIN_FRAG} END`;
const FAST_WW_DOMAIN_FRAG = sqlFrag`CASE WHEN ww.entity_key IS NOT NULL AND ww.entity_key <> '' AND LEFT(ww.entity_key, 4) <> 'www.' AND ww.entity_key ~ '^[a-z0-9][a-z0-9.-]*[a-z0-9]$' THEN ww.entity_key::text ELSE ${WW_CANON_DOMAIN_FRAG} END`;
const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

function serpOwnershipPredSql(sql, wid, fid) {
  if (fid !== null) {
    return sql`EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)`;
  }
  return sql`(
    EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
    OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)
  )`;
}

function buildCreatorSurfacePinsSql(sql, wid, fid) {
  const serpOwn = serpOwnershipPredSql(sql, wid, fid);
  return sql`
    SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${serpOwn}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    UNION ALL SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND (${fid}::int IS NULL OR ctp.folder_id = ${fid})
    UNION ALL SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})
    UNION ALL SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND COALESCE(ww.is_paused, FALSE) = FALSE AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})`;
}

function buildDomainSurfacePinsFrag(wid, fid) {
  const serpOwn = fid !== null
    ? sqlFrag`EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)`
    : sqlFrag`(EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE))`;
  const wnpDismissedGuard = fid !== null ? sqlFrag` AND ${buildNotDismissedInFolderFrag(fid, 'wnp')}` : sqlFrag``;
  return sqlFrag`
    SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${serpOwn}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    UNION ALL SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND (${fid}::int IS NULL OR ctp.folder_id = ${fid})
    UNION ALL SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})${wnpDismissedGuard}
    UNION ALL SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    UNION ALL SELECT wctp.pin_id FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid}) AND ${WCTP_WATCHLIST_GUARD_FRAG}`;
}

/**
 * Prong 1 (`creator-profile-metrics.yml`) non-starving indexed due-probe.
 */
export async function probeCreatorsDue(sql, { workspaceId, folderId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };

  const validPred = buildValidCreatorHandleWhereSql(sql);
  const duePred = buildCreatorProfileDueWhereSql(sql, { forceRefresh: false });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const surfacePinsSql = buildCreatorSurfacePinsSql(sql, wid, fid);
  const rows = await sql`
    SELECT EXISTS (
      SELECT 1 FROM (
        SELECT 1 WHERE EXISTS (
          SELECT 1 FROM folder_competitor_items fci
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          CROSS JOIN LATERAL (SELECT LOWER(TRIM(REPLACE(COALESCE(cp.username, ''), '@', ''))) AS username) vh
          WHERE fci.workspace_id = ${wid} AND fci.is_active = TRUE AND (${fid}::int IS NULL OR fci.folder_id = ${fid})
            AND vh.username <> '' AND ${validPred} AND ${duePred}
        )
        UNION ALL
        SELECT 1 WHERE EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          CROSS JOIN LATERAL (SELECT LOWER(TRIM(REPLACE(COALESCE(ww.entity_key, ''), '@', ''))) AS username) vh
          LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND COALESCE(ww.is_paused, FALSE) = FALSE
            AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})
            AND vh.username <> '' AND ${validPred} AND ${duePred}
        )
        UNION ALL
        SELECT 1 WHERE EXISTS (
          SELECT 1 FROM workspace_creator_tracked_pins wctp
          JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
          CROSS JOIN LATERAL (SELECT LOWER(TRIM(REPLACE(COALESCE(cp.username, ''), '@', ''))) AS username) vh
          WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid})
            AND vh.username <> '' AND ${validPred} AND ${duePred}
        )
        UNION ALL
        SELECT 1 WHERE EXISTS (
          WITH surface_pins AS MATERIALIZED (
            SELECT DISTINCT sp.pin_id FROM (${surfacePinsSql}) sp
          )
          SELECT 1
          FROM surface_pins sp
          JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
          CROSS JOIN LATERAL (SELECT LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username) vh
          LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
          WHERE ${livePinSql}
            AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
            AND vh.username <> '' AND ${validPred} AND ${duePred}
        )
      ) valid_handles
    ) AS has_due;`;

  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'creators_due' : 'fresh' };
}

/** Prong 2 (`domain-intelligence.yml`) non-starving <10ms indexed due-probe. */
export async function probeDomainsDue(sql, { workspaceId, folderId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };

  const surfacePinsFrag = buildDomainSurfacePinsFrag(wid, fid);
  const whoisDueFrag = buildWhoisDueWhereFrag({ forceRefresh: false });
  const adsDueFrag = buildAdsDueWhereFrag({ forceRefresh: false, retryFailedDays: 14 });
  const queryFrag = sqlFrag`
    SELECT EXISTS (
      SELECT 1 FROM (
        SELECT 1 WHERE EXISTS (
          SELECT 1
          FROM folder_pinned_domains fpd
          CROSS JOIN LATERAL (SELECT (${FAST_FPD_DOMAIN_FRAG}) AS domain OFFSET 0) ed
          LEFT JOIN domain_facts df ON df.domain = ed.domain
          WHERE fpd.workspace_id = ${wid} AND (${fid}::int IS NULL OR fpd.folder_id = ${fid})
            AND fpd.domain IS NOT NULL
            AND CASE WHEN ((${whoisDueFrag}) OR (${adsDueFrag})) THEN ${ELIGIBLE_ED_DOMAIN_FRAG} ELSE FALSE END
        )
        UNION ALL
        SELECT 1 WHERE EXISTS (
          SELECT 1
          FROM workspace_watchlist ww
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          CROSS JOIN LATERAL (SELECT (${FAST_WW_DOMAIN_FRAG}) AS domain OFFSET 0) ed
          LEFT JOIN domain_facts df ON df.domain = ed.domain
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE
            AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})
            AND ww.entity_key IS NOT NULL
            AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
            AND CASE WHEN ((${whoisDueFrag}) OR (${adsDueFrag})) THEN ${ELIGIBLE_ED_DOMAIN_FRAG} ELSE FALSE END
        )
        UNION ALL
        SELECT 1 WHERE EXISTS (
          WITH surface_pins AS MATERIALIZED (
            SELECT DISTINCT sp.pin_id FROM (${surfacePinsFrag}) sp
          )
          SELECT 1
          FROM surface_pins sp
          JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
          CROSS JOIN LATERAL (SELECT (${FAST_UMP_DOMAIN_FRAG}) AS domain OFFSET 0) ed
          LEFT JOIN domain_facts df ON df.domain = ed.domain
          LEFT JOIN domain_intelligence_rollup dir ON dir.workspace_id = ${wid} AND dir.domain = ed.domain
          WHERE COALESCE(ump.is_repin, FALSE) = FALSE
            AND ${LIVE_UMP_FRAG}
            AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
            AND CASE
              WHEN (
                (dir.domain IS NULL OR dir.refreshed_at < NOW() - INTERVAL '60 minutes')
                OR (${whoisDueFrag})
                OR (${adsDueFrag})
              ) THEN ${ELIGIBLE_ED_DOMAIN_FRAG}
              ELSE FALSE
            END
        )
      ) ext_domains
    ) AS has_due;`;

  const rows = await execComposedSql(sql, ['', ''], queryFrag);
  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'domains_due' : 'fresh' };
}

function buildTaxonomyTermsCteSql(sql, { wid, fid, kid, plan }) {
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
        ? sql`(SELECT tk.keyword AS term, ${wsDays}::int AS eff_days FROM tracked_keywords tk WHERE tk.id = ANY(${plan.standaloneKeywordIds}::int[]))`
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

function buildTaxonomyAnnSlugsCtesSql(sql, { scopePinsSql, annScopeKeys, annScopeDays, plan, tagSlugSql }) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const fastLivePinSql = sql`(ump.metadata IS NULL OR ump.metadata = '{}'::jsonb OR ${livePinSql})`;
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
        WHERE ump.is_repin IS NOT TRUE AND ${fastLivePinSql} AND ump.visual_annotations IS NOT NULL AND ump.visual_annotations <> '[]'::jsonb
        GROUP BY dsp.scope_key, ump.visual_annotations
      ),
      distinct_ann_arrays AS MATERIALIZED (
        SELECT DISTINCT saa.visual_annotations FROM scope_ann_arrays saa
        WHERE jsonb_typeof(saa.visual_annotations) = 'array'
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
        WHERE ump.is_repin IS NOT TRUE AND ${fastLivePinSql} AND ump.visual_annotations IS NOT NULL AND ump.visual_annotations <> '[]'::jsonb
        GROUP BY ump.visual_annotations
      ),
      distinct_raw_tags AS MATERIALIZED (
        SELECT LOWER(BTRIM(tag_txt.term)) AS raw_tag, MIN(daa.eff_days)::int AS eff_days
        FROM distinct_ann_arrays daa CROSS JOIN LATERAL ${daaRawAnnSql} AS tag_txt
        WHERE jsonb_typeof(daa.visual_annotations) = 'array'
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
      WHERE ump.is_repin IS NOT TRUE AND ${fastLivePinSql} AND ump.visual_annotations IS NOT NULL AND ump.visual_annotations <> '[]'::jsonb
      GROUP BY ump.visual_annotations
    ),
    distinct_raw_tags AS MATERIALIZED (
      SELECT LOWER(BTRIM(tag_txt.term)) AS raw_tag, MIN(daa.eff_days)::int AS eff_days
      FROM distinct_ann_arrays daa CROSS JOIN LATERAL ${daaRawAnnSql} AS tag_txt
      WHERE jsonb_typeof(daa.visual_annotations) = 'array'
        AND tag_txt.term IS NOT NULL AND LENGTH(BTRIM(tag_txt.term)) >= 2
      GROUP BY 1
    ),
    tag_slugs AS MATERIALIZED (SELECT ${tagSlugSql} AS slug_val, drt.eff_days FROM distinct_raw_tags drt),
    ann_slugs AS MATERIALIZED (
      SELECT tgs.slug_val AS slug, MIN(tgs.eff_days)::int AS eff_days
      FROM tag_slugs tgs WHERE LENGTH(tgs.slug_val) >= 2 GROUP BY tgs.slug_val
    )`;
}

function findFirstDueTaxonomyRow(rows, plan, nowMs, defaultKind) {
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

/** Prong 3 (`taxonomy-harvester.yml`) non-starving <10ms indexed due-probe with exact slug-jitter parity. */
export async function probeTaxonomyDue(sql, { workspaceId, folderId = null, keywordId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };

  const plan = await resolveTaxonomyProbePlan(sql, { wid, fid, kid });
  if (!plan.active) return { due: 0, has_due: false, reason: plan.reason };

  const nowMs = Date.now();
  const rawTermSlugSql = interestSlugPgExprSql(sql, 'dt.norm_term');
  const rawTagSlugSql = interestSlugPgExprSql(sql, 'drt.raw_tag');
  const termSlugSql = sql`CASE WHEN dt.norm_term ~ '^[a-z0-9]+( [a-z0-9]+)*$' THEN REPLACE(dt.norm_term, ' ', '-') ELSE ${rawTermSlugSql} END`;
  const tagSlugSql = sql`CASE WHEN drt.raw_tag ~ '^[a-z0-9]+( [a-z0-9]+)*$' THEN REPLACE(drt.raw_tag, ' ', '-') ELSE ${rawTagSlugSql} END`;
  const termsCteSql = buildTaxonomyTermsCteSql(sql, { wid, fid, kid, plan });
  const minPossibleDays = Math.max(
    1,
    Math.min(
      Number(plan.minKwRefreshDays) || 7,
      Number(plan.minAnnMappedDays) || 60,
      Number(plan.unmappedRetryDays) || 30
    )
  );

  // Branch 1: Keywords & expansions evaluated independently (uncached LIMIT 1 short-circuits BEFORE ann planning/scan)
  const kwRows = await sql`
    WITH ${termsCteSql},
    distinct_terms AS MATERIALIZED (
      SELECT LOWER(BTRIM(rt.term)) AS norm_term, MIN(rt.eff_days)::int AS eff_days
      FROM raw_terms rt WHERE LENGTH(BTRIM(COALESCE(rt.term, ''))) >= 2 GROUP BY 1
    ),
    term_slugs AS MATERIALIZED (
      SELECT ${termSlugSql} AS slug_val, dt.eff_days FROM distinct_terms dt
    ),
    slugged AS MATERIALIZED (
      SELECT ts.slug_val AS slug, MIN(ts.eff_days)::int AS eff_days
      FROM term_slugs ts WHERE LENGTH(ts.slug_val) >= 2 GROUP BY ts.slug_val
    ),
    uncached_kw AS MATERIALIZED (
      SELECT 'kw'::text AS kind, s.slug, s.eff_days AS days, NULL::timestamptz AS updated_at, TRUE AS is_mapped
      FROM slugged s
      WHERE NOT EXISTS (
        SELECT 1 FROM trends_cache tc
        WHERE tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = s.slug
      )
      LIMIT 1
    )
    SELECT kind, slug, days, updated_at, is_mapped FROM uncached_kw
    UNION ALL
    SELECT 'kw'::text AS kind, s.slug, s.eff_days AS days, tc.updated_at,
           (CASE WHEN tc.updated_at IS NULL OR tc.updated_at > NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
                 THEN TRUE ELSE LOWER(COALESCE(tc.payload->>'mapped', 'true')) <> 'false' END) AS is_mapped
    FROM slugged s
    JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = s.slug
    WHERE NOT EXISTS (SELECT 1 FROM uncached_kw)
      AND (tc.updated_at IS NULL
        OR (tc.updated_at <= NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
            AND tc.updated_at <= NOW() - make_interval(secs => (CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false' THEN ${plan.unmappedRetryDays} ELSE s.eff_days END)::double precision * 77760.0)));`;

  const kwDue = findFirstDueTaxonomyRow(kwRows, plan, nowMs, 'kw');
  if (kwDue) return kwDue;

  // Branch 2: Pin visual annotations evaluated independently with presence-gated lean scoped_pins (zero JIT, <10ms)
  const scopePinsSql = buildTaxonomyProbePinsSql(sql, { wid, fid, kid, plan });
  const annScopeKeys = Array.from(plan.scopeAnnDaysMap.keys());
  const annScopeDays = Array.from(plan.scopeAnnDaysMap.values());
  const annSlugsCtesSql = buildTaxonomyAnnSlugsCtesSql(sql, { scopePinsSql, annScopeKeys, annScopeDays, plan, tagSlugSql });
  const annRows = await sql`
    WITH ${annSlugsCtesSql},
    uncached_ann AS MATERIALIZED (
      SELECT 'ann'::text AS kind, a.slug, a.eff_days AS days, NULL::timestamptz AS updated_at, TRUE AS is_mapped
      FROM ann_slugs a
      WHERE NOT EXISTS (
        SELECT 1 FROM trends_cache tc
        WHERE tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = a.slug
      )
      LIMIT 1
    )
    SELECT kind, slug, days, updated_at, is_mapped FROM uncached_ann
    UNION ALL
    SELECT 'ann'::text AS kind, a.slug, a.eff_days AS days, tc.updated_at,
           (CASE WHEN tc.updated_at IS NULL OR tc.updated_at > NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
                 THEN TRUE ELSE LOWER(COALESCE(tc.payload->>'mapped', 'true')) <> 'false' END) AS is_mapped
    FROM ann_slugs a
    JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = a.slug
    WHERE NOT EXISTS (SELECT 1 FROM uncached_ann)
      AND (tc.updated_at IS NULL
        OR (tc.updated_at <= NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
            AND tc.updated_at <= NOW() - make_interval(secs => (CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false' THEN ${plan.unmappedRetryDays} ELSE a.eff_days END)::double precision * 77760.0)));`;

  const annDue = findFirstDueTaxonomyRow(annRows, plan, nowMs, 'ann');
  if (annDue) return annDue;

  return { due: 0, has_due: false, reason: 'fresh' };
}
