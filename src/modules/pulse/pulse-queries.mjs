/**
 * Global 24-Hour Algorithmic Pulse SQL Query Helpers (src/modules/pulse/pulse-queries.mjs)
 *
 * Encapsulates the canonical PostgreSQL queries powering the 24h Pulse & Crossover Engine:
 * 1. queryActiveSerp: Active Dual-SERP & Folder Mapping (Zero-Cartesian CTE, workspace-anchored velocity)
 * 1B. queryCampaignTrackedPins: Promoted Newborn / Related / Search campaign tracked pins
 * 2. queryVaultAndVacuum: Displaced Vault Surge & 24h SERP Vacuum
 * 3. queryGuidedCapsules: Global Guided Search Capsules (`keyword_expansions` SSOT)
 * 4-6. Re-exported from `./pulse-queries-creators.mjs` (`queryViralCreatorPins`, `queryBreakoutCreators`, `queryWinnersAndDomains`)
 * 7. Re-exported from `./pulse-queries-kpis.mjs` (`queryKPIs`)
 *
 * // [INVARIANT: CENTRAL-HUB-SKELETAL-COMPACTION]
 * // [INVARIANT: ZERO-HUB-SNAPSHOTS]
 * // [INVARIANT: FOLDER-SINGLE-PASS-CTE]
 */

import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';
import { buildPulseWorkspaceAnchorSql } from './pulse-queries-kpis.mjs';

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
 * Query 1: Active Dual-SERP & Folder Mapping (Zero-Cartesian CTE)
 * Strictly enforces repin exclusion, Dual-SERP best rank, and workspace-anchored velocity.
 */
