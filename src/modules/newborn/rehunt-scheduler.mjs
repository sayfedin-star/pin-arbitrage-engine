/**
 * src/modules/newborn/rehunt-scheduler.mjs
 *
 * Layer-4b Newborn Periodic Re-Hunt Dispatcher & Manual `Hunt Newborn Now` Launcher (`< 340 LOC`).
 * Re-exports `validateNewbornPreflightSurfaces` from `./preflight-surfaces.mjs`.
 *
 * Solves GitHub Actions `GITHUB_TOKEN` recursive suppression by running on the VPS server
 * (invoked by `POST /api/newborn/scheduled-rehunt/trigger` at the end of Daily Pulse Stage 2)
 * and dispatching `newborn-hunter.yml` using the server's configured GitHub PAT (`allowPat: true`).
 */

import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  getWorkspaceSettingsBundle,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { validateNewbornPreflightSurfaces } from './preflight-surfaces.mjs';
import { planNewbornFleetShards } from './fleet-work-units.mjs';
import { createFleetBackedNewbornRun } from './run-queue-fleet.mjs';
import { reapStaleNewbornRuns } from './run-queue-state.mjs';
import { enqueueNewbornRun } from './run-queue.mjs';
import { computeNextNewbornRehuntAt } from './settings-schedule.mjs';

export { validateNewbornPreflightSurfaces };

// In-process concurrency guard complementing PG16 pg_advisory_xact_lock + atomic conditional INSERT
const inflightRehuntFolderClaims = new Set();

/**
 * Inspects due Newborn campaigns/keywords across active workspaces (or one `workspaceId`)
 * and dispatches `newborn-hunter.yml` using the server's configured GitHub PAT.
 * Strictly honors `Every 10d` default, `0=Once`, 2-empty-cycle `30d` relaxation, and
 * `Search + Idea Page + Boards` default surfaces (never `Home Feed` or `Related Pins`).
 */
