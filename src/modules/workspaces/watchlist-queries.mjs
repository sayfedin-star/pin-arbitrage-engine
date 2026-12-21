/**
 * Workspace Watchlist Read, Activity Recency, Domain Bridge & Velocity Queries
 * (`src/modules/workspaces/watchlist-queries.mjs`)
 *
 * Extracted from `watchlist-service.mjs` (re-exported via `listWatchlist`).
 * - Short-circuited `< 1 ms` 3-tier creator Activity recency cascade
 *   (stored `cp.last_pin_at` -> `competitor_boards.last_pinned_at` -> indexed `universal_master_pins`)
 * - Active-workspace watched-domain bridge (`ws_domain_owners` + verified websites + indexed creator pinned URLs)
 */

import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { parseJsonObject } from '../../utils.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_WATCHLIST_TYPES,
  parsePositiveWorkspaceId
} from './context.mjs';
import { creatorIsPersonalSql } from './entity-status-sql.mjs';
import { workspaceHasFullSweepCreatorSql } from './ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from './pin-admission-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from './workspace-velocity-sql.mjs';
import { formatWatchlistListItem } from './watchlist-formatter.mjs';
import { queryWatchlistCampaignMaps } from './watchlist-campaign-maps.mjs';
import { parseValidIsoTimestamp } from './watchlist-helpers.mjs';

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
      ump.pin_status,
      CASE WHEN ump.pin_status = 'live' THEN ws_vel.daily_save_velocity ELSE NULL END AS daily_save_velocity,
      CASE WHEN ump.pin_status = 'live' THEN ws_vel.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
      CASE WHEN ump.pin_status = 'live' THEN ws_vel.delta_saves_24h ELSE NULL END AS delta_saves_24h,
      CASE WHEN ump.pin_status = 'live' THEN ws_vel.delta_repins_24h ELSE NULL END AS delta_repins_24h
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

/**
 * Short-circuited 3-tier publishing recency resolver:
 * 1. Zero-SQL hit on `cp.last_pin_at`
 * 2. Indexed `competitor_boards.last_pinned_at` ONLY for rows missing Tier 1
 * 3. Indexed `universal_master_pins` (`idx_ump_creator_clean` / `idx_cbp_competitor_pin`) ONLY for rows missing Tier 1 & 2
 */
