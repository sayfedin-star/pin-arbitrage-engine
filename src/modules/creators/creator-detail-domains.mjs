/**
 * src/modules/creators/creator-detail-domains.mjs
 *
 * Layer 4a — Single-Pass `MATERIALIZED direct_pins` Telemetry, Inline External `domains[]`
 * (100% external websites visible; excluding ONLY Pinterest internal hosts),
 * `linkless_summary`, and Workspace-Scoped `domain_ecosystem` for `GET /api/creators/detail`.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { isSharedMultiTenantHost } from '../../domain/verified-domain-ownership.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';
import { deriveBrandPreviewAliasForDomain } from './creator-verified-domains-sql.mjs';

function toFiniteNumber(val, fallback = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function round1(val) {
  return Number(toFiniteNumber(val, 0).toFixed(1));
}

function round2(val) {
  return Number(toFiniteNumber(val, 0).toFixed(2));
}

/**
 * Formats raw SQL `domains_json` and `linkless_pin_count` into the canonical V6
 * Creator Studio `domains[]` and `linkless_summary` structures.
 */
export function formatCreatorDetailDomains({
  rawDomains = [],
  totalCatalogPins = 0,
  linklessPinCount = 0,
  primaryDomain = '',
  verifiedDomains = [],
  dossierDomainSet = null
} = {}) {
  let parsed = rawDomains;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (_) { parsed = []; }
  }
  const totalPins = Math.max(0, Math.trunc(toFiniteNumber(totalCatalogPins, 0)));
  const cleanPrimary = String(primaryDomain || '').trim().toLowerCase().replace(/^www\./, '');
  const verifiedSet = new Set(
    (Array.isArray(verifiedDomains) ? verifiedDomains : [])
      .map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, ''))
      .filter((d) => d && !isSharedMultiTenantHost(d))
  );
  const list = Array.isArray(parsed) ? parsed : [];

  const domains = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const dom = String(item.domain || '').trim().toLowerCase().replace(/^www\./, '');
    if (!dom || !dom.includes('.') || isPinterestInternalDomain(dom)) continue;
    const pinCount = Math.max(0, Math.trunc(toFiniteNumber(item.pin_count, 0)));
    if (pinCount <= 0) continue;
    const sharePct = totalPins > 0 ? round1((pinCount / totalPins) * 100) : 0;
    const deltaRaw = item.delta_saves_24h;
    const hasDelta = deltaRaw !== null && deltaRaw !== undefined && deltaRaw !== '' && Number.isFinite(Number(deltaRaw));
    const isWatchlisted = Boolean(item.is_watchlisted);
    domains.push({
      domain: dom,
      is_primary: Boolean(item.is_primary === true || (cleanPrimary && dom === cleanPrimary)),
      is_verified_domain: verifiedSet.has(dom),
      pin_count: pinCount,
      share_pct: sharePct,
      total_saves: Math.max(0, Math.trunc(toFiniteNumber(item.total_saves, 0))),
      daily_saves_velocity: round2(item.daily_saves_velocity),
      delta_saves_24h: hasDelta ? Math.round(Number(deltaRaw)) : 0,
      is_watchlisted: isWatchlisted,
      has_domain_dossier: Boolean(isWatchlisted || item.has_domain_dossier === true || (dossierDomainSet && dossierDomainSet.has(dom)))
    });
  }

  domains.sort((a, b) => {
    if (a.is_primary !== b.is_primary) return a.is_primary ? -1 : 1;
    if (b.pin_count !== a.pin_count) return b.pin_count - a.pin_count;
    if (b.total_saves !== a.total_saves) return b.total_saves - a.total_saves;
    return a.domain.localeCompare(b.domain);
  });

  const cleanLinkless = Math.max(0, Math.trunc(toFiniteNumber(linklessPinCount, 0)));
  const linklessSummary = {
    pin_count: cleanLinkless,
    share_pct: totalPins > 0 ? round1((cleanLinkless / totalPins) * 100) : 0
  };

  return { domains, linkless_summary: linklessSummary };
}

/**
 * Executes ONE `WITH direct_pins AS MATERIALIZED (...)` multi-CTE query computing:
 * - inferred `resolved_primary_domain` (when creator `website_url` is absent)
 * - catalog/engagement/velocity aggregates (`aggStats`)
 * - inline external `domains[]` (100% external websites visible, excluding only Pinterest internal hosts)
 * - `linkless_summary`
 * - `domainEcosystem` (official vs. workspace-visible curator pins on primary domain)
 *
 * When `effectiveFullSweep === false`, restricts `direct_pins` strictly to caller-workspace-owned
 * pins matching creator handle (zero `WS1` catalog leak).
 */