export async function triggerDueNewbornRehunts(sql, {
  env = null,
  workspaceId = null,
  limit = 25,
  dryRun = false,
  nowMs = Date.now()
} = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to check due Newborn re-hunts.');
    err.status = 503;
    throw err;
  }

  const targetWid = workspaceId !== null && workspaceId !== undefined && workspaceId !== ''
    ? parsePositiveWorkspaceId(workspaceId)
    : null;
  const maxFolders = Math.max(1, Math.min(100, Number(limit) || 25));
  const nowIso = new Date(nowMs).toISOString();

  const reapRes = await reapStaleNewbornRuns(sql, { workspaceId: targetWid, nowMs })
    .catch(() => ({ reapedCount: 0, reapedIds: [] }));

  const dueFolderRows = await sql`
    SELECT
      kf.id AS folder_id,
      kf.workspace_id,
      kf.name AS folder_name,
      kf.newborn_crawl_enabled,
      kf.newborn_cadence_days,
      kf.newborn_last_hunted_at,
      kf.newborn_next_hunt_at,
      kf.metadata,
      COALESCE(ws.default_newborn_cadence_days, 10)::int AS ws_default_cadence_days,
      ARRAY_AGG(DISTINCT LOWER(tk.keyword) ORDER BY LOWER(tk.keyword)) FILTER (
        WHERE kfi.is_active = TRUE
          AND COALESCE(kfi.newborn_cadence_override_days, kf.newborn_cadence_days, ws.default_newborn_cadence_days, 10) > 0
          AND (
            kfi.newborn_next_hunt_at <= ${nowIso}::timestamptz
            OR (kfi.newborn_next_hunt_at IS NULL AND kf.newborn_next_hunt_at <= ${nowIso}::timestamptz)
            OR (kfi.newborn_next_hunt_at IS NULL AND kfi.newborn_last_hunted_at IS NULL AND kf.newborn_last_hunted_at IS NULL)
          )
      ) AS due_keywords
    FROM keyword_folders kf
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    JOIN keyword_folder_items kfi
      ON kfi.folder_id = kf.id
     AND kfi.workspace_id = kf.workspace_id
     AND kfi.is_active = TRUE
    JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    WHERE kf.newborn_crawl_enabled = TRUE
      AND (${targetWid}::int IS NULL OR kf.workspace_id = ${targetWid})
      AND NOT EXISTS (
        SELECT 1 FROM newborn_runs nr
        WHERE nr.workspace_id = kf.workspace_id
          AND nr.folder_id = kf.id
          AND nr.status IN ('queued', 'running')
          AND nr.started_at > (${nowIso}::timestamptz - INTERVAL '6 hours')
      )
    GROUP BY kf.id, kf.workspace_id, kf.name, kf.newborn_crawl_enabled, kf.newborn_cadence_days,
             kf.newborn_last_hunted_at, kf.newborn_next_hunt_at, kf.metadata, ws.default_newborn_cadence_days
    HAVING COUNT(kfi.id) FILTER (
      WHERE kfi.is_active = TRUE
        AND COALESCE(kfi.newborn_cadence_override_days, kf.newborn_cadence_days, ws.default_newborn_cadence_days, 10) > 0
        AND (
          kfi.newborn_next_hunt_at <= ${nowIso}::timestamptz
          OR (kfi.newborn_next_hunt_at IS NULL AND kf.newborn_next_hunt_at <= ${nowIso}::timestamptz)
          OR (kfi.newborn_next_hunt_at IS NULL AND kfi.newborn_last_hunted_at IS NULL AND kf.newborn_last_hunted_at IS NULL)
        )
    ) > 0
    ORDER BY MIN(COALESCE(kfi.newborn_next_hunt_at, kf.newborn_next_hunt_at, kf.created_at)) ASC
    LIMIT ${maxFolders};
  `;

  const dispatched = [];
  const skipped = [];
  const errors = [];
  const dispatchedWorkspaces = new Set();
  const bundleByWid = new Map();

  const loadWsBundle = async (targetWorkspaceId) => {
    if (bundleByWid.has(targetWorkspaceId)) return bundleByWid.get(targetWorkspaceId);
    const loaded = await getWorkspaceSettingsBundle(sql, targetWorkspaceId, {
      includeNewborn: true,
      includeCookieEnc: true,
      env: env || {}
    });
    bundleByWid.set(targetWorkspaceId, loaded);
    return loaded;
  };

  for (const row of (dueFolderRows || [])) {
    const fid = Number(row.folder_id);
    const wid = Number(row.workspace_id) || DEFAULT_WORKSPACE_ID;
    if (isNewbornFolderPaused(row)) {
      skipped.push({ workspace_id: wid, folder_id: fid, reason: 'folder_paused_or_blocked' });
      continue;
    }

    if (dispatchedWorkspaces.has(wid)) {
      skipped.push({ workspace_id: wid, folder_id: fid, reason: 'workspace_tick_cap_deferred' });
      continue;
    }

    const dueKeywords = (Array.isArray(row.due_keywords) ? row.due_keywords : [])
      .map((k) => String(k || '').trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 100);

    if (dueKeywords.length === 0) {
      skipped.push({ workspace_id: wid, folder_id: fid, reason: 'no_due_keywords' });
      continue;
    }

    const folderCadenceDays = row.newborn_cadence_days !== null && row.newborn_cadence_days !== undefined
      ? Number(row.newborn_cadence_days)
      : Number(row.ws_default_cadence_days ?? 10);
    const staggeredNextHuntAt = computeNextNewbornRehuntAt({
      cadenceDays: folderCadenceDays,
      emptyCycles: 0,
      fromDate: new Date(nowMs),
      staggerKey: fid
    });
    const scheduledOverrides = {
      discovery: {
        max_queries_per_run: Math.max(25, dueKeywords.length),
        surfaces: {
          pin_serp_capsules: { enabled: true },
          ideas_feeds: { enabled: true },
          fresh_boards: { enabled: true },
          board_more_ideas: { enabled: true },
          home_feed: { enabled: false },
          related_pin_snowball: { enabled: false },
          growing_trends: { enabled: false },
          zero_query_popular: { enabled: false }
        },
        snowball: { enabled: false, max_hops: 0 }
      }
    };
    const wsBundle = await loadWsBundle(wid);
    const wsSettings = wsBundle?.wsSettings || null;
    const resolvedCookie = wsBundle?.resolvedCookie || null;
    const preloadedRow = wsBundle?.newbornSettings;

    const scheduledShards = planNewbornFleetShards({
      runType: 'scheduled_rehunt',
      keywords: dueKeywords,
      settingsOverrides: scheduledOverrides,
      workspaceSettings: wsSettings,
      requestedShards: null,
      maxShards: 20
    }).effectiveShards;

    if (dryRun) {
      const preflight = await validateNewbornPreflightSurfaces(sql, {
        workspaceId: wid,
        env,
        settingsOverrides: scheduledOverrides,
        isSnowball: false,
        wsSettings,
        resolvedCookie,
        preloadedRow
      });
      if (!preflight.ok) {
        skipped.push({ workspace_id: wid, folder_id: fid, reason: preflight.error, message: preflight.message });
        continue;
      }
      dispatchedWorkspaces.add(wid);
      dispatched.push({
        dry_run: true,
        workspace_id: wid,
        folder_id: fid,
        shards_planned: scheduledShards,
        next_hunt_at: staggeredNextHuntAt,
        keywords_count: dueKeywords.length,
        stripped_surfaces: preflight.stripped_surfaces,
        warnings: preflight.warnings
      });
      continue;
    }

    const claimKey = `${wid}:${fid}`;
    if (inflightRehuntFolderClaims.has(claimKey)) {
      skipped.push({ workspace_id: wid, folder_id: fid, reason: 'already_queued_or_running' });
      continue;
    }
    inflightRehuntFolderClaims.add(claimKey);
    try {
      const preflight = await validateNewbornPreflightSurfaces(sql, {
        workspaceId: wid,
        env,
        settingsOverrides: scheduledOverrides,
        isSnowball: false,
        wsSettings,
        resolvedCookie,
        preloadedRow
      });
      if (!preflight.ok) {
        skipped.push({ workspace_id: wid, folder_id: fid, reason: preflight.error, message: preflight.message });
        continue;
      }
      const fleetRes = await createFleetBackedNewbornRun(sql, {
        runType: 'scheduled_rehunt',
        workspaceId: wid,
        folderId: fid,
        seedQueries: dueKeywords,
        selectedKeywords: dueKeywords,
        settingsOverrides: preflight.sanitized_overrides,
        shards: scheduledShards,
        dedupActiveFolderWindowHours: 6,
        nowMs,
        env,
        wsSettings
      });
      if (fleetRes?.skipped) {
        skipped.push({
          workspace_id: wid,
          folder_id: fid,
          reason: fleetRes.reason || 'already_queued_or_running'
        });
      } else if (!fleetRes.ok) {
        errors.push({
          workspace_id: wid,
          folder_id: fid,
          error: fleetRes.error || 'DISPATCH_FAILED',
          message: fleetRes.message || 'Failed to dispatch scheduled Newborn re-hunt.'
        });
      } else {
        dispatchedWorkspaces.add(wid);
        if (staggeredNextHuntAt) {
          await sql`
            UPDATE keyword_folders
            SET newborn_next_hunt_at = ${staggeredNextHuntAt}::timestamptz,
                updated_at = NOW()
            WHERE id = ${fid}
              AND workspace_id = ${wid};
          `.catch(() => {});
        }
        dispatched.push({
          workspace_id: wid,
          folder_id: fid,
          run_id: fleetRes.run_id,
          shards_total: fleetRes.shards_total,
          next_hunt_at: staggeredNextHuntAt,
          keywords_count: dueKeywords.length,
          stripped_surfaces: preflight.stripped_surfaces,
          warnings: preflight.warnings
        });
      }
    } catch (err) {
      errors.push({
        workspace_id: wid,
        folder_id: fid,
        error: err?.code || 'DISPATCH_ERROR',
        message: err?.message || String(err)
      });
    } finally {
      inflightRehuntFolderClaims.delete(claimKey);
    }
  }

  return {
    ok: errors.length === 0,
    dry_run: Boolean(dryRun),
    checked_at: nowIso,
    reaped_stale_runs: Number(reapRes?.reapedCount || 0),
    due_folders_found: (dueFolderRows || []).length,
    dispatched_count: dispatched.length,
    skipped_count: skipped.length,
    error_count: errors.length,
    dispatched,
    skipped,
    errors
  };
}

