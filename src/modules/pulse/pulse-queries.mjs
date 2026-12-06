/**
 * Global 24-Hour Algorithmic Pulse SQL Query Helpers (src/modules/pulse/pulse-queries.mjs)
 *
 * Encapsulates the canonical PostgreSQL queries powering the 24h Pulse & Crossover Engine:
 * 1. queryActiveSerp: Active SERP & Folder Mapping (Zero-Cartesian CTE, Hub Skeletal Compaction)
 * 1B. queryCampaignTrackedPins: Promoted Newborn / Related / Search campaign tracked pins
 * 2. queryVaultAndVacuum: Displaced Vault Surge & 24h SERP Vacuum
 * 3. queryGuidedCapsules: Global Guided Search Capsules (`keyword_expansions` SSOT)
 * 4-6. Re-exported from `./pulse-queries-creators.mjs` (`queryViralCreatorPins`, `queryBreakoutCreators`, `queryWinnersAndDomains`)
 * 7. queryKPIs: Executive 24h Pulse KPI Telemetry (strictly workspace & folder scoped live SQL)
 *
 * // [INVARIANT: CENTRAL-HUB-SKELETAL-COMPACTION]
 * // [INVARIANT: ZERO-HUB-SNAPSHOTS]
 * // [INVARIANT: FOLDER-SINGLE-PASS-CTE]
 */

import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';

export {
  queryViralCreatorPins,
  queryBreakoutCreators,
  queryWinnersAndDomains
} from './pulse-queries-creators.mjs';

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
 * Query 1: Active SERP & Folder Mapping (Zero-Cartesian CTE)
 * Strictly obeys Hub Skeletal Compaction and selects `ump.is_hydrated`.
 */
export async function queryActiveSerp(sql, folderIdNum, workspaceId = 1) {
  const parsedWs = Number(workspaceId);
  const wid = Number.isInteger(parsedWs) && parsedWs > 0 ? parsedWs : 1;

  const rows = await sql`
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
      COALESCE(ksp.rank_position, ksp.guest_rank_position) AS rank_position,
      COALESCE(ksp.prev_rank_position, ksp.prev_guest_rank_position) AS prev_rank_position,
      ksp.guest_rank_position,
      ksp.serp_presence,
      COALESCE(NULLIF(ump.title, ''), '') AS title,
      COALESCE(NULLIF(ump.domain, ''), '') AS domain,
      COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
      COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump.creator_username, ''), '') AS creator_username,
      COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
      LEFT(COALESCE(ump.description, ''), 80) AS description,
      LEFT(COALESCE(ump.alt_text, ''), 60) AS alt_text,
      ump.save_count,
      ump.repin_count,
      ump.is_hydrated,
      COALESCE(ump.daily_save_velocity, 0) AS daily_save_velocity,
      COALESCE(ump.delta_saves_24h, 0) AS delta_saves_24h,
      COALESCE(ump.delta_repins_24h, 0) AS delta_repins_24h,
      COALESCE(ump.gains_5d, 0) AS gains_5d,
      COALESCE(ump.gains_7d, 0) AS gains_7d,
      COALESCE(ump.gains_10d, 0) AS gains_10d,
      COALESCE(ump.gains_15d, 0) AS gains_15d,
      COALESCE(ump.url_global_saves, 0) AS url_global_saves,
      CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest,
      COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method,
      ksp.crawled_at
    FROM keyword_serp_positions ksp
    JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    LEFT JOIN kw_folders kwf ON kwf.keyword_id = ksp.keyword_id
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
    ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 2500;
  `;
  return (rows || []).map(sanitizePulseQueryPinRow);
}

/**
 * Query 1B: Active Campaign Tracked Pins (campaign_tracked_pins + universal_master_pins)
 */
export async function queryCampaignTrackedPins(sql, folderIdNum, workspaceId = 1) {
  const parsedWs = Number(workspaceId);
  const wid = Number.isInteger(parsedWs) && parsedWs > 0 ? parsedWs : 1;

  const rows = await sql`
    WITH tracked_folders AS (
      SELECT
        ctp.pin_id,
        jsonb_agg(
          DISTINCT jsonb_build_object('folder_id', kf.id, 'folder_name', kf.name, 'folder_color', kf.color)
        ) AS folders,
        MAX(NULLIF(BTRIM(ctp.seed_query), '')) AS seed_query,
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
      COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
      COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump.creator_username, ''), '') AS creator_username,
      COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
      LEFT(COALESCE(ump.description, ''), 80) AS description,
      LEFT(COALESCE(ump.alt_text, ''), 60) AS alt_text,
      ump.save_count,
      ump.repin_count,
      ump.is_hydrated,
      COALESCE(ump.daily_save_velocity, 0) AS daily_save_velocity,
      COALESCE(ump.delta_saves_24h, 0) AS delta_saves_24h,
      COALESCE(ump.delta_repins_24h, 0) AS delta_repins_24h,
      COALESCE(ump.gains_5d, 0) AS gains_5d,
      COALESCE(ump.gains_7d, 0) AS gains_7d,
      COALESCE(ump.gains_10d, 0) AS gains_10d,
      COALESCE(ump.gains_15d, 0) AS gains_15d,
      COALESCE(ump.url_global_saves, 0) AS url_global_saves,
      CASE WHEN ump.dominant_color NOT IN ('', '#888888', '#1e1e24', '#000000', '#18181b') THEN ump.dominant_color ELSE NULL END AS dominant_color,
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
      ump.created_at_pinterest,
      COALESCE(NULLIF(ump.creation_method, ''), NULLIF(ump.metadata->>'creation_method', ''), 'pinterest_platform') AS creation_method,
      COALESCE(ump.last_scraped_at, ump.updated_at, tf.added_at) AS crawled_at
    FROM tracked_folders tf
    JOIN universal_master_pins ump ON ump.pin_id = tf.pin_id
    ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.delta_saves_24h DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 1500;
  `;
  return (rows || []).map(sanitizePulseQueryPinRow);
}

