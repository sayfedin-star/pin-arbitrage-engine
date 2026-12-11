/**
 * Global Pulse SQL Query Helpers (src/modules/pulse/pulse-queries.mjs)
 *
 * Encapsulates the canonical PostgreSQL queries powering the Rising Pins Pulse engine (`24h` / `3d`):
 * 1. queryActiveSerp: Active Dual-SERP & Folder Mapping (active items in active campaigns, Wave-1 velocity)
 * 1B. queryCampaignTrackedPins: Promoted Newborn / Related / Search campaign tracked pins (active campaigns)
 * 2. queryVaultAndVacuum: Displaced Vault Surge & 24h SERP Vacuum (save-only)
 * 3-5. Re-exported from `./pulse-queries-creators.mjs` & `./pulse-queries-kpis.mjs`
 */

import { parseJsonArray } from '../../utils.mjs';
import { activeCampaignFolderFilterSql } from '../../lib/sql-guards.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';
import { buildPulseWorkspaceVelocitySql } from './pulse-queries-kpis.mjs';

export {
  queryViralCreatorPins,
  queryBreakoutCreators,
  queryWinnersAndDomains
} from './pulse-queries-creators.mjs';

export { queryKPIs } from './pulse-queries-kpis.mjs';

function sanitizePulseQueryPinRow(row) {
  if (!row || typeof row !== 'object') return row;
  return markWireDecoded({
    ...row,
    ...(row.keyword_text != null ? { keyword_text: decodeHtmlEntities(row.keyword_text) } : {}),
    ...(Array.isArray(row.folders) ? {
      folders: row.folders.map((f) => (f && typeof f === 'object'
        ? markWireDecoded({ ...f, folder_name: f.folder_name != null ? decodeHtmlEntities(f.folder_name) : '' })
        : f))
    } : {}),
    title: row.title != null ? decodeHtmlEntities(row.title) : '',
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : '',
    description: row.description != null ? decodeHtmlEntities(row.description) : '',
    alt_text: row.alt_text != null ? decodeHtmlEntities(row.alt_text) : '',
    image_url: sanitizeHttpUrl(toSafePrimitiveString(row.image_url), { allowRelative: false }) || '',
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(row.destination_url)) || ''
  });
}

/**
 * Query 1: Active Dual-SERP & Active Campaign Mapping (Wave-1 workspace-anchored velocity, save-only)
 */
