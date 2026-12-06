/**
 * src/modules/domains/dossier-blueprint-queries.mjs
 *
 * PostgreSQL query loaders for Domain Deep Dossier:
 * - Fast-path PK rollup read (WHOIS age + Ads.txt monetization)
 * - Scoped SERP pin rankings query
 * - Scoped master / campaign / workspace_newborn_pins / workspace_creator_tracked_pins query
 * - Cross-domain P2P Sybil footprint query excluding ONLY Pinterest internal hosts
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import { normalizeMonetizationRecord } from './ad-network-service.mjs';

/**
 * Single-query PK lookup on domain_intelligence_rollup when fastPath=true.
 * Combines WHOIS age cache + Ads.txt monetization cache into 1 DB roundtrip.
 */
export async function fetchDomainRollupFastPath(sql, cleanDomain) {
  const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
  const buildPendingAge = () => ({
    domain: cleanDomain,
    registered_at: null,
    updated_at_whois: null,
    expires_at: null,
    lookup_source: null,
    lookup_status: 'pending',
    checked_at: null,
    age_days: null,
    age_years: null,
    needs_enrichment: true
  });
  const buildPendingAd = (existingRow = null) => {
    const normalized = normalizeMonetizationRecord(existingRow);
    const adNet = existingRow?.current_ad_network || existingRow?.ad_network || 'unchecked';
    const adsCheckedAt = existingRow?.ads_checked_at || existingRow?.checked_at || null;
    const switchedAt = existingRow?.switched_at || existingRow?.ad_switched_at || null;
    return {
      domain: cleanDomain,
      current_ad_network: adNet,
      ad_network: adNet,
      ad_manager_domain: existingRow?.ad_manager_domain || null,
      primary_pub_id: existingRow?.primary_pub_id || null,
      previous_ad_network: existingRow?.previous_ad_network || null,
      switched_at: switchedAt,
      ad_switched_at: switchedAt,
      network_history: normalized?.network_history || [],
      ad_network_history: normalized?.ad_network_history || [],
      ads_txt_status: 'pending',
      raw_header_snippet: existingRow?.raw_header_snippet || null,
      checked_at: adsCheckedAt,
      ads_checked_at: adsCheckedAt,
      needs_enrichment: true
    };
  };

  try {
    const [row] = await sql`
      SELECT
        domain,
        domain_created_at AS registered_at,
        updated_at_whois,
        domain_expires_at AS expires_at,
        lookup_source,
        COALESCE(NULLIF(lookup_status, 'pending'), NULLIF(age_status, 'unchecked'), lookup_status) AS lookup_status,
        age_status,
        whois_checked_at,
        updated_at,
        CASE
          WHEN domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 86400))::int
          ELSE age_days
        END AS age_days,
        CASE
          WHEN domain_created_at IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 31557600)::numeric, 2)
          ELSE age_years
        END AS age_years,
        COALESCE(ad_network, 'unchecked') AS current_ad_network,
        ad_network,
        ad_manager_domain,
        primary_pub_id,
        previous_ad_network,
        ad_switched_at AS switched_at,
        ad_switched_at,
        ad_network_history AS network_history,
        ad_network_history,
        ads_txt_status,
        raw_header_snippet,
        ads_checked_at AS checked_at,
        ads_checked_at
      FROM domain_intelligence_rollup
      WHERE domain = ${cleanDomain}
      LIMIT 1;
    `;

    if (!row) {
      return { ageInfo: buildPendingAge(), adInfo: buildPendingAd(null) };
    }

    const whoisCheckedAt = row.whois_checked_at || row.updated_at;
    const isFailedFresh = (row.lookup_status === 'failed' || row.age_status === 'failed') &&
      whoisCheckedAt &&
      (Date.now() - new Date(whoisCheckedAt).getTime()) < 3600000;
    const hasResolvedAge = row.lookup_status === 'resolved' || row.age_status === 'resolved' || isFailedFresh;

    const ageInfo = hasResolvedAge
      ? {
          domain: row.domain || cleanDomain,
          registered_at: row.registered_at || null,
          updated_at_whois: row.updated_at_whois || null,
          expires_at: row.expires_at || null,
          lookup_source: row.lookup_source || null,
          lookup_status: row.lookup_status || row.age_status || 'resolved',
          age_status: row.age_status || row.lookup_status || 'resolved',
          checked_at: row.whois_checked_at || null,
          age_days: row.age_days != null ? Number(row.age_days) : null,
          age_years: row.age_years != null ? Number(row.age_years) : null
        }
      : buildPendingAge();

    const adsCheckedAt = row.ads_checked_at || row.checked_at || null;
    const currentAdNet = row.current_ad_network || row.ad_network || 'unchecked';
    const adFastPathTtlMs = currentAdNet === 'failed' ? 3600000 : 14 * 86400000;
    const isAdFresh =
      currentAdNet !== 'unchecked' &&
      adsCheckedAt &&
      (Date.now() - new Date(adsCheckedAt).getTime()) < adFastPathTtlMs;

    const adInfo = isAdFresh
      ? normalizeMonetizationRecord({
          domain: row.domain || cleanDomain,
          current_ad_network: currentAdNet,
          ad_network: row.ad_network || currentAdNet,
          ad_manager_domain: row.ad_manager_domain,
          primary_pub_id: row.primary_pub_id,
          previous_ad_network: row.previous_ad_network,
          switched_at: row.switched_at,
          ad_switched_at: row.ad_switched_at,
          network_history: row.network_history,
          ad_network_history: row.ad_network_history,
          ads_txt_status: row.ads_txt_status,
          raw_header_snippet: row.raw_header_snippet,
          checked_at: adsCheckedAt,
          ads_checked_at: adsCheckedAt
        })
      : buildPendingAd(row);

    return { ageInfo, adInfo };
  } catch (err) {
    console.warn(`[getDomainDeepDossier] Fast-path rollup read failed for ${cleanDomain}:`, err?.message || err);
    return { ageInfo: buildPendingAge(), adInfo: buildPendingAd(null) };
  }
}

