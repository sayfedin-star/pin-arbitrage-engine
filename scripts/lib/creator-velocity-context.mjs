/**
 * scripts/lib/creator-velocity-context.mjs
 *
 * Shared constants, Watchlist + Campaign `full_sweep` creator context loader,
 * sweep timestamp stamping, profile chunk flushing, and master-catalog sync
 * for `creator-velocity-crawler.mjs`.
 */

import { withDbRetry, jsonbParam } from '../../src/db/client.mjs';
import {
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../src/lib/live-pin-sql.mjs';
import { activeCreatorFolderFilterSql } from '../../src/lib/sql-guards.mjs';
import { PINTEREST_CLAMP_VALUE, PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/pin-metrics.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import {
  clampInt,
  isPlainObject,
  toIsoOrNull,
  toPositiveIntOrNull,
  toTimestampMs
} from './fleet-matrix.mjs';

export const CREATOR_PIDGETS_DEDUP_WINDOW_MS = 10 * 60 * 1000;
export const PHASE2_PIDGETS_DEDUP_MINUTES = Math.max(1, Math.round(CREATOR_PIDGETS_DEDUP_WINDOW_MS / 60000));
export const INCREMENTAL_SWEEP_CUTOFF_DAYS = 7;

/**
 * Pure eligibility predicate for Phase 1B watchlisted creator Full Sweep.
 */
export function isWatchlistFullSweepDue(entry, nowMs = Date.now()) {
  if (!isPlainObject(entry)) return false;
  if (entry.sweep_mode !== 'full_sweep' || entry.is_paused === true || entry.watchlist_full_sweep_enabled === false) return false;
  if (entry.is_full_sweep_due === true) return true;
  if (entry.is_full_sweep_due === false) return false;
  if (entry.last_swept_at == null) return true;
  if (entry.next_sweep_at == null) return false;
  const nextMs = toTimestampMs(entry.next_sweep_at);
  return Number.isFinite(nextMs) && nowMs >= nextMs;
}

/**
 * Loads `workspace_watchlist` creator sweep state alongside active campaign folder
 * ownership and campaign `folder_competitor_items.tracking_mode = 'full_sweep'` eligibility.
 */
export async function loadWatchlistCreatorContext(targetSql, { workspaceId = null, nowMs = Date.now() } = {}) {
  const modeMap = new Map();
  const workspaceMap = new Map();
  const fullSweepDueMap = new Map();
  const pausedWorkspacesMap = new Map();
  const folderWorkspaceMap = new Map();
  const dailyMetricsAllowedUsernames = new Set();
  const dailyMetricsDisabledUsernames = new Set();
  const activeFolderUsernames = new Set();

  if (!targetSql || typeof targetSql !== 'function') {
    return { modeMap, workspaceMap, fullSweepDueMap, pausedWorkspacesMap, folderWorkspaceMap, dailyMetricsBlockedUsernames: new Set() };
  }

  const cleanWid = toPositiveIntOrNull(workspaceId);
  const rows = await targetSql`
    SELECT
      LOWER(ww.entity_key) AS username, ww.workspace_id::int AS workspace_id,
      ww.sweep_mode, COALESCE(ww.is_paused, FALSE) AS is_paused, ww.last_swept_at, ww.next_sweep_at,
      COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) AS watchlist_daily_metrics_enabled,
      COALESCE(ws.watchlist_full_sweep_enabled, TRUE) AS watchlist_full_sweep_enabled,
      COALESCE(ws.watchlist_sweep_interval_days, 7)::int AS watchlist_sweep_interval_days,
      (ww.sweep_mode = 'full_sweep' AND ww.is_paused = FALSE AND COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE
        AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)) AS is_full_sweep_due
    FROM public.workspace_watchlist ww
    LEFT JOIN public.workspace_settings ws ON ws.workspace_id = ww.workspace_id
    WHERE ww.entity_type = 'creator' AND BTRIM(COALESCE(ww.entity_key, '')) <> ''
      AND (${cleanWid}::int IS NULL OR ww.workspace_id = ${cleanWid})
    ORDER BY ww.workspace_id ASC;
  `;

  for (const r of (rows || [])) {
    const uname = String(r?.username || '').replace(/^@+/, '').trim().toLowerCase();
    const wid = toPositiveIntOrNull(r?.workspace_id);
    if (!uname || wid === null) continue;
    const sweepMode = r?.sweep_mode === 'full_sweep' ? 'full_sweep' : 'metrics_only';
    const isPaused = r?.is_paused === true;
    const dailyMetricsEnabled = r?.watchlist_daily_metrics_enabled !== false;
    const fullSweepEnabled = r?.watchlist_full_sweep_enabled !== false;
    const intervalDays = toPositiveIntOrNull(r?.watchlist_sweep_interval_days) ?? 7;

    const entry = {
      username: uname, workspace_id: wid, sweep_mode: sweepMode, source: 'watchlist', is_paused: isPaused,
      watchlist_daily_metrics_enabled: dailyMetricsEnabled, watchlist_full_sweep_enabled: fullSweepEnabled,
      last_swept_at: r?.last_swept_at ?? null, next_sweep_at: r?.next_sweep_at ?? null,
      watchlist_sweep_interval_days: intervalDays,
      ...(typeof r?.is_full_sweep_due === 'boolean' ? { is_full_sweep_due: r.is_full_sweep_due } : {})
    };

    if (isPaused) {
      if (!pausedWorkspacesMap.has(uname)) pausedWorkspacesMap.set(uname, new Set());
      pausedWorkspacesMap.get(uname).add(wid);
      continue;
    }

    if (dailyMetricsEnabled) dailyMetricsAllowedUsernames.add(uname);
    else dailyMetricsDisabledUsernames.add(uname);

    if (sweepMode === 'full_sweep' || !modeMap.has(uname)) modeMap.set(uname, sweepMode);
    if (!workspaceMap.has(uname) || sweepMode === 'full_sweep') workspaceMap.set(uname, wid);

    if (isWatchlistFullSweepDue(entry, nowMs)) {
      if (!fullSweepDueMap.has(uname)) fullSweepDueMap.set(uname, []);
      fullSweepDueMap.get(uname).push(entry);
    }
  }

  const folderWidSelect = cleanWid !== null
    ? targetSql`${cleanWid}::int AS folder_workspace_id, ${cleanWid}::int AS full_sweep_campaign_workspace_id`
    : targetSql`
        COALESCE(MIN(kf.workspace_id) FILTER (WHERE ${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE), MIN(kf.workspace_id))::int AS folder_workspace_id,
        MIN(kf.workspace_id) FILTER (WHERE ${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep')::int AS full_sweep_campaign_workspace_id
      `;
  const fWidClause = cleanWid !== null ? targetSql`kf.workspace_id = ${cleanWid} AND` : targetSql``;
  const fRows = await targetSql`
    SELECT
      LOWER(LTRIM(BTRIM(cp.username), '@')) AS username,
      ${folderWidSelect},
      BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE) AS has_active_campaign,
      BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep') AS has_full_sweep_campaign,
      MAX(CASE WHEN (cp.metadata->>'campaign_full_sweep_last_swept_at') ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (cp.metadata->>'campaign_full_sweep_last_swept_at')::timestamptz ELSE NULL END) AS campaign_last_swept_at,
      MIN(COALESCE(ws_f.watchlist_sweep_interval_days, 7))::int AS campaign_sweep_interval_days
    FROM folder_competitor_items fci
    JOIN competitor_profiles cp ON cp.id = fci.competitor_id
    JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
    LEFT JOIN workspace_settings ws_f ON ws_f.workspace_id = kf.workspace_id
    WHERE ${fWidClause} BTRIM(COALESCE(cp.username, '')) <> ''
    GROUP BY 1;
  `;

  for (const r of (fRows || [])) {
    const uname = String(r?.username || '').trim().toLowerCase();
    const wid = toPositiveIntOrNull(r?.folder_workspace_id);
    if (!uname || wid === null) continue;
    folderWorkspaceMap.set(uname, wid);
    if (r?.has_active_campaign !== false) activeFolderUsernames.add(uname);
    if (r?.has_full_sweep_campaign === true) {
      const fsWid = toPositiveIntOrNull(r?.full_sweep_campaign_workspace_id) ?? wid;
      const intervalDays = toPositiveIntOrNull(r?.campaign_sweep_interval_days) ?? 7;
      const lastSweptMs = toTimestampMs(r?.campaign_last_swept_at);
      const nextSweepMs = Number.isFinite(lastSweptMs) ? (lastSweptMs + (intervalDays * 86_400_000)) : null;
      const isDue = !Number.isFinite(lastSweptMs) || nowMs >= nextSweepMs;

      modeMap.set(uname, 'full_sweep');
      if (!workspaceMap.has(uname)) workspaceMap.set(uname, fsWid);
      if (isDue) {
        if (!fullSweepDueMap.has(uname)) fullSweepDueMap.set(uname, []);
        const existing = fullSweepDueMap.get(uname);
        if (!existing.some((e) => e.source === 'campaign_full_sweep' && e.workspace_id === fsWid)) {
          existing.push({
            username: uname, workspace_id: fsWid, sweep_mode: 'full_sweep', source: 'campaign_full_sweep',
            is_paused: false, watchlist_daily_metrics_enabled: true, watchlist_full_sweep_enabled: true,
            last_swept_at: r?.campaign_last_swept_at ?? null, next_sweep_at: toIsoOrNull(nextSweepMs),
            watchlist_sweep_interval_days: intervalDays, is_full_sweep_due: true
          });
        }
      }
    }
  }

  const dailyMetricsBlockedUsernames = new Set();
  for (const uname of dailyMetricsDisabledUsernames) {
    if (!dailyMetricsAllowedUsernames.has(uname) && !activeFolderUsernames.has(uname)) {
      dailyMetricsBlockedUsernames.add(uname);
    }
  }
  return { modeMap, workspaceMap, fullSweepDueMap, pausedWorkspacesMap, folderWorkspaceMap, dailyMetricsBlockedUsernames };
}

/**
 * Stamps `last_swept_at` & `next_sweep_at` on unpaused `full_sweep` `workspace_watchlist` rows,
 * and optionally stamps `competitor_profiles.metadata->'campaign_full_sweep_last_swept_at'`.
 */
export async function stampWatchlistCreatorSweep(
  targetSql,
  { username, workspaceId = null, forceStamp = false, includeCampaignStamp = false } = {}
) {
  const cleanUser = normalizePinterestUsername(username) || String(username || '').replace(/^@+/, '').trim().toLowerCase();
  if (!targetSql || typeof targetSql !== 'function' || !cleanUser) return [];
  const cleanWid = toPositiveIntOrNull(workspaceId);

  const stampedRows = await targetSql`
    WITH target_rows AS (
      SELECT ww.id, COALESCE(ws.watchlist_sweep_interval_days, 7)::int AS sweep_interval_days
      FROM public.workspace_watchlist ww
      LEFT JOIN public.workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = ${cleanUser}
        AND ww.sweep_mode = 'full_sweep' AND ww.is_paused = FALSE
        AND (${Boolean(forceStamp)} = TRUE OR COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE)
        AND (${Boolean(forceStamp)} = TRUE OR ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
        AND (${cleanWid}::int IS NULL OR ww.workspace_id = ${cleanWid})
    )
    UPDATE public.workspace_watchlist ww
    SET last_swept_at = NOW(), next_sweep_at = NOW() + make_interval(days => COALESCE(tr.sweep_interval_days, 7)), updated_at = NOW()
    FROM target_rows tr WHERE ww.id = tr.id
    RETURNING ww.id, ww.workspace_id, ww.entity_key, ww.last_swept_at, ww.next_sweep_at, tr.sweep_interval_days;
  `;
  const resultRows = Array.isArray(stampedRows) ? [...stampedRows] : [];

  if (includeCampaignStamp) {
    const campaignRows = await targetSql`
      UPDATE public.competitor_profiles cp
      SET metadata = jsonb_set(
            (CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END),
            '{campaign_full_sweep_last_swept_at}',
            to_jsonb(TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
            true
          ), updated_at = NOW()
      WHERE LOWER(LTRIM(BTRIM(cp.username), '@')) = ${cleanUser}
        AND EXISTS (
          SELECT 1 FROM public.folder_competitor_items fci
          JOIN public.keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          WHERE fci.competitor_id = cp.id AND fci.is_active = TRUE
            AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep'
            AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
            AND ${activeCreatorFolderFilterSql(targetSql, 'kf')}
        )
      RETURNING cp.id, cp.username;
    `;
    if (Array.isArray(campaignRows) && campaignRows.length > 0 && resultRows.length === 0) {
      resultRows.push(...campaignRows);
    }
  }
  return resultRows;
}

export function resolveCreatorSyncBounds(env = process.env, { defaultMaxPages = 500 } = {}) {
  return {
    maxPages: clampInt(defaultMaxPages, 500, 1, 2000),
    maxPagesPerBoard: 50,
    maxBoards: clampInt(env?.CREATOR_MAX_BOARDS, 60, 1, 250),
    maxDurationMs: clampInt(env?.CREATOR_MAX_DURATION_MS, 6 * 60 * 1000, 30000, 20 * 60 * 1000)
  };
}

/**
 * Atomically merges run-namespaced Phase 1 barrier telemetry into `competitor_profiles.metadata->'phase1_runs'`.
 */
export async function updateCreatorPhase1Metadata(targetSql, targetId, status, runToken) {
  const cleanToken = String(runToken || 'default').trim() || 'default';
  const entryPatch = { [cleanToken]: { status: String(status), updated_at: new Date().toISOString() } };
  return targetSql`
    UPDATE competitor_profiles
    SET metadata = jsonb_set(
      (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END),
      '{phase1_runs}',
      COALESCE(
        (
          SELECT jsonb_object_agg(k, v)
          FROM jsonb_each(CASE WHEN jsonb_typeof(metadata->'phase1_runs') = 'object' THEN metadata->'phase1_runs' ELSE '{}'::jsonb END) AS e(k, v)
          WHERE k <> ${cleanToken} AND jsonb_typeof(v) = 'object'
            AND (v->>'updated_at') ~ '^\\d{4}-\\d{2}-\\d{2}T' AND (v->>'updated_at')::timestamptz >= NOW() - INTERVAL '24 hours'
        ),
        '{}'::jsonb
      ) || ${jsonbParam(targetSql, entryPatch)},
      true
    )
    WHERE id = ${targetId};
  `;
}

/**
 * Bulk-flushes a sorted chunk of creator profile updates with monotonic `GREATEST` counters.
 */
export async function flushCreatorProfilesChunk(targetSql, sortedChunk) {
  return targetSql`
    UPDATE competitor_profiles AS cp
    SET
      display_name = COALESCE(NULLIF(u.display_name, ''), cp.display_name),
      avatar_url = COALESCE(NULLIF(u.avatar_url, ''), cp.avatar_url),
      bio = COALESCE(NULLIF(u.bio, ''), cp.bio),
      website_url = COALESCE(NULLIF(u.website_url, ''), cp.website_url),
      monthly_reach = CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN cp.monthly_reach WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN u.monthly_reach > 0 THEN u.monthly_reach ELSE cp.monthly_reach END,
      delta_reach_24h = CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.delta_reach_24h END,
      reach_delta_7d = CASE WHEN u.monthly_reach IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.reach_delta_7d END,
      profile_views = CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) AND cp.profile_views > ${PINTEREST_CEILING_VALUE} THEN cp.profile_views WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN ${PINTEREST_CEILING_VALUE} WHEN u.profile_views > 0 THEN u.profile_views ELSE cp.profile_views END,
      delta_views_24h = CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.delta_views_24h END,
      views_delta_7d = CASE WHEN u.profile_views IN (${PINTEREST_CLAMP_VALUE}, ${PINTEREST_CEILING_VALUE}) THEN 0 ELSE u.views_delta_7d END,
      total_pins = GREATEST(cp.total_pins, COALESCE(u.total_pins, 0)), delta_pins_24h = u.delta_pins_24h, pins_delta_7d = u.pins_delta_7d,
      total_boards = GREATEST(cp.total_boards, COALESCE(u.total_boards, 0)), delta_boards_24h = u.delta_boards_24h, boards_delta_7d = u.boards_delta_7d,
      follower_count = CASE WHEN u.follower_count > 0 THEN u.follower_count ELSE cp.follower_count END,
      following_count = GREATEST(cp.following_count, COALESCE(u.following_count, 0)),
      profile_status = CASE
        WHEN COALESCE(u.meta_update->>'profile_status', '') = 'personal' THEN 'personal'
        WHEN COALESCE(u.meta_update->>'profile_status', '') = 'removed_404' THEN 'removed_404'
        ELSE COALESCE(NULLIF(u.profile_status, ''), NULLIF(cp.profile_status, ''), 'active')
      END,
      deleted_at = CASE
        WHEN COALESCE(u.meta_update->>'profile_status', '') = 'removed_404' THEN cp.deleted_at
        ELSE NULL
      END,
      metadata = ((CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END) - 'profile_status') || (CASE WHEN jsonb_typeof(u.meta_update) = 'object' THEN u.meta_update ELSE '{}'::jsonb END),
      last_synced_at = NOW(), updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(targetSql, sortedChunk.map((r) => ({ ...r, profile_status: r?.profile_status || '' })))}) AS u(
      competitor_id int, display_name text, avatar_url text, bio text, website_url text,
      monthly_reach bigint, delta_reach_24h bigint, reach_delta_7d bigint,
      profile_views bigint, delta_views_24h bigint, views_delta_7d bigint,
      total_pins int, delta_pins_24h int, pins_delta_7d int,
      total_boards int, delta_boards_24h int, boards_delta_7d int,
      follower_count int, following_count int, profile_status text, meta_update jsonb
    )
    WHERE cp.id = u.competitor_id;
  `;
}

/**
 * Route enriched pins to universal_master_pins and pins_daily_metrics via canonical PinRepository.ingestPinsBatch SSOT.
 * [INVARIANT: UNIFIED-MASTER-CATALOG]
 * [INVARIANT: UNIFIED-POSTGRES-SNAPSHOTS]
 */
export async function syncPinsToMasterCatalog(hubSql, enrichedPins, extraOptions = {}) {
  if (!Array.isArray(enrichedPins) || enrichedPins.length === 0) return 0;
  const dbSql = hubSql?.noRetry || hubSql;
  const ingestFn = typeof extraOptions.ingestPinsBatchFn === 'function' ? extraOptions.ingestPinsBatchFn : ingestPinsBatch;
  const normalizedMap = new Map();

  for (const p of enrichedPins) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid) continue;

    let reactionCount = null;
    if (p.reaction_count != null) {
      reactionCount = Math.max(0, Number(p.reaction_count));
    } else if (isPlainObject(p.reactions) && Object.keys(p.reactions).length > 0) {
      reactionCount = Object.values(p.reactions).reduce((acc, v) => acc + (Number(v) || 0), 0);
    } else if (p.reactions != null && !Number.isNaN(Number(p.reactions))) {
      reactionCount = Math.max(0, Number(p.reactions));
    }

    const rawHttpStatus = Number(p.status ?? p.http_status ?? p.metadata?.http_status ?? 0);
    const isDeletedPin = Boolean(p.confirmed_deleted === true || rawHttpStatus === 404 || rawHttpStatus === 410 || isPinTombstoned(p));
    const hasSaves = !isDeletedPin && (p.saves != null || p.save_count != null);
    const saveCount = hasSaves ? Math.max(0, Number(p.saves ?? p.save_count)) : null;
    const repinCount = !isDeletedPin && (p.repins != null || p.repin_count != null) ? Math.max(0, Number(p.repins ?? p.repin_count)) : null;
    const vel = !isDeletedPin && (p.velocity != null || p.daily_save_velocity != null) ? Number(p.velocity ?? p.daily_save_velocity) : null;
    const repinVel = !isDeletedPin && (p.repin_velocity != null || p.daily_repin_velocity != null || p.delta_repins_24h != null || p.delta_repins != null)
      ? Number(p.repin_velocity ?? p.daily_repin_velocity ?? p.delta_repins_24h ?? p.delta_repins)
      : null;
    const resolvedCompId = p.competitor_id != null ? Number(p.competitor_id) : (extraOptions.competitor_id != null ? Number(extraOptions.competitor_id) : null);
    const resolvedBoardId = String(p.board_id || extraOptions.board_id || '').trim() || null;
    const deletedMeta = isDeletedPin
      ? buildCanonicalTombstoneMetadata(
          p.metadata,
          p.metadata?.deleted_at || p.deleted_at || new Date().toISOString(),
          { deletedStatus: rawHttpStatus === 410 ? 'deleted_410' : (p.deleted_status || p.metadata?.deleted_status || p.status || p.metadata?.status || null) }
        )
      : p.metadata;
    const rawDeltaRepins = p.delta_repins_24h ?? p.delta_repins;
    const deltaRepins24h = (rawDeltaRepins != null && rawDeltaRepins !== '' && Number.isFinite(Number(rawDeltaRepins)))
      ? Math.max(0, Math.round(Number(rawDeltaRepins)))
      : null;

    normalizedMap.set(pid, {
      ...p,
      pin_id: pid,
      competitor_id: resolvedCompId,
      board_id: resolvedBoardId,
      creator_username: String(p.account_username || p.creator_username || ''),
      save_count: saveCount,
      has_explicit_saves: saveCount !== null,
      repin_count: repinCount,
      has_explicit_repins: repinCount !== null,
      comment_count: (p.comments != null || p.comment_count != null) ? Math.max(0, Number(p.comments ?? p.comment_count)) : null,
      share_count: (p.shares != null || p.share_count != null) ? Math.max(0, Number(p.shares ?? p.share_count)) : null,
      reaction_count: reactionCount,
      visual_annotations: sanitizeVisualAnnotations(p.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }),
      is_hydrated: Boolean(p.is_hydrated || (hasSaves && saveCount !== null)),
      ...(isDeletedPin ? { is_deleted: true, deleted_status: deletedMeta.deleted_status } : {}),
      ...(deletedMeta !== undefined ? { metadata: deletedMeta } : {}),
      was_live_scraped: isDeletedPin
        ? false
        : (p.was_live_scraped !== undefined ? Boolean(p.was_live_scraped) && saveCount !== null : Boolean(!p.from_hydration_cache && saveCount !== null)),
      daily_save_velocity: vel,
      daily_repin_velocity: repinVel,
      delta_repins_24h: deltaRepins24h
    });
  }

  const normalized = Array.from(normalizedMap.values()).sort((a, b) => String(a.pin_id).localeCompare(String(b.pin_id)));
  let totalSynced = 0;
  for (let i = 0; i < normalized.length; i += 500) {
    const chunk = normalized.slice(i, i + 500);
    await withDbRetry(() => ingestFn(dbSql, chunk, {
      pillar: 'creator_hub',
      ...(extraOptions.competitor_id != null ? { competitor_id: Number(extraOptions.competitor_id) } : {}),
      ...(extraOptions.board_id ? { board_id: String(extraOptions.board_id) } : {})
    }), { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 });
    totalSynced += chunk.length;
  }
  return totalSynced;
}
