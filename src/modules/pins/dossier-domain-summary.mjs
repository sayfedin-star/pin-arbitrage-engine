/**
 * src/modules/pins/dossier-domain-summary.mjs
 *
 * Layer-3 Pin Dossier Master + Watchlist + Domain Intelligence CTE Loader (`< 160 LOC`).
 * Collapses `universal_master_pins` (including `url_global_saves`, `pinner_username`,
 * `origin_creator_username`, `board_id`, `board_url`, `board_order_modified_at`,
 * `clean_domain`, `is_linkless`, `is_hydrated`, `is_carousel`, `has_ai_disclosure`,
 * `upload_provenance`, `root_pin_id`, `root_age_verified`), pin/domain `workspace_watchlist`,
 * `domain_intelligence_rollup`, and `domain_facts` into ONE fail-closed SQL roundtrip.
 */

import { toNullableNumber as toNullableNum, toNullableInt } from '../../lib/validators.mjs';
import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence.mjs';
import { normalizeRollupVelocity } from '../domains/domain-velocity-sentinel.mjs';
import { repoSafeIsoDate } from './dossier-normalizers.mjs';
import { computeDualAttributionPayload, parseDualAttrJsonObj } from './dossier-creator-context.mjs';

/**
 * Single-CTE fail-closed loader returning `{ pin, watchlistRow }`.
 * All domain rollup (`dir_*`) and `domain_facts` (`df_*`) columns live on `pin`
 * alongside `domain_is_watchlisted`, preserving compatibility with mock SQL fixtures
 * that return bare `universal_master_pins` rows.
 */
