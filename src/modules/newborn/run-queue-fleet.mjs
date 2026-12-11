/**
 * src/modules/newborn/run-queue-fleet.mjs
 *
 * Run Status Polling (`getNewbornRunById`), Cooperative Cancellation (`cancelNewbornRun`),
 * and GitHub Actions Fleet Dispatch (`createFleetBackedNewbornRun`) (`< 500 LOC`).
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { invalidateEdgeCache, redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, cancelGitHubWorkflowRun, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import {
  resolveVerifiedFolder,
  buildRelatedPinsStatus,
  getWorkspaceSettings
} from '../workspaces/context.mjs';
import {
  planNewbornFleetShards,
  foldWorkspaceTargetsIntoFleetOverrides
} from './fleet-work-units.mjs';
import {
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress,
  getInMemoryRunProgress,
  assertClusterInWorkspace,
  reapStaleNewbornRuns
} from './run-queue-state.mjs';

/**
 * Fetches a single Newborn run by ID for `GET /api/newborn/runs/:id` live progress polling.
 */
export async function getNewbornRunById(sql, runId, { lite = false, workspaceId = null } = {}) {
  const numericId = Number(runId);
  if (!Number.isInteger(numericId) || numericId <= 0) return null;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  const cached = getInMemoryRunProgress(numericId);
  if (cached) {
    if (wid !== null && Number(cached.workspace_id || 1) !== wid) return null;
    if (cached.execution_mode !== 'fleet' && (lite || ACTIVE_RUN_STATUSES.has(cached.status))) {
      return cached;
    }
  }

  if (!sql || typeof sql !== 'function') return cached || null;

  if (lite) {
    const rows = await sql`
      SELECT
        id, workspace_id, run_type, status, execution_mode,
        progress_stage, progress_detail, progress_pct, error_message,
        cookie_mode, candidates_discovered, candidates_qualified, golden_pins_count,
        shards_total, shards_completed, shards_failed,
        github_run_id, github_run_url, cancel_requested_at, started_at, completed_at,
        telemetry->'funnel' AS telemetry_funnel,
        telemetry->'idea_page' AS telemetry_idea_page,
        telemetry->>'stop_reason' AS stop_reason,
        telemetry->'surface_diagnostics' AS surface_diagnostics
      FROM newborn_runs
      WHERE id = ${numericId}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
      LIMIT 1;
    `;
    const row = rows?.[0];
    if (!row) return null;
    const {
      telemetry_funnel: tf,
      telemetry_idea_page: tip,
      stop_reason: sr,
      surface_diagnostics: sd,
      ...rest
    } = row;
    return {
      ...rest,
      stop_reason: sr || null,
      telemetry: {
        ...(tf ? { funnel: tf } : {}),
        ...(tip ? { idea_page: tip } : {}),
        ...(sr ? { stop_reason: sr } : {}),
        ...(sd ? { surface_diagnostics: sd } : {})
      }
    };
  }

  const rows = await sql`
    SELECT * FROM newborn_runs
    WHERE id = ${numericId}
      AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
    LIMIT 1;
  `;
  return rows?.[0] || null;
}

/**
 * Cooperatively cancels an active Direct or Fleet Newborn run.
 */
