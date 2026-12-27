/**
 * src/modules/domains/dossier-blueprint-queries.mjs
 *
 * PostgreSQL query loaders for Domain Deep Dossier (`< 240 LOC`, `< 7 ms` SLA):
 * - Fast-path PK lookup on shared `domain_facts (domain)` (WHOIS age + Ads.txt monetization)
 * - Scoped Dual-SERP (`Auth` + `Guest`) pin rankings query
 * - Scoped workspace master / K1 campaign pin query (0 correlated gains subqueries)
 * - Cross-domain P2P Sybil footprint query excluding ONLY Pinterest internal hosts
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../../domain/pin-intelligence-domain.mjs';
import { sqlFrag, fragSqlAdapter, execComposedSql } from '../../lib/sql-fragments.mjs';
import { buildCampaignNotDismissedPinSql } from '../workspaces/campaign-dismissals-sql.mjs';
import {
  buildDomainWorkspaceVelocityAnchorsFrag,
  buildDomainWorkspaceVelocityLateralFrag
} from './rollup-workspace-scope.mjs';
import {
  buildDomainWorkspaceGains7dLateralFrag,
  buildDossierUmpColumnsSql,
  buildDomainMatchWhereSql,
  buildWsDomainDrivenPinScopeCteSql,
  buildWsPinScopeCteSql,
  buildFolderPinScopeCteSql
} from './dossier-blueprint-scope-sql.mjs';

export { fetchDomainRollupFastPath } from './dossier-facts-enrich.mjs';

function buildDossierMetricsLaterals(anchorDateCol = 'resolved_anchor.anchor_date') {
  return {
    velocityLateral: buildDomainWorkspaceVelocityLateralFrag({
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol,
      lateralAlias: 'ws_vel'
    }),
    gains7dLateral: buildDomainWorkspaceGains7dLateralFrag({
      pinIdExpr: 'ump.pin_id',
      umpAlias: 'ump',
      anchorDateCol,
      isDeletedExpr: 'ws_vel.is_tombstoned',
      lateralAlias: 'ws_span'
    })
  };
}

export async function queryDomainSerpPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout = null }) {
  const useAnchoredSsot = wid !== null && Number.isInteger(Number(wid)) && Number(wid) > 0;
  const validFid = parseStrictPositiveInt(fId);
  const dismissedGuardFrag = validFid !== null
    ? sqlFrag`AND (ksp.is_displaced = FALSE OR ${buildCampaignNotDismissedPinSql(fragSqlAdapter, {
        workspaceIdExpr: 'ksp.workspace_id',
        folderId: validFid,
        pinIdExpr: 'ksp.pin_id'
      })})`
    : sqlFrag``;
  const umpCols = buildDossierUmpColumnsSql(sqlFrag`TRUE`);
  const domainMatch = buildDomainMatchWhereSql(cleanDomain, isOrganicVault);
  const { velocityLateral, gains7dLateral } = buildDossierMetricsLaterals();
  const anchorsCte = useAnchoredSsot
    ? buildDomainWorkspaceVelocityAnchorsFrag({
        wid: Number(wid),
        pinIdsCteName: 'serp_pin_ids',
        pinIdColumn: 'pin_id',
        anchorCteName: 'ws_dom_anchors',
        pinIdsAlreadyDistinct: true
      })
    : sqlFrag`ws_dom_anchors AS (SELECT pin_id, NULL::timestamptz AS anchor_ts, NULL::date AS anchor_date FROM serp_pin_ids)`;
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
        ksp.auth_last_seen_at,
        ksp.guest_last_seen_at,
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
        ${dismissedGuardFrag}
        AND (${kId}::int IS NULL OR ksp.keyword_id = ${kId})
        AND (${wid}::int IS NULL OR ${fId}::int IS NOT NULL OR ${kId}::int IS NOT NULL OR (
          EXISTS (
            SELECT 1 FROM workspace_keywords wk_ws
            WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp.keyword_id
          )
          OR EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi_ws
            WHERE kfi_ws.keyword_id = ksp.keyword_id
              AND kfi_ws.workspace_id = ${wid}
          )
        ))
      ORDER BY ksp.is_displaced ASC, LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)) ASC NULLS LAST, ump.save_count DESC NULLS LAST
      LIMIT 5000
    ),
    serp_pin_ids AS MATERIALIZED (
      SELECT
        pin_id,
        MIN(first_seen_at) AS min_first_seen_at
      FROM serp_base
      GROUP BY pin_id
    ),
    ${anchorsCte},
    serp_pin_spans AS MATERIALIZED (
      SELECT
        sp.pin_id,
        ${umpCols}
      FROM serp_pin_ids sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = sp.pin_id
      CROSS JOIN LATERAL (
        SELECT
          COALESCE(pa.anchor_ts, sp.min_first_seen_at) AS anchor_ts,
          COALESCE(pa.anchor_date, (sp.min_first_seen_at AT TIME ZONE 'UTC')::date) AS anchor_date
      ) resolved_anchor
      ${velocityLateral}
      ${gains7dLateral}
    )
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
      sb.auth_last_seen_at,
      sb.guest_last_seen_at,
      sb.serp_presence,
      sb.is_displaced,
      sb.displaced_date,
      sb.first_seen_at,
      sb.vacuum_opportunity_score,
      sps.title, sps.description, sps.destination_url, sps.image_url, sps.creator_username, sps.board_name,
      sps.saves, sps.repins, sps.comments, sps.shares, sps.reactions, sps.url_global_saves,
      sps.is_hydrated, sps.is_active_surface, sps.velocity, sps.repin_velocity,
      sps.delta_saves_24h, sps.delta_repins_24h, sps.gains_7d, sps.dominant_color, sps.visual_annotations,
      sps.created_at_pinterest, sps.first_discovered_at, sps.creation_method, sps.is_video, sps.alt_text,
      sps.aspect_ratio, sps.domain_official_user
    FROM serp_base sb
    JOIN serp_pin_spans sps ON sps.pin_id = sb.pin_id
    ORDER BY sb.is_displaced ASC, LEAST(NULLIF(sb.rank_position, 0), NULLIF(sb.guest_rank_position, 0)) ASC NULLS LAST, sps.saves DESC NULLS LAST;
  `;
  return await execComposedSql(sql, ['', ''], queryFrag)
    .catch((err) => { if (isFatalPgSqlError(err)) throw err; if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'keyword_serp_positions'); throw err; });
}

export async function queryDomainMasterPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout = null }) {
  const domainMatch = buildDomainMatchWhereSql(cleanDomain, isOrganicVault);

  if (fId === null && kId === null && wid !== null && !isOrganicVault && cleanDomain) {
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`lp.is_active_surface`);
    const anchorsCte = buildDomainWorkspaceVelocityAnchorsFrag({
      wid,
      pinIdsCteName: 'limited_pins',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_dom_anchors',
      pinIdsAlreadyDistinct: true
    });
    const { velocityLateral, gains7dLateral } = buildDossierMetricsLaterals();
    const queryFrag = sqlFrag`
      WITH ${buildWsDomainDrivenPinScopeCteSql(wid, cleanDomain)},
      limited_pins AS MATERIALIZED (
        SELECT wps.pin_id, wps.is_active_surface
        FROM ws_pin_scope wps
        JOIN universal_master_pins ump ON ump.pin_id = wps.pin_id
        ORDER BY ump.save_count DESC NULLS LAST, wps.pin_id ASC
        LIMIT 5000
      ),
      ${anchorsCte}
      SELECT ump.pin_id, ${umpCols}
      FROM limited_pins lp
      JOIN universal_master_pins ump ON ump.pin_id = lp.pin_id
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = lp.pin_id
      LEFT JOIN LATERAL (
        SELECT MIN(ksp_fb.first_seen_at) AS fb_ts
        FROM keyword_serp_positions ksp_fb
        WHERE pa.anchor_ts IS NULL
          AND ksp_fb.pin_id = lp.pin_id AND ksp_fb.workspace_id = ${wid}
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk_fb WHERE wk_fb.workspace_id = ${wid} AND wk_fb.keyword_id = ksp_fb.keyword_id)
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_fb
              WHERE kfi_fb.keyword_id = ksp_fb.keyword_id AND kfi_fb.workspace_id = ${wid}
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_fb
            WHERE kip_fb.workspace_id = ${wid} AND kip_fb.keyword_id = ksp_fb.keyword_id AND kip_fb.pin_id = ksp_fb.pin_id
          )
      ) fb_anchor ON TRUE
      CROSS JOIN LATERAL (
        SELECT
          COALESCE(pa.anchor_ts, fb_anchor.fb_ts) AS anchor_ts,
          COALESCE(pa.anchor_date, (fb_anchor.fb_ts AT TIME ZONE 'UTC')::date) AS anchor_date
      ) resolved_anchor
      ${velocityLateral}
      ${gains7dLateral}
      ORDER BY ump.save_count DESC NULLS LAST, ump.pin_id ASC;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'universal_master_pins'); throw err; });
  }

  if (fId === null && kId === null && wid !== null) {
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`mp.is_active_surface`);
    const anchorsCte = buildDomainWorkspaceVelocityAnchorsFrag({
      wid,
      pinIdsCteName: 'matched_pins',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_dom_anchors',
      pinIdsAlreadyDistinct: true
    });
    const { velocityLateral, gains7dLateral } = buildDossierMetricsLaterals();
    const queryFrag = sqlFrag`
      WITH ${buildWsPinScopeCteSql(wid)},
      matched_pins AS MATERIALIZED (
        SELECT wps.pin_id, wps.is_active_surface, wps.ws_anchor_ts, wps.anchor_date
        FROM ws_pin_scope wps
        JOIN universal_master_pins ump ON ump.pin_id = wps.pin_id
        WHERE ${domainMatch}
        ORDER BY ump.save_count DESC NULLS LAST, wps.pin_id ASC
        LIMIT 5000
      ),
      ${anchorsCte}
      SELECT ump.pin_id, ${umpCols}
      FROM matched_pins mp
      JOIN universal_master_pins ump ON ump.pin_id = mp.pin_id
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = mp.pin_id
      CROSS JOIN LATERAL (
        SELECT
          COALESCE(pa.anchor_ts, mp.ws_anchor_ts) AS anchor_ts,
          COALESCE(pa.anchor_date, mp.anchor_date) AS anchor_date
      ) resolved_anchor
      ${velocityLateral}
      ${gains7dLateral}
      ORDER BY ump.save_count DESC NULLS LAST, ump.pin_id ASC;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'universal_master_pins'); throw err; });
  }

  if (fId === null && kId === null) {
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`FALSE`, { anchorDateCol: 'global_anchor.anchor_date' });
    const { velocityLateral, gains7dLateral } = buildDossierMetricsLaterals('global_anchor.anchor_date');
    const queryFrag = sqlFrag`
      WITH limited_pins AS MATERIALIZED (
        SELECT ump.pin_id
        FROM universal_master_pins ump
        WHERE ${domainMatch}
        ORDER BY ump.save_count DESC NULLS LAST, ump.pin_id ASC
        LIMIT 5000
      )
      SELECT ump.pin_id, ${umpCols}
      FROM limited_pins lp
      JOIN universal_master_pins ump ON ump.pin_id = lp.pin_id
      CROSS JOIN LATERAL (SELECT NULL::date AS anchor_date) global_anchor
      ${velocityLateral}
      ${gains7dLateral}
      ORDER BY ump.save_count DESC NULLS LAST, ump.pin_id ASC;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'universal_master_pins'); throw err; });
  }

  if (fId !== null && kId === null) {
    const useAnchoredSsot = wid !== null && Number.isInteger(Number(wid)) && Number(wid) > 0;
    const umpCols = buildDossierUmpColumnsSql(sqlFrag`mp.is_active_surface`);
    const anchorsCte = useAnchoredSsot
      ? buildDomainWorkspaceVelocityAnchorsFrag({
          wid: Number(wid),
          pinIdsCteName: 'matched_pins',
          pinIdColumn: 'pin_id',
          anchorCteName: 'ws_dom_anchors',
          pinIdsAlreadyDistinct: true
        })
      : sqlFrag`ws_dom_anchors AS (SELECT pin_id, ws_anchor_ts AS anchor_ts, anchor_date FROM matched_pins)`;
    const { velocityLateral, gains7dLateral } = buildDossierMetricsLaterals();
    const queryFrag = sqlFrag`
      WITH ${buildFolderPinScopeCteSql(fId, wid)},
      matched_pins AS MATERIALIZED (
        SELECT fps.pin_id, fps.is_active_surface, fps.ws_anchor_ts, fps.anchor_date
        FROM folder_pin_scope fps
        JOIN universal_master_pins ump ON ump.pin_id = fps.pin_id
        WHERE ${domainMatch}
        ORDER BY ump.save_count DESC NULLS LAST, fps.pin_id ASC
        LIMIT 5000
      ),
      ${anchorsCte}
      SELECT ump.pin_id, ${umpCols}
      FROM matched_pins mp
      JOIN universal_master_pins ump ON ump.pin_id = mp.pin_id
      LEFT JOIN ws_dom_anchors pa ON pa.pin_id = mp.pin_id
      CROSS JOIN LATERAL (
        SELECT
          COALESCE(pa.anchor_ts, mp.ws_anchor_ts) AS anchor_ts,
          COALESCE(pa.anchor_date, mp.anchor_date) AS anchor_date
      ) resolved_anchor
      ${velocityLateral}
      ${gains7dLateral}
      ORDER BY ump.save_count DESC NULLS LAST, ump.pin_id ASC;
    `;
    return await execComposedSql(sql, ['', ''], queryFrag)
      .catch((err) => { if (isFatalPgSqlError(err)) throw err; if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'folder_pin_scope'); throw err; });
  }

  return [];
}

export async function queryDomainCrossFootprint(sql, { cleanUsernames, cleanDomain, fId, kId, wid, guardQueryTimeout = null }) {
  if (!Array.isArray(cleanUsernames) || cleanUsernames.length === 0) return [];
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const validFid = parseStrictPositiveInt(fId);
  const dismissedGuardSql = validFid !== null
    ? sql`AND (ksp.is_displaced = FALSE OR ${buildCampaignNotDismissedPinSql(sql, {
        workspaceIdExpr: 'ksp.workspace_id',
        folderId: validFid,
        pinIdExpr: 'ksp.pin_id'
      })})`
    : sql``;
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
        AND (${cleanDomain}::text IS NULL OR ump.clean_domain <> ${cleanDomain})
        AND NOT (ump.clean_domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND (${fId}::int IS NULL OR ksp.keyword_id IN (
          SELECT keyword_id FROM keyword_folder_items
          WHERE folder_id = ${fId}
            AND (${wid}::int IS NULL OR workspace_id = ${wid})
        ))
        ${dismissedGuardSql}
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
            WHERE kfi_ws.keyword_id = ksp.keyword_id
              AND kfi_ws.workspace_id = ${wid}
          )
        ))
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY 1, 2
      ORDER BY 3 DESC
      LIMIT 60;
    `.catch((err) => { if (isFatalPgSqlError(err)) throw err; if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'cross_footprint'); throw err; });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    if (typeof guardQueryTimeout === 'function') return guardQueryTimeout(err, 'cross_footprint');
    throw err;
  }
}