export async function queryActiveSerp(sql, folderIdNum, workspaceId = 1, windowParam = '24h') {
  const parsedWs = Number(workspaceId);
  const wid = Number.isInteger(parsedWs) && parsedWs > 0 ? parsedWs : 1;
  const activeKf = activeCampaignFolderFilterSql(sql, 'kf');
  const activeKfWs = activeCampaignFolderFilterSql(sql, 'kf_ws');
  const activeKfScope = activeCampaignFolderFilterSql(sql, 'kf_scope');
  const vel = buildPulseWorkspaceVelocitySql(sql, {
    wid,
    pinIdsCteName: 'serp_candidates',
    anchorCteName: 'pa',
    windowParam
  });

  const q = sqlFrag`
    WITH kw_folders AS (
      SELECT
        kfi.keyword_id,
        jsonb_agg(
          jsonb_build_object('folder_id', kf.id, 'folder_name', kf.name, 'folder_color', kf.color)
          ORDER BY kf.name ASC
        ) AS folders
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kf.workspace_id = ${wid}
        AND kfi.workspace_id = ${wid}
        AND kfi.is_active = TRUE
        AND ${activeKf}
      GROUP BY kfi.keyword_id
    ),
    serp_candidates AS MATERIALIZED (
      SELECT
        ksp.keyword_id,
        ksp.pin_id,
        NULLIF(ksp.rank_position, 0) AS rank_position,
        NULLIF(ksp.prev_rank_position, 0) AS prev_rank_position,
        NULLIF(ksp.guest_rank_position, 0) AS guest_rank_position,
        NULLIF(ksp.prev_guest_rank_position, 0) AS prev_guest_rank_position,
        ksp.serp_presence,
        ksp.crawled_at
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND ksp.is_displaced = FALSE
        AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1)
          OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (
          (${folderIdNum}::int IS NULL AND (
            EXISTS (
              SELECT 1 FROM keyword_folder_items fi_ws
              JOIN keyword_folders kf_ws ON kf_ws.id = fi_ws.folder_id
              WHERE fi_ws.workspace_id = ${wid}
                AND fi_ws.keyword_id = ksp.keyword_id
                AND fi_ws.is_active = TRUE
                AND kf_ws.workspace_id = ${wid}
                AND ${activeKfWs}
            )
            OR (
              EXISTS (
                SELECT 1 FROM workspace_keywords wk_ws
                WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp.keyword_id AND wk_ws.is_active = TRUE
              )
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items fi_any
                JOIN keyword_folders kf_any ON kf_any.id = fi_any.folder_id
                WHERE fi_any.workspace_id = ${wid}
                  AND kf_any.workspace_id = ${wid}
                  AND fi_any.keyword_id = ksp.keyword_id
              )
            )
          ))
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items fi
            JOIN keyword_folders kf_scope ON kf_scope.id = fi.folder_id
            WHERE fi.workspace_id = ${wid}
              AND fi.keyword_id = ksp.keyword_id
              AND fi.folder_id = ${folderIdNum}::int
              AND fi.is_active = TRUE
              AND kf_scope.workspace_id = ${wid}
              AND ${activeKfScope}
          )
        )
    ),
    ${vel.anchorsCteSql}
    SELECT
      COUNT(*) OVER()::int AS full_count,
      sc.keyword_id,
      tk.keyword AS keyword_text,
      tk.canonical_keyword AS keyword_slug,
      tk.category AS keyword_category,
      COALESCE(kwf.folders, '[]'::jsonb) AS folders,
      sc.pin_id,
      sc.rank_position,
      sc.prev_rank_position,
      sc.guest_rank_position,
      sc.prev_guest_rank_position,
      sc.serp_presence,
      COALESCE(NULLIF(ump.title, ''), '') AS title,
      COALESCE(NULLIF(ump.domain, ''), '') AS domain,
      ump.clean_domain,
      COALESCE(ump.is_linkless, FALSE) AS is_linkless,
      COALESCE(ump.is_repin, FALSE) AS is_repin,
      COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
      COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump.creator_username, ''), '') AS creator_username,
      COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
      LEFT(COALESCE(ump.description, ''), 80) AS description,
      LEFT(COALESCE(ump.alt_text, ''), 60) AS alt_text,
      ump.save_count,
      ump.repin_count,
      ump.is_hydrated,
      ${vel.selectColumnsSql},
      COALESCE(ump.url_global_saves, 0) AS url_global_saves,
      CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest,
      COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method,
      sc.crawled_at
    FROM serp_candidates sc
    JOIN tracked_keywords tk ON tk.id = sc.keyword_id
    JOIN universal_master_pins ump ON ump.pin_id = sc.pin_id
    ${vel.joinSql}
    LEFT JOIN kw_folders kwf ON kwf.keyword_id = sc.keyword_id
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    ORDER BY
      ${vel.winGainExpr} DESC NULLS LAST,
      COALESCE(sc.rank_position, 999999) ASC,
      COALESCE(sc.guest_rank_position, 999999) ASC,
      sc.pin_id ASC
    LIMIT 2500;
  `;
  const rows = await execComposedSql(sql, q.strings, ...q.values);
  return (rows || []).map(sanitizePulseQueryPinRow);
}

/**
 * Query 1B: Active Campaign Tracked Pins (active non-paused campaigns, Wave-1 velocity)
 */
