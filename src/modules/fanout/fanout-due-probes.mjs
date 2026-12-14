/**
 * Indexed <10ms Post-Crawl Due-Probes (`src/modules/fanout/fanout-due-probes.mjs`)
 *
 * Layer L4a Leaf (`< 320 LOC`, 0 SCCs) executing non-starving short-circuiting indexed due-probes
 * with strict 1-to-1 predicate parity against the 3 zero-cookie operational fan-out prongs:
 *   - Prong 1 (`creators`): Shares `buildCreatorProfileDueWhereSql` (20h refresh, 60m attempt
 *     cooldown, `'creator_profile_neg'` negative cache), enforces live-pin quarantine & excludes `candidate_graph_nodes`
 *   - Prong 2 (`domains`): Reuses `buildWhoisDueWhereFrag` and `buildAdsDueWhereFrag` (unified 24h failed/shielded cooldown, 14d resolved refresh),
 *     materialized `surface_pins`, canonical external FQDN+IDN parity, live-pin quarantine & pin-backed rollup freshness
 *   - Prong 3 (`taxonomy`): Shares `resolveTaxonomyScopePolicy`, unified `(fid, kid)` precedence,
 *     single-pass raw JSONB annotations -> `interestSlugPgExprSql`, uncached-first priority,
 *     and independent `kw` / `ann` evaluation with exact JS `[0.90, 1.10]` `jitterSlug` verification
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import {
  LIVE_MASTER_PIN_PREDICATE_SQL,
  liveMasterPinPredicateSql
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
  normalizeTaxonomySurface,
  resolveTaxonomyProbePlan,
  buildTaxonomyProbePinsSql
} from './taxonomy-due-policy.mjs';
import {
  buildTaxonomyTermsCteSql,
  buildTaxonomyAnnSlugsCtesSql,
  findFirstDueTaxonomyRow
} from './fanout-taxonomy-due-sql.mjs';
import { buildNotDismissedInFolderSql } from '../newborn/provenance-sql-helpers.mjs';

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);
const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump', { hasVelocityColumn: true })]);
const ELIGIBLE_ED_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('ed.domain')]);
const fastDomainFrag = (c, fb) => { const col = sqlFrag([c]); return sqlFrag`CASE WHEN ${col} IS NOT NULL AND ${col} <> '' AND LEFT(${col}, 4) <> 'www.' AND ${col} ~ '^[a-z0-9][a-z0-9.-]*[a-z0-9]$' THEN ${col}::text ELSE ${fb} END`; };
const FAST_UMP_DOMAIN_FRAG = fastDomainFrag('ump.clean_domain', sqlFrag([canonicalExternalDomainSqlExpr('ump.clean_domain')]));
const FAST_FPD_DOMAIN_FRAG = fastDomainFrag('fpd.domain', sqlFrag([canonicalExternalDomainSqlExpr('fpd.domain')]));
const FAST_WW_DOMAIN_FRAG = fastDomainFrag('ww.entity_key', sqlFrag([canonicalExternalDomainSqlExpr('ww.entity_key')]));
const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

function serpOwnershipPredSql(sql, wid, fid) {
  if (fid !== null) {
    return sql`EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)`;
  }
  return sql`ksp.keyword_id IN (
    SELECT wk.keyword_id FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE
    UNION
    SELECT kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.is_active = TRUE
  )`;
}

function buildCreatorSurfacePinsSql(sql, wid, fid) {
  const serpOwn = serpOwnershipPredSql(sql, wid, fid);
  const wnpDismissedGuard = fid !== null ? sql` AND ${buildNotDismissedInFolderSql(sql, fid, 'wnp')}` : sql``;
  return sql`
    SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${serpOwn}
      AND NOT EXISTS (SELECT 1 FROM ws_ignored kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    UNION ALL SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND (${fid}::int IS NULL OR ctp.folder_id = ${fid})
    UNION ALL SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})${wnpDismissedGuard}
    UNION ALL SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND COALESCE(ww.is_paused, FALSE) = FALSE AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})`;
}

function buildDomainSurfacePinsFrag(wid, fid) {
  const serpOwn = fid !== null
    ? sqlFrag`EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)`
    : sqlFrag`ksp.keyword_id IN (SELECT wk.keyword_id FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE UNION SELECT kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.is_active = TRUE)`;
  const wnpDismissedGuard = fid !== null ? sqlFrag` AND ${buildNotDismissedInFolderFrag(fid, 'wnp')}` : sqlFrag``;
  return sqlFrag`
    SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${serpOwn}
      AND NOT EXISTS (SELECT 1 FROM ws_ignored kip WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    UNION ALL SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND (${fid}::int IS NULL OR ctp.folder_id = ${fid})
    UNION ALL SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})${wnpDismissedGuard}
    UNION ALL SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    UNION ALL SELECT wctp.pin_id FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid}) AND ${WCTP_WATCHLIST_GUARD_FRAG}`;
}

/** Prong 1 (`creator-profile-metrics.yml`) non-starving <10ms indexed due-probe. */
export async function probeCreatorsDue(sql, { workspaceId, folderId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };

  const validPred = buildValidCreatorHandleWhereSql(sql);
  const duePred = buildCreatorProfileDueWhereSql(sql, { forceRefresh: false });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true });
  const surfacePinsSql = buildCreatorSurfacePinsSql(sql, wid, fid);
  const rows = await sql`
    SELECT EXISTS (
      SELECT 1 FROM (
        SELECT 1 WHERE EXISTS (
          SELECT 1 FROM (
            SELECT fci.competitor_id
            FROM folder_competitor_items fci
            WHERE fci.workspace_id = ${wid} AND fci.is_active = TRUE AND (${fid}::int IS NULL OR fci.folder_id = ${fid})
            UNION
            SELECT wctp.competitor_id
            FROM workspace_creator_tracked_pins wctp
            JOIN competitor_profiles cp_w ON cp_w.id = wctp.competitor_id
            WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid})
              AND (
                EXISTS (SELECT 1 FROM folder_competitor_items fci_w WHERE fci_w.workspace_id = ${wid} AND fci_w.competitor_id = wctp.competitor_id AND fci_w.is_active = TRUE)
                OR EXISTS (SELECT 1 FROM workspace_watchlist ww_w WHERE ww_w.workspace_id = ${wid} AND ww_w.entity_type = 'creator' AND LOWER(ww_w.entity_key) = LOWER(cp_w.username))
              )
          ) ws_comp_ids
          JOIN competitor_profiles cp ON cp.id = ws_comp_ids.competitor_id
          CROSS JOIN LATERAL (SELECT LOWER(TRIM(REPLACE(COALESCE(cp.username, ''), '@', ''))) AS username) vh
          WHERE CASE WHEN ${duePred} THEN (vh.username <> '' AND ${validPred}) ELSE FALSE END
        )
        UNION ALL
        SELECT 1 WHERE EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          CROSS JOIN LATERAL (SELECT LOWER(TRIM(REPLACE(COALESCE(ww.entity_key, ''), '@', ''))) AS username) vh
          LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND COALESCE(ww.is_paused, FALSE) = FALSE
            AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})
            AND CASE WHEN ${duePred} THEN (vh.username <> '' AND ${validPred}) ELSE FALSE END
        )
        UNION ALL
        SELECT 1 WHERE EXISTS (
          WITH ws_ignored AS MATERIALIZED (
            SELECT kip.keyword_id, kip.pin_id FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid}
          ),
          surface_pins AS MATERIALIZED (
            SELECT sp.pin_id FROM (${surfacePinsSql}) sp
          )
          SELECT 1
          FROM surface_pins sp
          JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
          CROSS JOIN LATERAL (SELECT LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username) vh
          LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
          WHERE ${livePinSql}
            AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
            AND CASE WHEN ${duePred} THEN (vh.username <> '' AND ${validPred}) ELSE FALSE END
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
  const adsDueFrag = buildAdsDueWhereFrag({ forceRefresh: false });
  const queryFrag = sqlFrag`
    SELECT EXISTS (
      SELECT 1 FROM (
        SELECT 1 WHERE EXISTS (
          SELECT 1
          FROM folder_pinned_domains fpd
          -- Protective OFFSET 0 fence: prevents PostgreSQL from pushing domain regex evaluation below joins or duplicating canonical regex calls across predicates.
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
          -- Protective OFFSET 0 fence: prevents PostgreSQL from pushing domain regex evaluation below joins or duplicating canonical regex calls across predicates.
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
          WITH ws_ignored AS MATERIALIZED (SELECT kip.keyword_id, kip.pin_id FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid}),
               ws_dir AS MATERIALIZED (SELECT dir.domain, dir.refreshed_at FROM domain_intelligence_rollup dir WHERE dir.workspace_id = ${wid} AND dir.domain <> 'uploaded by user'),
               surface_pins AS MATERIALIZED (SELECT sp.pin_id FROM (${surfacePinsFrag}) sp)
          SELECT 1
          FROM surface_pins sp
          JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
          -- Protective OFFSET 0 fence: prevents PostgreSQL from pushing domain regex evaluation below joins/DISTINCT or duplicating canonical regex calls across predicates.
          CROSS JOIN LATERAL (SELECT (${FAST_UMP_DOMAIN_FRAG}) AS domain FROM (VALUES (1)) _v(x) OFFSET 0) ed
          LEFT JOIN domain_facts df ON df.domain = ed.domain
          LEFT JOIN ws_dir dir ON dir.domain = ed.domain
          WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${LIVE_UMP_FRAG} AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
            AND CASE WHEN ((dir.domain IS NULL OR dir.refreshed_at < NOW() - INTERVAL '60 minutes') OR (${whoisDueFrag}) OR (${adsDueFrag})) THEN ${ELIGIBLE_ED_DOMAIN_FRAG} ELSE FALSE END
        )
      ) ext_domains
    ) AS has_due;`;

  const rows = await execComposedSql(sql, ['', ''], queryFrag);
  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'domains_due' : 'fresh' };
}

/** Prong 3 (`taxonomy-harvester.yml`) non-starving <10ms indexed due-probe with topic-pure 5-surface & slug-jitter parity. */
export async function probeTaxonomyDue(sql, { workspaceId, folderId = null, keywordId = null, surface = 'all', includeRelated = undefined } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };
  const normSurf = normalizeTaxonomySurface(surface);
  if (!normSurf.valid) return { due: 0, has_due: false, reason: 'invalid_surface' };
  const effSurface = normSurf.surface;

  const plan = await resolveTaxonomyProbePlan(sql, {
    wid,
    fid,
    kid,
    explicitIncludeRelated: typeof includeRelated === 'boolean' ? includeRelated : undefined
  });
  if (!plan.active) return { due: 0, has_due: false, reason: plan.reason };

  const nowMs = Date.now();
  const termSlugSql = interestSlugPgExprSql(sql, 'dt.norm_term');
  const tagSlugSql = interestSlugPgExprSql(sql, 'drt.raw_tag');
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

  // Branch 2: Pin visual annotations evaluated independently with presence-gated topic-pure 5-surface scoped_pins (zero JIT, <10ms)
  const scopePinsSql = buildTaxonomyProbePinsSql(sql, { wid, fid, kid, plan, surface: effSurface });
  const annScopeKeys = Array.from(plan.scopeAnnDaysMap.keys());
  const annScopeDays = Array.from(plan.scopeAnnDaysMap.values());
  const runAnnProbe = async (sampleLimit = null) => {
    const annSlugsCtesSql = buildTaxonomyAnnSlugsCtesSql(sql, { scopePinsSql, annScopeKeys, annScopeDays, plan, tagSlugSql, sampleLimit, surface: effSurface });
    return sql`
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
  };
  const uniqueAnnDays = new Set(annScopeDays.map((d) => Number(d) || plan.minAnnMappedDays));
  if (plan.minAnnotationPins <= 1 && uniqueAnnDays.size <= 1) {
    const sampleDue = findFirstDueTaxonomyRow(await runAnnProbe(64), plan, nowMs, 'ann');
    if (sampleDue) return sampleDue;
  }
  const annDue = findFirstDueTaxonomyRow(await runAnnProbe(null), plan, nowMs, 'ann');
  if (annDue) return annDue;

  return { due: 0, has_due: false, reason: 'fresh' };
}
