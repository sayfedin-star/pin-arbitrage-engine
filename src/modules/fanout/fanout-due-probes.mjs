/**
 * Indexed <10ms Post-Crawl Due-Probes (`src/modules/fanout/fanout-due-probes.mjs`)
 *
 * Layer L4a Leaf (`< 340 LOC`, 0 SCCs) executing short-circuiting indexed due-probes
 * with strict 1-to-1 predicate parity against the 3 zero-cookie operational fan-out prongs:
 *   - Prong 1 (`creators`): Shares `buildCreatorProfileDueWhereSql` (20h refresh, 60m attempt
 *     cooldown, `'creator_profile_neg'` negative cache) and excludes `candidate_graph_nodes`
 *   - Prong 2 (`domains`): Reuses `buildWhoisDueWhereFrag` and `buildAdsDueWhereFrag({ retryFailedDays: 14 })`
 *     plus pin-backed `domain_intelligence_rollup` freshness
 *   - Prong 3 (`taxonomy`): Shares `resolveTaxonomyScopePolicy`, `buildTaxonomyPreLimitDueFilterSql`
 *     (0.90x lower bound), and exact JS `[0.90, 1.10]` `jitterSlug` verification
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';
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

const PROBE_SURFACE_PIN_CAP = 250;
const TAXONOMY_PROBE_TERM_CAP = 48;
const TAXONOMY_PROBE_PIN_CAP = 36;
const TAXONOMY_PROBE_ROW_LIMIT = 12;
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);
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
    (SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${serpOwn}
       AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) LIMIT ${PROBE_SURFACE_PIN_CAP})
    UNION ALL (SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND (${fid}::int IS NULL OR ctp.folder_id = ${fid}) LIMIT ${PROBE_SURFACE_PIN_CAP})
    UNION ALL (SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (${fid}::int IS NULL OR wnp.folder_id = ${fid}) LIMIT ${PROBE_SURFACE_PIN_CAP})
    UNION ALL (SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) LIMIT ${PROBE_SURFACE_PIN_CAP})`;
}

function buildDomainSurfacePinsFrag(wid, fid) {
  const serpOwn = fid !== null
    ? sqlFrag`EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)`
    : sqlFrag`(EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE))`;
  return sqlFrag`
    (SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wid} AND ${serpOwn}
       AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) LIMIT ${PROBE_SURFACE_PIN_CAP})
    UNION ALL (SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND (${fid}::int IS NULL OR ctp.folder_id = ${fid}) LIMIT ${PROBE_SURFACE_PIN_CAP})
    UNION ALL (SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded' AND (${fid}::int IS NULL OR wnp.folder_id = ${fid}) LIMIT ${PROBE_SURFACE_PIN_CAP})
    UNION ALL (SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
       WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE LIMIT ${PROBE_SURFACE_PIN_CAP})
    UNION ALL (SELECT wctp.pin_id FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
       WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid}) AND ${WCTP_WATCHLIST_GUARD_FRAG} LIMIT ${PROBE_SURFACE_PIN_CAP})`;
}

/**
 * Prong 1 (`creator-profile-metrics.yml`) indexed due-probe.
 */
