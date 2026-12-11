/**
 * scripts/lib/creator-velocity-context.mjs
 *
 * Shared constants, watchlist sweep context loaders, sweep timestamp stamping,
 * profile chunk flushing, and master-catalog sync for `creator-velocity-crawler.mjs`.
 */

import { withDbRetry, jsonbParam } from '../../src/db/client.mjs';
import { PINTEREST_CEILING_VALUE } from '../../src/core/pinterest/index.mjs';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, sanitizeVisualAnnotations } from '../../src/domain/pin-intelligence.mjs';
import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { activeCreatorFolderFilterSql } from '../../src/lib/sql-guards.mjs';

export const CREATOR_PIDGETS_DEDUP_WINDOW_MS = 10 * 60 * 1000;
export const PHASE2_PIDGETS_DEDUP_MINUTES = Math.max(1, Math.round(CREATOR_PIDGETS_DEDUP_WINDOW_MS / 60000));
export const INCREMENTAL_SWEEP_CUTOFF_DAYS = 7;

/**
 * Pure eligibility predicate for Phase 1B watchlisted creator Full Sweep.
 * Matches:
 *   - sweep_mode === 'full_sweep'
 *   - is_paused !== true
 *   - watchlist_full_sweep_enabled !== false
 *   - last_swept_at IS NULL OR NOW() >= next_sweep_at
 */
export function isWatchlistFullSweepDue(entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.sweep_mode !== 'full_sweep') return false;
  if (entry.is_paused === true) return false;
  if (entry.watchlist_full_sweep_enabled === false) return false;
  if (entry.is_full_sweep_due === true) return true;
  if (entry.is_full_sweep_due === false) return false;
  if (entry.last_swept_at == null) return true;
  if (entry.next_sweep_at == null) return false;
  const nextMs = new Date(entry.next_sweep_at).getTime();
  return Number.isFinite(nextMs) && nowMs >= nextMs;
}

