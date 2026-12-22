/**
 * src/modules/newborn/rehunt-scheduler.mjs
 *
 * Layer-4b Newborn Periodic Re-Hunt Dispatcher & Manual `Hunt Newborn Now` Launcher (`< 360 LOC`).
 * Re-exports `validateNewbornPreflightSurfaces` from `./preflight-surfaces.mjs`.
 *
 * Solves GitHub Actions `GITHUB_TOKEN` recursive suppression by running on the VPS server
 * (invoked by `POST /api/newborn/scheduled-rehunt/trigger` at the end of Daily Pulse Stage 2)
 * and dispatching `newborn-hunter.yml` using the server's configured GitHub PAT (`allowPat: true`).
 */

import { activeNewbornCampaignFilterSql, isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, getWorkspaceSettingsBundle,
  normalizeExtractionTargets, parsePositiveWorkspaceId,
  resolveEffectiveExecutionMode, evaluateOvernightTailCutoff
} from '../workspaces/context.mjs';
import { resolveFleetLaneBudget } from '../../../scripts/lib/fleet-lane-budget.mjs';
import { validateNewbornPreflightSurfaces } from './preflight-surfaces.mjs';
import { planNewbornFleetShards } from './fleet-work-units.mjs';
import { createFleetBackedNewbornRun } from './run-queue-fleet.mjs';
import { reapStaleNewbornRuns } from './run-queue-state.mjs';
import { enqueueNewbornRun } from './run-queue.mjs';
import { computeNextNewbornRehuntAt } from './settings-schedule.mjs';

export { validateNewbornPreflightSurfaces };

// In-process concurrency guard complementing PG16 pg_advisory_xact_lock + atomic conditional INSERT
const inflightRehuntFolderClaims = new Set();
const MAX_DAILY_FAILED_REHUNTS_PER_WORKSPACE = 3;

function buildScheduledRehuntOverrides(wsSettings = null) {
  const ext = normalizeExtractionTargets(wsSettings?.extraction_targets);
  return {
    discovery: {
      surfaces: {
        pin_serp_capsules: { enabled: Boolean(ext.search.enabled) },
        ideas_feeds: { enabled: Boolean(ext.idea_page.enabled) },
        fresh_boards: { enabled: Boolean(ext.boards.enabled) },
        board_more_ideas: { enabled: Boolean(ext.boards.enabled) },
        home_feed: { enabled: Boolean(ext.home_feed.enabled) },
        growing_trends: { enabled: false },
        zero_query_popular: { enabled: false }
      }
    }
  };
}

/**
 * Inspects due Newborn campaigns/keywords across active workspaces (or one `workspaceId`)
 * and dispatches `newborn-hunter.yml` using the server's configured GitHub PAT.
 * Strictly honors `Every 10d` default, `0=Once`, 2-empty-cycle `30d` relaxation, and
 * `Search + Idea Page + Boards` default surfaces (never `Home Feed` or `Related Pins`).
 */