export async function probeCreatorsDue(sql, { workspaceId, folderId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };

  const validPred = buildValidCreatorHandleWhereSql(sql);
  const duePred = buildCreatorProfileDueWhereSql(sql, { forceRefresh: false });
  const surfacePinsSql = buildCreatorSurfacePinsSql(sql, wid, fid);
  const rows = await sql`
    WITH surface_pins AS MATERIALIZED (
      SELECT DISTINCT sp.pin_id FROM (${surfacePinsSql}) sp
    ),
    raw_handles(raw_username) AS (
      SELECT cp.username FROM folder_competitor_items fci JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.workspace_id = ${wid} AND fci.is_active = TRUE AND (${fid}::int IS NULL OR fci.folder_id = ${fid})
        AND (POSITION('@' IN COALESCE(cp.username, '')) > 0 OR cp.username <> BTRIM(cp.username) OR cp.last_synced_at IS NULL OR cp.last_synced_at <= NOW() - make_interval(hours => 20))
      UNION ALL SELECT ww.entity_key FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND COALESCE(ww.is_paused, FALSE) = FALSE AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})
      UNION ALL SELECT cp.username FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid})
        AND (POSITION('@' IN COALESCE(cp.username, '')) > 0 OR cp.username <> BTRIM(cp.username) OR cp.last_synced_at IS NULL OR cp.last_synced_at <= NOW() - make_interval(hours => 20))
      UNION ALL SELECT ump.creator_username FROM surface_pins sp JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
    ),
    valid_handles AS MATERIALIZED (
      SELECT DISTINCT LOWER(TRIM(REPLACE(COALESCE(raw_username, ''), '@', ''))) AS username
      FROM raw_handles WHERE BTRIM(COALESCE(raw_username, '')) <> ''
    )
    SELECT EXISTS (
      SELECT 1 FROM valid_handles vh LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = vh.username
      WHERE ${validPred} AND ${duePred}
    ) AS has_due;`;

  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'creators_due' : 'fresh' };
}

/**
 * Prong 2 (`domain-intelligence.yml`) indexed due-probe reusing `buildWhoisDueWhereFrag`
 * and `buildAdsDueWhereFrag({ retryFailedDays: 14 })`.
 */
export async function probeDomainsDue(sql, { workspaceId, folderId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };

  const surfacePinsFrag = buildDomainSurfacePinsFrag(wid, fid);
  const whoisDueFrag = buildWhoisDueWhereFrag({ forceRefresh: false });
  const adsDueFrag = buildAdsDueWhereFrag({ forceRefresh: false, retryFailedDays: 14 });
  const queryFrag = sqlFrag`
    WITH surface_pins AS (${surfacePinsFrag}),
    raw_domains AS (
      SELECT REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') AS domain, TRUE AS has_pin
      FROM surface_pins sp JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
      UNION ALL SELECT REGEXP_REPLACE(LOWER(BTRIM(fpd.domain)), '^www\\.', '') AS domain, FALSE AS has_pin
      FROM folder_pinned_domains fpd WHERE fpd.workspace_id = ${wid} AND (${fid}::int IS NULL OR fpd.folder_id = ${fid}) AND fpd.domain IS NOT NULL
      UNION ALL SELECT REGEXP_REPLACE(LOWER(BTRIM(ww.entity_key)), '^www\\.', '') AS domain, FALSE AS has_pin
      FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE
        AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) AND ww.entity_key IS NOT NULL AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    ext_domains AS (
      SELECT domain, BOOL_OR(has_pin) AS has_pin FROM raw_domains
      WHERE domain IS NOT NULL AND domain <> '' AND domain <> 'uploaded by user' AND domain LIKE '%.%' AND domain NOT LIKE '% %' AND LENGTH(domain) >= 4
        AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      GROUP BY domain
    )
    SELECT EXISTS (
      SELECT 1 FROM ext_domains ed
      LEFT JOIN domain_facts df ON df.domain = ed.domain
      LEFT JOIN domain_intelligence_rollup dir ON dir.workspace_id = ${wid} AND dir.domain = ed.domain
      WHERE (ed.has_pin = TRUE AND (dir.domain IS NULL OR dir.refreshed_at < NOW() - INTERVAL '60 minutes'))
        OR (${whoisDueFrag}) OR (${adsDueFrag})
    ) AS has_due;`;

  const rows = await execComposedSql(sql, ['', ''], queryFrag);
  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'domains_due' : 'fresh' };
}