export async function queryDomainSerpPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }) {
  return await sql`
    SELECT
      ksp.pin_id,
      ksp.keyword_id,
      tk.keyword AS keyword_name,
      ksp.rank_position,
      ksp.prev_rank_position,
      ksp.guest_rank_position,
      ksp.prev_guest_rank_position,
      ksp.last_known_rank,
      ksp.last_known_guest_rank,
      ksp.serp_presence,
      ksp.is_displaced,
      ksp.displaced_date,
      ksp.first_seen_at,
      ksp.vacuum_opportunity_score,
      ump.title,
      ump.description,
      ump.destination_url,
      ump.image_url,
      COALESCE(ump.creator_username, '') AS creator_username,
      ump.board_name,
      ump.save_count::bigint AS saves,
      ump.repin_count::bigint AS repins,
      ump.comment_count::int AS comments,
      ump.share_count::int AS shares,
      ump.reaction_count::int AS reactions,
      ump.url_global_saves::bigint AS url_global_saves,
      ump.daily_save_velocity::numeric AS velocity,
      ump.daily_repin_velocity::numeric AS repin_velocity,
      ump.delta_saves_24h::bigint AS delta_saves_24h,
      ump.delta_repins_24h::bigint AS delta_repins_24h,
      ump.gains_5d::bigint AS gains_5d,
      ump.gains_7d::bigint AS gains_7d,
      ump.gains_10d::bigint AS gains_10d,
      ump.gains_15d::bigint AS gains_15d,
      ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest,
      ump.first_discovered_at,
      ump.creation_method,
      ump.is_video,
      ump.alt_text,
      COALESCE(ump.metadata->>'aspect_ratio', '2:3') AS aspect_ratio
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    LEFT JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
    WHERE (ump.clean_domain = ${cleanDomain} OR (${isOrganicVault}::boolean AND (ump.clean_domain IS NULL OR LOWER(TRIM(ump.clean_domain)) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic'))))
      AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
      )
      AND (${fId}::int IS NULL OR ksp.keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fId}))
      AND (${kId}::int IS NULL OR ksp.keyword_id = ${kId})
      AND (${wid}::int IS NULL OR ${fId}::int IS NOT NULL OR ${kId}::int IS NOT NULL OR EXISTS (
        SELECT 1
        FROM keyword_folder_items kfi_ws
        JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
        WHERE kfi_ws.keyword_id = ksp.keyword_id
          AND kf_ws.workspace_id = ${wid}
      ))
    ORDER BY ksp.is_displaced ASC, COALESCE(ksp.rank_position, ksp.guest_rank_position) ASC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 5000;
  `.catch((err) => guardQueryTimeout(err, 'keyword_serp_positions'));
}