export async function triggerDueNewbornRehunts(sql, {
  env = null, workspaceId = null, limit = 25, dryRun = false, source = 'manual',
  triggerSource = null, overnightScopeAll = undefined, enforceCutoff = undefined, nowMs = Date.now()
} = {}) {
  if (!sql || typeof sql !== 'function') {
    throw Object.assign(new Error('Database client is required to check due Newborn re-hunts.'), { status: 503 });
  }

  const targetWid = workspaceId !== null && workspaceId !== undefined && workspaceId !== ''
    ? parsePositiveWorkspaceId(workspaceId)
    : null;
  const maxFolders = Math.max(1, Math.min(100, Number(limit) || 25));
  const cleanSource = String(source || 'manual').trim().slice(0, 64) || 'manual';
  const lowerSource = cleanSource.toLowerCase();
  const effectiveTriggerSource = ['manual', 'scheduled_rehunt', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : (lowerSource === 'overnight_tail' ? 'overnight_tail' : 'scheduled_rehunt');
  const nowDate = new Date(nowMs);
  const nowIso = nowDate.toISOString();
  const shouldEnforceCutoff = enforceCutoff !== undefined
    ? Boolean(enforceCutoff)
    : (lowerSource === 'overnight_tail' || lowerSource === 'rehunt_chain' || effectiveTriggerSource === 'overnight_tail');
  if (shouldEnforceCutoff) {
    const cutoff = evaluateOvernightTailCutoff({ env: env || process.env, nowMs });
    if (cutoff.past_cutoff) {
      return {
        ok: true, dry_run: Boolean(dryRun), source: cleanSource, trigger_source: effectiveTriggerSource,
        checked_at: nowIso, cutoff_reached: true, cutoff_utc: cutoff.cutoff_utc, current_utc: cutoff.current_utc,
        reason: 'morning_cutoff_reached', active_rehunt_workspaces: [], reaped_stale_runs: 0,
        due_folders_found: 0, dispatched_count: 0, skipped_count: 0, error_count: 0, dispatched: [], skipped: [], errors: []
      };
    }
  }
  const utcDayStartIso = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate())).toISOString();
  const reapRes = await reapStaleNewbornRuns(sql, { workspaceId: targetWid, nowMs }).catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[rehunt-scheduler] reapStaleNewbornRuns warning:', redactSecrets(err?.message || String(err)));
    return { reapedCount: 0, reapedIds: [] };
  });

  const [activeRehuntRows, dailyRehuntRows] = await Promise.all([
    sql`
      SELECT DISTINCT workspace_id::int AS workspace_id
      FROM newborn_runs
      WHERE run_type = 'scheduled_rehunt'
        AND status IN ('waiting_for_serp', 'queued', 'running')
        AND started_at > (${nowIso}::timestamptz - INTERVAL '6 hours')
        AND (${targetWid}::int IS NULL OR workspace_id = ${targetWid});
    `,
    sql`
      SELECT
        workspace_id::int AS workspace_id,
        COUNT(*)::int AS runs_today,
        COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_today
      FROM newborn_runs
      WHERE run_type = 'scheduled_rehunt'
        AND status <> 'cancelled'
        AND started_at >= ${utcDayStartIso}::timestamptz
        AND (${targetWid}::int IS NULL OR workspace_id = ${targetWid})
      GROUP BY workspace_id;
    `
  ]);
  const activeRehuntWorkspaces = new Set(
    (Array.isArray(activeRehuntRows) ? activeRehuntRows : []).map((r) => parsePositiveWorkspaceId(r?.workspace_id)).filter(Boolean)
  );
  const dailyRehuntCountByWid = new Map();
  const dailyFailedRehuntCountByWid = new Map();
  for (const r of (Array.isArray(dailyRehuntRows) ? dailyRehuntRows : [])) {
    const w = parsePositiveWorkspaceId(r?.workspace_id);
    if (!w) continue;
    dailyRehuntCountByWid.set(w, Math.max(0, Number(r?.runs_today || 0)));
    dailyFailedRehuntCountByWid.set(w, Math.max(0, Number(r?.failed_today || 0)));
  }

  const dueItemFilterSql = sql`
    kfi.is_active = TRUE
    AND COALESCE(kf.newborn_cadence_days, ws.default_newborn_cadence_days, 10) > 0
    AND (
      kfi.newborn_next_hunt_at <= ${nowIso}::timestamptz
      OR (kfi.newborn_next_hunt_at IS NULL AND kf.newborn_next_hunt_at <= ${nowIso}::timestamptz)
      OR (kfi.newborn_next_hunt_at IS NULL AND kfi.newborn_last_hunted_at IS NULL AND kf.newborn_last_hunted_at IS NULL)
    )
  `;

  const dueFolderRows = await sql`
    WITH ws_daily_rehunt AS (
      SELECT
        workspace_id,
        COUNT(*)::int AS ws_runs_today,
        COUNT(*) FILTER (WHERE status = 'failed')::int AS ws_failed_today
      FROM newborn_runs
      WHERE run_type = 'scheduled_rehunt'
        AND status <> 'cancelled'
        AND started_at >= ${utcDayStartIso}::timestamptz
        AND (${targetWid}::int IS NULL OR workspace_id = ${targetWid})
      GROUP BY workspace_id
    ),
    due_candidates AS (
      SELECT
        kf.id AS folder_id, kf.workspace_id, kf.name AS folder_name, kf.newborn_crawl_enabled,
        kf.newborn_cadence_days, kf.newborn_last_hunted_at, kf.newborn_next_hunt_at, kf.metadata,
        COALESCE(ws.default_newborn_cadence_days, 10)::int AS ws_default_cadence_days,
        COALESCE(ws.newborn_max_daily_campaigns, 5)::int AS ws_max_daily_campaigns,
        ARRAY_AGG(DISTINCT LOWER(tk.keyword) ORDER BY LOWER(tk.keyword)) FILTER (WHERE ${dueItemFilterSql}) AS due_keywords,
        MIN(COALESCE(kfi.newborn_next_hunt_at, kf.newborn_next_hunt_at, kf.created_at)) AS earliest_due
      FROM keyword_folders kf
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      LEFT JOIN ws_daily_rehunt wdr ON wdr.workspace_id = kf.workspace_id
      JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id AND kfi.is_active = TRUE
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE kf.newborn_crawl_enabled = TRUE
        AND ${activeNewbornCampaignFilterSql(sql, 'kf')}
        AND (${targetWid}::int IS NULL OR kf.workspace_id = ${targetWid})
        AND COALESCE(wdr.ws_runs_today, 0) < LEAST(50, GREATEST(1, COALESCE(ws.newborn_max_daily_campaigns, 5)))
        AND COALESCE(wdr.ws_failed_today, 0) < ${MAX_DAILY_FAILED_REHUNTS_PER_WORKSPACE}
        AND NOT EXISTS (
          SELECT 1 FROM newborn_runs nr_ws
          WHERE nr_ws.workspace_id = kf.workspace_id AND nr_ws.run_type = 'scheduled_rehunt'
            AND nr_ws.status IN ('waiting_for_serp', 'queued', 'running')
            AND nr_ws.started_at > (${nowIso}::timestamptz - INTERVAL '6 hours')
        )
        AND NOT EXISTS (
          SELECT 1 FROM newborn_runs nr
          WHERE nr.workspace_id = kf.workspace_id AND nr.folder_id = kf.id
            AND (
              (nr.status IN ('queued', 'running', 'waiting_for_serp') AND nr.started_at > (${nowIso}::timestamptz - INTERVAL '6 hours'))
              OR (nr.run_type = 'scheduled_rehunt' AND nr.status IN ('failed', 'partial', 'partial_rate_limited') AND nr.started_at >= ${utcDayStartIso}::timestamptz)
            )
        )
      GROUP BY kf.id, kf.workspace_id, kf.name, kf.newborn_crawl_enabled, kf.newborn_cadence_days,
               kf.newborn_last_hunted_at, kf.newborn_next_hunt_at, kf.metadata,
               ws.default_newborn_cadence_days, ws.newborn_max_daily_campaigns
      HAVING COUNT(kfi.id) FILTER (WHERE ${dueItemFilterSql}) > 0
    ),
    ranked_due AS (
      SELECT dc.*, ROW_NUMBER() OVER (PARTITION BY dc.workspace_id ORDER BY dc.earliest_due ASC, dc.folder_id ASC) AS ws_rank
      FROM due_candidates dc
    )
    SELECT
      folder_id, workspace_id, folder_name, newborn_crawl_enabled,
      newborn_cadence_days, newborn_last_hunted_at, newborn_next_hunt_at, metadata,
      ws_default_cadence_days, ws_max_daily_campaigns, due_keywords
    FROM ranked_due
    WHERE (${targetWid}::int IS NOT NULL OR ws_rank = 1)
    ORDER BY earliest_due ASC, folder_id ASC
    LIMIT ${maxFolders};
  `;

  const dispatched = [];
  const skipped = [];
  const errors = [];
  const dispatchedWorkspaces = new Set();
  const bundleByWid = new Map();
  const loadWsBundle = async (targetWorkspaceId) => {
    if (bundleByWid.has(targetWorkspaceId)) return bundleByWid.get(targetWorkspaceId);
    const loaded = await getWorkspaceSettingsBundle(sql, targetWorkspaceId, { includeNewborn: true, includeCookieEnc: true, env: env || {} });
    bundleByWid.set(targetWorkspaceId, loaded);
    return loaded;
  };

  for (const row of (dueFolderRows || [])) {
    const fid = Number(row.folder_id);
    const wid = Number(row.workspace_id) || DEFAULT_WORKSPACE_ID;
    if (isNewbornFolderPaused(row)) { skipped.push({ workspace_id: wid, folder_id: fid, reason: 'folder_paused_or_blocked' }); continue; }
    if (activeRehuntWorkspaces.has(wid)) { skipped.push({ workspace_id: wid, folder_id: fid, reason: 'workspace_rehunt_active' }); continue; }
    const failedToday = dailyFailedRehuntCountByWid.get(wid) || 0;
    if (failedToday >= MAX_DAILY_FAILED_REHUNTS_PER_WORKSPACE) {
      skipped.push({ workspace_id: wid, folder_id: fid, reason: 'workspace_daily_failure_cap_reached', failed_today: failedToday, max_daily_failed: MAX_DAILY_FAILED_REHUNTS_PER_WORKSPACE });
      continue;
    }
    const maxDailyCampaigns = Math.max(1, Math.min(50, Math.floor(Number(row.ws_max_daily_campaigns ?? 5) || 5)));
    const runsToday = dailyRehuntCountByWid.get(wid) || 0;
    if (runsToday >= maxDailyCampaigns) {
      skipped.push({ workspace_id: wid, folder_id: fid, reason: 'workspace_daily_quota_reached', runs_today: runsToday, max_daily_campaigns: maxDailyCampaigns });
      continue;
    }
    if (dispatchedWorkspaces.has(wid)) { skipped.push({ workspace_id: wid, folder_id: fid, reason: 'workspace_chain_deferred' }); continue; }
    const dueKeywords = Array.from(new Set((Array.isArray(row.due_keywords) ? row.due_keywords : []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean)));
    if (dueKeywords.length === 0) { skipped.push({ workspace_id: wid, folder_id: fid, reason: 'no_due_keywords' }); continue; }
    const folderCadenceDays = Number(row.newborn_cadence_days ?? row.ws_default_cadence_days ?? 10);
    const staggeredNextHuntAt = computeNextNewbornRehuntAt({ cadenceDays: folderCadenceDays, emptyCycles: 0, fromDate: new Date(nowMs), staggerKey: fid });
    const wsBundle = await loadWsBundle(wid);
    const wsSettings = wsBundle?.wsSettings || null;
    const cookiePoolSummary = wsBundle?.cookiePoolSummary || null;
    const scheduledOverrides = buildScheduledRehuntOverrides(wsSettings);
    const runPreflight = () => validateNewbornPreflightSurfaces(sql, {
      workspaceId: wid, env, settingsOverrides: scheduledOverrides,
      wsSettings, resolvedCookie: wsBundle?.resolvedCookie || null, cookiePoolSummary, preloadedRow: wsBundle?.newbornSettings
    });

    if (dryRun) {
      const preflight = await runPreflight();
      if (!preflight.ok) { skipped.push({ workspace_id: wid, folder_id: fid, reason: preflight.error, message: preflight.message }); continue; }
      const laneBudget = resolveFleetLaneBudget({
        workflow: 'newborn', runType: 'scheduled_rehunt', triggerSource: effectiveTriggerSource,
        keywordCount: dueKeywords.length, cookiePoolSummary, workspaceSettings: wsSettings, env: env || {}
      });
      const dryRunShards = planNewbornFleetShards({
        runType: 'scheduled_rehunt', keywords: dueKeywords, settingsOverrides: preflight.sanitized_overrides,
        workspaceSettings: wsSettings, cookiePoolSummary, requestedShards: null, maxShards: laneBudget.maxShards
      }).effectiveShards;
      dispatchedWorkspaces.add(wid);
      dailyRehuntCountByWid.set(wid, runsToday + 1);
      dispatched.push({
        dry_run: true, workspace_id: wid, folder_id: fid, shards_planned: dryRunShards,
        next_hunt_at: staggeredNextHuntAt, keywords_count: dueKeywords.length,
        runs_today: runsToday + 1, max_daily_campaigns: maxDailyCampaigns,
        stripped_surfaces: preflight.stripped_surfaces, warnings: preflight.warnings
      });
      continue;
    }

    const claimKey = `${wid}:${fid}`;
    if (inflightRehuntFolderClaims.has(claimKey)) { skipped.push({ workspace_id: wid, folder_id: fid, reason: 'already_queued_or_running' }); continue; }
    inflightRehuntFolderClaims.add(claimKey);
    try {
      const preflight = await runPreflight();
      if (!preflight.ok) { skipped.push({ workspace_id: wid, folder_id: fid, reason: preflight.error, message: preflight.message }); continue; }
      const fleetRes = await createFleetBackedNewbornRun(sql, {
        runType: 'scheduled_rehunt', workspaceId: wid, folderId: fid,
        seedQueries: dueKeywords, selectedKeywords: dueKeywords,
        settingsOverrides: preflight.sanitized_overrides, shards: null,
        dedupActiveFolderWindowHours: 6, triggerSource: effectiveTriggerSource, overnightScopeAll, nowMs, env, wsSettings, cookiePoolSummary
      });
      if (fleetRes?.skipped) {
        if (fleetRes.reason === 'workspace_rehunt_active') activeRehuntWorkspaces.add(wid);
        skipped.push({ workspace_id: wid, folder_id: fid, reason: fleetRes.reason || 'already_queued_or_running' });
      } else if (!fleetRes.ok && fleetRes.error === 'NEWBORN_ACTIVE_RUN_CAP_REACHED') {
        activeRehuntWorkspaces.add(wid);
        skipped.push({
          workspace_id: wid, folder_id: fid, reason: 'newborn_active_run_cap_reached',
          ...(fleetRes.active_runs !== undefined ? { active_runs: fleetRes.active_runs, max_active_runs: fleetRes.max_active_runs } : {})
        });
      } else if (!fleetRes.ok) {
        errors.push({ workspace_id: wid, folder_id: fid, error: fleetRes.error || 'DISPATCH_FAILED', message: fleetRes.message || 'Failed to dispatch scheduled Newborn re-hunt.' });
      } else {
        dispatchedWorkspaces.add(wid);
        dailyRehuntCountByWid.set(wid, runsToday + 1);
        if (staggeredNextHuntAt) {
          await sql`
            UPDATE keyword_folders
            SET newborn_next_hunt_at = ${staggeredNextHuntAt}::timestamptz, updated_at = NOW()
            WHERE id = ${fid} AND workspace_id = ${wid};
          `.catch((err) => {
            if (isFatalPgSqlError(err)) throw err;
            console.warn('[newborn/rehunt-scheduler] stagger next hunt DB update warning:', redactSecrets(err?.message || String(err)));
          });
        }
        dispatched.push({
          workspace_id: wid, folder_id: fid, run_id: fleetRes.run_id, shards_total: fleetRes.shards_total,
          next_hunt_at: staggeredNextHuntAt, keywords_count: dueKeywords.length,
          runs_today: runsToday + 1, max_daily_campaigns: maxDailyCampaigns,
          stripped_surfaces: preflight.stripped_surfaces, warnings: preflight.warnings
        });
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      errors.push({ workspace_id: wid, folder_id: fid, error: err?.code || 'DISPATCH_ERROR', message: err?.message || String(err) });
    } finally {
      inflightRehuntFolderClaims.delete(claimKey);
    }
  }

  return {
    ok: errors.length === 0, dry_run: Boolean(dryRun), source: cleanSource, trigger_source: effectiveTriggerSource,
    checked_at: nowIso, cutoff_reached: false, active_rehunt_workspaces: Array.from(activeRehuntWorkspaces),
    reaped_stale_runs: Number(reapRes?.reapedCount || 0),
    due_folders_found: (dueFolderRows || []).length,
    dispatched_count: dispatched.length, skipped_count: skipped.length, error_count: errors.length,
    dispatched, skipped, errors
  };
}