export async function queryActiveSerp(sql, folderIdNum, workspaceId = 1) {
  const parsedWs = Number(workspaceId);
  const wid = Number.isInteger(parsedWs) && parsedWs > 0 ? parsedWs : 1;
  const anchor = buildPulseWorkspaceAnchorSql(sqlFrag`ksp.first_seen_at`);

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
      GROUP BY kfi.keyword_id
    )
    SELECT
      COUNT(*) OVER()::int AS full_count,
      ksp.keyword_id,
      tk.keyword AS keyword_text,
      tk.category AS keyword_category,
      COALESCE(kwf.folders, '[]'::jsonb) AS folders,
      ksp.pin_id,
      LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)) AS rank_position,
      LEAST(NULLIF(ksp.prev_rank_position, 0), NULLIF(ksp.prev_guest_rank_position, 0)) AS prev_rank_position,
      ksp.guest_rank_position,
      ksp.serp_presence,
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
      ${anchor.selectColumnsSql},
      COALESCE(ump.url_global_saves, 0) AS url_global_saves,
      CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest,
      COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method,
      ksp.crawled_at
    FROM keyword_serp_positions ksp
    JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    ${anchor.joinLateralSql}
    LEFT JOIN kw_folders kwf ON kwf.keyword_id = ksp.keyword_id
    WHERE ksp.workspace_id = ${wid}
      AND ksp.is_displaced = FALSE
      AND COALESCE(ump.is_repin, FALSE) = FALSE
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
            WHERE fi_ws.workspace_id = ${wid} AND fi_ws.keyword_id = ksp.keyword_id AND kf_ws.workspace_id = ${wid}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_keywords wk_ws
            WHERE wk_ws.workspace_id = ${wid} AND wk_ws.keyword_id = ksp.keyword_id AND wk_ws.is_active = TRUE
          )
        ))
        OR EXISTS (
          SELECT 1 FROM keyword_folder_items fi
          JOIN keyword_folders kf_scope ON kf_scope.id = fi.folder_id
          WHERE fi.workspace_id = ${wid}
            AND fi.keyword_id = ksp.keyword_id
            AND fi.folder_id = ${folderIdNum}::int
            AND kf_scope.workspace_id = ${wid}
        )
      )
    ORDER BY ${anchor.velocityExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 2500;
  `;
  const rows = await execComposedSql(sql, q.strings, ...q.values);
  return (rows || []).map(sanitizePulseQueryPinRow);
}

/**
 * Query 1B: Active Campaign Tracked Pins (campaign_tracked_pins + universal_master_pins)
 */
export async function queryCampaignTrackedPins(sql, folderIdNum, workspaceId = 1) {
  const parsedWs = Number(workspaceId);
  const wid = Number.isInteger(parsedWs) && parsedWs > 0 ? parsedWs : 1;
  const anchor = buildPulseWorkspaceAnchorSql(sqlFrag`tf.first_added_at`);

  const q = sqlFrag`
    WITH tracked_folders AS (
      SELECT
        ctp.pin_id,
        jsonb_agg(
          DISTINCT jsonb_build_object('folder_id', kf.id, 'folder_name', kf.name, 'folder_color', kf.color)
        ) AS folders,
        MAX(NULLIF(BTRIM(ctp.seed_query), '')) AS seed_query,
        MIN(ctp.added_at) AS first_added_at,
        MAX(ctp.added_at) AS added_at
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${wid}
      WHERE ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
        AND (${folderIdNum}::int IS NULL OR ctp.folder_id = ${folderIdNum}::int)
      GROUP BY ctp.pin_id
    )
    SELECT
      NULL::int AS keyword_id,
      COALESCE(tf.seed_query, '') AS keyword_text,
      ''::text AS keyword_category,
      COALESCE(tf.folders, '[]'::jsonb) AS folders,
      tf.pin_id,
      NULL::int AS rank_position,
      NULL::int AS prev_rank_position,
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
      ${anchor.selectColumnsSql},
      COALESCE(ump.url_global_saves, 0) AS url_global_saves,
      CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest,
      COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method,
      COALESCE(ump.last_scraped_at, ump.updated_at, tf.added_at) AS crawled_at
    FROM tracked_folders tf
    JOIN universal_master_pins ump ON ump.pin_id = tf.pin_id
    ${anchor.joinLateralSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    ORDER BY ${anchor.velocityExpr} DESC NULLS LAST, ${anchor.deltaSaves24hExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 1500;
  `;
  const rows = await execComposedSql(sql, q.strings, ...q.values);
  return (rows || []).map(sanitizePulseQueryPinRow);
}

/**
 * Query 2: Displaced Vault Surge & 24h SERP Vacuum (keyword_serp_positions WHERE is_displaced = TRUE)
 */
export async function queryVaultAndVacuum(sql, folderIdNum, _env, wid = 1) {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const anchor = buildPulseWorkspaceAnchorSql(sqlFrag`tv.first_seen_at`);

  const vaultQ = sqlFrag`
    WITH top_vault AS MATERIALIZED (
      SELECT
        ksp.keyword_id,
        ksp.pin_id,
        LEAST(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) AS last_known_rank,
        ksp.vacuum_opportunity_score,
        ksp.displaced_date,
        ksp.first_seen_at,
        ksp.updated_at
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${safeWid}
        AND ksp.is_displaced = TRUE
        AND COALESCE(ump.is_repin, FALSE) = FALSE
        AND (ump.daily_save_velocity > 0 OR COALESCE(ump.delta_saves_24h, 0) > 0 OR COALESCE(ump.delta_repins_24h, 0) > 0)
        AND (ump.last_scraped_at >= NOW() - INTERVAL '48 hours' OR ump.updated_at >= NOW() - INTERVAL '48 hours')
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (
          (${folderIdNum}::int IS NULL AND (
            EXISTS (
              SELECT 1 FROM keyword_folder_items fi_ws
              JOIN keyword_folders kf_ws ON kf_ws.id = fi_ws.folder_id
              WHERE fi_ws.workspace_id = ${safeWid} AND fi_ws.keyword_id = ksp.keyword_id AND kf_ws.workspace_id = ${safeWid}
            )
            OR EXISTS (
              SELECT 1 FROM workspace_keywords wk_ws
              WHERE wk_ws.workspace_id = ${safeWid} AND wk_ws.keyword_id = ksp.keyword_id AND wk_ws.is_active = TRUE
            )
          ))
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items fi
            JOIN keyword_folders kf_scope ON kf_scope.id = fi.folder_id
            WHERE fi.workspace_id = ${safeWid}
              AND fi.keyword_id = ksp.keyword_id
              AND fi.folder_id = ${folderIdNum}::int
              AND kf_scope.workspace_id = ${safeWid}
          )
        )
      ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST
      LIMIT 2500
    )
    SELECT
      tv.keyword_id,
      tk.keyword AS keyword_text,
      tk.category AS keyword_category,
      tv.pin_id,
      tv.last_known_rank,
      tv.vacuum_opportunity_score,
      tv.displaced_date,
      ump.save_count,
      ump.repin_count,
      ump.is_hydrated,
      ${anchor.selectColumnsSql},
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
      ump.created_at_pinterest
    FROM top_vault tv
    JOIN tracked_keywords tk ON tk.id = tv.keyword_id
    JOIN universal_master_pins ump ON ump.pin_id = tv.pin_id
    ${anchor.joinLateralSql}
    WHERE (${anchor.velocityExpr} > 0 OR ${anchor.deltaSaves24hExpr} > 0 OR ${anchor.deltaRepins24hExpr} > 0)
    ORDER BY ${anchor.velocityExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 2500;
  `;

  const [vacuumRows, vaultPinsRaw] = await Promise.all([
    sql`
      SELECT
        ksp.keyword_id,
        tk.keyword AS keyword_text,
        COUNT(*) FILTER (WHERE ksp.displaced_date >= (NOW() AT TIME ZONE 'UTC')::date - 1)::int AS displaced_24h_count,
        COUNT(*) FILTER (WHERE ksp.displaced_date >= (NOW() AT TIME ZONE 'UTC')::date - 1 AND LEAST(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) <= 10)::int AS displaced_top10_24h_count,
        COUNT(*) FILTER (WHERE LEAST(NULLIF(ksp.last_known_rank, 0), NULLIF(ksp.last_known_guest_rank, 0)) <= 10)::int AS displaced_top10_7d_count
      FROM keyword_serp_positions ksp
      JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      WHERE ksp.workspace_id = ${safeWid}
        AND ksp.is_displaced = TRUE
        AND ksp.displaced_date >= (NOW() AT TIME ZONE 'UTC')::date - 7
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${safeWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (
          (${folderIdNum}::int IS NULL AND (
            EXISTS (
              SELECT 1 FROM keyword_folder_items fi_ws
              JOIN keyword_folders kf_ws ON kf_ws.id = fi_ws.folder_id
              WHERE fi_ws.workspace_id = ${safeWid} AND fi_ws.keyword_id = ksp.keyword_id AND kf_ws.workspace_id = ${safeWid}
            )
            OR EXISTS (
              SELECT 1 FROM workspace_keywords wk_ws
              WHERE wk_ws.workspace_id = ${safeWid} AND wk_ws.keyword_id = ksp.keyword_id AND wk_ws.is_active = TRUE
            )
          ))
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items fi
            JOIN keyword_folders kf_scope ON kf_scope.id = fi.folder_id
            WHERE fi.workspace_id = ${safeWid}
              AND fi.keyword_id = ksp.keyword_id
              AND fi.folder_id = ${folderIdNum}::int
              AND kf_scope.workspace_id = ${safeWid}
          )
        )
      GROUP BY ksp.keyword_id, tk.keyword;
    `,
    execComposedSql(sql, vaultQ.strings, ...vaultQ.values)
  ]);

  const cleanVacuumRows = (Array.isArray(vacuumRows) ? vacuumRows : []).map((v) => (
    v && typeof v === 'object'
      ? markWireDecoded({ ...v, keyword_text: v.keyword_text != null ? decodeHtmlEntities(v.keyword_text) : '' })
      : v
  ));
  return { vacuumRows: cleanVacuumRows, vaultPins: (vaultPinsRaw || []).map(sanitizePulseQueryPinRow) };
}

/**
 * Query 3: Global Guided Search Capsules Query (`keyword_expansions` SSOT)
 */
export async function queryGuidedCapsules(sql, folderIdNum, wid = 1) {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const rows = await sql`
    SELECT
      ke.id,
      ke.seed_keyword_id AS keyword_id,
      ke.expanded_term AS term,
      COALESCE(NULLIF(ke.display_label, ''), ke.expanded_term) AS display_label,
      COALESCE(ke.expansion_score, 0) AS score,
      COALESCE(NULLIF(ke.dominant_color, ''), '#3b82f6') AS dominant_color,
      COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) AS display_order,
      COALESCE(tk.keyword, ke.seed_term) AS keyword_text,
      COALESCE(tk.category, 'General') AS keyword_category
    FROM keyword_expansions ke
    LEFT JOIN tracked_keywords tk ON tk.id = ke.seed_keyword_id
    WHERE ke.workspace_id = ${safeWid}
      AND ke.source_type IN ('serp_capsule', 'pin_graph_capsule')
      AND (
        ${folderIdNum}::int IS NULL
        OR ke.folder_id = ${folderIdNum}::int
        OR (ke.seed_keyword_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM keyword_folder_items fi
          JOIN keyword_folders kf_scope ON kf_scope.id = fi.folder_id
          WHERE fi.keyword_id = ke.seed_keyword_id
            AND fi.folder_id = ${folderIdNum}::int
            AND kf_scope.workspace_id = ${safeWid}
        ))
      )
    ORDER BY ke.expansion_score DESC, COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) ASC
    LIMIT 1000;
  `;
  return (Array.isArray(rows) ? rows : []).map((r) => markWireDecoded({
    ...r,
    term: r.term != null ? decodeHtmlEntities(r.term) : '',
    display_label: r.display_label != null ? decodeHtmlEntities(r.display_label) : '',
    keyword_text: r.keyword_text != null ? decodeHtmlEntities(r.keyword_text) : ''
  }));
}