function buildTaxonomyTermsCteSql(sql, { wid, fid, kid, plan }) {
  if (kid !== null) {
    return sql`raw_terms AS (
      (SELECT tk.keyword AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM tracked_keywords tk WHERE tk.id = ${kid})
      UNION ALL (SELECT ke.expanded_term AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.seed_keyword_id = ${kid} AND ke.routing_status <> 'dismissed' LIMIT ${TAXONOMY_PROBE_TERM_CAP})
    )`;
  }
  if (fid !== null) {
    return sql`raw_terms AS (
      (SELECT tk.keyword AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid})
      UNION ALL (SELECT ke.expanded_term AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_expansions ke WHERE ke.workspace_id = ${wid} AND ke.folder_id = ${fid} AND ke.routing_status <> 'dismissed' LIMIT ${TAXONOMY_PROBE_TERM_CAP})
      UNION ALL (SELECT ke.expanded_term AS term, ${plan.minKwRefreshDays}::int AS eff_days FROM keyword_folder_items kfi2 JOIN keyword_expansions ke ON ke.workspace_id = ${wid} AND ke.folder_id IS NULL AND ke.seed_keyword_id = kfi2.keyword_id WHERE kfi2.workspace_id = ${wid} AND kfi2.folder_id = ${fid} AND ke.routing_status <> 'dismissed' LIMIT ${TAXONOMY_PROBE_TERM_CAP})
    )`;
  }
  const wsDays = plan.wsPolicy.refreshDays > 0 ? plan.wsPolicy.refreshDays : plan.minKwRefreshDays;
  return sql`
    active_folders AS (SELECT f.fid, f.refresh_days FROM unnest(${plan.activeFolderIds}::int[], ${plan.activeFolderRefreshDays}::int[]) AS f(fid, refresh_days)),
    raw_terms AS (
      (SELECT tk.keyword AS term, af.refresh_days AS eff_days FROM active_folders af JOIN keyword_folder_items kfi ON kfi.workspace_id = ${wid} AND kfi.folder_id = af.fid JOIN tracked_keywords tk ON tk.id = kfi.keyword_id)
      UNION ALL (SELECT ke.expanded_term AS term, af.refresh_days AS eff_days FROM active_folders af JOIN keyword_expansions ke ON ke.workspace_id = ${wid} AND ke.folder_id = af.fid AND ke.routing_status <> 'dismissed' LIMIT ${TAXONOMY_PROBE_TERM_CAP})
      UNION ALL (SELECT ke.expanded_term AS term, af.refresh_days AS eff_days FROM active_folders af JOIN keyword_folder_items kfi2 ON kfi2.workspace_id = ${wid} AND kfi2.folder_id = af.fid JOIN keyword_expansions ke ON ke.workspace_id = ${wid} AND ke.folder_id IS NULL AND ke.seed_keyword_id = kfi2.keyword_id AND ke.routing_status <> 'dismissed' LIMIT ${TAXONOMY_PROBE_TERM_CAP})
      UNION ALL (SELECT tk.keyword AS term, ${wsDays}::int AS eff_days FROM workspace_keywords wk JOIN tracked_keywords tk ON tk.id = wk.keyword_id WHERE ${plan.includeStandalone}::boolean = TRUE AND wk.workspace_id = ${wid} AND wk.is_active = TRUE AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = wk.keyword_id))
      UNION ALL (SELECT ke.expanded_term AS term, ${wsDays}::int AS eff_days FROM keyword_expansions ke WHERE ${plan.includeStandalone}::boolean = TRUE AND ke.workspace_id = ${wid} AND ke.folder_id IS NULL AND ke.routing_status <> 'dismissed' LIMIT ${TAXONOMY_PROBE_TERM_CAP})
    )`;
}