async function queryCreatorActivityTimestamps(sql, rawRows) {
  const activityByCreator = new Map();
  const creatorRows = (Array.isArray(rawRows) ? rawRows : [])
    .filter((r) => String(r?.entity_type || '').toLowerCase() === 'creator' && r?.entity_key);
  if (!sql || creatorRows.length === 0) return activityByCreator;

  const missingAfterTier1 = [];
  const seenKeys = new Set();
  for (const r of creatorRows) {
    const keyLower = String(r.entity_key).trim().toLowerCase();
    if (!keyLower || seenKeys.has(keyLower)) continue;
    seenKeys.add(keyLower);
    const profileTs = parseValidIsoTimestamp(r.creator_last_pin_at);
    if (profileTs) {
      activityByCreator.set(keyLower, { ts: profileTs, source: 'profile' });
      continue;
    }
    const compId = Number(r.competitor_id);
    missingAfterTier1.push({
      keyLower,
      compId: Number.isInteger(compId) && compId > 0 ? compId : 0
    });
  }

  if (missingAfterTier1.length === 0) return activityByCreator;

  const tier1CompIds = Array.from(new Set(missingAfterTier1.map((x) => x.compId).filter((id) => id > 0)));
  if (tier1CompIds.length > 0) {
    const boardRows = await sql`
      SELECT cb.competitor_id, MAX(cb.last_pinned_at) AS last_board_pin_at
      FROM competitor_boards cb
      WHERE cb.competitor_id = ANY(${tier1CompIds}::int[])
        AND cb.last_pinned_at IS NOT NULL
      GROUP BY cb.competitor_id;
    `;
    const boardTsByCompId = new Map();
    for (const br of (Array.isArray(boardRows) ? boardRows : [])) {
      const cid = Number(br?.competitor_id);
      const ts = parseValidIsoTimestamp(br?.last_board_pin_at);
      if (Number.isInteger(cid) && cid > 0 && ts) boardTsByCompId.set(cid, ts);
    }
    for (const entry of missingAfterTier1) {
      if (entry.compId > 0 && boardTsByCompId.has(entry.compId)) {
        activityByCreator.set(entry.keyLower, { ts: boardTsByCompId.get(entry.compId), source: 'boards' });
      }
    }
  }

  const missingAfterTier2 = missingAfterTier1.filter((entry) => !activityByCreator.has(entry.keyLower));
  if (missingAfterTier2.length === 0) return activityByCreator;

  const fallbackKeys = missingAfterTier2.map((x) => x.keyLower);
  const fallbackCompIds = missingAfterTier2.map((x) => x.compId);
  const pinRows = await sql`
    SELECT
      ck.creator_key,
      COALESCE(
        (
          SELECT MAX(ump.created_at_pinterest)
          FROM universal_master_pins ump
          WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ck.creator_key
            AND ${liveMasterPinPredicateSql(sql, 'ump')}
            AND ump.created_at_pinterest IS NOT NULL
        ),
        (
          SELECT MAX(ump2.created_at_pinterest)
          FROM competitor_board_pins cbp2
          JOIN universal_master_pins ump2 ON ump2.pin_id = cbp2.pin_id
          WHERE ck.competitor_id > 0
            AND cbp2.competitor_id = ck.competitor_id
            AND ${liveMasterPinPredicateSql(sql, 'ump2')}
            AND ump2.created_at_pinterest IS NOT NULL
        )
      ) AS last_indexed_pin_at
    FROM UNNEST(${fallbackKeys}::text[], ${fallbackCompIds}::int[]) AS ck(creator_key, competitor_id);
  `;
  for (const pr of (Array.isArray(pinRows) ? pinRows : [])) {
    const keyLower = String(pr?.creator_key || '').trim().toLowerCase();
    const ts = parseValidIsoTimestamp(pr?.last_indexed_pin_at);
    if (keyLower && ts && !activityByCreator.has(keyLower)) {
      activityByCreator.set(keyLower, { ts, source: 'indexed_pins' });
    }
  }

  return activityByCreator;
}

/**
 * Resolves the active workspace's watched-domain set plus creator -> watched-domain bridge links
 * from `ws_domain_owners` cache and indexed pinned URLs (`idx_ump_creator_clean` + `idx_cbp_competitor_pin`).
 */
