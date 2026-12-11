/**
 * Indexed <10ms Post-Crawl Due-Probes (`src/modules/fanout/fanout-due-probes.mjs`)
 *
 * Layer L4a Leaf (`< 360 LOC`, 0 SCCs) executing short-circuiting indexed `EXISTS`
 * probes for the 3 zero-cookie operational fan-out prongs:
 *   - Prong 1 (`creators`): Active/accepted discovery surfaces ONLY (strictly excludes
 *     raw unpromoted `candidate_graph_nodes` and blocked/reserved handles)
 *   - Prong 2 (`domains`): Workspace external domains (excluding Pinterest internal hosts)
 *     with strict 60-minute failed/shielded/protected WHOIS & ads.txt retry cooldown
 *   - Prong 3 (`taxonomy`): 5 discovery surfaces + owned `tracked_keywords` against
 *     `trends_cache` (`cache_kind = 'interest_taxonomy'`, 60d/30d annotations, 7d/30d keywords)
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { SQL_BLOCKED_CREATOR_HANDLES } from '../../domain/normalizers.mjs';
import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';

const VALID_CREATOR_HANDLE_RE = '^[a-z0-9][a-z0-9._-]{1,49}$';
const BLOCKED_CREATOR_PREFIX_RE = '^(preview_|__system_)';
const ISO_TS_PREFIX_RE = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T';
const PROBE_SURFACE_PIN_CAP = 250;

const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

function creatorDuePredSql(sql) {
  return sql`(
    cp.id IS NULL
    OR (
      cp.last_synced_at IS NULL
      AND (
        NOT (jsonb_typeof(cp.metadata) = 'object' AND cp.metadata ? 'profile_metrics_attempted_at')
        OR (
          CASE
            WHEN COALESCE(cp.metadata->>'profile_metrics_attempted_at', '') ~ ${ISO_TS_PREFIX_RE}
              THEN (cp.metadata->>'profile_metrics_attempted_at')::timestamptz < NOW() - INTERVAL '60 minutes'
            ELSE TRUE
          END
        )
      )
    )
    OR cp.last_synced_at < NOW() - INTERVAL '24 hours'
    OR (
      COALESCE(cp.monthly_reach, 0) = 0
      AND COALESCE(cp.profile_views, 0) = 0
      AND COALESCE(cp.follower_count, 0) = 0
      AND cp.last_synced_at < NOW() - INTERVAL '6 hours'
    )
  )`;
}

function validPinCreatorHandleSql(sql) {
  return sql`(
    ump.creator_username IS NOT NULL
    AND BTRIM(ump.creator_username) <> ''
    AND LOWER(LTRIM(BTRIM(ump.creator_username), '@')) ~ ${VALID_CREATOR_HANDLE_RE}
    AND LOWER(LTRIM(BTRIM(ump.creator_username), '@')) !~ ${BLOCKED_CREATOR_PREFIX_RE}
    AND NOT (LOWER(LTRIM(BTRIM(ump.creator_username), '@')) = ANY(${SQL_BLOCKED_CREATOR_HANDLES}::text[]))
  )`;
}

function serpOwnershipPredSql(sql, wid, fid, kid = null) {
  if (kid !== null) {
    return sql`(
      ksp.keyword_id = ${kid}
      AND (
        EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ${kid} AND wk.is_active = TRUE)
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ${kid} AND kfi.is_active = TRUE)
      )
    )`;
  }
  if (fid !== null) {
    return sql`EXISTS (
      SELECT 1 FROM keyword_folder_items kfi
      WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE
    )`;
  }
  return sql`(
    EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
    OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE)
  )`;
}

function buildCoreSurfacePinsSql(sql, wid, fid, kid = null, { includeTrackedCreators = false, includePromotedAds = false } = {}) {
  const serpOwn = serpOwnershipPredSql(sql, wid, fid, kid);
  const baseSql = sql`
    (
      SELECT ksp.pin_id FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid} AND ${serpOwn}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      LIMIT ${PROBE_SURFACE_PIN_CAP}
    )
    UNION ALL
    (
      SELECT ctp.pin_id FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        AND (${fid}::int IS NULL OR ctp.folder_id = ${fid}) AND ${kid}::int IS NULL
      LIMIT ${PROBE_SURFACE_PIN_CAP}
    )
    UNION ALL
    (
      SELECT wnp.pin_id FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND COALESCE(wnp.stage, '') <> 'discarded'
        AND (${fid}::int IS NULL OR wnp.folder_id = ${fid})
        AND (${kid}::int IS NULL OR wnp.source_keyword_id = ${kid})
      LIMIT ${PROBE_SURFACE_PIN_CAP}
    )
    UNION ALL
    (
      SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE
        AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) AND ${kid}::int IS NULL
      LIMIT ${PROBE_SURFACE_PIN_CAP}
    )
  `;
  const withTracked = includeTrackedCreators
    ? sql`${baseSql} UNION ALL (
      SELECT wctp.pin_id FROM workspace_creator_tracked_pins wctp
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
        AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid}) AND ${kid}::int IS NULL
      LIMIT ${PROBE_SURFACE_PIN_CAP}
    )`
    : baseSql;
  if (!includePromotedAds) return withTracked;
  return sql`${withTracked} UNION ALL (
    SELECT kspp.pin_id FROM keyword_serp_promoted_pins kspp
    WHERE kspp.workspace_id = ${wid} AND kspp.pin_id IS NOT NULL
      AND (${kid}::int IS NULL OR kspp.keyword_id = ${kid})
      AND (${fid}::int IS NULL OR EXISTS (
        SELECT 1 FROM keyword_folder_items kfi
        WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = kspp.keyword_id
      ))
    LIMIT ${PROBE_SURFACE_PIN_CAP}
  )`;
}

/**
 * Prong 1 (`creator-profile-metrics.yml`) indexed due-probe.
 * Strictly scopes to accepted/active discovery surfaces and excludes raw unpromoted `candidate_graph_nodes`.
 */