/**
 * Manual Campaign Studio trigger (`POST /api/folders/:id/newborn-hunt` — "Hunt Newborn Now").
 */
export async function triggerManualFolderNewbornHunt(sql, {
  env = null, workspaceId = DEFAULT_WORKSPACE_ID, folderId, keywords = null,
  executionMode = null, settingsOverrides = null, shards = null, ctx = null,
  wsSettings: preloadedWsSettings = null, resolvedCookie: preloadedResolvedCookie = null,
  cookiePoolSummary: preloadedCookiePoolSummary = null,
  preloadedRow = undefined, verifiedFolder = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  if (!fid) throw Object.assign(new Error('Valid positive integer folder_id is required.'), { status: 400 });

  const folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  if (isNewbornFolderPaused(folderRow)) {
    const isToggleDisabled = folderRow?.newborn_crawl_enabled === false;
    throw Object.assign(
      new Error(isToggleDisabled ? `Newborn discovery crawling is disabled for campaign folder ${fid}.` : `Campaign folder ${fid} is paused or fleet crawling is blocked.`),
      { status: 409, code: isToggleDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED' }
    );
  }

  let targetKeywords = [];
  if (Array.isArray(keywords) && keywords.length > 0) {
    targetKeywords = Array.from(new Set(keywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean)));
  } else {
    const kwRows = await sql`
      SELECT LOWER(tk.keyword) AS keyword
      FROM keyword_folder_items kfi
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND kfi.is_active = TRUE
      ORDER BY kfi.added_at DESC;
    `;
    targetKeywords = Array.from(new Set((kwRows || []).map((r) => String(r.keyword || '').trim().toLowerCase()).filter(Boolean)));
  }

  if (targetKeywords.length === 0) {
    throw Object.assign(
      new Error('This campaign has no active keywords to hunt. Add at least one keyword first.'),
      { status: 400, code: 'NO_ACTIVE_KEYWORDS' }
    );
  }

  const bundle = (!preloadedWsSettings || !preloadedResolvedCookie || !preloadedCookiePoolSummary || preloadedRow === undefined)
    ? await getWorkspaceSettingsBundle(sql, wid, { includeNewborn: true, includeCookieEnc: true, env: env || {} })
    : null;
  const wsSettings = preloadedWsSettings || bundle?.wsSettings || null;
  const resolvedCookie = preloadedResolvedCookie || bundle?.resolvedCookie || null;
  const cookiePoolSummary = preloadedCookiePoolSummary || bundle?.cookiePoolSummary || null;
  const effectivePreloadedRow = preloadedRow !== undefined ? preloadedRow : bundle?.newbornSettings;
  const preflight = await validateNewbornPreflightSurfaces(sql, {
    workspaceId: wid, env, settingsOverrides, wsSettings, resolvedCookie, cookiePoolSummary, preloadedRow: effectivePreloadedRow
  });
  if (!preflight.ok) {
    return { ok: false, status: preflight.status || 400, error: preflight.error, message: preflight.message, guest_dead_surfaces: preflight.guest_dead_surfaces || [] };
  }

  const mode = resolveEffectiveExecutionMode({ requestedMode: executionMode, env });
  const wrapResult = (res) => ({ ...res, folder_id: fid, keywords_count: targetKeywords.length, preflight_warnings: preflight.warnings, stripped_surfaces: preflight.stripped_surfaces });

  if (mode === 'direct') {
    return wrapResult(await enqueueNewbornRun(sql, {
      runType: 'discovery', workspaceId: wid, folderId: fid, seedQueries: targetKeywords,
      settingsOverrides: preflight.sanitized_overrides,
      routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
      env, ctx, wsSettings, resolvedCookie, preloadedRow: effectivePreloadedRow, verifiedFolder: folderRow
    }));
  }

  const requestedShards = (shards !== null && shards !== undefined && shards !== '' && Number.isFinite(Number(shards)) && Number(shards) > 0)
    ? Math.min(20, Math.max(1, Math.round(Number(shards))))
    : null;
  return wrapResult(await createFleetBackedNewbornRun(sql, {
    runType: 'discovery', workspaceId: wid, folderId: fid, seedQueries: targetKeywords, selectedKeywords: targetKeywords,
    settingsOverrides: preflight.sanitized_overrides, shards: requestedShards,
    dedupActiveFolderWindowHours: 6, env, wsSettings, cookiePoolSummary, verifiedFolder: folderRow
  }));
}