async function queryCreatorWatchedDomainBridge(sql, wid, rawRows, { cleanType, lim, off, domainCount }) {
  const watchedDomainSet = new Set();
  const wsOwnerDomainsByCreator = {};
  const pinnedDomainsByCreator = new Map();

  for (const r of (Array.isArray(rawRows) ? rawRows : [])) {
    if (String(r?.entity_type || '').toLowerCase() === 'domain' && r?.entity_key) {
      const cleanDom = normalizeExternalDomain(String(r.entity_key));
      if (cleanDom) watchedDomainSet.add(cleanDom);
    }
  }

  const creatorRows = (Array.isArray(rawRows) ? rawRows : [])
    .filter((r) => String(r?.entity_type || '').toLowerCase() === 'creator' && r?.entity_key);
  const needsFullDomainLookup = Boolean(
    sql &&
    creatorRows.length > 0 &&
    (cleanType === 'creator' || off > 0 || rawRows.length >= lim || (Number(domainCount || 0) > watchedDomainSet.size))
  );

  if (needsFullDomainLookup) {
    const domRows = await sql`
      SELECT entity_key AS domain
      FROM workspace_watchlist
      WHERE workspace_id = ${wid}
        AND entity_type = 'domain'
        AND entity_key IS NOT NULL;
    `;
    for (const dr of (Array.isArray(domRows) ? domRows : [])) {
      const cleanDom = normalizeExternalDomain(String(dr?.domain || ''));
      if (cleanDom) watchedDomainSet.add(cleanDom);
    }
  }

  if (!sql || creatorRows.length === 0 || watchedDomainSet.size === 0) {
    return { watchedDomainSet, wsOwnerDomainsByCreator, pinnedDomainsByCreator };
  }

  const uniqCreators = Array.from(new Set(creatorRows.map((r) => String(r.entity_key).replace(/^@+/, '').trim().toLowerCase()).filter(Boolean)));
  const uniqCompIds = Array.from(new Set(creatorRows.map((r) => Number(r.competitor_id)).filter((id) => Number.isInteger(id) && id > 0)));
  const watchedDomains = Array.from(watchedDomainSet).sort();

  const [ownerCacheRows, pinMatchRows] = await Promise.all([
    sql`
      SELECT payload
      FROM trends_cache
      WHERE cache_kind = 'ws_domain_owners'
        AND country = 'GL'
        AND filter_key = ${String(wid)}
        AND expires_at > NOW()
      LIMIT 1;
    `,
    sql`
      SELECT DISTINCT
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) AS creator_key,
        ump.clean_domain AS domain
      FROM universal_master_pins ump
      WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ANY(${uniqCreators}::text[])
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND ${workspaceOwnsVisiblePinSql(sql, wid, 'ump')}
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ANY(${watchedDomains}::text[])
      UNION
      SELECT DISTINCT
        cp_b.username AS creator_key,
        ump.clean_domain AS domain
      FROM competitor_board_pins cbp
      JOIN competitor_profiles cp_b ON cp_b.id = cbp.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE ${uniqCompIds.length > 0}::boolean = TRUE
        AND cbp.competitor_id = ANY(${uniqCompIds}::int[])
        AND ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp_b')}
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ANY(${watchedDomains}::text[]);
    `
  ]);

  const ownerPayload = parseJsonObject(ownerCacheRows?.[0]?.payload, { fallback: {} });
  if (ownerPayload?.by_creator && typeof ownerPayload.by_creator === 'object') {
    Object.assign(wsOwnerDomainsByCreator, ownerPayload.by_creator);
  }
  for (const pm of (Array.isArray(pinMatchRows) ? pinMatchRows : [])) {
    const ck = String(pm?.creator_key || '').trim().toLowerCase();
    const dom = normalizeExternalDomain(String(pm?.domain || ''));
    if (!ck || !dom || !watchedDomainSet.has(dom)) continue;
    if (!pinnedDomainsByCreator.has(ck)) pinnedDomainsByCreator.set(ck, []);
    const list = pinnedDomainsByCreator.get(ck);
    if (!list.includes(dom)) list.push(dom);
  }

  return { watchedDomainSet, wsOwnerDomainsByCreator, pinnedDomainsByCreator };
}

