/**
 * src/modules/newborn/inbox-service.mjs
 *
 * Campaign-Scoped Newborn Discovery Inbox Service (`< 500 LOC`).
 * Operates strictly on `workspace_newborn_pins wnp JOIN universal_master_pins ump`
 * scoped to `(workspace_id, folder_id)`.
 *
 * Exports:
 * - `listFolderNewbornInbox`
 * - `promoteFolderNewbornInbox`
 * - `discardFolderNewbornInbox`
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { invalidateEdgeCache, isValidPinId } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { enrollCampaignTrackedPinsTx } from '../keywords/campaign-enrollment.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import {
  formatPinterestBoardUrl,
  sanitizeNewbornOptionalUrl,
  sanitizeNewbornWireMetadata,
  sanitizePromotedDestinationsWire
} from './surface-normalizers-helpers.mjs';
import {
  parseFiniteOrNull,
  normalizeLinkFilter,
  buildNewbornSurfaceWhereSql
} from './queries-candidates-helpers.mjs';

const VALID_STAGES = new Set(['discovered', 'watchlist', 'promoted', 'discarded']);

function parsePositiveIntOrThrow(val, label = 'folderId') {
  const n = (typeof val === 'number' || typeof val === 'string') ? Number(val) : NaN;
  if (!Number.isInteger(n) || n <= 0) {
    const err = new Error(`Valid positive integer ${label} is required.`);
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }
  return n;
}

function normalizeInboxFilters(raw = {}, defaultStage = 'discovered') {
  const rawStage = toSafePrimitiveString(raw.stage ?? defaultStage ?? 'discovered').trim().toLowerCase();
  const stage = rawStage === 'all' ? 'all' : (VALID_STAGES.has(rawStage) ? rawStage : defaultStage);
  const minSaves = parseFiniteOrNull(raw.minSaves ?? raw.min_saves);
  const minRepins = parseFiniteOrNull(raw.minRepins ?? raw.min_repins);
  const maxAgeDays = parseFiniteOrNull(raw.maxAgeDays ?? raw.max_age_days);
  const linkFilter = normalizeLinkFilter(raw.linkFilter ?? raw.link_filter, raw.linklessOnly ?? raw.linkless_only);
  const rawSurface = toSafePrimitiveString(raw.surface).trim().toLowerCase();
  const surface = rawSurface && rawSurface !== 'all' ? rawSurface : null;
  const rawQ = toSafePrimitiveString(raw.q ?? raw.search).trim().toLowerCase();
  const searchPattern = rawQ ? `%${escapeSqlWildcards(rawQ)}%` : null;
  return { stage, minSaves, minRepins, maxAgeDays, linkFilter, surface, searchPattern };
}

function buildInboxWhereSql(sql, wid, fid, filters, { excludeDiscardedWhenAll = false } = {}) {
  const { stage, minSaves, minRepins, maxAgeDays, linkFilter, surface, searchPattern } = filters;
  const stageFilter = stage === 'all' ? null : stage;
  return sql`
    wnp.workspace_id = ${wid}
    AND wnp.folder_id = ${fid}
    AND (${stageFilter}::text IS NULL OR wnp.stage = ${stageFilter})
    AND (${excludeDiscardedWhenAll && stage === 'all'}::boolean = FALSE OR wnp.stage <> 'discarded')
    AND (${minSaves}::double precision IS NULL OR ump.save_count >= ${minSaves})
    AND (${minRepins}::double precision IS NULL OR ump.repin_count >= ${minRepins})
    AND (${maxAgeDays}::double precision IS NULL OR (ump.created_at_pinterest IS NOT NULL AND EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0 <= ${maxAgeDays}))
    AND (
      ${linkFilter}::text = 'all'
      OR (${linkFilter}::text = 'linkless' AND ump.is_linkless = TRUE)
      OR (${linkFilter}::text = 'linked' AND ump.is_linkless = FALSE)
    )
    AND ${buildNewbornSurfaceWhereSql(sql, surface)}
    AND (
      ${searchPattern}::text IS NULL
      OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(ump.board_name, wnp.discovery_board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(wnp.seed_query, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(ump.clean_domain, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR LOWER(COALESCE(wnp.metadata->>'effective_creator_username', ump.origin_creator_username, ump.pinner_username, '')) LIKE ${searchPattern} ESCAPE '\\'
      OR wnp.pin_id LIKE ${searchPattern} ESCAPE '\\'
    )
  `;
}

function buildInboxOrderBySql(sql, sort) {
  const s = String(sort || 'golden_score').trim().toLowerCase();
  if (s === 'repins' || s === 'repin_count') {
    return sql`ORDER BY ump.repin_count DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  }
  if (s === 'saves' || s === 'save_count') {
    return sql`ORDER BY ump.save_count DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  }
  if (s === 'fresh' || s === 'age_days' || s === 'age_asc') {
    return sql`ORDER BY ump.created_at_pinterest DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  }
  if (s === 'recent' || s === 'first_seen_at') {
    return sql`ORDER BY wnp.first_seen_at DESC, wnp.pin_id ASC`;
  }
  if (s === 'outlier_ratio' || s === 'outlier') {
    return sql`ORDER BY wnp.outlier_ratio DESC NULLS LAST, wnp.golden_score DESC, wnp.pin_id ASC`;
  }
  return sql`ORDER BY wnp.golden_score DESC, ump.repin_count DESC NULLS LAST, wnp.pin_id ASC`;
}

function formatInboxItem(row) {
  const cleanMeta = sanitizeNewbornWireMetadata(row.metadata);
  const meta = cleanMeta && typeof cleanMeta === 'object' ? cleanMeta : {};
  return {
    ...row,
    title: row.title != null ? decodeHtmlEntities(row.title) : null,
    description: row.description != null ? decodeHtmlEntities(row.description) : null,
    ...(row.alt_text !== undefined ? { alt_text: row.alt_text != null ? decodeHtmlEntities(row.alt_text) : null } : {}),
    image_url: sanitizeNewbornOptionalUrl(row.image_url),
    destination_url: sanitizeNewbornOptionalUrl(row.destination_url),
    metadata: cleanMeta,
    ...(row.crossover_blueprint !== undefined ? { crossover_blueprint: row.crossover_blueprint != null ? sanitizeNewbornWireMetadata(row.crossover_blueprint) : null } : {}),
    ...(row.promoted_destinations !== undefined ? { promoted_destinations: sanitizePromotedDestinationsWire(row.promoted_destinations) } : {}),
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : null,
    discovery_board_name: row.discovery_board_name != null ? decodeHtmlEntities(row.discovery_board_name) : null,
    board_url: formatPinterestBoardUrl(row.board_url || ''),
    discovery_board_url: formatPinterestBoardUrl(row.discovery_board_url || ''),
    ...(row.pin_board_url !== undefined ? { pin_board_url: formatPinterestBoardUrl(row.pin_board_url || '') } : {}),
    visual_annotations: Array.isArray(row.visual_annotations) ? sanitizeWireAnnotations(row.visual_annotations) : [],
    effective_creator_followers: meta.effective_creator_followers ?? meta.pinner_followers ?? null,
    pinner_pin_count: meta.pinner_pin_count ?? meta.creator_pin_count ?? null
  };
}

/**
 * Lists staged Newborn Discovery Inbox items scoped to `(workspaceId, folderId)`.
 */
