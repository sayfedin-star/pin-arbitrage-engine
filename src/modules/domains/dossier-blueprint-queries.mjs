/**
 * src/modules/domains/dossier-blueprint-queries.mjs
 *
 * PostgreSQL query loaders for Domain Deep Dossier (`< 485 LOC`):
 * - Fast-path PK lookup on shared `domain_facts (domain)` (WHOIS age + Ads.txt monetization)
 * - Scoped Dual-SERP (`Auth` + `Guest`) pin rankings query
 * - Scoped workspace master / campaign / non-discarded newborn / active full_sweep creator pins query
 * - Cross-domain P2P Sybil footprint query excluding ONLY Pinterest internal hosts
 */

import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL, liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import {
  sqlFrag,
  execComposedSql,
  buildNotDismissedInFolderFrag,
  buildDomainWorkspaceVelocityAnchorsFrag,
  buildDomainWorkspaceVelocityLateralFrag,
  buildWorkspaceDeltaMetricExprSql
} from './rollup-workspace-scope.mjs';

export { fetchDomainRollupFastPath } from './dossier-facts-enrich.mjs';

const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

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
    COALESCE(ump.metadata->>'aspect_ratio', '2:3') AS aspect_ratio,
    ump.metadata->'domain_official_user' AS domain_official_user
  `;
}

function buildDomainMatchWhereSql(cleanDomain, isOrganicVault) {
  const wwwDomain = `www.${cleanDomain}`;
  return sqlFrag`
    ${LIVE_UMP_FRAG}
    AND ump.deleted_at IS NULL
    AND (
      (NOT ${isOrganicVault}::boolean AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain IN (${cleanDomain}, ${wwwDomain}))
      OR (${isOrganicVault}::boolean AND ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE)
    )
  `;
}

export async function queryDomainSerpPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }) {
  const useAnchoredSsot = wid !== null && Number.isInteger(Number(wid)) && Number(wid) > 0;
  const umpCols = buildDossierUmpColumnsSql(sqlFrag`resolved_anchor.anchor_ts`, sqlFrag`TRUE`);
  const domainMatch = buildDomainMatchWhereSql(cleanDomain, isOrganicVault);
  const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const anchorsCte = useAnchoredSsot
    ? buildDomainWorkspaceVelocityAnchorsFrag({
        wid: Number(wid),
        pinIdsCteName: 'serp_pin_ids',
        pinIdColumn: 'pin_id',
        anchorCteName: 'ws_dom_anchors'
      })
    : sqlFrag`ws_dom_anchors AS (SELECT DISTINCT pin_id, NULL::timestamptz AS anchor_ts, NULL::date AS anchor_date FROM serp_pin_ids)`;
  const queryFrag = sqlFrag`
    WITH serp_base AS MATERIALIZED (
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
        ksp.vacuum_opportunity_score
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      LEFT JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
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
      LIMIT 5000
    ),
    serp_pin_ids AS (
      SELECT DISTINCT pin_id FROM serp_base
    ),
    ${anchorsCte}
    SELECT
      sb.pin_id,
      sb.keyword_id,
      sb.keyword_name,
      sb.keyword_slug,
      sb.rank_position,
      sb.prev_rank_position,
      sb.guest_rank_position,
      sb.prev_guest_rank_position,
      sb.last_known_rank,
      sb.last_known_guest_rank,
      sb.serp_presence,
      sb.is_displaced,
      sb.displaced_date,
      sb.first_seen_at,
      sb.vacuum_opportunity_score,
      ${umpCols}
    FROM serp_base sb
    JOIN universal_master_pins ump ON ump.pin_id = sb.pin_id
    LEFT JOIN ws_dom_anchors pa ON pa.pin_id = sb.pin_id
    CROSS JOIN LATERAL (
      SELECT
        COALESCE(pa.anchor_ts, sb.first_seen_at) AS anchor_ts,
        COALESCE(pa.anchor_date, (sb.first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date
    ) resolved_anchor
    ${velocityLateral}
    ORDER BY sb.is_displaced ASC, LEAST(NULLIF(sb.rank_position, 0), NULLIF(sb.guest_rank_position, 0)) ASC NULLS LAST, ump.save_count DESC NULLS LAST;
  `;
  return await execComposedSql(sql, ['', ''], queryFrag)
    .catch((err) => guardQueryTimeout(err, 'keyword_serp_positions'));
}

export async function queryDomainMasterPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }) {
  const domainMatch = buildDomainMatchWhereSql(cleanDomain, isOrganicVault);

  if (fId === null && kId === null && wid !== null) {
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`resolved_anchor.anchor_ts`, sqlFrag`wps.is_active_surface`);
    const anchorsCte = buildDomainWorkspaceVelocityAnchorsFrag({
      wid,
      pinIdsCteName: 'ws_pin_scope',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_dom_anchors'
    });
    const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol: 'resolved_anchor.anchor_date',
      lateralAlias: 'ws_vel'
    });
    const queryFrag = sqlFrag`
      WITH ws_pin_scope AS MATERIALIZED (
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
          JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
          WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
            AND COALESCE(cp.profile_status, 'active') NOT IN ('personal', 'removed_404')
            AND cp.deleted_at IS NULL
            AND ${WCTP_WATCHLIST_GUARD_FRAG}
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
      ),
      ${anchorsCte}
      SELECT ump.pin_id, ${umpCols}
      FROM ws_pin_scope wps
      JOIN universal_master_pins ump ON ump.pin_id = wps.pin_id
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = wps.pin_id
      CROSS JOIN LATERAL (
        SELECT
          COALESCE(pa.anchor_ts, wps.ws_anchor_ts) AS anchor_ts,
          COALESCE(pa.anchor_date, wps.anchor_date) AS anchor_date
      ) resolved_anchor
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
      CROSS JOIN LATERAL (SELECT NULL::date AS anchor_date) global_anchor
      ${velocityLateral}
      WHERE ${domainMatch}
      ORDER BY ump.save_count DESC NULLS LAST
      LIMIT 5000;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => guardQueryTimeout(err, 'universal_master_pins'));
  }

  if (fId !== null && kId === null) {
    const useAnchoredSsot = wid !== null && Number.isInteger(Number(wid)) && Number(wid) > 0;
    const notDismissedFrag = buildNotDismissedInFolderFrag(fId, 'wnp');
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`resolved_anchor.anchor_ts`, sqlFrag`fps.is_active_surface`);
    const anchorsCte = useAnchoredSsot
      ? buildDomainWorkspaceVelocityAnchorsFrag({
          wid: Number(wid),
          pinIdsCteName: 'folder_pin_scope',
          pinIdColumn: 'pin_id',
          anchorCteName: 'ws_dom_anchors'
        })
      : sqlFrag`ws_dom_anchors AS (SELECT pin_id, ws_anchor_ts AS anchor_ts, anchor_date FROM folder_pin_scope)`;
    const velocityLateral = buildDomainWorkspaceVelocityLateralFrag({
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol: 'resolved_anchor.anchor_date',
      lateralAlias: 'ws_vel'
    });
    const queryFrag = sqlFrag`
      WITH folder_pin_scope AS MATERIALIZED (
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
            AND ${notDismissedFrag}
        ) combined
        GROUP BY combined.pin_id
      ),
      ${anchorsCte}
      SELECT ump.pin_id, ${umpCols}
      FROM folder_pin_scope fps
      JOIN universal_master_pins ump ON ump.pin_id = fps.pin_id
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = fps.pin_id
      CROSS JOIN LATERAL (
        SELECT
          COALESCE(pa.anchor_ts, fps.ws_anchor_ts) AS anchor_ts,
          COALESCE(pa.anchor_date, fps.anchor_date) AS anchor_date
      ) resolved_anchor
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
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  try {
    return await sql`
      SELECT
        lower(TRIM(BOTH FROM replace((COALESCE(ump.creator_username, ''::character varying))::text, '@'::text, ''::text))) AS username,
        ump.clean_domain AS cross_domain,
        COUNT(DISTINCT ksp.pin_id)::int AS pins_count
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ${livePinSql}
        AND ump.deleted_at IS NULL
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