function buildTaxonomyAnnSlugsCtesSql(sql, { scopePinsSql, annScopeKeys, annScopeDays, plan, tagSlugSql }) {
  const annExtractLateralSql = sql`
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(ump.visual_annotations) = 'array' THEN ump.visual_annotations ELSE '[]'::jsonb END
    ) AS je(elem)
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN jsonb_typeof(je.elem) = 'object' THEN COALESCE(je.elem->>'name', '')
        WHEN jsonb_typeof(je.elem) = 'string' THEN je.elem #>> '{}'
        ELSE ''
      END AS val
    ) tag_txt`;

  if (plan.minAnnotationPins > 1) {
    return sql`
      scoped_pins AS (${scopePinsSql}),
      scope_days AS (SELECT sd_u.scope_key, sd_u.ann_days FROM unnest(${annScopeKeys}::int[], ${annScopeDays}::int[]) AS sd_u(scope_key, ann_days)),
      distinct_scope_pins AS MATERIALIZED (
        SELECT DISTINCT sp.scope_key, sp.pin_id FROM scoped_pins sp LIMIT ${TAXONOMY_PROBE_PIN_CAP * 2}
      ),
      active_pins AS MATERIALIZED (
        SELECT DISTINCT dsp.pin_id FROM distinct_scope_pins dsp LIMIT ${TAXONOMY_PROBE_PIN_CAP}
      ),
      pin_raw_tags AS MATERIALIZED (
        SELECT DISTINCT ap.pin_id, LOWER(BTRIM(tag_txt.val)) AS raw_tag
        FROM active_pins ap JOIN universal_master_pins ump ON ump.pin_id = ap.pin_id
        ${annExtractLateralSql}
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE
          AND jsonb_typeof(ump.visual_annotations) = 'array'
          AND jsonb_array_length(ump.visual_annotations) > 0
          AND LENGTH(BTRIM(tag_txt.val)) >= 2
      ),
      distinct_raw_tags AS MATERIALIZED (SELECT DISTINCT prt.raw_tag FROM pin_raw_tags prt),
      raw_tag_slugs AS MATERIALIZED (
        SELECT drt.raw_tag, ${tagSlugSql} AS slug_val FROM distinct_raw_tags drt
      ),
      ann_slugs AS (
        SELECT rts.slug_val AS slug, MIN(COALESCE(sd.ann_days, ${plan.minAnnMappedDays}::int))::int AS eff_days
        FROM distinct_scope_pins dsp
        JOIN pin_raw_tags prt ON prt.pin_id = dsp.pin_id
        JOIN raw_tag_slugs rts ON rts.raw_tag = prt.raw_tag AND LENGTH(rts.slug_val) >= 2
        LEFT JOIN scope_days sd ON sd.scope_key = dsp.scope_key
        GROUP BY dsp.scope_key, rts.slug_val
        HAVING COUNT(DISTINCT dsp.pin_id) >= ${plan.minAnnotationPins}
      )`;
  }

  return sql`
    scoped_pins AS (${scopePinsSql}),
    scope_days AS (SELECT sd_u.scope_key, sd_u.ann_days FROM unnest(${annScopeKeys}::int[], ${annScopeDays}::int[]) AS sd_u(scope_key, ann_days)),
    active_pins AS MATERIALIZED (
      SELECT sp.pin_id, MIN(COALESCE(sd.ann_days, ${plan.minAnnMappedDays}::int))::int AS ann_days
      FROM scoped_pins sp LEFT JOIN scope_days sd ON sd.scope_key = sp.scope_key
      GROUP BY sp.pin_id LIMIT ${TAXONOMY_PROBE_PIN_CAP}
    ),
    distinct_raw_tags AS MATERIALIZED (
      SELECT LOWER(BTRIM(tag_txt.val)) AS raw_tag, MIN(ap.ann_days)::int AS eff_days
      FROM active_pins ap JOIN universal_master_pins ump ON ump.pin_id = ap.pin_id
      ${annExtractLateralSql}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND jsonb_typeof(ump.visual_annotations) = 'array'
        AND jsonb_array_length(ump.visual_annotations) > 0
        AND LENGTH(BTRIM(tag_txt.val)) >= 2
      GROUP BY 1
    ),
    tag_slugs AS MATERIALIZED (
      SELECT ${tagSlugSql} AS slug_val, drt.eff_days FROM distinct_raw_tags drt
    ),
    ann_slugs AS (
      SELECT tgs.slug_val AS slug, MIN(tgs.eff_days)::int AS eff_days
      FROM tag_slugs tgs WHERE LENGTH(tgs.slug_val) >= 2 GROUP BY tgs.slug_val
    )`;
}

/**
 * Prong 3 (`taxonomy-harvester.yml`) combined sub-10ms indexed due-probe with full workspace/folder
 * policy & `[0.90, 1.10]` deterministic slug-jitter parity against Stage 0 `collectShardedGlobalDueTerms`.
 */