export async function loadPinMasterAndDomainSummary(sql, cleanPinId, effectiveWatchlistWid, captureDbErr) {
  const annotationTermSql = sql`CASE
    WHEN jsonb_typeof(ann.elem) = 'string' THEN ann.elem #>> '{}'
    WHEN jsonb_typeof(ann.elem) = 'object' THEN COALESCE(ann.elem->>'name', ann.elem->>'label', ann.elem->>'tag', ann.elem->>'term', '')
    ELSE ''
  END`;
  const annotationSlugSql = interestSlugPgExprSql(sql, annotationTermSql);

  const rows = await sql`
    WITH pin_row AS (
      SELECT
        pin_id, creator_username, pinner_username, origin_creator_username,
        board_id, board_name, board_slug, board_url, board_order_modified_at,
        title, domain, clean_domain, destination_url, is_linkless,
        image_url, description, alt_text, dominant_color, visual_annotations, created_at_pinterest,
        first_discovered_pillar, first_discovered_at,
        last_scraped_at, updated_at, url_global_saves,
        save_count, repin_count, comment_count, share_count, reaction_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        gains_5d, gains_7d, gains_10d, gains_15d,
        is_product, is_video, is_carousel, has_ai_disclosure, creation_method, upload_provenance,
        image_signature, seo_noindex_reason, is_repin, canonical_pin_id, root_pin_id, root_age_verified,
        COALESCE(metadata, '{}'::jsonb) AS metadata
      FROM universal_master_pins
      WHERE pin_id = ${cleanPinId}
      LIMIT 1
    ),
    pin_wl AS (
      SELECT id AS pin_watchlist_item_id
      FROM workspace_watchlist
      WHERE workspace_id = ${effectiveWatchlistWid}
        AND entity_type = 'pin'
        AND LOWER(entity_key) = LOWER(${cleanPinId})
      LIMIT 1
    ),
    pin_handles AS (
      SELECT
        NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(
          NULLIF(BTRIM(pr.pinner_username), ''),
          NULLIF(BTRIM(pr.metadata->'pinner'->>'username'), ''),
          NULLIF(BTRIM(pr.origin_creator_username), ''),
          NULLIF(BTRIM(pr.metadata->'native_creator'->>'username'), ''),
          NULLIF(BTRIM(pr.metadata->'origin_pinner'->>'username'), ''),
          NULLIF(BTRIM(pr.creator_username), ''),
          ''
        ), '@', ''))), '') AS saved_by_handle,
        CASE
          WHEN pr.is_linkless = FALSE AND pr.clean_domain IS NOT NULL THEN LOWER(BTRIM(pr.clean_domain))
          ELSE NULL
        END AS clean_domain_lower
      FROM pin_row pr
    )
    SELECT
      pr.*,
      (SELECT pin_watchlist_item_id FROM pin_wl) AS pin_watchlist_item_id,
      tc_sb.payload AS saved_by_non_biz_payload,
      CASE
        WHEN ph.saved_by_handle IS NOT NULL THEN (
          EXISTS (
            SELECT 1
            FROM folder_competitor_items fci_sb
            JOIN competitor_profiles sb_prof ON sb_prof.id = fci_sb.competitor_id
            WHERE fci_sb.workspace_id = ${effectiveWatchlistWid}
              AND fci_sb.is_active = TRUE
              AND LOWER(sb_prof.username) = ph.saved_by_handle
          )
          OR EXISTS (
            SELECT 1
            FROM workspace_watchlist ww_sb
            WHERE ww_sb.workspace_id = ${effectiveWatchlistWid}
              AND ww_sb.entity_type = 'creator'
              AND LOWER(ww_sb.entity_key) = ph.saved_by_handle
          )
        )
        ELSE FALSE
      END AS saved_by_is_tracked,
      CASE
        WHEN ph.clean_domain_lower IS NOT NULL THEN tc_wdo.payload->'by_domain'->ph.clean_domain_lower
        ELSE NULL
      END AS ws_domain_owner_json,
      cp_do.username AS verified_domain_owner_username,
      cp_do.display_name AS verified_domain_owner_full_name,
      cp_do.follower_count AS verified_domain_owner_follower_count,
      cp_do.metadata AS verified_domain_owner_metadata,
      oo_h.handle AS official_owner_handle,
      tc_oo.payload AS official_owner_non_biz_payload,
      CASE
        WHEN oo_h.handle IS NOT NULL THEN (
          EXISTS (
            SELECT 1
            FROM folder_competitor_items fci_oo
            JOIN competitor_profiles oo_prof ON oo_prof.id = fci_oo.competitor_id
            WHERE fci_oo.workspace_id = ${effectiveWatchlistWid}
              AND fci_oo.is_active = TRUE
              AND LOWER(oo_prof.username) = oo_h.handle
          )
          OR EXISTS (
            SELECT 1
            FROM workspace_watchlist ww_oo
            WHERE ww_oo.workspace_id = ${effectiveWatchlistWid}
              AND ww_oo.entity_type = 'creator'
              AND LOWER(ww_oo.entity_key) = oo_h.handle
          )
        )
        ELSE FALSE
      END AS official_owner_is_tracked,
      CASE
        WHEN pr.is_linkless = FALSE AND pr.clean_domain IS NOT NULL THEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww_d
          WHERE ww_d.workspace_id = ${effectiveWatchlistWid}
            AND ww_d.entity_type = 'domain'
            AND LOWER(ww_d.entity_key) = LOWER(pr.clean_domain)
        )
        ELSE FALSE
      END AS domain_is_watchlisted,
      CASE
        WHEN pr.is_linkless = FALSE AND pr.clean_domain IS NOT NULL THEN (
          COALESCE(dir.total_pins, 0) > 0
          OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww_hd
            WHERE ww_hd.workspace_id = ${effectiveWatchlistWid}
              AND ww_hd.entity_type = 'domain'
              AND LOWER(ww_hd.entity_key) = LOWER(pr.clean_domain)
          )
          OR EXISTS (
            SELECT 1 FROM folder_pinned_domains fpd
            WHERE fpd.workspace_id = ${effectiveWatchlistWid}
              AND LOWER(fpd.domain) = LOWER(pr.clean_domain)
          )
          OR EXISTS (
            SELECT 1 FROM universal_master_pins ump_d
            WHERE COALESCE(ump_d.is_repin, FALSE) = FALSE
              AND ump_d.clean_domain IS NOT NULL
              AND LOWER(ump_d.clean_domain) = LOWER(pr.clean_domain)
              AND (
                EXISTS (SELECT 1 FROM workspace_watchlist ww_pd WHERE ww_pd.workspace_id = ${effectiveWatchlistWid} AND ww_pd.entity_type = 'pin' AND LOWER(ww_pd.entity_key) = LOWER(ump_d.pin_id))
                OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_d WHERE ctp_d.workspace_id = ${effectiveWatchlistWid} AND ctp_d.pin_id = ump_d.pin_id AND ctp_d.is_active = TRUE)
                OR EXISTS (
                  SELECT 1 FROM keyword_serp_positions ksp_d
                  WHERE ksp_d.workspace_id = ${effectiveWatchlistWid} AND ksp_d.pin_id = ump_d.pin_id
                    AND (
                      EXISTS (SELECT 1 FROM keyword_folder_items kfi_d JOIN keyword_folders kf_d ON kf_d.id = kfi_d.folder_id WHERE kfi_d.keyword_id = ksp_d.keyword_id AND kf_d.workspace_id = ${effectiveWatchlistWid})
                      OR EXISTS (SELECT 1 FROM workspace_keywords wk_d WHERE wk_d.workspace_id = ${effectiveWatchlistWid} AND wk_d.keyword_id = ksp_d.keyword_id)
                    )
                    AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_d WHERE kip_d.workspace_id = ${effectiveWatchlistWid} AND kip_d.keyword_id = ksp_d.keyword_id AND kip_d.pin_id = ksp_d.pin_id)
                )
                OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_d WHERE wnp_d.workspace_id = ${effectiveWatchlistWid} AND wnp_d.pin_id = ump_d.pin_id AND wnp_d.stage <> 'discarded')
                OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_d WHERE wctp_d.workspace_id = ${effectiveWatchlistWid} AND wctp_d.pin_id = ump_d.pin_id AND wctp_d.is_active = TRUE)
              )
          )
        )
        ELSE FALSE
      END AS has_domain_dossier,
      CASE
        WHEN pr.pin_id IS NOT NULL
         AND NULLIF(BTRIM(COALESCE(pr.canonical_pin_id, pr.metadata->>'canonical_pin_id', '')), '') IS NOT NULL
         AND NULLIF(BTRIM(COALESCE(pr.canonical_pin_id, pr.metadata->>'canonical_pin_id', '')), '') <> pr.pin_id
        THEN EXISTS (
          SELECT 1 FROM universal_master_pins ump_can
          WHERE ump_can.pin_id = NULLIF(BTRIM(COALESCE(pr.canonical_pin_id, pr.metadata->>'canonical_pin_id', '')), '')
            AND (
              EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_c WHERE ctp_c.workspace_id = ${effectiveWatchlistWid} AND ctp_c.pin_id = ump_can.pin_id AND ctp_c.is_active = TRUE)
              OR EXISTS (SELECT 1 FROM workspace_watchlist ww_c WHERE ww_c.workspace_id = ${effectiveWatchlistWid} AND ww_c.entity_type = 'pin' AND LOWER(ww_c.entity_key) = LOWER(ump_can.pin_id))
              OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_c WHERE wnp_c.workspace_id = ${effectiveWatchlistWid} AND wnp_c.pin_id = ump_can.pin_id)
              OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_c WHERE wctp_c.workspace_id = ${effectiveWatchlistWid} AND wctp_c.pin_id = ump_can.pin_id AND wctp_c.is_active = TRUE)
              OR EXISTS (SELECT 1 FROM keyword_serp_positions ksp_c WHERE ksp_c.workspace_id = ${effectiveWatchlistWid} AND ksp_c.pin_id = ump_can.pin_id)
              OR EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp_c WHERE kspp_c.workspace_id = ${effectiveWatchlistWid} AND kspp_c.pin_id = ump_can.pin_id)
              OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs_c WHERE cpgs_c.workspace_id = ${effectiveWatchlistWid} AND cpgs_c.seed_pin_id = ump_can.pin_id AND cpgs_c.status = 'crawled')
              OR EXISTS (SELECT 1 FROM competitor_seed_pins csp_c WHERE csp_c.workspace_id = ${effectiveWatchlistWid} AND csp_c.pin_id = ump_can.pin_id)
              OR EXISTS (
                SELECT 1 FROM competitor_board_pins cbp_c
                JOIN competitor_profiles cp_c ON cp_c.id = cbp_c.competitor_id
                JOIN workspace_watchlist ww_fs_c
                  ON ww_fs_c.workspace_id = ${effectiveWatchlistWid} AND ww_fs_c.entity_type = 'creator'
                 AND ww_fs_c.sweep_mode = 'full_sweep' AND ww_fs_c.is_paused = FALSE
                 AND LOWER(ww_fs_c.entity_key) = LOWER(cp_c.username)
                WHERE cbp_c.pin_id = ump_can.pin_id
              )
            )
        )
        ELSE FALSE
      END AS canonical_has_dossier,
      COALESCE(tax_cache.taxonomy_cache_rows, '[]'::jsonb) AS taxonomy_cache_rows,
      dir.total_pins AS dir_total_pins,
      dir.active_serp_pins AS dir_active_serp_pins,
      dir.catalog_only_pins AS dir_catalog_only_pins,
      CASE WHEN dir.daily_saves_velocity < 0 THEN NULL::numeric ELSE dir.daily_saves_velocity END AS dir_daily_saves_velocity,
      CASE WHEN dir.avg_velocity < 0 THEN NULL::numeric ELSE dir.avg_velocity END AS dir_avg_velocity,
      dir.refreshed_at AS dir_refreshed_at,
      df.domain AS df_domain,
      df.age_days AS df_age_days,
      df.age_years AS df_age_years,
      df.age_status AS df_age_status,
      df.domain_created_at AS df_domain_created_at,
      df.domain_expires_at AS df_domain_expires_at,
      df.lookup_source AS df_lookup_source,
      df.lookup_status AS df_lookup_status,
      df.ad_network AS df_ad_network,
      df.ad_manager_domain AS df_ad_manager_domain,
      df.primary_pub_id AS df_primary_pub_id,
      df.ads_txt_status AS df_ads_txt_status
    FROM (SELECT 1) AS _anchor
    LEFT JOIN pin_row pr ON TRUE
    LEFT JOIN pin_handles ph ON TRUE
    LEFT JOIN trends_cache tc_sb
      ON tc_sb.cache_kind = 'creator_non_business'
     AND tc_sb.country = 'GL'
     AND ph.saved_by_handle IS NOT NULL
     AND tc_sb.filter_key = ph.saved_by_handle
     AND tc_sb.expires_at > NOW()
    LEFT JOIN trends_cache tc_wdo
      ON tc_wdo.cache_kind = 'ws_domain_owners'
     AND tc_wdo.country = 'GL'
     AND tc_wdo.filter_key = ${String(effectiveWatchlistWid)}
     AND tc_wdo.expires_at > NOW()
    LEFT JOIN LATERAL (
      SELECT
        dom_owner_prof.id,
        dom_owner_prof.username,
        dom_owner_prof.display_name,
        dom_owner_prof.follower_count,
        dom_owner_prof.metadata
      FROM competitor_profiles dom_owner_prof
      WHERE ph.clean_domain_lower IS NOT NULL
        AND (
          (
            dom_owner_prof.metadata->'domain_verified' = 'true'::jsonb
            AND LOWER(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(dom_owner_prof.website_url, ''), '^https?://', '', 'i'), '^www\\.', '', 'i'), '[/?#:].*$', '')) = ph.clean_domain_lower
          )
          OR (
            jsonb_typeof(dom_owner_prof.metadata->'claimed_domains') = 'array'
            AND (dom_owner_prof.metadata->'claimed_domains') ? ph.clean_domain_lower
          )
        )
      ORDER BY
        EXISTS (
          SELECT 1 FROM folder_competitor_items fci_do
          WHERE fci_do.workspace_id = ${effectiveWatchlistWid}
            AND fci_do.competitor_id = dom_owner_prof.id
            AND fci_do.is_active = TRUE
        ) DESC,
        dom_owner_prof.follower_count DESC NULLS LAST,
        dom_owner_prof.id ASC
      LIMIT 1
    ) cp_do ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(
          NULLIF(BTRIM(pr.metadata->'domain_official_user'->>'username'), ''),
          NULLIF(BTRIM(CASE
            WHEN ph.clean_domain_lower IS NOT NULL
             AND jsonb_typeof(tc_wdo.payload->'by_domain'->ph.clean_domain_lower) = 'object'
             AND COALESCE(tc_wdo.payload->'by_domain'->ph.clean_domain_lower->>'source', '') NOT IN ('unverified', 'shared_host_rejected')
             AND COALESCE(tc_wdo.payload->'by_domain'->ph.clean_domain_lower->'verified', 'true'::jsonb) = 'true'::jsonb
             AND COALESCE(tc_wdo.payload->'by_domain'->ph.clean_domain_lower->'domain_verified', 'true'::jsonb) = 'true'::jsonb
             AND COALESCE(tc_wdo.payload->'by_domain'->ph.clean_domain_lower->'domainVerified', 'true'::jsonb) = 'true'::jsonb
            THEN tc_wdo.payload->'by_domain'->ph.clean_domain_lower->>'username'
            ELSE NULL
          END), ''),
          NULLIF(BTRIM(cp_do.username), ''),
          ''
        ), '@', ''))), '') AS handle
    ) oo_h ON TRUE
    LEFT JOIN trends_cache tc_oo
      ON tc_oo.cache_kind = 'creator_non_business'
     AND tc_oo.country = 'GL'
     AND oo_h.handle IS NOT NULL
     AND tc_oo.filter_key = oo_h.handle
     AND tc_oo.expires_at > NOW()
    LEFT JOIN domain_intelligence_rollup dir
      ON dir.workspace_id = ${effectiveWatchlistWid}
     AND pr.is_linkless = FALSE
     AND pr.clean_domain IS NOT NULL
     AND dir.domain = LOWER(pr.clean_domain)
    LEFT JOIN domain_facts df
      ON pr.is_linkless = FALSE
     AND pr.clean_domain IS NOT NULL
     AND df.domain = LOWER(pr.clean_domain)
    LEFT JOIN LATERAL (
      SELECT COALESCE(
        jsonb_agg(
          jsonb_build_object('filter_key', tc.filter_key, 'payload', tc.payload)
        ),
        '[]'::jsonb
      ) AS taxonomy_cache_rows
      FROM trends_cache tc
      WHERE tc.cache_kind = 'interest_taxonomy'
        AND tc.country = 'US'
        AND pr.pin_id IS NOT NULL
        AND jsonb_typeof(pr.visual_annotations) = 'array'
        AND tc.filter_key = ANY(
          ARRAY(
            SELECT DISTINCT slug
            FROM (
              SELECT ${annotationSlugSql} AS slug
              FROM jsonb_array_elements(pr.visual_annotations) AS ann(elem)
            ) slug_rows
            WHERE slug <> ''
          )
        )
    ) tax_cache ON TRUE
    LIMIT 1;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  const pin = row && row.pin_id ? row : null;
  if (pin) {
    const candidateDomain = pin.is_linkless === true
      ? null
      : (
          normalizeCleanDomain(pin.clean_domain || '', { strictFqdn: true, excludeInternal: true }) ||
          normalizeCleanDomain(pin.domain || '', { strictFqdn: true, excludeInternal: true }) ||
          normalizeCleanDomain(pin.destination_url || '', { strictFqdn: true, excludeInternal: true }) ||
          null
        );
    const dualAttr = computeDualAttributionPayload({ pin, masterRecord: null, candidateDomain });
    pin._dual_attribution = dualAttr;
    const existingMeta = parseDualAttrJsonObj(pin.metadata) || {};
    pin.metadata = { ...existingMeta, _dual_attribution: dualAttr };
  }
  const watchlistItemId = row?.pin_watchlist_item_id != null ? Number(row.pin_watchlist_item_id) : null;
  const watchlistRow = Number.isFinite(watchlistItemId) ? { id: watchlistItemId } : null;
  return { pin, watchlistRow };
}

/**
 * Pure `domain_summary` builder locked to `#19 §6` / `#14 §7`.
 * Authoritatively nullifies rollup & WHOIS/ads telemetry when `is_linkless === true`.
 */
export function buildDomainSummaryPayload({ pin = null, masterRecord = null, safeCreativeDestUrl = '' } = {}) {
  const explicitLinkless = pin?.is_linkless === true || (pin?.is_linkless !== false && masterRecord?.is_linkless === true);
  const candidateDomain = explicitLinkless
    ? null
    : (
        normalizeCleanDomain(pin?.clean_domain || '', { strictFqdn: true, excludeInternal: true }) ||
        normalizeCleanDomain(masterRecord?.clean_domain || '', { strictFqdn: true, excludeInternal: true }) ||
        normalizeCleanDomain(pin?.domain || '', { strictFqdn: true, excludeInternal: true }) ||
        normalizeCleanDomain(masterRecord?.domain || '', { strictFqdn: true, excludeInternal: true }) ||
        normalizeCleanDomain(safeCreativeDestUrl || '', { strictFqdn: true, excludeInternal: true }) ||
        null
      );

  if (explicitLinkless || !candidateDomain) {
    return {
      is_linkless: true,
      clean_domain: null,
      display_label: 'Uploaded by user',
      is_watchlisted: false,
      has_domain_dossier: false,
      total_pins: null,
      active_serp_pins: null,
      catalog_only_pins: null,
      daily_saves_velocity: null,
      avg_velocity: null,
      refreshed_at: null,
      facts: null
    };
  }

  const dualAttr = computeDualAttributionPayload({ pin, masterRecord, candidateDomain });

  const hasFacts = Boolean(
    pin?.df_domain != null ||
    pin?.df_age_days != null ||
    pin?.df_age_years != null ||
    pin?.df_ad_network != null ||
    pin?.df_lookup_status != null ||
    pin?.df_ads_txt_status != null ||
    pin?.df_domain_created_at != null
  );

  const facts = hasFacts
    ? {
        age_days: toNullableInt(pin.df_age_days),
        age_years: toNullableNum(pin.df_age_years),
        age_status: pin.df_age_status || null,
        domain_created_at: repoSafeIsoDate(pin.df_domain_created_at),
        domain_expires_at: repoSafeIsoDate(pin.df_domain_expires_at),
        lookup_source: pin.df_lookup_source || null,
        lookup_status: pin.df_lookup_status || null,
        ad_network: pin.df_ad_network || null,
        ad_manager_domain: pin.df_ad_manager_domain || null,
        primary_pub_id: pin.df_primary_pub_id || null,
        ads_txt_status: pin.df_ads_txt_status || null
      }
    : null;

  const hasDomainDossier = (pin?.has_domain_dossier !== undefined && pin?.has_domain_dossier !== null)
    ? Boolean(pin.has_domain_dossier)
    : Boolean(Number(pin?.dir_total_pins || 0) > 0 || pin?.domain_is_watchlisted);

  return {
    is_linkless: false,
    clean_domain: candidateDomain,
    display_label: candidateDomain,
    is_shared_host: dualAttr.is_shared_host,
    is_watchlisted: Boolean(pin?.domain_is_watchlisted),
    has_domain_dossier: hasDomainDossier,
    saved_by_username: dualAttr.saved_by_username,
    saved_by_is_personal: dualAttr.saved_by_is_personal,
    saved_by_is_tracked: dualAttr.saved_by_is_tracked,
    official_domain_owner: dualAttr.official_domain_owner,
    has_distinct_official_domain_owner: dualAttr.has_distinct_official_domain_owner,
    total_pins: toNullableInt(pin?.dir_total_pins),
    active_serp_pins: toNullableInt(pin?.dir_active_serp_pins),
    catalog_only_pins: toNullableInt(pin?.dir_catalog_only_pins),
    daily_saves_velocity: normalizeRollupVelocity(pin?.dir_daily_saves_velocity),
    avg_velocity: normalizeRollupVelocity(pin?.dir_avg_velocity),
    refreshed_at: repoSafeIsoDate(pin?.dir_refreshed_at),
    facts
  };
}