export async function listFolderNewbornInbox(sql, options = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to list folder newborn inbox.');
    err.status = 503;
    throw err;
  }

  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;
  const fid = parsePositiveIntOrThrow(options.folderId ?? options.folder_id, 'folderId');
  await resolveVerifiedFolder(sql, fid, wid, options.verifiedFolder ?? null);

  const filters = normalizeInboxFilters(options, 'discovered');
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 100));
  const offset = Math.max(0, Number(options.offset) || 0);
  const whereCond = buildInboxWhereSql(sql, wid, fid, filters, { excludeDiscardedWhenAll: true });
  const orderBy = buildInboxOrderBySql(sql, options.sort);

  const [rows, countRows, stageCountsRows] = await Promise.all([
    sql`
      SELECT
        wnp.workspace_id, wnp.pin_id, wnp.stage, wnp.qualified, wnp.folder_id, wnp.source_keyword_id,
        wnp.first_surface, wnp.discovered_surfaces, wnp.seed_query,
        wnp.discovery_board_name, wnp.discovery_board_url,
        wnp.golden_score, wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
        wnp.consecutive_qualifying_days, wnp.crossover_blueprint, wnp.promoted_destinations,
        wnp.watchlist_added_at, wnp.promoted_at, wnp.last_polled_at, wnp.first_seen_at, wnp.last_seen_at, wnp.metadata,
        ump.title, ump.description, ump.image_url, ump.dominant_color,
        ump.destination_url, ump.domain, ump.clean_domain, ump.is_linkless,
        ump.is_video, ump.is_product, ump.is_repin, ump.upload_provenance,
        ump.creation_method AS raw_creation_method, ump.created_at_pinterest,
        ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
        CASE WHEN (SELECT COUNT(DISTINCT pdm.recorded_date) FROM pins_daily_metrics pdm WHERE pdm.pin_id = wnp.pin_id AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date) >= 2 THEN ump.daily_save_velocity ELSE NULL END AS daily_save_velocity,
        CASE WHEN (SELECT COUNT(DISTINCT pdm.recorded_date) FROM pins_daily_metrics pdm WHERE pdm.pin_id = wnp.pin_id AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date) >= 2 THEN ump.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
        CASE WHEN (SELECT COUNT(DISTINCT pdm.recorded_date) FROM pins_daily_metrics pdm WHERE pdm.pin_id = wnp.pin_id AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date) >= 2 THEN ump.daily_save_velocity ELSE NULL END AS save_per_day,
        CASE WHEN (SELECT COUNT(DISTINCT pdm.recorded_date) FROM pins_daily_metrics pdm WHERE pdm.pin_id = wnp.pin_id AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date) >= 2 THEN ump.daily_repin_velocity ELSE NULL END AS repin_per_day,
        CASE WHEN (SELECT COUNT(DISTINCT pdm.recorded_date) FROM pins_daily_metrics pdm WHERE pdm.pin_id = wnp.pin_id AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date) >= 2 THEN ump.delta_saves_24h ELSE NULL END AS delta_saves_24h,
        CASE WHEN (SELECT COUNT(DISTINCT pdm.recorded_date) FROM pins_daily_metrics pdm WHERE pdm.pin_id = wnp.pin_id AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date) >= 2 THEN ump.delta_repins_24h ELSE NULL END AS delta_repins_24h,
        ump.visual_annotations, ump.creator_username, ump.pinner_username, ump.origin_creator_username,
        COALESCE(NULLIF(wnp.metadata->>'effective_creator_username', ''), ump.origin_creator_username, ump.pinner_username, ump.creator_username) AS effective_creator_username,
        ump.board_id, COALESCE(wnp.discovery_board_name, ump.board_name) AS board_name,
        COALESCE(wnp.discovery_board_url, ump.board_url) AS board_url,
        CASE WHEN ump.created_at_pinterest IS NOT NULL
          THEN GREATEST(0.05, ROUND((EXTRACT(EPOCH FROM (NOW() - ump.created_at_pinterest)) / 86400.0)::numeric, 1))::double precision
          ELSE NULL END AS age_days
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE ${whereCond}
      ${orderBy}
      LIMIT ${limit} OFFSET ${offset};
    `,
    sql`
      SELECT COUNT(*)::int AS total
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE ${whereCond};
    `,
    sql`
      SELECT
        COUNT(*) FILTER (WHERE stage = 'discovered')::int AS discovered,
        COUNT(*) FILTER (WHERE stage = 'watchlist')::int AS watchlist,
        COUNT(*) FILTER (WHERE stage = 'promoted')::int AS promoted,
        COUNT(*) FILTER (WHERE stage = 'discarded')::int AS discarded,
        COUNT(*) FILTER (WHERE stage <> 'discarded' AND (first_surface = 'serp_dual_capture' OR discovered_surfaces ? 'serp_dual_capture'))::int AS daily_catch
      FROM workspace_newborn_pins
      WHERE workspace_id = ${wid}
        AND folder_id = ${fid};
    `
  ]);

  const sc = stageCountsRows?.[0] || {};
  return {
    ok: true,
    workspace_id: wid,
    folder_id: fid,
    stage: filters.stage,
    total: Number(countRows?.[0]?.total || 0),
    counts: {
      discovered: Number(sc.discovered || 0),
      watchlist: Number(sc.watchlist || 0),
      promoted: Number(sc.promoted || 0),
      discarded: Number(sc.discarded || 0),
      daily_catch: Number(sc.daily_catch || 0)
    },
    limit,
    offset,
    items: (rows || []).map(formatInboxItem)
  };
}