export async function probeCreatorsDue(sql, { workspaceId, folderId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  if (typeof sql !== 'function' || wid === null) {
    return { due: 0, has_due: false, reason: 'invalid_scope' };
  }

  const duePred = creatorDuePredSql(sql);
  const validHandle = validPinCreatorHandleSql(sql);
  const surfacePinsSql = buildCoreSurfacePinsSql(sql, wid, fid);

  const rows = await sql`
    WITH surface_pins AS (${surfacePinsSql}),
    candidate_handles AS (
      SELECT LOWER(cp.username) AS handle
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.workspace_id = ${wid} AND fci.is_active = TRUE
        AND (${fid}::int IS NULL OR fci.folder_id = ${fid})
      UNION
      SELECT LOWER(ww.entity_key) AS handle
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.is_paused = FALSE
        AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid})
      UNION
      SELECT LOWER(cp.username) AS handle
      FROM workspace_creator_tracked_pins wctp
      JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
        AND (${fid}::int IS NULL OR wctp.source_folder_id = ${fid})
      UNION
      SELECT LOWER(LTRIM(BTRIM(ump.creator_username), '@')) AS handle
      FROM surface_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE ${validHandle}
    )
    SELECT EXISTS (
      SELECT 1 FROM candidate_handles ch
      LEFT JOIN competitor_profiles cp ON LOWER(cp.username) = ch.handle
      WHERE ${duePred}
    ) AS has_due;
  `;

  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'creators_due' : 'fresh' };
}

/**
 * Prong 2 (`domain-intelligence.yml`) indexed due-probe.
 * Enforces strict 60-minute failed/shielded/protected cooldown on `whois_checked_at`,
 * `updated_at_whois`, and `ads_checked_at`, plus `domain_intelligence_rollup` freshness.
 */