export async function probeTaxonomyDue(sql, { workspaceId, folderId = null, keywordId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  if (typeof sql !== 'function' || wid === null) return { due: 0, has_due: false, reason: 'invalid_scope' };

  const plan = await resolveTaxonomyProbePlan(sql, { wid, fid, kid });
  if (!plan.active) return { due: 0, has_due: false, reason: plan.reason };

  const nowMs = Date.now();
  const termSlugSql = interestSlugPgExprSql(sql, 'dt.norm_term');
  const tagSlugSql = interestSlugPgExprSql(sql, 'drt.raw_tag');
  const termsCteSql = buildTaxonomyTermsCteSql(sql, { wid, fid, kid, plan });
  const scopePinsSql = buildTaxonomyProbePinsSql(sql, { wid, fid, kid, plan });
  const annScopeKeys = Array.from(plan.scopeAnnDaysMap.keys());
  const annScopeDays = Array.from(plan.scopeAnnDaysMap.values());
  const annSlugsCtesSql = buildTaxonomyAnnSlugsCtesSql(sql, { scopePinsSql, annScopeKeys, annScopeDays, plan, tagSlugSql });
  const minPossibleDays = Math.max(
    1,
    Math.min(
      Number(plan.minKwRefreshDays) || 7,
      Number(plan.minAnnMappedDays) || 60,
      Number(plan.unmappedRetryDays) || 30
    )
  );

  const rows = await sql`
    WITH ${termsCteSql},
    distinct_terms AS MATERIALIZED (
      SELECT LOWER(BTRIM(rt.term)) AS norm_term, MIN(rt.eff_days)::int AS eff_days
      FROM raw_terms rt WHERE LENGTH(BTRIM(COALESCE(rt.term, ''))) >= 2 GROUP BY 1
    ),
    term_slugs AS MATERIALIZED (
      SELECT ${termSlugSql} AS slug_val, dt.eff_days FROM distinct_terms dt
    ),
    slugged AS (
      SELECT ts.slug_val AS slug, MIN(ts.eff_days)::int AS eff_days
      FROM term_slugs ts WHERE LENGTH(ts.slug_val) >= 2 GROUP BY ts.slug_val
    ),
    ${annSlugsCtesSql}
    SELECT kind, slug, days, updated_at, is_mapped FROM (
      (SELECT 'kw'::text AS kind, s.slug, s.eff_days AS days, tc.updated_at,
              (CASE WHEN tc.filter_key IS NULL OR tc.updated_at > NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
                    THEN TRUE ELSE LOWER(COALESCE(tc.payload->>'mapped', 'true')) <> 'false' END) AS is_mapped
       FROM slugged s
       LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = s.slug
       WHERE tc.filter_key IS NULL
          OR (tc.updated_at <= NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
              AND tc.updated_at <= NOW() - make_interval(secs => (CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false' THEN ${plan.unmappedRetryDays} ELSE s.eff_days END)::double precision * 77760.0))
       LIMIT ${TAXONOMY_PROBE_ROW_LIMIT})
      UNION ALL
      (SELECT 'ann'::text AS kind, a.slug, a.eff_days AS days, tc.updated_at,
              (CASE WHEN tc.filter_key IS NULL OR tc.updated_at > NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
                    THEN TRUE ELSE LOWER(COALESCE(tc.payload->>'mapped', 'true')) <> 'false' END) AS is_mapped
       FROM ann_slugs a
       LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = a.slug
       WHERE tc.filter_key IS NULL
          OR (tc.updated_at <= NOW() - make_interval(secs => ${minPossibleDays}::double precision * 77760.0)
              AND tc.updated_at <= NOW() - make_interval(secs => (CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false' THEN ${plan.unmappedRetryDays} ELSE a.eff_days END)::double precision * 77760.0))
       LIMIT ${TAXONOMY_PROBE_ROW_LIMIT})
    ) probe_due
    LIMIT ${TAXONOMY_PROBE_ROW_LIMIT};`;

  for (const r of (Array.isArray(rows) ? rows : [])) {
    const isAnn = r?.kind === 'ann' || (r?.kind == null && r?.scope_key !== undefined);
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

  return { due: 0, has_due: false, reason: 'fresh' };
}