/**
 * Resolves target `workspace_newborn_pins` rows inside `(wid, fid)` by either explicit IDs
 * (`mode = 'ids'`) or active inbox filters (`mode = 'filter'`).
 */
async function resolveInboxTargetRows(sql, wid, fid, { mode = 'ids', pinIds = [], filters = {}, excludeDiscardedWhenAll = false } = {}) {
  const cleanMode = String(mode || 'ids').trim().toLowerCase() === 'filter' ? 'filter' : 'ids';
  if (cleanMode === 'filter') {
    const normalizedFilters = normalizeInboxFilters(filters || {}, 'discovered');
    const whereCond = buildInboxWhereSql(sql, wid, fid, normalizedFilters, { excludeDiscardedWhenAll });
    const maxBatch = Math.min(1000, Math.max(1, Number(filters?.limit) || 500));
    const rows = await sql`
      SELECT
        wnp.pin_id, wnp.seed_query, wnp.crossover_blueprint, wnp.metadata,
        ump.creator_username, ump.origin_creator_username, ump.pinner_username
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE ${whereCond}
      ORDER BY wnp.pin_id ASC
      LIMIT ${maxBatch};
    `;
    return rows || [];
  }

  const cleanIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds]).map((id) => String(id || '').trim()).filter(isValidPinId)
  )).sort((a, b) => a.localeCompare(b));
  if (cleanIds.length === 0) return [];

  const rows = await sql`
    SELECT
      wnp.pin_id, wnp.seed_query, wnp.crossover_blueprint, wnp.metadata,
      ump.creator_username, ump.origin_creator_username, ump.pinner_username
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    WHERE wnp.workspace_id = ${wid}
      AND wnp.folder_id = ${fid}
      AND wnp.pin_id = ANY(${cleanIds}::text[])
      AND (${excludeDiscardedWhenAll}::boolean = FALSE OR wnp.stage <> 'discarded')
    ORDER BY wnp.pin_id ASC;
  `;
  return rows || [];
}

