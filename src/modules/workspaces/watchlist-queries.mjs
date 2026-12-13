/**
 * Workspace Watchlist Read & Velocity Query Helpers (`src/modules/workspaces/watchlist-queries.mjs`)
 *
 * Extracted from `watchlist-service.mjs` (re-exported via `listWatchlist`).
 */

import {
  DEFAULT_WORKSPACE_ID,
  VALID_WATCHLIST_TYPES,
  parsePositiveWorkspaceId
} from './context.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from './workspace-velocity-sql.mjs';
import {
  queryWatchlistCampaignMaps,
  formatWatchlistListItem
} from './watchlist-formatter.mjs';

async function queryWatchlistPinVelocities(sql, wid, rawRows) {
  const pinIds = Array.from(new Set(
    (Array.isArray(rawRows) ? rawRows : [])
      .filter((r) => String(r?.entity_type || '').toLowerCase() === 'pin' && r?.entity_key)
      .map((r) => String(r.entity_key).trim())
      .filter(Boolean)
  ));
  const velMap = new Map();
  if (!sql || pinIds.length === 0) return velMap;
  const pinAnchorsCte = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'wl_pin_ids',
    pinIdColumn: 'pin_id',
    anchorCteName: 'wl_pin_anchors',
    includeCrawledGraphSeeds: true
  });
  const wsVelLateral = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'wpa.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const velRows = await sql`
    WITH wl_pin_ids AS (
      SELECT UNNEST(${pinIds}::text[]) AS pin_id
    ),
    ${pinAnchorsCte}
    SELECT
      ump.pin_id,
      ws_vel.daily_save_velocity,
      ws_vel.daily_repin_velocity,
      ws_vel.delta_saves_24h,
      ws_vel.delta_repins_24h
    FROM wl_pin_ids wp
    JOIN universal_master_pins ump ON ump.pin_id = wp.pin_id
    LEFT JOIN wl_pin_anchors wpa ON wpa.pin_id = ump.pin_id
    ${wsVelLateral};
  `;
  for (const r of (Array.isArray(velRows) ? velRows : [])) {
    if (r?.pin_id) velMap.set(String(r.pin_id), r);
  }
  return velMap;
}

export async function listWatchlist(sql, { workspaceId = DEFAULT_WORKSPACE_ID, entityType = null, limit = 250, offset = 0 } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql) {
    return { items: [], counts: { all: 0, creator: 0, domain: 0, pin: 0 } };
  }
  const cleanType = entityType && VALID_WATCHLIST_TYPES.includes(String(entityType).toLowerCase())
    ? String(entityType).toLowerCase()
    : null;
  const lim = Math.max(1, Math.min(500, Number(limit) || 250));
  const off = Math.max(0, Number(offset) || 0);

  const [rows, countRows] = await Promise.all([
    sql`
      SELECT
        w.id, w.workspace_id, w.entity_type, w.entity_key, w.sweep_mode, w.is_paused,
        w.last_swept_at, w.next_sweep_at, w.notes, w.added_from_folder_id, w.created_at, w.updated_at,
        cp.id AS competitor_id, cp.display_name AS creator_display_name, cp.avatar_url AS creator_avatar_url,
        cp.monthly_reach AS creator_monthly_reach, cp.profile_views AS creator_profile_views, cp.total_pins AS creator_total_pins,
        CASE
          WHEN w.sweep_mode = 'full_sweep' THEN
            COALESCE(
              NULLIF((SELECT COUNT(DISTINCT LOWER(TRIM(cb.name)))::int FROM competitor_boards cb WHERE cb.competitor_id = cp.id), 0),
              cp.total_boards
            )
          ELSE cp.total_boards
        END AS creator_total_boards,
        cp.delta_reach_24h AS creator_delta_reach_24h,
        cp.delta_views_24h AS creator_delta_views_24h,
        (ump.pin_id IS NOT NULL) AS pin_has_dossier,
        ump.title AS pin_title,
        ump.image_url AS pin_image_url,
        ump.save_count AS pin_save_count,
        ump.repin_count AS pin_repin_count,
        NULL::double precision AS pin_daily_save_velocity,
        NULL::double precision AS pin_daily_repin_velocity,
        NULL::bigint AS pin_delta_saves_24h,
        NULL::bigint AS pin_delta_repins_24h,
        COALESCE(ump.clean_domain, ump.domain, '') AS pin_domain,
        CASE
          WHEN w.entity_type = 'pin' AND w.last_swept_at IS NOT NULL THEN COALESCE(pin_rel.related_count, 0)::int
          ELSE 0
        END AS pin_related_count,
        dir.total_pins AS domain_total_pins,
        dir.total_saves AS domain_total_saves,
        CASE WHEN dir.daily_saves_velocity < 0 THEN NULL::numeric ELSE dir.daily_saves_velocity END AS domain_daily_saves_velocity,
        df.ad_network AS domain_ad_network,
        df.age_years AS domain_age_years
      FROM workspace_watchlist w
      LEFT JOIN competitor_profiles cp
        ON w.entity_type = 'creator' AND LOWER(cp.username) = LOWER(w.entity_key)
      LEFT JOIN universal_master_pins ump
        ON w.entity_type = 'pin' AND ump.pin_id = w.entity_key
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS related_count
        FROM candidate_graph_nodes cgn
        WHERE w.entity_type = 'pin'
          AND w.last_swept_at IS NOT NULL
          AND cgn.seed_pin_id = w.entity_key
      ) pin_rel ON TRUE
      LEFT JOIN domain_intelligence_rollup dir
        ON w.entity_type = 'domain' AND dir.workspace_id = w.workspace_id AND dir.domain = LOWER(w.entity_key)
      LEFT JOIN domain_facts df
        ON w.entity_type = 'domain' AND df.domain = LOWER(w.entity_key)
      WHERE w.workspace_id = ${wid}
        AND (${cleanType}::text IS NULL OR w.entity_type = ${cleanType})
      ORDER BY w.updated_at DESC, w.id DESC
      LIMIT ${lim} OFFSET ${off};
    `,
    sql`
      SELECT entity_type, COUNT(*)::int AS cnt
      FROM workspace_watchlist
      WHERE workspace_id = ${wid}
      GROUP BY entity_type;
    `
  ]);

  const counts = { all: 0, creator: 0, domain: 0, pin: 0 };
  for (const row of (Array.isArray(countRows) ? countRows : [])) {
    const key = String(row.entity_type || '').toLowerCase();
    const cnt = Number(row.cnt || 0);
    if (key in counts) {
      counts[key] = cnt;
      counts.all += cnt;
    }
  }

  const rawRows = Array.isArray(rows) ? rows : [];
  const [campaignMaps, pinVelMap] = await Promise.all([
    queryWatchlistCampaignMaps(sql, wid, rawRows),
    queryWatchlistPinVelocities(sql, wid, rawRows)
  ]);
  const items = rawRows.map((r) => {
    const vel = String(r?.entity_type || '').toLowerCase() === 'pin' ? pinVelMap.get(String(r.entity_key || '')) : null;
    const enrichedRow = vel
      ? {
          ...r,
          pin_daily_save_velocity: vel.daily_save_velocity ?? null,
          pin_daily_repin_velocity: vel.daily_repin_velocity ?? null,
          pin_delta_saves_24h: vel.delta_saves_24h ?? null,
          pin_delta_repins_24h: vel.delta_repins_24h ?? null
        }
      : r;
    return formatWatchlistListItem(enrichedRow, wid, campaignMaps);
  });

  return { items, counts };
}