export async function cancelNewbornRun(sql, runId, { env = null, workspaceId = null } = {}) {
  const numericId = Number(runId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    return {
      ok: false,
      status: 400,
      error: 'BAD_REQUEST',
      message: `Invalid run ID "${runId}". Expected a positive integer.`
    };
  }

  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  let row = null;
  let dbQueried = false;
  if (sql && typeof sql === 'function') {
    dbQueried = true;
    const rows = await sql`
      SELECT id, workspace_id, run_type, status, execution_mode, github_run_id, github_run_url, cancel_requested_at
      FROM newborn_runs
      WHERE id = ${numericId}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
      LIMIT 1;
    `;
    row = rows?.[0] || null;
  }
  if (!row) {
    const memRow = getInMemoryRunProgress(numericId);
    if (memRow && (wid === null || Number(memRow.workspace_id || 1) === wid)) {
      if (!dbQueried || wid === null || Number(memRow.workspace_id || 1) === wid) row = memRow;
    }
  }
  if (!row) {
    return { ok: false, status: 404, error: 'NOT_FOUND', message: `Newborn run #${numericId} not found.` };
  }

  if (TERMINAL_RUN_STATUSES.has(row.status)) {
    return {
      ok: true,
      cancelled: false,
      already_terminal: true,
      run_id: numericId,
      status: row.status,
      execution_mode: row.execution_mode || 'direct'
    };
  }

  const nowIso = new Date().toISOString();
  if (sql && typeof sql === 'function') {
    await sql`
      UPDATE newborn_runs
      SET cancel_requested_at = COALESCE(cancel_requested_at, NOW())
      WHERE id = ${numericId}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int);
    `;
  }

  const controller = activeRunAbortControllers.get(numericId);
  let abortedInProcess = false;
  if (controller) {
    abortedInProcess = true;
    try { controller.abort(new DOMException('Operator cancelled', 'AbortError')); } catch (_) {}
  }

  let githubCancelResult = null;
  if (row.execution_mode === 'fleet' && row.github_run_id) {
    githubCancelResult = await cancelGitHubWorkflowRun(env, { runId: row.github_run_id, allowPat: true })
      .catch((err) => ({ ok: false, error: redactSecrets(err?.message || 'GitHub cancel failed') }));
  }

  const immediateCancel = row.status === 'queued' || row.execution_mode === 'fleet' || !abortedInProcess;
  if (immediateCancel) {
    if (sql && typeof sql === 'function') {
      await sql`
        UPDATE newborn_runs
        SET status = 'cancelled', progress_stage = 'cancelled', progress_detail = 'Cancelled by operator.',
            cancel_requested_at = COALESCE(cancel_requested_at, NOW()), completed_at = COALESCE(completed_at, NOW())
        WHERE id = ${numericId}
          AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
          AND status IN ('queued', 'running');
      `;
    }
    if (inMemoryRunProgressCache.has(numericId)) {
      setInMemoryRunProgress(numericId, {
        status: 'cancelled',
        progress_stage: 'cancelled',
        progress_detail: 'Cancelled by operator.',
        cancel_requested_at: nowIso,
        completed_at: nowIso,
        telemetry: { stop_reason: 'operator_cancelled' }
      });
    }
  } else if (inMemoryRunProgressCache.has(numericId)) {
    setInMemoryRunProgress(numericId, {
      cancel_requested_at: nowIso,
      progress_detail: 'Cancellation requested — saving verified winners and stopping…'
    });
  }

  const cacheWid = wid ?? (Number.isInteger(Number(row.workspace_id)) && Number(row.workspace_id) > 0 ? Number(row.workspace_id) : null);
  await invalidateEdgeCache(cacheWid ? `ws:${cacheWid}:newborn` : 'newborn').catch(() => {});

  return {
    ok: true,
    cancelled: true,
    run_id: numericId,
    status: immediateCancel ? 'cancelled' : 'running',
    execution_mode: row.execution_mode || 'direct',
    cancel_requested_at: nowIso,
    aborted_in_process: abortedInProcess,
    github_cancelled: Boolean(githubCancelResult?.ok),
    ...(githubCancelResult && !githubCancelResult.ok ? { github_cancel_error: redactSecrets(githubCancelResult.error || '') } : {})
  };
}

/**
 * Creates a Fleet-backed `newborn_runs` row (`status = 'queued'`, `execution_mode = 'fleet'`)
 * and dispatches `newborn-hunter.yml` in `db_run` mode across 1..20 GitHub Actions runners.
 */