/**
 * Promotes selected (`mode: 'ids'`) or filtered (`mode: 'filter'`) folder inbox pins:
 * - Updates `workspace_newborn_pins.stage = 'promoted'` + `promoted_at = COALESCE(promoted_at, NOW())`
 * - Enrolls `campaign_tracked_pins` (`source_type = 'newborn'`, `ORDER BY pin_id ASC`)
 * - Auto-enrolls tracked creator pins via `autoEnrollCreatorTrackedPinsBatch(..., { enrollmentSource: 'auto_newborn', sourceFolderId: fid })`
 * - Invalidates folder, pulse, and edge caches.
 */
export async function promoteFolderNewbornInbox(sql, options = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to promote folder newborn inbox items.');
    err.status = 503;
    throw err;
  }

  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;
  const fid = parsePositiveIntOrThrow(options.folderId ?? options.folder_id, 'folderId');
  await resolveVerifiedFolder(sql, fid, wid, options.verifiedFolder ?? null);

  const rawPinIds = options.pinIds ?? options.pin_ids ?? [];
  const mode = options.mode || 'ids';
  if (options.source !== undefined && options.source !== null && typeof options.source !== 'string') {
    throw Object.assign(new Error('source must be a string.'), { status: 400, statusCode: 400 });
  }
  const source = toSafePrimitiveString(options.source || 'newborn_inbox').trim().slice(0, 255) || 'newborn_inbox';

  const targetRows = await resolveInboxTargetRows(sql, wid, fid, {
    mode,
    pinIds: rawPinIds,
    filters: options.filters || {},
    excludeDiscardedWhenAll: true
  });

  const sortedPinIds = Array.from(new Set(
    targetRows.map((r) => String(r.pin_id || '').trim()).filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  if (sortedPinIds.length === 0) {
    return {
      ok: true,
      workspace_id: wid,
      folder_id: fid,
      promoted_count: 0,
      pin_ids: [],
      campaign_tracked_count: 0,
      creator_tracked_count: 0
    };
  }

  const seedQueryByPin = new Map();
  for (const r of targetRows) {
    const sq = r.seed_query || r.crossover_blueprint?.primary_keyword || null;
    if (sq) seedQueryByPin.set(String(r.pin_id), sq);
  }

  const destTag = `campaign_folder:${fid}`;
  let campaignTrackedCount = 0;
  let creatorTrackedCount = 0;

  await runInTx(sql, async (tx) => {
    await tx`
      UPDATE workspace_newborn_pins
      SET
        stage = 'promoted',
        promoted_at = COALESCE(promoted_at, NOW()),
        promoted_destinations = CASE
          WHEN NOT (COALESCE(promoted_destinations, '[]'::jsonb) ? ${destTag})
          THEN COALESCE(promoted_destinations, '[]'::jsonb) || ${jsonbParam(tx, [destTag])}
          ELSE promoted_destinations
        END,
        updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND folder_id = ${fid}
        AND pin_id = ANY(${sortedPinIds}::text[]);
    `;

    campaignTrackedCount = await enrollCampaignTrackedPinsTx(tx, {
      folderId: fid,
      workspaceId: wid,
      pinIds: sortedPinIds,
      sourceType: 'newborn',
      sourceRef: source,
      seedQueryByPin
    });

    const creatorRes = await autoEnrollCreatorTrackedPinsBatch(tx, {
      workspaceId: wid,
      items: targetRows.map((r) => {
        const meta = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
        return {
          pin_id: String(r.pin_id),
          creator_username: meta.effective_creator_username || r.creator_username || null,
          origin_creator_username: r.origin_creator_username || null,
          pinner_username: r.pinner_username || null
        };
      }),
      enrollmentSource: 'auto_newborn',
      sourceFolderId: fid
    });
    creatorTrackedCount = Number(creatorRes?.enrolled_count || 0);
  });

  invalidateFolderCache(fid, wid);
  await invalidateEdgeCache(`ws:${wid}:newborn`, `ws:${wid}:folders`, `ws:${wid}:pins`, `ws:${wid}:api:overview`);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});

  return {
    ok: true,
    workspace_id: wid,
    folder_id: fid,
    promoted_count: sortedPinIds.length,
    pin_ids: sortedPinIds,
    campaign_tracked_count: campaignTrackedCount,
    creator_tracked_count: creatorTrackedCount
  };
}