/**
 * Query 2: Displaced Vault Surge & 24h SERP Vacuum (keyword_serp_positions WHERE is_displaced = TRUE)
 */
export async function queryVaultAndVacuum(sql, folderIdNum, _env, wid = 1) {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const [vacuumRows, vaultPinsRaw] = await Promise.all([
    sql`
      SELECT
        ksp.keyword_id,
        tk.keyword AS keyword_text,
        COUNT(*) FILTER (WHERE ksp.displaced_date >= CURRENT_DATE - 1)::int AS displaced_24h_count,
        COUNT(*) FILTER (WHERE ksp.displaced_date >= CURRENT_DATE - 1 AND COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) <= 10)::int AS displaced_top10_24h_count,
        COUNT(*) FILTER (WHERE COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) <= 10)::int AS displaced_top10_7d_count
      FROM keyword_serp_positions ksp
      JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      WHERE ksp.workspace_id = ${safeWid}
        AND ksp.is_displaced = TRUE
        AND ksp.displaced_date >= CURRENT_DATE - 7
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
    sql`
      WITH top_vault AS MATERIALIZED (
        SELECT
          ksp.keyword_id,
          ksp.pin_id,
          COALESCE(ksp.last_known_rank, ksp.last_known_guest_rank) AS last_known_rank,
          ksp.vacuum_opportunity_score,
          ksp.displaced_date,
          ksp.updated_at
        FROM keyword_serp_positions ksp
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE ksp.workspace_id = ${safeWid}
          AND ksp.is_displaced = TRUE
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
        COALESCE(ump.daily_save_velocity, 0) AS daily_save_velocity,
        COALESCE(ump.delta_saves_24h, 0) AS delta_saves_24h,
        COALESCE(ump.delta_repins_24h, 0) AS delta_repins_24h,
        COALESCE(ump.gains_5d, 0) AS gains_5d,
        COALESCE(ump.gains_7d, 0) AS gains_7d,
        COALESCE(ump.gains_10d, 0) AS gains_10d,
        COALESCE(ump.gains_15d, 0) AS gains_15d,
        COALESCE(NULLIF(ump.domain, ''), '') AS domain,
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
      ORDER BY ump.daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST
      LIMIT 2500;
    `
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

/**
 * Query 7: Executive 24h Pulse KPI Telemetry (Strictly Workspace & Folder Scoped).
 */
export async function queryKPIs(sql, folderIdNum = null, wid = 1) {
  if (!sql) return null;
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const safeFid = (folderIdNum !== null && folderIdNum !== undefined && Number.isInteger(Number(folderIdNum)) && Number(folderIdNum) > 0)
    ? Number(folderIdNum)
    : null;

  const mapKpiRow = (r) => ({
    active_pins_24h: Number(r.active_pins_24h || 0),
    active_domains_24h: Number(r.active_domains_24h || 0),
    active_creators_24h: Number(r.active_creators_24h || 0),
    avg_velocity_24h: Number(r.avg_velocity_24h || 0),
    max_velocity_24h: Number(r.max_velocity_24h || 0),
    total_delta_saves_24h: Number(r.total_delta_saves_24h || 0),
    refreshed_at: null,
    from_matview: false
  });

  const rows = await sql`
    WITH scoped_pins AS (
      SELECT DISTINCT ksp.pin_id
      FROM keyword_folders kf
      JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kf.workspace_id AND ksp.keyword_id = kfi.keyword_id
      WHERE kf.workspace_id = ${safeWid}
        AND ksp.is_displaced = FALSE
        AND (${safeFid}::int IS NULL OR kfi.folder_id = ${safeFid}::int)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kf.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT DISTINCT ksp.pin_id
      FROM workspace_keywords wk
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = wk.workspace_id AND ksp.keyword_id = wk.keyword_id
      WHERE ${safeFid}::int IS NULL
        AND wk.workspace_id = ${safeWid}
        AND wk.is_active = TRUE
        AND ksp.is_displaced = FALSE
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = wk.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT DISTINCT ctp.pin_id
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${safeWid}
      WHERE ctp.workspace_id = ${safeWid}
        AND ctp.is_active = TRUE
        AND (${safeFid}::int IS NULL OR ctp.folder_id = ${safeFid}::int)
    )
    SELECT
      COUNT(DISTINCT ump.pin_id)::bigint AS active_pins_24h,
      COUNT(DISTINCT CASE
        WHEN LOWER(BTRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic') THEN 'uploaded by user'
        ELSE LOWER(BTRIM(ump.clean_domain))
      END)::bigint AS active_domains_24h,
      COUNT(DISTINCT NULLIF(BTRIM(ump.creator_username), ''))::bigint AS active_creators_24h,
      COALESCE(ROUND(AVG(ump.daily_save_velocity)::numeric, 2), 0)::numeric(12,2) AS avg_velocity_24h,
      COALESCE(MAX(ump.daily_save_velocity), 0)::numeric(12,2) AS max_velocity_24h,
      COALESCE(SUM(GREATEST(0, COALESCE(NULLIF(ump.delta_saves_24h, 0), ROUND(ump.daily_save_velocity)::bigint, 0))), 0)::bigint AS total_delta_saves_24h
    FROM scoped_pins sp
    JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
    WHERE ump.is_hydrated = TRUE
      AND (ump.last_scraped_at >= NOW() - INTERVAL '24 hours' OR ump.updated_at >= NOW() - INTERVAL '24 hours');
  `;
  if (rows && rows.length > 0) {
    return mapKpiRow(rows[0]);
  }
  return null;
}