export async function queryCampaignTrackedPins(sql, folderIdNum, workspaceId = 1, windowParam = '24h') {
  const parsedWs = Number(workspaceId);
  const wid = Number.isInteger(parsedWs) && parsedWs > 0 ? parsedWs : 1;
  const activeKf = activeCampaignFolderFilterSql(sql, 'kf');
  const activeKfM = activeCampaignFolderFilterSql(sql, 'kf_m');
  const vel = buildPulseWorkspaceVelocitySql(sql, {
    wid,
    pinIdsCteName: 'tracked_folders',
    anchorCteName: 'pa',
    windowParam
  });

  const q = sqlFrag`
    WITH tracked_folders AS MATERIALIZED (
      SELECT
        ctp.pin_id,
        jsonb_agg(
          DISTINCT jsonb_build_object('folder_id', kf.id, 'folder_name', kf.name, 'folder_color', kf.color)
        ) AS folders,
        ARRAY_AGG(DISTINCT ctp.source_type) FILTER (WHERE NULLIF(BTRIM(ctp.source_type), '') IS NOT NULL) AS tracked_sources,
        MAX(NULLIF(BTRIM(ctp.seed_query), '')) AS seed_query,
        MIN(ctp.added_at) AS first_added_at,
        MAX(ctp.added_at) AS added_at
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${wid}
      WHERE ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
        AND ${activeKf}
        AND (${folderIdNum}::int IS NULL OR ctp.folder_id = ${folderIdNum}::int)
      GROUP BY ctp.pin_id
    ),
    ${vel.anchorsCteSql}
    SELECT
      tk.id::int AS keyword_id,
      COALESCE(BTRIM(tf.seed_query), '') AS keyword_text,
      CASE WHEN tk.id IS NOT NULL THEN tk.canonical_keyword ELSE NULL::text END AS keyword_slug,
      COALESCE(NULLIF(tk.category, ''), '')::text AS keyword_category,
      COALESCE(tf.folders, '[]'::jsonb) AS folders,
      COALESCE(tf.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
      tf.pin_id,
      NULL::int AS rank_position,
      NULL::int AS prev_rank_position,
      NULL::int AS guest_rank_position,
      NULL::int AS prev_guest_rank_position,
      COALESCE(NULLIF(ump.title, ''), '') AS title,
      COALESCE(NULLIF(ump.domain, ''), '') AS domain,
      ump.clean_domain,
      COALESCE(ump.is_linkless, FALSE) AS is_linkless,
      COALESCE(ump.is_repin, FALSE) AS is_repin,
      COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
      COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump.creator_username, ''), '') AS creator_username,
      COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
      LEFT(COALESCE(ump.description, ''), 80) AS description,
      LEFT(COALESCE(ump.alt_text, ''), 60) AS alt_text,
      ump.save_count,
      ump.repin_count,
      ump.is_hydrated,
      ${vel.selectColumnsSql},
      COALESCE(ump.url_global_saves, 0) AS url_global_saves,
      CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest,
      COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method,
      COALESCE(ump.last_scraped_at, ump.updated_at, tf.added_at) AS crawled_at
    FROM tracked_folders tf
    JOIN universal_master_pins ump ON ump.pin_id = tf.pin_id
    LEFT JOIN LATERAL (
      SELECT tk_m.id, tk_m.canonical_keyword, tk_m.category
      FROM tracked_keywords tk_m
      WHERE tf.seed_query IS NOT NULL
        AND LOWER(BTRIM(tk_m.keyword)) = LOWER(BTRIM(tf.seed_query))
        AND (
          EXISTS (
            SELECT 1 FROM workspace_keywords wk_m
            WHERE wk_m.workspace_id = ${wid} AND wk_m.keyword_id = tk_m.id AND wk_m.is_active = TRUE
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items kfi_any
                JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
                WHERE kfi_any.workspace_id = ${wid} AND kf_any.workspace_id = ${wid} AND kfi_any.keyword_id = tk_m.id
              )
          )
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_m
            JOIN keyword_folders kf_m ON kf_m.id = kfi_m.folder_id
            WHERE kfi_m.workspace_id = ${wid} AND kf_m.workspace_id = ${wid}
              AND kfi_m.keyword_id = tk_m.id AND kfi_m.is_active = TRUE
              AND ${activeKfM}
          )
        )
      ORDER BY tk_m.id ASC
      LIMIT 1
    ) tk ON TRUE
    ${vel.joinSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    ORDER BY ${vel.winGainExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 1500;
  `;
  const rows = await execComposedSql(sql, q.strings, ...q.values);
  return (rows || []).map(sanitizePulseQueryPinRow);
}