/**
 * Loads `workspace_watchlist` creator sweep state (`sweep_mode`, `is_paused`,
 * `last_swept_at`, `next_sweep_at`, and `workspace_settings` watchlist toggles/interval)
 * alongside active folder workspace ownership.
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

  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rows = await targetSql`
    SELECT
      LOWER(ww.entity_key) AS username,
      ww.workspace_id::int AS workspace_id,
      ww.sweep_mode,
      COALESCE(ww.is_paused, FALSE) AS is_paused,
      ww.last_swept_at,
      ww.next_sweep_at,
      COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) AS watchlist_daily_metrics_enabled,
      COALESCE(ws.watchlist_full_sweep_enabled, TRUE) AS watchlist_full_sweep_enabled,
      COALESCE(ws.watchlist_sweep_interval_days, 7)::int AS watchlist_sweep_interval_days,
      (
        ww.sweep_mode = 'full_sweep'
        AND ww.is_paused = FALSE
        AND COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE
        AND (ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
      ) AS is_full_sweep_due
    FROM public.workspace_watchlist ww
    LEFT JOIN public.workspace_settings ws
      ON ws.workspace_id = ww.workspace_id
    WHERE ww.entity_type = 'creator'
      AND BTRIM(COALESCE(ww.entity_key, '')) <> ''
      AND (${cleanWid}::int IS NULL OR ww.workspace_id = ${cleanWid})
    ORDER BY ww.workspace_id ASC;
  `;

  for (const r of (rows || [])) {
    const uname = String(r?.username || '').replace(/^@+/, '').trim().toLowerCase();
    if (!uname) continue;

    const wid = Number(r?.workspace_id);
    if (!Number.isInteger(wid) || wid <= 0) continue;
    const sweepMode = r?.sweep_mode === 'full_sweep' ? 'full_sweep' : 'metrics_only';
    const isPaused = r?.is_paused === true;
    const dailyMetricsEnabled = r?.watchlist_daily_metrics_enabled !== false;
    const fullSweepEnabled = r?.watchlist_full_sweep_enabled !== false;
    const intervalDays = Number.isInteger(Number(r?.watchlist_sweep_interval_days)) && Number(r?.watchlist_sweep_interval_days) > 0
      ? Number(r.watchlist_sweep_interval_days)
      : 7;

    const entry = {
      username: uname,
      workspace_id: wid,
      sweep_mode: sweepMode,
      is_paused: isPaused,
      watchlist_daily_metrics_enabled: dailyMetricsEnabled,
      watchlist_full_sweep_enabled: fullSweepEnabled,
      last_swept_at: r?.last_swept_at ?? null,
      next_sweep_at: r?.next_sweep_at ?? null,
      watchlist_sweep_interval_days: intervalDays,
      ...(typeof r?.is_full_sweep_due === 'boolean' ? { is_full_sweep_due: r.is_full_sweep_due } : {})
    };

    if (isPaused) {
      if (!pausedWorkspacesMap.has(uname)) pausedWorkspacesMap.set(uname, new Set());
      pausedWorkspacesMap.get(uname).add(wid);
      continue;
    }

    if (dailyMetricsEnabled) {
      dailyMetricsAllowedUsernames.add(uname);
    } else {
      dailyMetricsDisabledUsernames.add(uname);
    }

    const prevMode = modeMap.get(uname);
    if (sweepMode === 'full_sweep' || !prevMode) {
      modeMap.set(uname, sweepMode);
    }

    if (!workspaceMap.has(uname) || sweepMode === 'full_sweep') {
      workspaceMap.set(uname, wid);
    }

    if (isWatchlistFullSweepDue(entry, nowMs)) {
      if (!fullSweepDueMap.has(uname)) fullSweepDueMap.set(uname, []);
      fullSweepDueMap.get(uname).push(entry);
    }
  }

  const fRows = cleanWid !== null
    ? await targetSql`
        SELECT
          LOWER(LTRIM(BTRIM(cp.username), '@')) AS username,
          ${cleanWid}::int AS folder_workspace_id,
          BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE) AS has_active_campaign
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
        WHERE kf.workspace_id = ${cleanWid}
          AND BTRIM(COALESCE(cp.username, '')) <> ''
        GROUP BY 1;
      `
    : await targetSql`
        SELECT
          LOWER(LTRIM(BTRIM(cp.username), '@')) AS username,
          COALESCE(
            MIN(kf.workspace_id) FILTER (WHERE ${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE),
            MIN(kf.workspace_id)
          )::int AS folder_workspace_id,
          BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE) AS has_active_campaign
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
        WHERE BTRIM(COALESCE(cp.username, '')) <> ''
        GROUP BY 1;
      `;
  for (const r of (fRows || [])) {
    const uname = String(r?.username || '').trim().toLowerCase();
    const wid = Number(r?.folder_workspace_id);
    if (uname && Number.isInteger(wid) && wid > 0) {
      folderWorkspaceMap.set(uname, wid);
      if (r?.has_active_campaign !== false) activeFolderUsernames.add(uname);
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
 * Stamps `last_swept_at = NOW()` and `next_sweep_at = NOW() + make_interval(days => COALESCE(ws.watchlist_sweep_interval_days, 7))`
 * on unpaused `full_sweep` `workspace_watchlist` rows after completing a full sweep.
 * When `forceStamp` is true (e.g. single-account swarm), stamps even if `next_sweep_at` is in the future.
 */
export async function stampWatchlistCreatorSweep(targetSql, { username, workspaceId = null, forceStamp = false } = {}) {
  const cleanUser = normalizePinterestUsername(username) || String(username || '').replace(/^@+/, '').trim().toLowerCase();
  if (!targetSql || typeof targetSql !== 'function' || !cleanUser) return [];
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  const stampedRows = await targetSql`
    WITH target_rows AS (
      SELECT
        ww.id,
        COALESCE(ws.watchlist_sweep_interval_days, 7)::int AS sweep_interval_days
      FROM public.workspace_watchlist ww
      LEFT JOIN public.workspace_settings ws
        ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'creator'
        AND LOWER(ww.entity_key) = ${cleanUser}
        AND ww.sweep_mode = 'full_sweep'
        AND ww.is_paused = FALSE
        AND (${Boolean(forceStamp)} = TRUE OR COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE)
        AND (${Boolean(forceStamp)} = TRUE OR ww.last_swept_at IS NULL OR NOW() >= ww.next_sweep_at)
        AND (${cleanWid}::int IS NULL OR ww.workspace_id = ${cleanWid})
    )
    UPDATE public.workspace_watchlist ww
    SET
      last_swept_at = NOW(),
      next_sweep_at = NOW() + make_interval(days => COALESCE(tr.sweep_interval_days, 7)),
      updated_at = NOW()
    FROM target_rows tr
    WHERE ww.id = tr.id
    RETURNING ww.id, ww.workspace_id, ww.entity_key, ww.last_swept_at, ww.next_sweep_at, tr.sweep_interval_days;
  `;
  return Array.isArray(stampedRows) ? stampedRows : [];
}

/**
 * Resolves bounded `syncFullCreatorCatalog` operational caps (`maxBoards`,
 * `maxDurationMs`, `maxPages`, `maxPagesPerBoard`). Zero cookie requirement.
 */