export async function listWatchlist(sql, { workspaceId = DEFAULT_WORKSPACE_ID, entityType = null, limit = 250, offset = 0 } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql) {
    return { items: [], counts: { all: 0, creator: 0, domain: 0, pin: 0 }, watched_domains: [] };
  }
  const cleanType = entityType && VALID_WATCHLIST_TYPES.includes(String(entityType).toLowerCase())
    ? String(entityType).toLowerCase()
    : null;
  const lim = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 250));
  const off = Math.max(0, Math.trunc(Number(offset)) || 0);

  const creatorIsPersonalPred = creatorIsPersonalSql(sql, { cpAlias: 'cp', handleExpr: 'w.entity_key' });
  const [rows, countRows] = await Promise.all([
    sql`
      WITH watched_page AS (
        SELECT
          w.id, w.workspace_id, w.entity_type, w.entity_key, w.sweep_mode, w.is_paused,
          w.last_swept_at, w.next_sweep_at, w.notes, w.added_from_folder_id, w.created_at, w.updated_at
        FROM workspace_watchlist w
        WHERE w.workspace_id = ${wid}
          AND (${cleanType}::text IS NULL OR w.entity_type = ${cleanType})
        ORDER BY w.updated_at DESC, w.id DESC
        LIMIT ${lim} OFFSET ${off}
      ),
      creator_board_counts AS (
        SELECT cb.competitor_id, COUNT(DISTINCT LOWER(TRIM(cb.name)))::int AS distinct_board_count
        FROM competitor_boards cb
        JOIN competitor_profiles cp_cb ON cp_cb.id = cb.competitor_id
        JOIN watched_page wp_cb
          ON wp_cb.entity_type = 'creator'
         AND wp_cb.sweep_mode = 'full_sweep'
         AND cp_cb.username = wp_cb.entity_key
        GROUP BY cb.competitor_id
      )
      SELECT
        w.id, w.workspace_id, w.entity_type, w.entity_key, w.sweep_mode, w.is_paused,
        w.last_swept_at, w.next_sweep_at, w.notes, w.added_from_folder_id, w.created_at, w.updated_at,
        cp.id AS competitor_id, cp.display_name AS creator_display_name, cp.avatar_url AS creator_avatar_url,
        cp.website_url AS creator_website_url, cp.metadata AS creator_metadata,
        cp.last_synced_at AS creator_last_synced_at, cp.last_pin_at AS creator_last_pin_at,
        cp.profile_status AS creator_profile_status, cp.deleted_at AS creator_deleted_at,
        CASE WHEN w.entity_type = 'creator' THEN (${creatorIsPersonalPred}) ELSE NULL END AS creator_is_personal,
        CASE WHEN w.entity_type = 'creator' THEN (cp.id IS NOT NULL AND cp.deleted_at IS NULL AND COALESCE(cp.profile_status, 'active') = 'active' AND NOT (${creatorIsPersonalPred})) ELSE NULL END AS has_creator_studio,
        cp.follower_count AS creator_follower_count,
        cp.monthly_reach AS creator_monthly_reach, cp.profile_views AS creator_profile_views, cp.total_pins AS creator_total_pins,
        CASE
          WHEN w.sweep_mode = 'full_sweep' THEN COALESCE(NULLIF(cbc.distinct_board_count, 0), cp.total_boards)
          ELSE cp.total_boards
        END AS creator_total_boards,
        cp.delta_reach_24h AS creator_delta_reach_24h,
        cp.delta_views_24h AS creator_delta_views_24h,
        cp.reach_delta_7d AS creator_reach_delta_7d,
        cp.views_delta_7d AS creator_views_delta_7d,
        cp.delta_pins_24h AS creator_delta_pins_24h,
        cp.delta_boards_24h AS creator_delta_boards_24h,
        (ump.pin_id IS NOT NULL) AS pin_has_dossier,
        ump.pin_status AS pin_status,
        ump.deleted_at AS pin_deleted_at,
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
      FROM watched_page w
      LEFT JOIN competitor_profiles cp
        ON w.entity_type = 'creator' AND cp.username = w.entity_key
      LEFT JOIN creator_board_counts cbc
        ON cbc.competitor_id = cp.id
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
        ON w.entity_type = 'domain' AND dir.workspace_id = w.workspace_id AND dir.domain = w.entity_key
      LEFT JOIN domain_facts df
        ON w.entity_type = 'domain' AND df.domain = w.entity_key
      ORDER BY w.updated_at DESC, w.id DESC;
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
  const [campaignMaps, pinVelMap, activityByCreator, bridgeInfo] = await Promise.all([
    queryWatchlistCampaignMaps(sql, wid, rawRows),
    queryWatchlistPinVelocities(sql, wid, rawRows),
    queryCreatorActivityTimestamps(sql, rawRows),
    queryCreatorWatchedDomainBridge(sql, wid, rawRows, { cleanType, lim, off, domainCount: counts.domain })
  ]);

  const enrichmentOpts = {
    watchedDomainSet: bridgeInfo.watchedDomainSet,
    wsOwnerDomainsByCreator: bridgeInfo.wsOwnerDomainsByCreator,
    pinnedDomainsByCreator: bridgeInfo.pinnedDomainsByCreator,
    activityByCreator
  };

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
    return formatWatchlistListItem(enrichedRow, wid, campaignMaps, enrichmentOpts);
  });

  return {
    items,
    counts,
    watched_domains: Array.from(bridgeInfo.watchedDomainSet).sort()
  };
}
