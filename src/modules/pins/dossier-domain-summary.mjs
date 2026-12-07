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

import { normalizeCleanDomain } from '../../domain/pin-intelligence.mjs';
import { repoSafeIsoDate } from './dossier-normalizers.mjs';

function toNullableNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function toNullableInt(val) {
  const n = toNullableNum(val);
  return n === null ? null : Math.trunc(n);
}

/**
 * Single-CTE fail-closed loader returning `{ pin, watchlistRow }`.
 * All domain rollup (`dir_*`) and `domain_facts` (`df_*`) columns live on `pin`
 * alongside `domain_is_watchlisted`, preserving compatibility with mock SQL fixtures
 * that return bare `universal_master_pins` rows.
 */
export async function loadPinMasterAndDomainSummary(sql, cleanPinId, effectiveWatchlistWid, captureDbErr) {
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
    )
    SELECT
      pr.*,
      (SELECT pin_watchlist_item_id FROM pin_wl) AS pin_watchlist_item_id,
      CASE
        WHEN pr.is_linkless = FALSE AND pr.clean_domain IS NOT NULL THEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww_d
          WHERE ww_d.workspace_id = ${effectiveWatchlistWid}
            AND ww_d.entity_type = 'domain'
            AND LOWER(ww_d.entity_key) = LOWER(pr.clean_domain)
        )
        ELSE FALSE
      END AS domain_is_watchlisted,
      dir.total_pins AS dir_total_pins,
      dir.active_serp_pins AS dir_active_serp_pins,
      dir.catalog_only_pins AS dir_catalog_only_pins,
      dir.daily_saves_velocity AS dir_daily_saves_velocity,
      dir.avg_velocity AS dir_avg_velocity,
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
    LEFT JOIN domain_intelligence_rollup dir
      ON dir.workspace_id = ${effectiveWatchlistWid}
     AND pr.is_linkless = FALSE
     AND pr.clean_domain IS NOT NULL
     AND LOWER(dir.domain) = LOWER(pr.clean_domain)
    LEFT JOIN domain_facts df
      ON pr.is_linkless = FALSE
     AND pr.clean_domain IS NOT NULL
     AND LOWER(df.domain) = LOWER(pr.clean_domain)
    LIMIT 1;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  const pin = row && row.pin_id ? row : null;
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
      total_pins: null,
      active_serp_pins: null,
      catalog_only_pins: null,
      daily_saves_velocity: null,
      avg_velocity: null,
      refreshed_at: null,
      facts: null
    };
  }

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

  return {
    is_linkless: false,
    clean_domain: candidateDomain,
    display_label: candidateDomain,
    is_watchlisted: Boolean(pin?.domain_is_watchlisted),
    total_pins: toNullableInt(pin?.dir_total_pins),
    active_serp_pins: toNullableInt(pin?.dir_active_serp_pins),
    catalog_only_pins: toNullableInt(pin?.dir_catalog_only_pins),
    daily_saves_velocity: toNullableNum(pin?.dir_daily_saves_velocity),
    avg_velocity: toNullableNum(pin?.dir_avg_velocity),
    refreshed_at: repoSafeIsoDate(pin?.dir_refreshed_at),
    facts
  };
}
