/**
 * scripts/lib/creator-velocity-sweep-helpers.mjs
 *
 * Extracted Watchlist + Campaign `full_sweep` creator context loader and
 * sweep timestamp stamping helpers (`< 230 LOC`) for `creator-velocity-context.mjs`.
 *
 * Guarantees:
 * - Campaign creators with `folder_competitor_items.tracking_mode = 'full_sweep'`
 *   in active non-paused folders are eligible for Phase 1B board sweeps without
 *   creating or mutating `workspace_watchlist` rows (`0` watchlist writes).
 * - Watchlist creators preserve bare `ww.is_paused = FALSE` (`idx_ww_creator_sweep_due`)
 *   and honor `workspace_settings.watchlist_daily_metrics_enabled` / `watchlist_full_sweep_enabled`.
 */

import { normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { activeCreatorFolderFilterSql } from '../../src/lib/sql-guards.mjs';

/**
 * Pure eligibility predicate for Phase 1B watchlisted creator Full Sweep.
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
      source: 'watchlist',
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
          BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE) AS has_active_campaign,
          BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep') AS has_full_sweep_campaign,
          MAX(CASE WHEN (cp.metadata->>'campaign_full_sweep_last_swept_at') ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (cp.metadata->>'campaign_full_sweep_last_swept_at')::timestamptz ELSE NULL END) AS campaign_last_swept_at,
          MIN(COALESCE(ws_f.watchlist_sweep_interval_days, 7))::int AS campaign_sweep_interval_days
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
        LEFT JOIN workspace_settings ws_f ON ws_f.workspace_id = kf.workspace_id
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
          MIN(kf.workspace_id) FILTER (WHERE ${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep')::int AS full_sweep_campaign_workspace_id,
          BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE) AS has_active_campaign,
          BOOL_OR(${activeCreatorFolderFilterSql(targetSql, 'kf')} AND fci.is_active = TRUE AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep') AS has_full_sweep_campaign,
          MAX(CASE WHEN (cp.metadata->>'campaign_full_sweep_last_swept_at') ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN (cp.metadata->>'campaign_full_sweep_last_swept_at')::timestamptz ELSE NULL END) AS campaign_last_swept_at,
          MIN(COALESCE(ws_f.watchlist_sweep_interval_days, 7))::int AS campaign_sweep_interval_days
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
        LEFT JOIN workspace_settings ws_f ON ws_f.workspace_id = kf.workspace_id
        WHERE BTRIM(COALESCE(cp.username, '')) <> ''
        GROUP BY 1;
      `;

  for (const r of (fRows || [])) {
    const uname = String(r?.username || '').trim().toLowerCase();
    const wid = Number(r?.folder_workspace_id);
    if (uname && Number.isInteger(wid) && wid > 0) {
      folderWorkspaceMap.set(uname, wid);
      if (r?.has_active_campaign !== false) activeFolderUsernames.add(uname);
      if (r?.has_full_sweep_campaign === true) {
        const fsWid = Number.isInteger(Number(r?.full_sweep_campaign_workspace_id)) && Number(r?.full_sweep_campaign_workspace_id) > 0
          ? Number(r.full_sweep_campaign_workspace_id)
          : wid;
        const intervalDays = Number.isInteger(Number(r?.campaign_sweep_interval_days)) && Number(r?.campaign_sweep_interval_days) > 0
          ? Number(r.campaign_sweep_interval_days)
          : 7;
        const lastSweptMs = r?.campaign_last_swept_at ? Date.parse(String(r.campaign_last_swept_at)) : NaN;
        const nextSweepMs = Number.isFinite(lastSweptMs) ? (lastSweptMs + (intervalDays * 86_400_000)) : null;
        const isDue = !Number.isFinite(lastSweptMs) || nowMs >= nextSweepMs;

        modeMap.set(uname, 'full_sweep');
        if (!workspaceMap.has(uname)) workspaceMap.set(uname, fsWid);
        if (isDue) {
          if (!fullSweepDueMap.has(uname)) fullSweepDueMap.set(uname, []);
          const existing = fullSweepDueMap.get(uname);
          if (!existing.some((e) => e.source === 'campaign_full_sweep' && e.workspace_id === fsWid)) {
            existing.push({
              username: uname,
              workspace_id: fsWid,
              sweep_mode: 'full_sweep',
              source: 'campaign_full_sweep',
              is_paused: false,
              watchlist_daily_metrics_enabled: true,
              watchlist_full_sweep_enabled: true,
              last_swept_at: r?.campaign_last_swept_at ?? null,
              next_sweep_at: nextSweepMs ? new Date(nextSweepMs).toISOString() : null,
              watchlist_sweep_interval_days: intervalDays,
              is_full_sweep_due: true
            });
          }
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
 * and when `includeCampaignStamp` is true, stamps `competitor_profiles.metadata->'campaign_full_sweep_last_swept_at'`
 * for active campaign `full_sweep` creators without creating any `workspace_watchlist` row.
 */
export async function stampWatchlistCreatorSweep(
  targetSql,
  { username, workspaceId = null, forceStamp = false, includeCampaignStamp = false } = {}
) {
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
  const resultRows = Array.isArray(stampedRows) ? [...stampedRows] : [];

  if (includeCampaignStamp) {
    const campaignRows = await targetSql`
      UPDATE public.competitor_profiles cp
      SET
        metadata = jsonb_set(
          (CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END),
          '{campaign_full_sweep_last_swept_at}',
          to_jsonb(TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
          true
        ),
        updated_at = NOW()
      WHERE LOWER(LTRIM(BTRIM(cp.username), '@')) = ${cleanUser}
        AND EXISTS (
          SELECT 1
          FROM public.folder_competitor_items fci
          JOIN public.keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          WHERE fci.competitor_id = cp.id
            AND fci.is_active = TRUE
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