export async function queryDomainMasterPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }) {
  if (fId === null && kId === null) {
    if (wid !== null) {
      return await sql`
        SELECT
          ump.pin_id,
          ump.title,
          ump.description,
          ump.destination_url,
          ump.image_url,
          COALESCE(ump.creator_username, '') AS creator_username,
          ump.board_name,
          ump.save_count::bigint AS saves,
          ump.repin_count::bigint AS repins,
          ump.comment_count::int AS comments,
          ump.share_count::int AS shares,
          ump.reaction_count::int AS reactions,
          ump.url_global_saves::bigint AS url_global_saves,
          ump.daily_save_velocity::numeric AS velocity,
          ump.daily_repin_velocity::numeric AS repin_velocity,
          ump.delta_saves_24h::bigint AS delta_saves_24h,
          ump.delta_repins_24h::bigint AS delta_repins_24h,
          ump.gains_5d::bigint AS gains_5d,
          ump.gains_7d::bigint AS gains_7d,
          ump.gains_10d::bigint AS gains_10d,
          ump.gains_15d::bigint AS gains_15d,
          ump.dominant_color,
          COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
          ump.created_at_pinterest,
          ump.first_discovered_at,
          ump.creation_method,
          ump.is_video,
          ump.alt_text,
          COALESCE(ump.metadata->>'aspect_ratio', '2:3') AS aspect_ratio
        FROM universal_master_pins ump
        WHERE (ump.clean_domain = ${cleanDomain} OR (${isOrganicVault}::boolean AND (ump.clean_domain IS NULL OR LOWER(TRIM(ump.clean_domain)) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic'))))
          AND (
            EXISTS (
              SELECT 1 FROM campaign_tracked_pins ctp
              WHERE ctp.pin_id = ump.pin_id AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
            )
            OR EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
            )
            OR EXISTS (
              SELECT 1 FROM workspace_newborn_pins wnp
              WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id
            )
            OR EXISTS (
              SELECT 1 FROM workspace_creator_tracked_pins wctp
              WHERE wctp.workspace_id = ${wid} AND wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE
            )
            OR EXISTS (
              SELECT 1
              FROM keyword_serp_positions ksp_ws
              JOIN keyword_folder_items kfi_ws ON kfi_ws.keyword_id = ksp_ws.keyword_id
              JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
              WHERE ksp_ws.pin_id = ump.pin_id AND kf_ws.workspace_id = ${wid}
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_ignored_pins kip_ws
                  WHERE kip_ws.workspace_id = kf_ws.workspace_id AND kip_ws.keyword_id = ksp_ws.keyword_id AND kip_ws.pin_id = ksp_ws.pin_id
                )
            )
            OR EXISTS (
              SELECT 1
              FROM competitor_board_pins cbp_ws
              JOIN folder_competitor_items fci_ws ON fci_ws.competitor_id = cbp_ws.competitor_id
              JOIN keyword_folders kf_ws ON kf_ws.id = fci_ws.folder_id
              WHERE cbp_ws.pin_id = ump.pin_id AND kf_ws.workspace_id = ${wid}
            )
          )
        ORDER BY ump.save_count DESC NULLS LAST
        LIMIT 5000;
      `.catch((err) => guardQueryTimeout(err, 'universal_master_pins'));
    }

    return await sql`
      SELECT
        ump.pin_id,
        ump.title,
        ump.description,
        ump.destination_url,
        ump.image_url,
        COALESCE(ump.creator_username, '') AS creator_username,
        ump.board_name,
        ump.save_count::bigint AS saves,
        ump.repin_count::bigint AS repins,
        ump.comment_count::int AS comments,
        ump.share_count::int AS shares,
        ump.reaction_count::int AS reactions,
        ump.url_global_saves::bigint AS url_global_saves,
        ump.daily_save_velocity::numeric AS velocity,
        ump.daily_repin_velocity::numeric AS repin_velocity,
        ump.delta_saves_24h::bigint AS delta_saves_24h,
        ump.delta_repins_24h::bigint AS delta_repins_24h,
        ump.gains_5d::bigint AS gains_5d,
        ump.gains_7d::bigint AS gains_7d,
        ump.gains_10d::bigint AS gains_10d,
        ump.gains_15d::bigint AS gains_15d,
        ump.dominant_color,
        COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
        ump.created_at_pinterest,
        ump.first_discovered_at,
        ump.creation_method,
        ump.is_video,
        ump.alt_text,
        COALESCE(ump.metadata->>'aspect_ratio', '2:3') AS aspect_ratio
      FROM universal_master_pins ump
      WHERE (ump.clean_domain = ${cleanDomain} OR (${isOrganicVault}::boolean AND (ump.clean_domain IS NULL OR LOWER(TRIM(ump.clean_domain)) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic'))))
      ORDER BY ump.save_count DESC NULLS LAST
      LIMIT 5000;
    `.catch((err) => guardQueryTimeout(err, 'universal_master_pins'));
  }

  if (fId !== null && kId === null) {
    return await sql`
      SELECT DISTINCT ON (ump.pin_id)
        ump.pin_id,
        ump.title,
        ump.description,
        ump.destination_url,
        ump.image_url,
        COALESCE(ump.creator_username, '') AS creator_username,
        ump.board_name,
        ump.save_count::bigint AS saves,
        ump.repin_count::bigint AS repins,
        ump.comment_count::int AS comments,
        ump.share_count::int AS shares,
        ump.reaction_count::int AS reactions,
        ump.url_global_saves::bigint AS url_global_saves,
        ump.daily_save_velocity::numeric AS velocity,
        ump.daily_repin_velocity::numeric AS repin_velocity,
        ump.delta_saves_24h::bigint AS delta_saves_24h,
        ump.delta_repins_24h::bigint AS delta_repins_24h,
        ump.gains_5d::bigint AS gains_5d,
        ump.gains_7d::bigint AS gains_7d,
        ump.gains_10d::bigint AS gains_10d,
        ump.gains_15d::bigint AS gains_15d,
        ump.dominant_color,
        COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
        ump.created_at_pinterest,
        ump.first_discovered_at,
        ump.creation_method,
        ump.is_video,
        ump.alt_text,
        COALESCE(ump.metadata->>'aspect_ratio', '2:3') AS aspect_ratio
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fId}
        AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
        AND ctp.is_active = TRUE
        AND (ump.clean_domain = ${cleanDomain} OR (${isOrganicVault}::boolean AND (ump.clean_domain IS NULL OR LOWER(TRIM(ump.clean_domain)) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic'))))
      ORDER BY ump.pin_id, ump.save_count DESC NULLS LAST
      LIMIT 2000;
    `.catch((err) => guardQueryTimeout(err, 'campaign_tracked_pins'));
  }

  return [];
}