export async function queryCreatorDetailMetricsAndDomains(sql, {
  compId,
  normUser,
  initialPrimaryDomain = '',
  verifiedDomains = undefined,
  includeCurators = false,
  wid = null,
  effectiveFullSweep = false
}) {
  const scopePinFilterSql = wid !== null ? workspaceOwnsVisiblePinSql(sql, wid, 'ump') : sql`TRUE`;
  const scopePinFilterForCopSql = wid !== null ? workspaceOwnsVisiblePinSql(sql, wid, 'cop') : sql`TRUE`;
  const cleanInitialPrimary = (initialPrimaryDomain && !isPinterestInternalDomain(initialPrimaryDomain))
    ? String(initialPrimaryDomain).trim().toLowerCase().replace(/^www\./, '')
    : '';
  const effectiveVerifiedDomains = Array.isArray(verifiedDomains)
    ? verifiedDomains
        .map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, ''))
        .filter((d) => d && !isPinterestInternalDomain(d) && !isSharedMultiTenantHost(d))
    : (cleanInitialPrimary && !isSharedMultiTenantHost(cleanInitialPrimary) ? [cleanInitialPrimary] : []);
  const hasVerifiedDomains = effectiveVerifiedDomains.length > 0;
  const verifiedAliases = effectiveVerifiedDomains.map((d) => deriveBrandPreviewAliasForDomain(d)).filter(Boolean);
  const expandCuratorsInDomains = Boolean(includeCurators && hasVerifiedDomains);
  const hasWid = wid !== null && Number.isInteger(Number(wid)) && Number(wid) > 0;
  const watchWid = hasWid ? Number(wid) : 0;
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, {
    wid: hasWid ? watchWid : null,
    pinIdsCteName: 'direct_pins',
    pinIdsAlreadyDistinct: true
  });
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');

  const rows = await sql`
    WITH base_direct_pins AS MATERIALIZED (
      WITH cbp_ids AS MATERIALIZED (
        SELECT DISTINCT cbp.pin_id
        FROM competitor_board_pins cbp
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${compId}
      ),
      creator_own_pins AS MATERIALIZED (
        SELECT
          ump.pin_id, ump.save_count, ump.repin_count, ump.share_count, ump.daily_save_velocity,
          ump.delta_saves_24h, ump.delta_repins_24h, ump.destination_url, ump.created_at_pinterest,
          ump.first_discovered_at, ump.clean_domain, ump.is_linkless, (NOT ${liveUmpSql}) AS is_deleted
        FROM universal_master_pins ump
        WHERE ${normUser} <> '' AND ump.pin_id ~ '^[0-9]{10,30}$'
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ${normUser}
      ),
      cbp_only_ids AS MATERIALIZED (
        SELECT ci.pin_id
        FROM cbp_ids ci
        WHERE NOT EXISTS (SELECT 1 FROM creator_own_pins cop WHERE cop.pin_id = ci.pin_id)
      )
      SELECT DISTINCT ON (pin_id)
        pin_id, save_count, repin_count, share_count, daily_save_velocity,
        delta_saves_24h, delta_repins_24h, destination_url, created_at_pinterest,
        first_discovered_at, clean_domain, is_linkless, is_deleted
      FROM (
        SELECT cop.*, 0 AS src_priority
        FROM creator_own_pins cop
        JOIN cbp_ids ci ON ci.pin_id = cop.pin_id
        UNION ALL
        SELECT
          ump.pin_id, ump.save_count, ump.repin_count, ump.share_count, ump.daily_save_velocity,
          ump.delta_saves_24h, ump.delta_repins_24h, ump.destination_url, ump.created_at_pinterest,
          ump.first_discovered_at, ump.clean_domain, ump.is_linkless, (NOT ${liveUmpSql}) AS is_deleted, 0 AS src_priority
        FROM universal_master_pins ump
        WHERE EXISTS (SELECT 1 FROM cbp_only_ids)
          AND ump.pin_id = ANY(ARRAY(SELECT pin_id FROM cbp_only_ids))
          AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT cop.*, 1 AS src_priority
        FROM creator_own_pins cop
        WHERE NOT EXISTS (SELECT 1 FROM cbp_ids ci WHERE ci.pin_id = cop.pin_id)
          AND ${scopePinFilterForCopSql}
      ) dp_raw
      ORDER BY pin_id, src_priority ASC
    ),
    inferred_primary AS (
      SELECT
        COALESCE(
          NULLIF(${effectiveVerifiedDomains[0] || cleanInitialPrimary}::text, ''),
          ''
        ) AS primary_domain
    ),
    resolved_alias AS (
      SELECT
        ip.primary_domain,
        CASE
          WHEN ${hasVerifiedDomains} = TRUE AND ip.primary_domain <> '' AND POSITION('.' IN ip.primary_domain) > 0
            THEN 'preview_' || TRIM(BOTH '_' FROM REGEXP_REPLACE(ip.primary_domain, '[^a-z0-9]+', '_', 'g'))
          ELSE ''
        END AS brand_preview_alias
      FROM inferred_primary ip
    ),
    direct_pins AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id)
        pin_id, save_count, repin_count, share_count, daily_save_velocity,
        delta_saves_24h, delta_repins_24h, destination_url, created_at_pinterest,
        first_discovered_at, clean_domain, is_linkless, is_deleted
      FROM (
        SELECT bdp.*, 0 AS dp_pri FROM base_direct_pins bdp
        UNION ALL
        SELECT
          ump.pin_id, ump.save_count, ump.repin_count, ump.share_count, ump.daily_save_velocity,
          ump.delta_saves_24h, ump.delta_repins_24h, ump.destination_url, ump.created_at_pinterest,
          ump.first_discovered_at, ump.clean_domain, ump.is_linkless, (NOT ${liveUmpSql}) AS is_deleted, 1 AS dp_pri
        FROM resolved_alias ra
        JOIN universal_master_pins ump
          ON ump.clean_domain = ANY(${effectiveVerifiedDomains}::text[])
         AND ump.clean_domain IS NOT NULL
         AND ump.clean_domain <> ''
        WHERE CARDINALITY(${effectiveVerifiedDomains}::text[]) > 0
          AND ump.pin_id ~ '^[0-9]{10,30}$'
          AND (
            LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
            OR (ra.brand_preview_alias <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ra.brand_preview_alias)
            OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ANY(${verifiedAliases}::text[])
          )
          AND NOT EXISTS (SELECT 1 FROM base_direct_pins bdp_ex WHERE bdp_ex.pin_id = ump.pin_id)
          AND ${scopePinFilterSql}
      ) merged_dp
      ORDER BY pin_id, dp_pri ASC
    ),
    ${velocityGateCtesSql}
    classified_cp AS (
      SELECT
        dp.pin_id,
        dp.save_count,
        dp.repin_count,
        dp.share_count,
        CASE
          WHEN dp.is_deleted OR pvg.pin_id IS NULL THEN NULL::double precision
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(dp.save_count, 0) >= 10000001 THEN 0::double precision
          ELSE pvg.ws_daily_save_velocity
        END AS daily_save_velocity,
        CASE
          WHEN dp.is_deleted OR pvg.pin_id IS NULL THEN NULL::bigint
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(dp.save_count, 0) >= 10000001 THEN 0::bigint
          ELSE pvg.ws_delta_saves_24h
        END AS delta_saves_24h,
        CASE
          WHEN dp.is_deleted OR pvg.pin_id IS NULL THEN NULL::bigint
          WHEN COALESCE(pvg.has_repin_ceiling, FALSE) OR COALESCE(dp.repin_count, 0) >= 10000001 THEN 0::bigint
          ELSE pvg.ws_delta_repins_24h
        END AS delta_repins_24h,
        dp.destination_url,
        dp.created_at_pinterest,
        dp.first_discovered_at,
        dp.clean_domain,
        dp.is_linkless,
        dp.is_deleted,
        REGEXP_REPLACE(LOWER(BTRIM(COALESCE(dp.clean_domain, ''))), '^www\\.', '') AS norm_dom,
        (
          (${hasVerifiedDomains} = FALSE AND ra.primary_domain = '')
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ra.primary_domain)
          OR (${hasVerifiedDomains} = TRUE AND REGEXP_REPLACE(LOWER(BTRIM(COALESCE(dp.clean_domain, ''))), '^www\\.', '') = ANY(${effectiveVerifiedDomains}::text[]))
          OR (REGEXP_REPLACE(LOWER(BTRIM(COALESCE(dp.clean_domain, ''))), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        ) AS is_official_domain,
        (
          NOT dp.is_deleted
          AND (
            COALESCE(dp.save_count, 0) >= 100
            OR (pvg.pin_id IS NOT NULL AND NOT COALESCE(pvg.has_save_ceiling, FALSE) AND COALESCE(dp.save_count, 0) < 10000001 AND COALESCE(pvg.ws_daily_save_velocity, 0) >= 3.5)
          )
        ) AS is_winning,
        (
          COALESCE(dp.is_linkless, FALSE) = TRUE
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic')
        ) AS is_linkless_pin
      FROM direct_pins dp
      CROSS JOIN resolved_alias ra
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = dp.pin_id
    ),
    agg_stats AS (
      SELECT
        COUNT(*)::int AS total_catalog_pins,
        COUNT(*) FILTER (WHERE is_official_domain = FALSE)::int AS external_pins_count,
        COUNT(*) FILTER (WHERE is_linkless_pin = TRUE)::int AS linkless_pin_count,
        COALESCE(SUM(save_count), 0)::bigint AS total_saves,
        COALESCE(SUM(save_count) FILTER (WHERE is_official_domain = FALSE), 0)::bigint AS external_saves,
        COALESCE(SUM(repin_count), 0)::bigint AS total_repins,
        COALESCE(SUM(share_count), 0)::bigint AS total_shares,
        COALESCE(SUM(COALESCE(delta_saves_24h, daily_save_velocity, 0)), 0)::numeric AS live_delta_saves_24h,
        COUNT(*) FILTER (WHERE delta_saves_24h IS NOT NULL OR COALESCE(daily_save_velocity, 0) > 0)::int AS pins_with_delta_saves,
        COALESCE(SUM(COALESCE(delta_repins_24h, 0)), 0)::numeric AS live_delta_repins_24h,
        COUNT(*) FILTER (WHERE delta_repins_24h IS NOT NULL)::int AS pins_with_delta_repins,
        MIN(COALESCE(created_at_pinterest, first_discovered_at)) AS earliest_pin_at,
        MIN(created_at_pinterest) AS earliest_dated_pin_at,
        MAX(COALESCE(created_at_pinterest, first_discovered_at)) AS latest_pin_at,
        COUNT(*) FILTER (WHERE created_at_pinterest >= NOW() - INTERVAL '30 days')::int AS pins_last_30d,
        COUNT(*) FILTER (WHERE created_at_pinterest IS NOT NULL)::int AS dated_pins_count,
        COUNT(*) FILTER (WHERE is_winning = TRUE)::int AS winning_pins_count,
        COUNT(DISTINCT CASE
          WHEN is_linkless_pin = FALSE
            AND norm_dom <> ''
            AND POSITION('.' IN norm_dom) > 0
            AND NOT (norm_dom ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
            AND NULLIF(NULLIF(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', ''), ''), '/') IS NOT NULL
          THEN norm_dom || ':' || REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', '')
        END)::int AS official_urls_count,
        GREATEST(1.0, EXTRACT(EPOCH FROM (MAX(created_at_pinterest) - MIN(created_at_pinterest))) / 86400.0) AS span_days
      FROM classified_cp
    ),
    curator_domain_pins AS MATERIALIZED (
      SELECT
        ump.pin_id,
        REGEXP_REPLACE(LOWER(BTRIM(COALESCE(ump.clean_domain, ''))), '^www\\.', '') AS norm_dom,
        COALESCE(ump.save_count, 0)::bigint AS save_count,
        ump.destination_url,
        CASE
          WHEN COALESCE(ump.save_count, 0) >= 10000001 THEN 0::double precision
          ELSE ump.daily_save_velocity
        END AS daily_save_velocity,
        CASE
          WHEN COALESCE(ump.save_count, 0) >= 10000001 THEN 0::bigint
          ELSE ump.delta_saves_24h
        END AS delta_saves_24h
      FROM resolved_alias ra
      JOIN universal_master_pins ump
        ON ump.clean_domain = ANY(${effectiveVerifiedDomains}::text[])
       AND ump.clean_domain IS NOT NULL
       AND ump.clean_domain <> ''
      WHERE CARDINALITY(${effectiveVerifiedDomains}::text[]) > 0
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ${scopePinFilterSql}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normUser}, ra.brand_preview_alias)
        AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${verifiedAliases}::text[]))
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
    ),
    domain_rows_src AS (
      SELECT c.norm_dom, c.save_count, c.daily_save_velocity, c.delta_saves_24h
      FROM classified_cp c
      WHERE c.is_linkless_pin = FALSE
        AND c.norm_dom <> ''
        AND POSITION('.' IN c.norm_dom) > 0
        AND NOT (c.norm_dom ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      UNION ALL
      SELECT cur.norm_dom, cur.save_count, cur.daily_save_velocity, cur.delta_saves_24h
      FROM curator_domain_pins cur
      WHERE cur.norm_dom <> ''
        AND ${expandCuratorsInDomains} = TRUE
        AND POSITION('.' IN cur.norm_dom) > 0
        AND NOT (cur.norm_dom ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
    ),
    domain_breakdown AS (
      SELECT
        c.norm_dom AS domain,
        (ra.primary_domain <> '' AND c.norm_dom = ra.primary_domain) AS is_primary,
        COUNT(*)::int AS pin_count,
        COALESCE(SUM(c.save_count), 0)::bigint AS total_saves,
        ROUND(COALESCE(SUM(c.daily_save_velocity) FILTER (WHERE COALESCE(c.daily_save_velocity, 0) > 0), 0)::numeric, 2) AS daily_saves_velocity,
        ROUND(COALESCE(SUM(COALESCE(c.delta_saves_24h, c.daily_save_velocity, 0)), 0)::numeric, 1) AS delta_saves_24h,
        CASE
          WHEN ${hasWid} = TRUE THEN EXISTS (
            SELECT 1 FROM workspace_watchlist ww_d
            WHERE ww_d.workspace_id = ${watchWid}
              AND ww_d.entity_type = 'domain'
              AND LOWER(ww_d.entity_key) = c.norm_dom
          )
          ELSE FALSE
        END AS is_watchlisted
      FROM domain_rows_src c
      CROSS JOIN resolved_alias ra
      GROUP BY c.norm_dom, ra.primary_domain
    ),
    eco_combined AS (
      SELECT
        c.pin_id,
        COALESCE(c.save_count, 0)::bigint AS saves,
        CASE
          WHEN NULLIF(NULLIF(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(c.destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', ''), ''), '/') IS NOT NULL
          THEN c.norm_dom || ':' || REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(c.destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', '')
          ELSE NULL
        END AS slug,
        'official'::text AS src
      FROM classified_cp c
      WHERE c.is_linkless_pin = FALSE
        AND c.norm_dom <> ''
        AND POSITION('.' IN c.norm_dom) > 0
        AND NOT (c.norm_dom ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      UNION ALL
      SELECT
        cur.pin_id,
        cur.save_count AS saves,
        CASE
          WHEN NULLIF(NULLIF(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(cur.destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', ''), ''), '/') IS NOT NULL
          THEN cur.norm_dom || ':' || REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(TRIM(COALESCE(cur.destination_url, ''))), '^https?://(www\\.)?[^/]+', ''), '[?#].*$', ''), '/+$', '')
          ELSE NULL
        END AS slug,
        'curator'::text AS src
      FROM curator_domain_pins cur
    ),
    eco_agg AS (
      SELECT
        COUNT(*) FILTER (WHERE src = 'curator')::int AS curator_pins,
        COALESCE(SUM(saves) FILTER (WHERE src = 'curator'), 0)::bigint AS curator_saves,
        COUNT(*)::int AS ecosystem_total_pins,
        COALESCE(SUM(saves), 0)::bigint AS ecosystem_total_saves,
        COUNT(DISTINCT slug) FILTER (WHERE slug IS NOT NULL AND slug <> '' AND slug <> '/')::int AS ecosystem_unique_urls
      FROM eco_combined
    )
    SELECT
      ra.primary_domain AS resolved_primary_domain,
      CASE
        WHEN ${hasWid} = TRUE AND ra.primary_domain <> '' THEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww_op
          WHERE ww_op.workspace_id = ${watchWid}
            AND ww_op.entity_type = 'domain'
            AND LOWER(ww_op.entity_key) = ra.primary_domain
        )
        ELSE FALSE
      END AS is_official_domain_watchlisted,
      a.*,
      e.curator_pins,
      e.curator_saves,
      e.ecosystem_total_pins,
      e.ecosystem_total_saves,
      e.ecosystem_unique_urls,
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'domain', d.domain,
              'is_primary', d.is_primary,
              'pin_count', d.pin_count,
              'total_saves', d.total_saves,
              'daily_saves_velocity', d.daily_saves_velocity,
              'delta_saves_24h', d.delta_saves_24h,
              'is_watchlisted', d.is_watchlisted
            )
            ORDER BY d.is_primary DESC, d.pin_count DESC, d.total_saves DESC, d.domain ASC
          )
          FROM domain_breakdown d
        ),
        '[]'::jsonb
      ) AS domains_json
    FROM resolved_alias ra
    CROSS JOIN agg_stats a
    CROSS JOIN eco_agg e;
  `;

  return (Array.isArray(rows) && rows[0]) ? rows[0] : {};
}