export async function probeDomainsDue(sql, { workspaceId, folderId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  if (typeof sql !== 'function' || wid === null) {
    return { due: 0, has_due: false, reason: 'invalid_scope' };
  }

  const surfacePinsSql = buildCoreSurfacePinsSql(sql, wid, fid, null, { includeTrackedCreators: true });

  const rows = await sql`
    WITH surface_pins AS (${surfacePinsSql}),
    raw_domains AS (
      SELECT REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') AS domain
      FROM surface_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
      UNION
      SELECT REGEXP_REPLACE(LOWER(BTRIM(fpd.domain)), '^www\\.', '') AS domain
      FROM folder_pinned_domains fpd
      WHERE fpd.workspace_id = ${wid} AND (${fid}::int IS NULL OR fpd.folder_id = ${fid}) AND fpd.domain IS NOT NULL
      UNION
      SELECT REGEXP_REPLACE(LOWER(BTRIM(ww.entity_key)), '^www\\.', '') AS domain
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE
        AND (${fid}::int IS NULL OR ww.added_from_folder_id = ${fid}) AND ww.entity_key IS NOT NULL
    ),
    ext_domains AS (
      SELECT DISTINCT domain FROM raw_domains
      WHERE domain IS NOT NULL AND domain <> '' AND domain <> 'uploaded by user'
        AND domain LIKE '%.%' AND domain NOT LIKE '% %' AND LENGTH(domain) >= 4
        AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
    )
    SELECT EXISTS (
      SELECT 1 FROM ext_domains ed
      LEFT JOIN domain_facts df ON df.domain = ed.domain
      LEFT JOIN domain_intelligence_rollup dir ON dir.workspace_id = ${wid} AND dir.domain = ed.domain
      WHERE
        df.domain IS NULL
        OR dir.domain IS NULL
        OR dir.refreshed_at < NOW() - INTERVAL '60 minutes'
        OR (
          (df.whois_checked_at IS NULL OR df.whois_checked_at < NOW() - INTERVAL '60 minutes')
          AND (df.updated_at_whois IS NULL OR df.updated_at_whois < NOW() - INTERVAL '60 minutes')
          AND (
            (
              COALESCE(df.lookup_status, 'pending') NOT IN ('resolved', 'failed', 'shielded', 'protected')
              AND COALESCE(df.age_status, 'unchecked') NOT IN ('resolved', 'failed', 'shielded', 'protected')
              AND df.age_days IS NULL
            )
            OR (
              (df.lookup_status IN ('failed', 'shielded', 'protected') OR df.age_status IN ('failed', 'shielded', 'protected'))
              AND df.age_days IS NULL
              AND COALESCE(df.whois_checked_at, df.updated_at_whois, df.updated_at) < NOW() - INTERVAL '30 days'
            )
          )
        )
        OR (
          (df.ads_checked_at IS NULL OR df.ads_checked_at < NOW() - INTERVAL '60 minutes')
          AND (
            df.ad_network IS NULL OR df.ad_network = 'unchecked'
            OR (
              COALESCE(df.ads_txt_status, 'pending') = 'pending'
              AND COALESCE(df.ad_network, 'unchecked') NOT IN ('failed', 'protected', 'shielded')
            )
            OR (
              (df.ad_network IN ('failed', 'protected', 'shielded') OR df.ads_txt_status IN ('failed', 'protected', 'shielded'))
              AND COALESCE(df.ads_checked_at, df.updated_at) < NOW() - INTERVAL '7 days'
            )
          )
        )
    ) AS has_due;
  `;

  const hasDue = Boolean(Array.isArray(rows) && rows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'domains_due' : 'fresh' };
}

/**
 * Prong 3 (`taxonomy-harvester.yml`) indexed due-probe across 5 discovery surfaces + owned `tracked_keywords`.
 * Applies exact 7d mapped / 30d unmapped policy on owned `tracked_keywords`, and 60d mapped / 30d unmapped
 * on normalized pin annotation slugs against `trends_cache` (`cache_kind = 'interest_taxonomy'`).
 */
export async function probeTaxonomyDue(sql, { workspaceId, folderId = null, keywordId = null } = {}) {
  const wid = parsePosInt(workspaceId);
  const fid = parsePosInt(folderId);
  const kid = parsePosInt(keywordId);
  if (typeof sql !== 'function' || wid === null) {
    return { due: 0, has_due: false, reason: 'invalid_scope' };
  }

  const kwSlugSql = interestSlugPgExprSql(sql, 'tk.keyword');
  const kwRows = await sql`
    WITH owned_kws AS (
      SELECT DISTINCT tk.id, tk.keyword FROM tracked_keywords tk
      WHERE (${kid}::int IS NULL OR tk.id = ${kid})
        AND (
          (${fid}::int IS NOT NULL AND EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.keyword_id = tk.id AND kfi.is_active = TRUE
          ))
          OR (${fid}::int IS NULL AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = tk.id AND wk.is_active = TRUE)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = tk.id AND kfi.is_active = TRUE)
          ))
        )
      LIMIT ${PROBE_SURFACE_PIN_CAP}
    )
    SELECT EXISTS (
      SELECT 1 FROM owned_kws tk
      CROSS JOIN LATERAL (SELECT ${kwSlugSql} AS slug_val) sl
      LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = sl.slug_val
      WHERE LENGTH(sl.slug_val) >= 2
        AND (
          tc.filter_key IS NULL OR tc.updated_at IS NULL
          OR (
            CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false'
              THEN tc.updated_at <= NOW() - INTERVAL '30 days'
              ELSE tc.updated_at <= NOW() - INTERVAL '7 days'
            END
          )
        )
    ) AS has_due;
  `;

  if (Array.isArray(kwRows) && kwRows[0]?.has_due) {
    return { due: 1, has_due: true, reason: 'tracked_keywords_due' };
  }

  const tagSlugSql = interestSlugPgExprSql(sql, 't.raw_tag');
  const surfacePinsSql = buildCoreSurfacePinsSql(sql, wid, fid, kid, { includeTrackedCreators: true, includePromotedAds: true });

  const annRows = await sql`
    WITH surface_pins AS (${surfacePinsSql}),
    distinct_pins AS (SELECT DISTINCT pin_id FROM surface_pins)
    SELECT EXISTS (
      SELECT 1 FROM distinct_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      CROSS JOIN LATERAL UNNEST(public.pae_extract_annotation_tags(ump.visual_annotations)) AS t(raw_tag)
      CROSS JOIN LATERAL (SELECT ${tagSlugSql} AS slug_val) sl
      LEFT JOIN trends_cache tc ON tc.cache_kind = 'interest_taxonomy' AND tc.country = 'US' AND tc.filter_key = sl.slug_val
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND jsonb_array_length(ump.visual_annotations) > 0
        AND LENGTH(BTRIM(t.raw_tag)) >= 2 AND LENGTH(sl.slug_val) >= 2
        AND (
          tc.filter_key IS NULL OR tc.updated_at IS NULL
          OR (
            CASE WHEN LOWER(COALESCE(tc.payload->>'mapped', 'true')) = 'false'
              THEN tc.updated_at <= NOW() - INTERVAL '30 days'
              ELSE tc.updated_at <= NOW() - INTERVAL '60 days'
            END
          )
        )
    ) AS has_due;
  `;

  const hasDue = Boolean(Array.isArray(annRows) && annRows[0]?.has_due);
  return { due: hasDue ? 1 : 0, has_due: hasDue, reason: hasDue ? 'annotations_due' : 'fresh' };
}