export async function queryDomainCrossFootprint(sql, { cleanUsernames, cleanDomain, fId, kId, wid, guardQueryTimeout }) {
  if (!Array.isArray(cleanUsernames) || cleanUsernames.length === 0) return [];
  try {
    return await sql`
      SELECT
        lower(TRIM(BOTH FROM replace((COALESCE(ump.creator_username, ''::character varying))::text, '@'::text, ''::text))) AS username,
        ump.clean_domain AS cross_domain,
        COUNT(DISTINCT ksp.pin_id)::int AS pins_count
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE lower(TRIM(BOTH FROM replace((COALESCE(ump.creator_username, ''::character varying))::text, '@'::text, ''::text))) = ANY(${cleanUsernames}::text[])
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND ump.clean_domain <> ${cleanDomain}
        AND NOT (REGEXP_REPLACE(LOWER(ump.clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND (${fId}::int IS NULL OR ksp.keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fId}))
        AND (${kId}::int IS NULL OR ksp.keyword_id = ${kId})
        AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND (${wid}::int IS NULL OR EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi_ws
          JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
          WHERE kfi_ws.keyword_id = ksp.keyword_id
            AND kf_ws.workspace_id = ${wid}
        ))
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY 1, 2
      ORDER BY 3 DESC
      LIMIT 60;
    `.catch((err) => guardQueryTimeout(err, 'cross_footprint'));
  } catch (err) {
    return guardQueryTimeout(err, 'cross_footprint');
  }
}