/**
 * Query 2: Displaced Vault Surge & 24h SERP Vacuum (active campaigns, save-only Wave-1 velocity)
 */
export async function queryVaultAndVacuum(sql, folderIdNum, _env, wid = 1, windowParam = '24h') {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const activeKf = activeCampaignFolderFilterSql(sql, 'kf');
  const activeKfWs = activeCampaignFolderFilterSql(sql, 'kf_ws');
  const activeKfScope = activeCampaignFolderFilterSql(sql, 'kf_scope');
  const vel = buildPulseWorkspaceVelocitySql(sql, {
    wid: safeWid,
    pinIdsCteName: 'top_vault',
    anchorCteName: 'pa',
    windowParam
  });

  const mergedQ = sqlFrag`
    WITH displaced_base AS MATERIALIZED (
      SELECT
        ksp.keyword_id,
        ksp.pin_id,
        LEAST(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) AS last_known_rank,
        ksp.vacuum_opportunity_score,
        ksp.displaced_date,
        ksp.first_seen_at,
        ksp.updated_at
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${safeWid}
        AND ksp.is_displaced = TRUE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (
          (${folderIdNum}::int IS NULL AND (
            EXISTS (
              SELECT 1 FROM keyword_folder_items fi_ws
              JOIN keyword_folders kf_ws ON kf_ws.id = fi_ws.folder_id
              WHERE fi_ws.workspace_id = ${safeWid}
                AND fi_ws.keyword_id = ksp.keyword_id
                AND fi_ws.is_active = TRUE
                AND kf_ws.workspace_id = ${safeWid}
                AND ${activeKfWs}
            )
            OR (
              EXISTS (
                SELECT 1 FROM workspace_keywords wk_ws
                WHERE wk_ws.workspace_id = ${safeWid} AND wk_ws.keyword_id = ksp.keyword_id AND wk_ws.is_active = TRUE
              )
              AND NOT EXISTS (
                SELECT 1 FROM keyword_folder_items fi_any
                JOIN keyword_folders kf_any ON kf_any.id = fi_any.folder_id
                WHERE fi_any.workspace_id = ${safeWid}
                  AND kf_any.workspace_id = ${safeWid}
                  AND fi_any.keyword_id = ksp.keyword_id
              )
            )
          ))
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items fi
            JOIN keyword_folders kf_scope ON kf_scope.id = fi.folder_id
            WHERE fi.workspace_id = ${safeWid}
              AND fi.keyword_id = ksp.keyword_id
              AND fi.folder_id = ${folderIdNum}::int
              AND fi.is_active = TRUE
              AND kf_scope.workspace_id = ${safeWid}
              AND ${activeKfScope}
          )
        )
    ),
    vacuum_agg AS (
      SELECT
        db.keyword_id,
        tk.keyword AS keyword_text,
        tk.canonical_keyword AS keyword_slug,
        COUNT(*) FILTER (WHERE db.displaced_date >= (NOW() AT TIME ZONE 'UTC')::date - 1)::int AS displaced_24h_count,
        COUNT(*) FILTER (WHERE db.displaced_date >= (NOW() AT TIME ZONE 'UTC')::date - 1 AND db.last_known_rank <= 10)::int AS displaced_top10_24h_count,
        COUNT(*) FILTER (WHERE db.last_known_rank <= 10)::int AS displaced_top10_7d_count
      FROM displaced_base db
      JOIN tracked_keywords tk ON tk.id = db.keyword_id
      WHERE db.displaced_date >= (NOW() AT TIME ZONE 'UTC')::date - 7
      GROUP BY db.keyword_id, tk.keyword, tk.canonical_keyword
    ),
    kw_folders AS (
      SELECT
        kfi.keyword_id,
        jsonb_agg(
          jsonb_build_object('folder_id', kf.id, 'folder_name', kf.name, 'folder_color', kf.color)
          ORDER BY kf.name ASC
        ) AS folders
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kf.workspace_id = ${safeWid}
        AND kfi.workspace_id = ${safeWid}
        AND kfi.is_active = TRUE
        AND ${activeKf}
      GROUP BY kfi.keyword_id
    ),
    top_vault AS MATERIALIZED (
      SELECT
        db.keyword_id,
        db.pin_id,
        db.last_known_rank,
        db.vacuum_opportunity_score,
        db.displaced_date,
        db.first_seen_at
      FROM displaced_base db
      JOIN universal_master_pins ump ON ump.pin_id = db.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND (ump.daily_save_velocity > 0 OR COALESCE(ump.delta_saves_24h, 0) > 0)
        AND (ump.last_scraped_at >= NOW() - INTERVAL '72 hours' OR ump.updated_at >= NOW() - INTERVAL '72 hours')
      ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST
      LIMIT 2500
    ),
    ${vel.anchorsCteSql},
    vault_rows AS (
      SELECT
        tv.keyword_id,
        tk.keyword AS keyword_text,
        tk.canonical_keyword AS keyword_slug,
        tk.category AS keyword_category,
        COALESCE(kwf.folders, '[]'::jsonb) AS folders,
        tv.pin_id,
        tv.last_known_rank,
        tv.vacuum_opportunity_score,
        tv.displaced_date,
        ump.save_count,
        ump.repin_count,
        ump.is_hydrated,
        ${vel.selectColumnsSql},
        COALESCE(NULLIF(ump.domain, ''), '') AS domain,
        ump.clean_domain,
        COALESCE(ump.is_linkless, FALSE) AS is_linkless,
        COALESCE(ump.is_repin, FALSE) AS is_repin,
        COALESCE(NULLIF(ump.creator_username, ''), '') AS creator_username,
        COALESCE(NULLIF(ump.title, ''), '') AS title,
        LEFT(COALESCE(NULLIF(ump.description, ''), ''), 80) AS description,
        LEFT(COALESCE(NULLIF(ump.alt_text, ''), ''), 60) AS alt_text,
        COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
        CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
        COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
        ump.created_at_pinterest,
        COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method
      FROM top_vault tv
      JOIN tracked_keywords tk ON tk.id = tv.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = tv.pin_id
      ${vel.joinSql}
      LEFT JOIN kw_folders kwf ON kwf.keyword_id = tv.keyword_id
      WHERE ${vel.winGainExpr} > 0
      ORDER BY ${vel.winGainExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
      LIMIT 2500
    )
    SELECT
      COALESCE((SELECT jsonb_agg(row_to_json(va.*)) FROM vacuum_agg va), '[]'::jsonb) AS vacuum_rows,
      COALESCE((SELECT jsonb_agg(row_to_json(vr.*)) FROM vault_rows vr), '[]'::jsonb) AS vault_pins;
  `;

  const rows = await execComposedSql(sql, mergedQ.strings, ...mergedQ.values);
  const first = Array.isArray(rows) ? (rows[0] || null) : null;
  let vacuumRows = [];
  let vaultPinsRaw = [];
  if (first && (first.vacuum_rows !== undefined || first.vault_pins !== undefined)) {
    vacuumRows = parseJsonArray(first.vacuum_rows);
    vaultPinsRaw = parseJsonArray(first.vault_pins);
  } else if (Array.isArray(rows)) {
    vaultPinsRaw = rows.filter((r) => r && r.pin_id !== undefined);
    vacuumRows = rows.filter((r) => r && r.displaced_24h_count !== undefined);
  }

  const cleanVacuumRows = vacuumRows.map((v) => (
    v && typeof v === 'object'
      ? markWireDecoded({ ...v, keyword_text: v.keyword_text != null ? decodeHtmlEntities(v.keyword_text) : '' })
      : v
  ));
  return { vacuumRows: cleanVacuumRows, vaultPins: vaultPinsRaw.map(sanitizePulseQueryPinRow) };
}