export function resolveCreatorSyncBounds(env = process.env, { defaultMaxPages = 500 } = {}) {
  const targetPages = Math.min(2000, Math.max(1, Number(defaultMaxPages) || 500));
  const rawMaxBoards = Number(env?.CREATOR_MAX_BOARDS || 60);
  const maxBoards = Number.isFinite(rawMaxBoards) && rawMaxBoards > 0 ? Math.min(250, Math.round(rawMaxBoards)) : 60;
  const rawMaxDurationMs = Number(env?.CREATOR_MAX_DURATION_MS || (6 * 60 * 1000));
  const maxDurationMs = Number.isFinite(rawMaxDurationMs) && rawMaxDurationMs >= 30000
    ? Math.min(20 * 60 * 1000, Math.round(rawMaxDurationMs))
    : 6 * 60 * 1000;

  return {
    maxPages: targetPages,
    maxPagesPerBoard: 50,
    maxBoards,
    maxDurationMs
  };
}

/**
 * Atomically merges run-namespaced Phase 1 barrier telemetry into
 * `competitor_profiles.metadata->'phase1_runs'-><runToken>` (`W2`), pruning
 * stale entries older than 24h while preserving concurrent swarm runs.
 */
export async function updateCreatorPhase1Metadata(targetSql, targetId, status, runToken) {
  const cleanToken = String(runToken || 'default').trim() || 'default';
  const nowIso = new Date().toISOString();
  const entryPatch = { [cleanToken]: { status: String(status), updated_at: nowIso } };
  return targetSql`
    UPDATE competitor_profiles
    SET metadata = jsonb_set(
      (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END),
      '{phase1_runs}',
      COALESCE(
        (
          SELECT jsonb_object_agg(k, v)
          FROM jsonb_each(
            CASE WHEN jsonb_typeof(metadata->'phase1_runs') = 'object' THEN metadata->'phase1_runs' ELSE '{}'::jsonb END
          ) AS e(k, v)
          WHERE k <> ${cleanToken}
            AND jsonb_typeof(v) = 'object'
            AND (v->>'updated_at') ~ '^\\d{4}-\\d{2}-\\d{2}T'
            AND (v->>'updated_at')::timestamptz >= NOW() - INTERVAL '24 hours'
        ),
        '{}'::jsonb
      ) || ${jsonbParam(targetSql, entryPatch)},
      true
    )
    WHERE id = ${targetId};
  `;
}

/**
 * Bulk-flushes a sorted chunk of creator profile updates with monotonic `GREATEST` counters
 * (`total_pins`, `total_boards`, `following_count`), `bio`/`website_url` preservation (`W4`),
 * and safe JSONB-object metadata merge guards.
 */
