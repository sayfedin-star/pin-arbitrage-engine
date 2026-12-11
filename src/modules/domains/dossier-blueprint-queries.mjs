/**
 * src/modules/domains/dossier-blueprint-queries.mjs
 *
 * PostgreSQL query loaders for Domain Deep Dossier (`< 485 LOC`):
 * - Fast-path PK lookup on shared `domain_facts (domain)` (WHOIS age + Ads.txt monetization)
 * - Scoped Dual-SERP (`Auth` + `Guest`) pin rankings query
 * - Scoped workspace master / campaign / non-discarded newborn / active full_sweep creator pins query
 * - Cross-domain P2P Sybil footprint query excluding ONLY Pinterest internal hosts
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import { normalizeMonetizationRecord } from './ad-network-service.mjs';
import {
  sqlFrag,
  execComposedSql,
  buildDomainWorkspaceVelocityLateralFrag,
  buildWorkspaceDeltaMetricExprSql
} from './rollup-workspace-scope.mjs';

function buildDossierUmpColumnsSql(anchorExpr, activeSurfaceExpr) {
  const gains5dExpr = buildWorkspaceDeltaMetricExprSql(anchorExpr, sqlFrag`ump.gains_5d`, 5);
  const gains7dExpr = buildWorkspaceDeltaMetricExprSql(anchorExpr, sqlFrag`ump.gains_7d`, 7);
  const gains10dExpr = buildWorkspaceDeltaMetricExprSql(anchorExpr, sqlFrag`ump.gains_10d`, 10);
  const gains15dExpr = buildWorkspaceDeltaMetricExprSql(anchorExpr, sqlFrag`ump.gains_15d`, 15);
  return sqlFrag`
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
    COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
    ${activeSurfaceExpr} AS is_active_surface,
    CASE WHEN ws_vel.daily_save_velocity IS NOT NULL THEN ws_vel.daily_save_velocity::numeric ELSE NULL::numeric END AS velocity,
    CASE WHEN ws_vel.daily_repin_velocity IS NOT NULL THEN ws_vel.daily_repin_velocity::numeric ELSE NULL::numeric END AS repin_velocity,
    CASE WHEN ws_vel.delta_saves_24h IS NOT NULL THEN ws_vel.delta_saves_24h::bigint ELSE NULL::bigint END AS delta_saves_24h,
    CASE WHEN ws_vel.delta_repins_24h IS NOT NULL THEN ws_vel.delta_repins_24h::bigint ELSE NULL::bigint END AS delta_repins_24h,
    ${gains5dExpr} AS gains_5d,
    ${gains7dExpr} AS gains_7d,
    ${gains10dExpr} AS gains_10d,
    ${gains15dExpr} AS gains_15d,
    ump.dominant_color,
    COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
    ump.created_at_pinterest,
    ump.first_discovered_at,
    ump.creation_method,
    ump.is_video,
    ump.alt_text,
    COALESCE(ump.metadata->>'aspect_ratio', '2:3') AS aspect_ratio
  `;
}

function buildDomainMatchWhereSql(cleanDomain, isOrganicVault) {
  return sqlFrag`
    COALESCE(ump.is_repin, FALSE) = FALSE
    AND (
      (NOT ${isOrganicVault}::boolean AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ${cleanDomain})
      OR (${isOrganicVault}::boolean AND ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE)
    )
  `;
}

/**
 * Single-query PK lookup on shared `domain_facts (domain)` when fastPath=true.
 */