/**
 * Discards selected (`mode: 'ids'`) or filtered (`mode: 'filter'`) folder inbox pins:
 * - Updates `workspace_newborn_pins.stage = 'discarded'`
 * - Deactivates matching newborn `campaign_tracked_pins` rows in this folder
 * - Invalidates folder, pulse, and edge caches.
 */
export async function discardFolderNewbornInbox(sql, options = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to discard folder newborn inbox items.');
    err.status = 503;
    throw err;
  }

  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;
  const fid = parsePositiveIntOrThrow(options.folderId ?? options.folder_id, 'folderId');
  await resolveVerifiedFolder(sql, fid, wid, options.verifiedFolder ?? null);

  const rawPinIds = options.pinIds ?? options.pin_ids ?? [];
  const mode = options.mode || 'ids';

  const targetRows = await resolveInboxTargetRows(sql, wid, fid, {
    mode,
    pinIds: rawPinIds,
    filters: options.filters || {}
  });

  const sortedPinIds = Array.from(new Set(
    targetRows.map((r) => String(r.pin_id || '').trim()).filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));

  if (sortedPinIds.length === 0) {
    return {
      ok: true,
      workspace_id: wid,
      folder_id: fid,
      discarded_count: 0,
      pin_ids: []
    };
  }

  const dismissedIso = new Date().toISOString();
  const discardedIds = await runInTx(sql, async (tx) => {
    const updated = await tx`
      UPDATE workspace_newborn_pins
      SET stage = 'discarded',
          metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('dismissed_at', ${dismissedIso}::text),
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND folder_id = ${fid}
        AND pin_id = ANY(${sortedPinIds}::text[])
      RETURNING pin_id;
    `;
    const ids = (updated || []).map((r) => String(r.pin_id || '')).filter(Boolean).sort((a, b) => a.localeCompare(b));
    if (ids.length > 0) {
      await tx`
        UPDATE campaign_tracked_pins
        SET is_active = FALSE
        WHERE workspace_id = ${wid}
          AND folder_id = ${fid}
          AND source_type = 'newborn'
          AND pin_id = ANY(${ids}::text[])
          AND is_active = TRUE;
      `;
      await tx`
        DELETE FROM workspace_watchlist
        WHERE workspace_id = ${wid}
          AND entity_type = 'pin'
          AND entity_key = ANY(${ids}::text[]);
      `;
    }
    return ids;
  });

  invalidateFolderCache(fid, wid);
  await invalidateEdgeCache(`ws:${wid}:newborn`, `ws:${wid}:folders`, `ws:${wid}:pins`, `ws:${wid}:api:overview`);
  await invalidateGlobalPulseCache(wid, fid).catch(() => {});

  return {
    ok: true,
    workspace_id: wid,
    folder_id: fid,
    discarded_count: discardedIds.length,
    pin_ids: discardedIds
  };
}