/**
 * Manual Campaign Studio trigger (`POST /api/folders/:id/newborn-hunt` — "Hunt Newborn Now").
 */
export async function triggerManualFolderNewbornHunt(sql, {
  env = null,
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId,
  keywords = null,
  executionMode = null,
  settingsOverrides = null,
  shards = null,
  ctx = null,
  wsSettings: preloadedWsSettings = null,
  resolvedCookie: preloadedResolvedCookie = null,
  preloadedRow = undefined,
  verifiedFolder = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  if (!fid) {
    const err = new Error('Valid positive integer folder_id is required.');
    err.status = 400;
    throw err;
  }

  const folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  if (isNewbornFolderPaused(folderRow)) {
    const isToggleDisabled = folderRow?.newborn_crawl_enabled === false;
    const err = new Error(
      isToggleDisabled
        ? `Newborn discovery crawling is disabled for campaign folder ${fid}.`
        : `Campaign folder ${fid} is paused or fleet crawling is blocked.`
    );
    err.status = 409;
    err.code = isToggleDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
    throw err;
  }

  let targetKeywords = [];
  if (Array.isArray(keywords) && keywords.length > 0) {
    targetKeywords = Array.from(new Set(keywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean))).slice(0, 50);
  } else {
    const kwRows = await sql`
      SELECT LOWER(tk.keyword) AS keyword
      FROM keyword_folder_items kfi
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${wid}
        AND kfi.is_active = TRUE
      ORDER BY kfi.added_at DESC
      LIMIT 50;
    `;
    targetKeywords = Array.from(new Set((kwRows || []).map((r) => String(r.keyword || '').trim().toLowerCase()).filter(Boolean)));
  }

  if (targetKeywords.length === 0) {
    const err = new Error('This campaign has no active keywords to hunt. Add at least one keyword first.');
    err.status = 400;
    err.code = 'NO_ACTIVE_KEYWORDS';
    throw err;
  }

  const bundle = (!preloadedWsSettings || !preloadedResolvedCookie || preloadedRow === undefined)
    ? await getWorkspaceSettingsBundle(sql, wid, { includeNewborn: true, includeCookieEnc: true, env: env || {} })
    : null;
  const wsSettings = preloadedWsSettings || bundle?.wsSettings || null;
  const resolvedCookie = preloadedResolvedCookie || bundle?.resolvedCookie || null;
  const effectivePreloadedRow = preloadedRow !== undefined ? preloadedRow : bundle?.newbornSettings;

  const preflight = await validateNewbornPreflightSurfaces(sql, {
    workspaceId: wid,
    env,
    settingsOverrides,
    isSnowball: false,
    wsSettings,
    resolvedCookie,
    preloadedRow: effectivePreloadedRow
  });
  if (!preflight.ok) {
    return {
      ok: false,
      status: preflight.status || 400,
      error: preflight.error,
      message: preflight.message,
      guest_dead_surfaces: preflight.guest_dead_surfaces || []
    };
  }

  const mode = String(executionMode || wsSettings?.execution_mode || 'fleet').trim().toLowerCase();
  if (mode === 'direct') {
    const queued = await enqueueNewbornRun(sql, {
      runType: 'discovery',
      workspaceId: wid,
      folderId: fid,
      seedQueries: targetKeywords,
      settingsOverrides: preflight.sanitized_overrides,
      routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
      env,
      ctx,
      wsSettings,
      resolvedCookie,
      preloadedRow: effectivePreloadedRow,
      verifiedFolder: folderRow
    });
    return {
      ...queued,
      folder_id: fid,
      keywords_count: targetKeywords.length,
      preflight_warnings: preflight.warnings,
      stripped_surfaces: preflight.stripped_surfaces
    };
  }

  const requestedShards = (shards !== null && shards !== undefined && shards !== '' && Number.isFinite(Number(shards)) && Number(shards) > 0)
    ? Math.min(20, Math.max(1, Math.round(Number(shards))))
    : null;

  const fleetRes = await createFleetBackedNewbornRun(sql, {
    runType: 'discovery',
    workspaceId: wid,
    folderId: fid,
    seedQueries: targetKeywords,
    selectedKeywords: targetKeywords,
    settingsOverrides: preflight.sanitized_overrides,
    shards: requestedShards,
    dedupActiveFolderWindowHours: 6,
    env,
    wsSettings,
    verifiedFolder: folderRow
  });
  return {
    ...fleetRes,
    folder_id: fid,
    keywords_count: targetKeywords.length,
    preflight_warnings: preflight.warnings,
    stripped_surfaces: preflight.stripped_surfaces
  };
}