export async function fetchDomainRollupFastPath(sql, cleanDomain) {
  const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
  const buildPendingAge = () => ({
    domain: cleanDomain,
    domain_created_at: null,
    registered_at: null,
    updated_at_whois: null,
    domain_expires_at: null,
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
      FROM domain_facts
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
          domain_created_at: row.registered_at || null,
          registered_at: row.registered_at || null,
          updated_at_whois: row.updated_at_whois || null,
          domain_expires_at: row.expires_at || null,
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
    console.warn(`[getDomainDeepDossier] Fast-path domain_facts read failed for ${cleanDomain}:`, err?.message || err);
    return { ageInfo: buildPendingAge(), adInfo: buildPendingAd(null) };
  }
}

export async function queryDomainSerpPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }) {
  const umpCols = buildDossierUmpColumnsSql(sqlFrag`ksp.first_seen_at`, sqlFrag`TRUE`);
  const domainMatch = buildDomainMatchWhereSql(cleanDomain, isOrganicVault);
  const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'serp_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const queryFrag = sqlFrag`
    SELECT
      ksp.pin_id,
      ksp.keyword_id,
      tk.keyword AS keyword_name,
      tk.canonical_keyword AS keyword_slug,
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
      ${umpCols}
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    LEFT JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
    CROSS JOIN LATERAL (SELECT (ksp.first_seen_at AT TIME ZONE 'UTC')::date AS anchor_date) serp_anchor
    ${velocityLateral}
    WHERE ${domainMatch}
      AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
      )
      AND (${fId}::int IS NULL OR ksp.keyword_id IN (
        SELECT keyword_id FROM keyword_folder_items
        WHERE folder_id = ${fId}
          AND (${wid}::int IS NULL OR workspace_id = ${wid})
      ))
      AND (${kId}::int IS NULL OR ksp.keyword_id = ${kId})
      AND (${wid}::int IS NULL OR ${fId}::int IS NOT NULL OR ${kId}::int IS NOT NULL OR (
        EXISTS (
          SELECT 1 FROM workspace_keywords wk_ws
          WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp.keyword_id
        )
        OR EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi_ws
          JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
          WHERE kfi_ws.keyword_id = ksp.keyword_id
            AND kf_ws.workspace_id = ${wid}
        )
      ))
    ORDER BY ksp.is_displaced ASC, LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)) ASC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 5000;
  `;
  return await execComposedSql(sql, ['', ''], queryFrag)
    .catch((err) => guardQueryTimeout(err, 'keyword_serp_positions'));
}

export async function queryDomainMasterPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }) {
  const domainMatch = buildDomainMatchWhereSql(cleanDomain, isOrganicVault);

  if (fId === null && kId === null && wid !== null) {
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`wps.ws_anchor_ts`, sqlFrag`wps.is_active_surface`);
    const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol: 'wps.anchor_date',
      lateralAlias: 'ws_vel'
    });
    const queryFrag = sqlFrag`
      WITH ws_pin_scope AS (
        SELECT
          combined.pin_id,
          BOOL_OR(combined.is_active_surface) AS is_active_surface,
          MIN(combined.entry_ts) AS ws_anchor_ts,
          (MIN(combined.entry_ts) AT TIME ZONE 'UTC')::date AS anchor_date
        FROM (
          SELECT ctp.pin_id, TRUE AS is_active_surface, ctp.added_at AS entry_ts
          FROM campaign_tracked_pins ctp
          WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
          UNION ALL
          SELECT ww.entity_key AS pin_id, TRUE AS is_active_surface, ww.created_at AS entry_ts
          FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin'
          UNION ALL
          SELECT wnp.pin_id, TRUE AS is_active_surface, wnp.first_seen_at AS entry_ts
          FROM workspace_newborn_pins wnp
          WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
          UNION ALL
          SELECT wctp.pin_id, TRUE AS is_active_surface, wctp.enrolled_at AS entry_ts
          FROM workspace_creator_tracked_pins wctp
          WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
          UNION ALL
          SELECT ksp_ws.pin_id, TRUE AS is_active_surface, ksp_ws.first_seen_at AS entry_ts
          FROM keyword_serp_positions ksp_ws
          WHERE ksp_ws.workspace_id = ${wid}
            AND (
              EXISTS (SELECT 1 FROM workspace_keywords wk_ws WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp_ws.keyword_id)
              OR EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_ws
                JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
                WHERE kfi_ws.keyword_id = ksp_ws.keyword_id AND kf_ws.workspace_id = ${wid}
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip_ws
              WHERE kip_ws.workspace_id = ${wid} AND kip_ws.keyword_id = ksp_ws.keyword_id AND kip_ws.pin_id = ksp_ws.pin_id
            )
        ) combined
        GROUP BY combined.pin_id
      )
      SELECT ump.pin_id, ${umpCols}
      FROM ws_pin_scope wps
      JOIN universal_master_pins ump ON ump.pin_id = wps.pin_id
      ${velocityLateral}
      WHERE ${domainMatch}
      ORDER BY ump.save_count DESC NULLS LAST
      LIMIT 5000;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => guardQueryTimeout(err, 'universal_master_pins'));
  }

  if (fId === null && kId === null) {
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`NULL::timestamptz`, sqlFrag`FALSE`);
    const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol: 'global_anchor.anchor_date',
      lateralAlias: 'ws_vel'
    });
    const queryFrag = sqlFrag`
      SELECT ump.pin_id, ${umpCols}
      FROM universal_master_pins ump
      CROSS JOIN LATERAL (SELECT (ump.first_discovered_at AT TIME ZONE 'UTC')::date AS anchor_date) global_anchor
      ${velocityLateral}
      WHERE ${domainMatch}
      ORDER BY ump.save_count DESC NULLS LAST
      LIMIT 5000;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => guardQueryTimeout(err, 'universal_master_pins'));
  }

  if (fId !== null && kId === null) {
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`fps.ws_anchor_ts`, sqlFrag`fps.is_active_surface`);
    const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol: 'fps.anchor_date',
      lateralAlias: 'ws_vel'
    });
    const queryFrag = sqlFrag`
      WITH folder_pin_scope AS (
        SELECT
          combined.pin_id,
          BOOL_OR(combined.is_active_surface) AS is_active_surface,
          MIN(combined.entry_ts) AS ws_anchor_ts,
          (MIN(combined.entry_ts) AT TIME ZONE 'UTC')::date AS anchor_date
        FROM (
          SELECT ctp.pin_id, TRUE AS is_active_surface, ctp.added_at AS entry_ts
          FROM campaign_tracked_pins ctp
          WHERE ctp.folder_id = ${fId}
            AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
            AND ctp.is_active = TRUE
          UNION ALL
          SELECT wnp.pin_id, TRUE AS is_active_surface, wnp.first_seen_at AS entry_ts
          FROM workspace_newborn_pins wnp
          WHERE (
              wnp.folder_id = ${fId}
              OR (
                wnp.folder_id IS NULL
                AND wnp.source_keyword_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_nb
                  WHERE kfi_nb.folder_id = ${fId}
                    AND (${wid}::int IS NULL OR kfi_nb.workspace_id = ${wid})
                    AND kfi_nb.keyword_id = wnp.source_keyword_id
                )
              )
            )
            AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
            AND wnp.stage <> 'discarded'
        ) combined
        GROUP BY combined.pin_id
      )
      SELECT ump.pin_id, ${umpCols}
      FROM folder_pin_scope fps
      JOIN universal_master_pins ump ON ump.pin_id = fps.pin_id
      ${velocityLateral}
      WHERE ${domainMatch}
      ORDER BY ump.save_count DESC NULLS LAST
      LIMIT 5000;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => guardQueryTimeout(err, 'folder_pin_scope'));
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
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND lower(TRIM(BOTH FROM replace((COALESCE(ump.creator_username, ''::character varying))::text, '@'::text, ''::text))) = ANY(${cleanUsernames}::text[])
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND ump.clean_domain <> ${cleanDomain}
        AND NOT (REGEXP_REPLACE(LOWER(ump.clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND (${fId}::int IS NULL OR ksp.keyword_id IN (
        SELECT keyword_id FROM keyword_folder_items
        WHERE folder_id = ${fId}
          AND (${wid}::int IS NULL OR workspace_id = ${wid})
      ))
        AND (${kId}::int IS NULL OR ksp.keyword_id = ${kId})
        AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
        AND (${wid}::int IS NULL OR (
          EXISTS (
            SELECT 1 FROM workspace_keywords wk_ws
            WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp.keyword_id
          )
          OR EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi_ws
            JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
            WHERE kfi_ws.keyword_id = ksp.keyword_id
              AND kf_ws.workspace_id = ${wid}
          )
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