export async function flushCreatorProfilesChunk(targetSql, sortedChunk) {
  return targetSql`
    UPDATE competitor_profiles AS cp
    SET
      display_name = COALESCE(NULLIF(u.display_name, ''), cp.display_name),
      avatar_url = COALESCE(NULLIF(u.avatar_url, ''), cp.avatar_url),
      bio = COALESCE(NULLIF(u.bio, ''), cp.bio),
      website_url = COALESCE(NULLIF(u.website_url, ''), cp.website_url),
      monthly_reach = CASE
        WHEN u.monthly_reach = ${PINTEREST_CEILING_VALUE} AND cp.monthly_reach > ${PINTEREST_CEILING_VALUE} THEN cp.monthly_reach
        WHEN u.monthly_reach > 0 THEN u.monthly_reach
        ELSE cp.monthly_reach
      END,
      delta_reach_24h = u.delta_reach_24h,
      reach_delta_7d = u.reach_delta_7d,
      profile_views = CASE
        WHEN u.profile_views = ${PINTEREST_CEILING_VALUE} AND cp.profile_views > ${PINTEREST_CEILING_VALUE} THEN cp.profile_views
        WHEN u.profile_views > 0 THEN u.profile_views
        ELSE cp.profile_views
      END,
      delta_views_24h = u.delta_views_24h,
      views_delta_7d = u.views_delta_7d,
      total_pins = GREATEST(cp.total_pins, COALESCE(u.total_pins, 0)),
      delta_pins_24h = u.delta_pins_24h,
      pins_delta_7d = u.pins_delta_7d,
      total_boards = GREATEST(cp.total_boards, COALESCE(u.total_boards, 0)),
      delta_boards_24h = u.delta_boards_24h,
      boards_delta_7d = u.boards_delta_7d,
      follower_count = CASE WHEN u.follower_count > 0 THEN u.follower_count ELSE cp.follower_count END,
      following_count = GREATEST(cp.following_count, COALESCE(u.following_count, 0)),
      activity_status = COALESCE(NULLIF(u.activity_status, ''), cp.activity_status),
      metadata = ((CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END) - 'profile_status') || (CASE WHEN jsonb_typeof(u.meta_update) = 'object' THEN u.meta_update ELSE '{}'::jsonb END),
      last_synced_at = NOW(),
      updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(targetSql, sortedChunk)}) AS u(
      competitor_id int,
      display_name text,
      avatar_url text,
      bio text,
      website_url text,
      monthly_reach bigint,
      delta_reach_24h bigint,
      reach_delta_7d bigint,
      profile_views bigint,
      delta_views_24h bigint,
      views_delta_7d bigint,
      total_pins int,
      delta_pins_24h int,
      pins_delta_7d int,
      total_boards int,
      delta_boards_24h int,
      boards_delta_7d int,
      follower_count int,
      following_count int,
      activity_status text,
      meta_update jsonb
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
  const ingestFn = typeof extraOptions.ingestPinsBatchFn === 'function'
    ? extraOptions.ingestPinsBatchFn
    : ingestPinsBatch;
  const normalizedMap = new Map();

  for (const p of enrichedPins) {
    const pid = String(p?.pin_id || '').trim();
    if (!pid) continue;

    let reactionCount = null;
    if (p.reaction_count != null) {
      reactionCount = Math.max(0, Number(p.reaction_count));
    } else if (p.reactions && typeof p.reactions === 'object' && Object.keys(p.reactions).length > 0) {
      reactionCount = Object.values(p.reactions).reduce((acc, v) => acc + (Number(v) || 0), 0);
    } else if (p.reactions != null && !isNaN(Number(p.reactions))) {
      reactionCount = Math.max(0, Number(p.reactions));
    }

    const isDeletedPin = Boolean(
      p.is_deleted === true ||
      p.confirmed_deleted === true ||
      p.deleted_status === 'archived_404' ||
      p.metadata?.is_deleted === true ||
      p.metadata?.deleted_status === 'archived_404'
    );
    const hasSaves = !isDeletedPin && (p.saves != null || p.save_count != null);
    const saveCount = hasSaves ? Math.max(0, Number(p.saves ?? p.save_count)) : null;
    const repinCount = !isDeletedPin && (p.repins != null || p.repin_count != null) ? Math.max(0, Number(p.repins ?? p.repin_count)) : null;
    const vel = !isDeletedPin && (p.velocity != null || p.daily_save_velocity != null) ? Number(p.velocity ?? p.daily_save_velocity) : null;
    const repinVel = !isDeletedPin && (p.repin_velocity != null || p.daily_repin_velocity != null || p.delta_repins_24h != null || p.delta_repins != null)
      ? Number(p.repin_velocity ?? p.daily_repin_velocity ?? p.delta_repins_24h ?? p.delta_repins)
      : null;
    const resolvedCompId = p.competitor_id != null
      ? Number(p.competitor_id)
      : (extraOptions.competitor_id != null ? Number(extraOptions.competitor_id) : null);
    const resolvedBoardId = String(p.board_id || extraOptions.board_id || '').trim() || null;
    const deletedMeta = isDeletedPin
      ? {
          ...(p.metadata && typeof p.metadata === 'object' ? p.metadata : {}),
          is_deleted: true,
          deleted_status: 'archived_404',
          deleted_at: p.metadata?.deleted_at || p.deleted_at || new Date().toISOString()
        }
      : p.metadata;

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
      ...(isDeletedPin ? { is_deleted: true, deleted_status: 'archived_404' } : {}),
      ...(deletedMeta !== undefined ? { metadata: deletedMeta } : {}),
      was_live_scraped: isDeletedPin
        ? false
        : (p.was_live_scraped !== undefined
          ? Boolean(p.was_live_scraped) && saveCount !== null
          : Boolean(!p.from_hydration_cache && saveCount !== null)),
      daily_save_velocity: vel,
      daily_repin_velocity: repinVel,
      delta_repins_24h: (() => {
        const raw = p.delta_repins_24h ?? p.delta_repins;
        if (raw == null || raw === '') return null;
        const num = Number(raw);
        return Number.isFinite(num) ? Math.max(0, Math.round(num)) : null;
      })()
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
    }), {
      maxRetries: 2,
      baseDelayMs: 500,
      maxDelayMs: 2000
    });
    totalSynced += chunk.length;
  }
  return totalSynced;
}