export async function createFleetBackedNewbornRun(sql, options = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to launch a Fleet Newborn run.');
    err.status = 503;
    throw err;
  }

  const {
    runType = 'discovery', seedQueries = [], seedBoards = [], seedPinIds = [], selectedKeywords = [],
    folderId = null, workspaceId = 1, clusterId = null,
    settingsOverrides = null, shards = null, env = null,
    dedupActiveFolderWindowHours = null, nowMs = Date.now(),
    wsSettings: preloadedWsSettings = null,
    verifiedFolder = null
  } = options;

  const combinedKeywords = Array.from(new Set(
    [...(Array.isArray(selectedKeywords) ? selectedKeywords : []), ...(Array.isArray(seedQueries) ? seedQueries : [seedQueries])]
      .map((q) => String(q || '').trim().toLowerCase())
      .filter(Boolean)
  ));
  const normalizedBoards = Array.isArray(seedBoards) ? seedBoards.filter(Boolean).slice(0, 50) : [];
  const normalizedPinIds = Array.isArray(seedPinIds)
    ? Array.from(new Set(seedPinIds.map((p) => String(p || '').trim()).filter(Boolean))).slice(0, 50)
    : [];

  const hasExplicitShards = shards !== null && shards !== undefined && shards !== '' && Number.isFinite(Number(shards)) && Number(shards) > 0;
  const rawShards = hasExplicitShards ? Math.max(1, Math.min(20, Math.round(Number(shards)))) : null;

  const numericFolderId = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const numericClusterId = clusterId !== null && clusterId !== undefined && Number(clusterId) > 0 ? Number(clusterId) : null;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;

  const clusterRow = numericClusterId !== null ? await assertClusterInWorkspace(sql, numericClusterId, wid) : null;
  const effectiveFolderId = numericFolderId ?? (Number(clusterRow?.folder_id) > 0 ? Number(clusterRow.folder_id) : null);
  if (effectiveFolderId !== null) {
    const folderRow = await resolveVerifiedFolder(sql, effectiveFolderId, wid, verifiedFolder);
    if (isNewbornFolderPaused(folderRow)) {
      const isToggleDisabled = folderRow?.newborn_crawl_enabled === false;
      const err = new Error(
        isToggleDisabled
          ? `Newborn discovery crawling is disabled for campaign folder ${effectiveFolderId}.`
          : `Campaign folder ${effectiveFolderId} is paused or fleet crawling is blocked.`
      );
      err.status = 409;
      err.code = isToggleDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
      throw err;
    }
  }

  // Pre-flight GitHub token & repository validation strictly BEFORE any DB mutations
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (!githubToken || !githubRepo) {
    const missingToken = !githubToken;
    const msg = missingToken
      ? 'GITHUB_TOKEN_MISSING'
      : 'Missing GITHUB_REPOSITORY in environment';
    return {
      ok: false,
      status: 503,
      missingToken,
      error: missingToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING',
      message: msg
    };
  }
  const cleanRepo = String(githubRepo).trim();
  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(cleanRepo) || cleanRepo.includes('..')) {
    return {
      ok: false,
      status: 400,
      missingToken: false,
      error: 'BAD_REQUEST',
      message: 'Invalid GITHUB_REPOSITORY format for GitHub dispatch'
    };
  }

  const wsSettings = preloadedWsSettings || await getWorkspaceSettings(sql, wid);
  const effectiveOverrides = foldWorkspaceTargetsIntoFleetOverrides(settingsOverrides, wsSettings);
  const shardPlan = planNewbornFleetShards({
    runType,
    keywords: combinedKeywords,
    seedBoards: normalizedBoards,
    seedPinIds: normalizedPinIds,
    settingsOverrides: effectiveOverrides,
    workspaceSettings: wsSettings,
    requestedShards: rawShards,
    maxShards: 20
  });
  const clampedShards = shardPlan.effectiveShards;

  const baseSnapshot = effectiveOverrides && typeof effectiveOverrides === 'object' ? { ...effectiveOverrides } : {};
  if (normalizedBoards.length > 0) baseSnapshot.seed_boards = normalizedBoards;
  if (normalizedPinIds.length > 0) baseSnapshot.seed_pin_ids = normalizedPinIds;
  baseSnapshot.shard_plan = {
    strategy: shardPlan.strategy,
    effective_shards: shardPlan.effectiveShards,
    requested_shards: shardPlan.requestedShards,
    work_units_total: shardPlan.units.length
  };
  const configSnapshot = sanitizeForJsonb(baseSnapshot);

  const dedupHours = Number.isInteger(Number(dedupActiveFolderWindowHours)) && Number(dedupActiveFolderWindowHours) > 0
    ? Number(dedupActiveFolderWindowHours)
    : null;

  await reapStaleNewbornRuns(sql, { workspaceId: wid, nowMs }).catch(() => ({ reapedCount: 0, reapedIds: [] }));

  let createdRow = null;
  if (dedupHours !== null && effectiveFolderId !== null) {
    const claimNowIso = new Date(nowMs).toISOString();
    createdRow = await runInTx(sql, async (tx) => {
      if (typeof sql.begin === 'function') {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`newborn_rehunt:${wid}:${effectiveFolderId}`}));`;
      }
      const claimedRows = await tx`
        INSERT INTO newborn_runs (
          run_type, status, execution_mode, progress_stage, progress_detail, progress_pct,
          folder_id, cluster_id, seed_queries, selected_keywords, config_snapshot,
          shards_total, shards_completed, shards_failed, cookie_mode, telemetry, started_at, workspace_id
        )
        SELECT
          ${runType}, 'queued', 'fleet', 'queued',
          ${`Queued — dispatching ${clampedShards} GitHub Actions Fleet runner${clampedShards === 1 ? '' : 's'}…`},
          2, ${effectiveFolderId}, ${numericClusterId},
          ${jsonbParam(tx, combinedKeywords)}, ${jsonbParam(tx, combinedKeywords)}, ${jsonbParam(tx, configSnapshot)},
          ${clampedShards}, 0, 0, 'pending', '{"shards":{},"funnel":{}}'::jsonb, NOW(), ${wid}
        WHERE NOT EXISTS (
          SELECT 1 FROM newborn_runs nr
          WHERE nr.workspace_id = ${wid}
            AND nr.folder_id = ${effectiveFolderId}
            AND nr.status IN ('queued', 'running')
            AND nr.started_at > (${claimNowIso}::timestamptz - MAKE_INTERVAL(hours => ${dedupHours}))
        )
        RETURNING *;
      `;
      return Array.isArray(claimedRows) ? claimedRows[0] || null : null;
    });
    if (!createdRow) {
      return {
        ok: true,
        skipped: true,
        already_queued: true,
        reason: 'already_queued_or_running',
        workspace_id: wid,
        folder_id: effectiveFolderId
      };
    }
  } else {
    const rows = await sql`
      INSERT INTO newborn_runs (
        run_type, status, execution_mode, progress_stage, progress_detail, progress_pct,
        folder_id, cluster_id, seed_queries, selected_keywords, config_snapshot,
        shards_total, shards_completed, shards_failed, cookie_mode, telemetry, started_at, workspace_id
      )
      VALUES (
        ${runType}, 'queued', 'fleet', 'queued',
        ${`Queued — dispatching ${clampedShards} GitHub Actions Fleet runner${clampedShards === 1 ? '' : 's'}…`},
        2, ${effectiveFolderId}, ${numericClusterId},
        ${jsonbParam(sql, combinedKeywords)}, ${jsonbParam(sql, combinedKeywords)}, ${jsonbParam(sql, configSnapshot)},
        ${clampedShards}, 0, 0, 'pending', '{"shards":{},"funnel":{}}'::jsonb, NOW(), ${wid}
      )
      RETURNING *;
    `;
    createdRow = Array.isArray(rows) ? rows[0] : null;
  }
  const runRowId = Number(createdRow?.id);
  if (!createdRow || !Number.isInteger(runRowId) || runRowId <= 0) {
    const err = new Error('Failed to persist queued newborn_runs row (empty RETURNING result).');
    err.status = 500;
    throw err;
  }

  const ghRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'newborn-hunter.yml',
    allowPat: true,
    inputs: {
      mode: 'db_run',
      workspace_id: String(wid),
      run_id: String(runRowId),
      cluster_id: numericClusterId ? String(numericClusterId) : '',
      shards: String(clampedShards),
      force: 'true'
    }
  });

  if (!ghRes.ok) {
    const safeErr = redactSecrets(ghRes.error || 'Failed to dispatch newborn-hunter.yml workflow.').slice(0, 1000);
    await sql`
      UPDATE newborn_runs
      SET status = 'failed', progress_stage = 'failed', progress_detail = ${safeErr}, error_message = ${safeErr}, completed_at = NOW()
      WHERE id = ${runRowId};
    `.catch((dbErr) => {
      console.error(`[newborn/run-queue-fleet] Failed to mark run #${runRowId} failed:`, redactSecrets(dbErr?.message || String(dbErr)));
    });

    return {
      ok: false,
      status: ghRes.missingToken ? 503 : (ghRes.status || 502),
      missingToken: Boolean(ghRes.missingToken),
      error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
      message: safeErr,
      run_id: runRowId
    };
  }

  if (numericClusterId !== null) {
    await sql`
      UPDATE newborn_keyword_clusters SET last_run_id = ${runRowId}, updated_at = NOW()
      WHERE id = ${numericClusterId} AND workspace_id = ${wid};
    `;
  }

  await invalidateEdgeCache(`ws:${wid}:newborn`).catch(() => {});

  return {
    ok: true,
    queued: true,
    deduplicated: false,
    execution_mode: 'fleet',
    run_id: runRowId,
    cluster_id: numericClusterId,
    shards_total: clampedShards,
    workflow: 'newborn-hunter.yml',
    repo: ghRes.githubRepo,
    related_pins_status: buildRelatedPinsStatus(wsSettings?.pin_graph_rules),
    run: createdRow
  };
}
