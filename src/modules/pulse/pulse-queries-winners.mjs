/**
 * src/modules/pulse/pulse-queries-winners.mjs
 *
 * Extracted Query 5 (`queryWinnersAndDomains`) for the Rising Pins Pulse engine (`< 240 LOC`).
 * Strictly scoped to active `keyword_folder_items` in active non-paused campaigns + Wave-1 save-only velocity.
 */

import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';
import { buildPulseWorkspaceVelocitySql } from './pulse-queries-kpis.mjs';

const decodePulseText = (v) => (typeof v === 'string' && v ? decodeHtmlEntities(v) : (v ?? ''));
const sanitizePulseDestUrl = (v) => (typeof v === 'string' && v ? (sanitizeDestinationUrl(v) || '') : '');
const sanitizePulseImgUrl = (v) => (typeof v === 'string' && v ? (sanitizeHttpUrl(v, { allowRelative: false }) || '') : '');

/**
 * Query 5: Qualified Workspace Winners (`universal_master_pins`) merged into `breakout_pins`.
 * Strictly excludes repins (`is_repin = FALSE`), applies Wave-1 workspace-anchored save-only velocity.
 */
export async function queryWinnersAndDomains(sql, wid = 1, folderIdNum = null, windowParam = '24h') {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const safeFid = (folderIdNum !== null && folderIdNum !== undefined && Number.isInteger(Number(folderIdNum)) && Number(folderIdNum) > 0)
    ? Number(folderIdNum)
    : null;
  const activeKfWs = activeCampaignFolderFilterSql(sql, 'kf_ws');
  const activeKfCtp = activeCampaignFolderFilterSql(sql, 'kf_ctp');
  const vel = buildPulseWorkspaceVelocitySql(sql, {
    wid: safeWid,
    pinIdsCteName: 'scoped_winner_pins',
    anchorCteName: 'pa',
    windowParam
  });

  const winnersQ = sqlFrag`
    WITH scoped_winner_pins AS MATERIALIZED (
      SELECT pin_id, MIN(entry_ts) AS ws_anchor_ts
      FROM (
        SELECT ksp_ws.pin_id, ksp_ws.first_seen_at AS entry_ts
        FROM keyword_serp_positions ksp_ws
        JOIN keyword_folder_items kfi_ws
          ON kfi_ws.workspace_id = ksp_ws.workspace_id
         AND kfi_ws.keyword_id = ksp_ws.keyword_id
         AND kfi_ws.is_active = TRUE
        JOIN keyword_folders kf_ws
          ON kf_ws.id = kfi_ws.folder_id
         AND kf_ws.workspace_id = kfi_ws.workspace_id
        WHERE ksp_ws.workspace_id = ${safeWid}
          AND ${activeKfWs}
          AND (${safeFid}::int IS NULL OR kfi_ws.folder_id = ${safeFid}::int)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp_ws.keyword_id AND kip.pin_id = ksp_ws.pin_id
          )
        UNION ALL
        SELECT ksp_wk.pin_id, ksp_wk.first_seen_at AS entry_ts
        FROM keyword_serp_positions ksp_wk
        JOIN workspace_keywords wk_ws
          ON wk_ws.workspace_id = ksp_wk.workspace_id
         AND wk_ws.keyword_id = ksp_wk.keyword_id
        WHERE ${safeFid}::int IS NULL
          AND ksp_wk.workspace_id = ${safeWid}
          AND wk_ws.is_active = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_any
            JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
            WHERE kfi_any.workspace_id = ${safeWid}
              AND kf_any.workspace_id = ${safeWid}
              AND kfi_any.keyword_id = ksp_wk.keyword_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp_wk.keyword_id AND kip.pin_id = ksp_wk.pin_id
          )
        UNION ALL
        SELECT ctp_ws.pin_id, ctp_ws.added_at AS entry_ts
        FROM campaign_tracked_pins ctp_ws
        JOIN keyword_folders kf_ctp
          ON kf_ctp.id = ctp_ws.folder_id
         AND kf_ctp.workspace_id = ${safeWid}
        WHERE ctp_ws.workspace_id = ${safeWid}
          AND ctp_ws.is_active = TRUE
          AND ${activeKfCtp}
          AND (${safeFid}::int IS NULL OR ctp_ws.folder_id = ${safeFid}::int)
        UNION ALL
        SELECT ww_ws.entity_key AS pin_id, ww_ws.created_at AS entry_ts
        FROM workspace_watchlist ww_ws
        WHERE ${safeFid}::int IS NULL
          AND ww_ws.workspace_id = ${safeWid}
          AND ww_ws.entity_type = 'pin'
      ) raw_wp
      GROUP BY pin_id
    ),
    ${vel.anchorsCteSql}
    SELECT
      ump.pin_id,
      COALESCE(NULLIF(ump.creator_username, ''), '') AS account_username,
      COALESCE(NULLIF(ump.title, ''), '') AS title,
      LEFT(COALESCE(NULLIF(ump.description, ''), ''), 120) AS description,
      COALESCE(NULLIF(ump.destination_url, ''), '') AS link,
      COALESCE(NULLIF(ump.domain, ''), '') AS domain,
      ump.clean_domain,
      COALESCE(ump.is_linkless, FALSE) AS is_linkless,
      COALESCE(ump.is_repin, FALSE) AS is_repin,
      ump.is_hydrated,
      COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
      COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
      CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
      ump.save_count AS saves,
      ump.repin_count AS repins,
      COALESCE(ump.comment_count, 0) AS comments,
      ${vel.velocityExpr} AS velocity,
      ${vel.selectColumnsSql},
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS annotations,
      ump.created_at_pinterest,
      ump.first_discovered_at AS first_seen_at,
      ump.updated_at AS last_updated_at
    FROM scoped_winner_pins wp
    JOIN universal_master_pins ump ON ump.pin_id = wp.pin_id
    ${vel.joinSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
      AND ump.is_hydrated = TRUE
      AND ${vel.winGainExpr} > 0
    ORDER BY ${vel.winGainExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 100;
  `;

  const paWinners = await execComposedSql(sql, winnersQ.strings, ...winnersQ.values);
  const sanitizedWinners = (Array.isArray(paWinners) ? paWinners : []).map((r) => markWireDecoded({
    ...r,
    title: decodePulseText(r.title),
    description: decodePulseText(r.description),
    board_name: decodePulseText(r.board_name),
    link: sanitizePulseDestUrl(r.link),
    image_url: sanitizePulseImgUrl(r.image_url)
  }));
  return { paWinners: sanitizedWinners };
}
