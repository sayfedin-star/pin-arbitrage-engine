/**
 * src/modules/pins/dossier-domain-summary.mjs
 *
 * Layer-3 Pin Dossier Master + Watchlist + Domain Intelligence + Dual Attribution
 * & Business Creator Tombstone CTE Loader.
 * Collapses `universal_master_pins`, `workspace_watchlist`, `trends_cache`,
 * `competitor_profiles` availability, `domain_intelligence_rollup`, and `domain_facts`
 * into ONE fail-closed SQL roundtrip.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { interestSlugPgExprSql } from '../../domain/interest-slug.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import { creatorAttributionFlagsSql } from '../workspaces/entity-status-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import {
  buildDomainSummaryPayload,
  computeDualAttributionPayload,
  parseDualAttrJsonObj
} from './dossier-attribution-helpers.mjs';

export { buildDomainSummaryPayload };

/**
 * Single-CTE fail-closed loader returning `{ pin, watchlistRow }`.
 * All domain rollup (`dir_*`), `domain_facts` (`df_*`), and attribution/tombstone
 * columns live on `pin`, preserving compatibility with mock SQL fixtures that return
 * bare `universal_master_pins` rows.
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
        pin_status, deleted_at,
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
        AND entity_key = ${String(cleanPinId || '').trim().toLowerCase()}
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
        NULLIF(LOWER(TRIM(BOTH FROM REPLACE(COALESCE(
          NULLIF(BTRIM(pr.origin_creator_username), ''),
          NULLIF(BTRIM(pr.metadata->'native_creator'->>'username'), ''),
          NULLIF(BTRIM(pr.metadata->'origin_pinner'->>'username'), ''),
          ''
        ), '@', ''))), '') AS origin_creator_handle,
        CASE
          WHEN pr.is_linkless = FALSE AND pr.clean_domain IS NOT NULL THEN pr.clean_domain
          ELSE NULL
        END AS clean_domain_lower
      FROM pin_row pr
    )
    SELECT
      pr.*,
      (SELECT pin_watchlist_item_id FROM pin_wl) AS pin_watchlist_item_id,
      tc_sb.payload AS saved_by_non_biz_payload,
      cp_sb.profile_status AS saved_by_profile_status,
      cp_sb.deleted_at AS saved_by_deleted_at,
      cp_sb.metadata AS saved_by_profile_metadata,
      ${creatorAttributionFlagsSql(sql, { workspaceId: effectiveWatchlistWid, cpAlias: 'cp_sb', usernameExpr: 'ph.saved_by_handle' })} AS saved_by_attr_flags,
      tc_oc.payload AS origin_creator_non_biz_payload,
      cp_oc.profile_status AS origin_creator_profile_status,
      cp_oc.deleted_at AS origin_creator_deleted_at,
      cp_oc.metadata AS origin_creator_profile_metadata,
      CASE
        WHEN ph.origin_creator_handle IS NOT NULL AND ph.origin_creator_handle IS DISTINCT FROM ph.saved_by_handle
        THEN ${creatorAttributionFlagsSql(sql, { workspaceId: effectiveWatchlistWid, cpAlias: 'cp_oc', usernameExpr: 'ph.origin_creator_handle' })}
        ELSE NULL
      END AS origin_creator_attr_flags,
      CASE
        WHEN ph.clean_domain_lower IS NOT NULL THEN tc_wdo.payload->'by_domain'->ph.clean_domain_lower
        ELSE NULL
      END AS ws_domain_owner_json,
      cp_do.username AS verified_domain_owner_username,
      cp_do.display_name AS verified_domain_owner_full_name,
      cp_do.follower_count AS verified_domain_owner_follower_count,
      cp_do.profile_status AS verified_domain_owner_profile_status,
      cp_do.deleted_at AS verified_domain_owner_deleted_at,
      cp_do.metadata AS verified_domain_owner_metadata,
      oo_h.handle AS official_owner_handle,
      tc_oo.payload AS official_owner_non_biz_payload,
      cp_oo.profile_status AS official_owner_profile_status,
      cp_oo.deleted_at AS official_owner_deleted_at,
      cp_oo.metadata AS official_owner_profile_metadata,
      CASE
        WHEN oo_h.handle IS NOT NULL
        THEN ${creatorAttributionFlagsSql(sql, { workspaceId: effectiveWatchlistWid, cpAlias: 'cp_oo', usernameExpr: 'oo_h.handle' })}
        ELSE NULL
      END AS official_owner_attr_flags,
      (
        SELECT ump_sib.pin_id
        FROM universal_master_pins ump_sib
        WHERE pr.root_pin_id IS NULL
          AND pr.image_signature IS NOT NULL
          AND BTRIM(pr.image_signature) <> ''
          AND ump_sib.image_signature = pr.image_signature
          AND ump_sib.pin_id <> pr.pin_id
          AND ${liveMasterPinPredicateSql(sql, 'ump_sib')}
        ORDER BY ump_sib.created_at_pinterest ASC NULLS LAST, ump_sib.first_discovered_at ASC NULLS LAST, ump_sib.pin_id ASC
        LIMIT 1
      ) AS earliest_sibling_pin_id,
      CASE
        WHEN pr.is_linkless = FALSE AND pr.clean_domain IS NOT NULL THEN EXISTS (
          SELECT 1 FROM workspace_watchlist ww_d
          WHERE ww_d.workspace_id = ${effectiveWatchlistWid}
            AND ww_d.entity_type = 'domain'
            AND ww_d.entity_key = pr.clean_domain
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
              AND ww_hd.entity_key = pr.clean_domain
          )
          OR EXISTS (
            SELECT 1 FROM folder_pinned_domains fpd
            WHERE fpd.workspace_id = ${effectiveWatchlistWid}
              AND fpd.domain = pr.clean_domain
          )
          OR EXISTS (
            SELECT 1 FROM universal_master_pins ump_d
            WHERE ump_d.clean_domain IS NOT NULL
              AND ump_d.clean_domain <> ''
              AND ump_d.clean_domain = pr.clean_domain
              AND (
                EXISTS (SELECT 1 FROM workspace_watchlist ww_pd WHERE ww_pd.workspace_id = ${effectiveWatchlistWid} AND ww_pd.entity_type = 'pin' AND ww_pd.entity_key = LOWER(ump_d.pin_id))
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
              OR EXISTS (SELECT 1 FROM workspace_watchlist ww_c WHERE ww_c.workspace_id = ${effectiveWatchlistWid} AND ww_c.entity_type = 'pin' AND ww_c.entity_key = LOWER(ump_can.pin_id))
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
                 AND ww_fs_c.entity_key = cp_c.username
                WHERE cbp_c.pin_id = ump_can.pin_id
              )
            )
        )
        ELSE FALSE
      END AS canonical_has_dossier,
      COALESCE(tax_cache.taxonomy_cache_rows, '[]'::jsonb) AS taxonomy_cache_rows,
      COALESCE(sib_tags.sibling_tag_rows, '[]'::jsonb) AS sibling_tag_rows,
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
    LEFT JOIN public.competitor_profiles cp_sb
      ON ph.saved_by_handle IS NOT NULL
     AND cp_sb.username = ph.saved_by_handle
    LEFT JOIN trends_cache tc_oc
      ON tc_oc.cache_kind = 'creator_non_business'
     AND tc_oc.country = 'GL'
     AND ph.origin_creator_handle IS NOT NULL
     AND ph.origin_creator_handle IS DISTINCT FROM ph.saved_by_handle
     AND tc_oc.filter_key = ph.origin_creator_handle
     AND tc_oc.expires_at > NOW()
    LEFT JOIN public.competitor_profiles cp_oc
      ON ph.origin_creator_handle IS NOT NULL
     AND ph.origin_creator_handle IS DISTINCT FROM ph.saved_by_handle
     AND cp_oc.username = ph.origin_creator_handle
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
        dom_owner_prof.profile_status,
        dom_owner_prof.deleted_at,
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
    LEFT JOIN public.competitor_profiles cp_oo
      ON oo_h.handle IS NOT NULL
     AND cp_oo.username = oo_h.handle
    LEFT JOIN domain_intelligence_rollup dir
      ON dir.workspace_id = ${effectiveWatchlistWid}
     AND pr.is_linkless = FALSE
     AND pr.clean_domain IS NOT NULL
     AND dir.domain = pr.clean_domain
    LEFT JOIN domain_facts df
      ON pr.is_linkless = FALSE
     AND pr.clean_domain IS NOT NULL
     AND df.domain = pr.clean_domain
    LEFT JOIN LATERAL (
      SELECT COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'filter_key', pit.slug,
            'payload', jsonb_build_object(
              'mapped', pit.mapped, 'interest_id', pit.interest_id, 'id', pit.interest_id,
              'name', pit.name, 'key', pit.name, 'url_name', pit.url_name,
              'canonical_url', pit.canonical_url, 'search_volume', pit.search_volume,
              'has_explicit_volume', pit.has_explicit_volume, 'breadcrumbs', pit.breadcrumbs
            )
          )
        ),
        '[]'::jsonb
      ) AS taxonomy_cache_rows
      FROM pinterest_interest_taxonomy pit
      WHERE pit.country = 'US'
        AND pr.pin_id IS NOT NULL
        AND jsonb_typeof(pr.visual_annotations) = 'array'
        AND pit.slug = ANY(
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
    LEFT JOIN LATERAL (
      SELECT COALESCE(
        jsonb_agg(jsonb_build_object('pin_id', sib_t.pin_id, 'visual_annotations', sib_t.visual_annotations)),
        '[]'::jsonb
      ) AS sibling_tag_rows
      FROM (
        SELECT ump_t.pin_id, ump_t.visual_annotations
        FROM universal_master_pins ump_t
        WHERE pr.pin_id IS NOT NULL
          AND ump_t.pin_id <> pr.pin_id
          AND ${liveMasterPinPredicateSql(sql, 'ump_t')}
          AND jsonb_typeof(pr.visual_annotations) = 'array'
          AND jsonb_array_length(pr.visual_annotations) > 0
          AND jsonb_typeof(ump_t.visual_annotations) = 'array'
          AND jsonb_array_length(ump_t.visual_annotations) > 0
          AND ${workspaceOwnsVisiblePinSql(sql, effectiveWatchlistWid, 'ump_t')}
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(pr.visual_annotations) AS p_ann(elem)
            WHERE LOWER(CASE WHEN jsonb_typeof(p_ann.elem) = 'string' THEN p_ann.elem #>> '{}' ELSE COALESCE(p_ann.elem->>'name', p_ann.elem->>'label', '') END)
              = ANY(ARRAY(
                SELECT LOWER(CASE WHEN jsonb_typeof(u_ann.elem) = 'string' THEN u_ann.elem #>> '{}' ELSE COALESCE(u_ann.elem->>'name', u_ann.elem->>'label', '') END)
                FROM jsonb_array_elements(ump_t.visual_annotations) AS u_ann(elem)
              ))
          )
        ORDER BY ump_t.save_count DESC NULLS LAST, ump_t.pin_id ASC
        LIMIT 250
      ) sib_t
    ) sib_tags ON TRUE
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
