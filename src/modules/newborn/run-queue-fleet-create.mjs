/**
 * src/modules/newborn/run-queue-fleet-create.mjs
 *
 * Fleet-backed Newborn run creation & GitHub Actions workflow dispatch helper
 * extracted from `src/modules/newborn/run-queue-fleet.mjs`.
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { invalidateEdgeCache, redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import {
  resolveVerifiedFolder,
  getWorkspaceSettingsBundle
} from '../workspaces/context.mjs';
import { resolveFleetLaneBudget } from '../../../scripts/lib/fleet-lane-budget.mjs';
import {
  planNewbornFleetShards,
  foldWorkspaceTargetsIntoFleetOverrides
} from './fleet-work-units.mjs';
import {
  assertClusterInWorkspace,
  reapStaleNewbornRuns
} from './run-queue-state.mjs';
import { projectWireNewbornRun } from './run-queue-wire.mjs';

const VALID_NEWBORN_RUN_TYPES = new Set(['discovery', 'watchlist_poll', 'snowball', 'auto_cycle', 'scheduled_rehunt']);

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
    runType: rawRunType = 'discovery', seedQueries = [], seedBoards = [], selectedKeywords = [],
    folderId = null, workspaceId = 1, clusterId = null,
    chainedAfterIntakeBatchId = null, chained_after_intake_batch_id = null,
    settingsOverrides = null, shards = null, force = false, env = null,
    dedupActiveFolderWindowHours = null, nowMs = Date.now(),
    triggerSource = null,
    overnightScopeAll = undefined,
    wsSettings: preloadedWsSettings = null,
    cookiePoolSummary: preloadedCookiePoolSummary = null,
    verifiedFolder = null
  } = options;
  const rawChainedBatch = chainedAfterIntakeBatchId ?? chained_after_intake_batch_id ?? null;
  const cleanChainedBatchId = typeof rawChainedBatch === 'string' && rawChainedBatch.trim()
    ? rawChainedBatch.trim().slice(0, 96)
    : null;
  const isWaitingForSerp = Boolean(cleanChainedBatchId);

  const runType = VALID_NEWBORN_RUN_TYPES.has(String(rawRunType || '').trim()) ? String(rawRunType).trim() : 'discovery';
  const combinedKeywords = Array.from(new Set(
    [...(Array.isArray(selectedKeywords) ? selectedKeywords : []), ...(Array.isArray(seedQueries) ? seedQueries : [seedQueries])]
      .map((q) => String(q || '').trim().toLowerCase())
      .filter(Boolean)
  ));
  const normalizedBoards = Array.isArray(seedBoards) ? seedBoards.filter(Boolean).slice(0, 50) : [];

  const hasExplicitShards = shards !== null && shards !== undefined && shards !== '' && Number.isFinite(Number(shards)) && Number(shards) > 0;
  const rawShards = hasExplicitShards ? Math.max(1, Math.min(20, Math.round(Number(shards)))) : null;

  const numericFolderId = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const numericClusterId = clusterId !== null && clusterId !== undefined && Number(clusterId) > 0 ? Number(clusterId) : null;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;

  const clusterRow = numericClusterId !== null ? await assertClusterInWorkspace(sql, numericClusterId, wid) : null;
  const effectiveFolderId = numericFolderId ?? (Number(clusterRow?.folder_id) > 0 ? Number(clusterRow.folder_id) : null);
  if (effectiveFolderId !== null) {
    const folderRow = await resolveVerifiedFolder(sql, effectiveFolderId, wid, verifiedFolder);
    if (isNewbornFolderPaused(folderRow) && force !== true) {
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

  const settingsBundle = (!preloadedWsSettings || !preloadedCookiePoolSummary)
    ? await getWorkspaceSettingsBundle(sql, wid, { includeNewborn: false, includeCookieEnc: false, env: env || {} })
    : null;
  const wsSettings = preloadedWsSettings || settingsBundle?.wsSettings || null;
  const cookiePoolSummary = preloadedCookiePoolSummary || settingsBundle?.cookiePoolSummary || null;
  const effectiveOverrides = foldWorkspaceTargetsIntoFleetOverrides(settingsOverrides, wsSettings);
  const effectiveTriggerSource = ['manual', 'scheduled_rehunt', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : (runType === 'scheduled_rehunt' ? 'scheduled_rehunt' : 'manual');
  const laneBudget = resolveFleetLaneBudget({
    workflow: 'newborn',
    runType,
    triggerSource: effectiveTriggerSource,
    keywordCount: combinedKeywords.length,
    requestedMaxShards: rawShards,
    cookiePoolSummary,
    workspaceSettings: wsSettings,
    env: env || {}
  });
  const shardPlan = planNewbornFleetShards({
    runType,
    keywords: combinedKeywords,
    seedBoards: normalizedBoards,
    settingsOverrides: effectiveOverrides,
    workspaceSettings: wsSettings,
    cookiePoolSummary,
    requestedShards: rawShards,
    maxShards: laneBudget.maxShards
  });
  const clampedShards = shardPlan.effectiveShards;
  if (clampedShards <= 0 || shardPlan.strategy === 'empty') {
    return {
      ok: false,
      status: 400,
      missingToken: false,
      error: 'NO_DISCOVERY_SURFACES_ENABLED',
      message: 'At least one Newborn discovery surface must be enabled (Search, Idea Page, Boards, or Home Feed).'
    };
  }

  const baseSnapshot = effectiveOverrides && typeof effectiveOverrides === 'object' ? { ...effectiveOverrides } : {};
  if (normalizedBoards.length > 0) baseSnapshot.seed_boards = normalizedBoards;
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

  await reapStaleNewbornRuns(sql, { workspaceId: wid, nowMs, env }).catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
    return { reapedCount: 0, reapedIds: [] };
  });

  const initialStatus = isWaitingForSerp ? 'waiting_for_serp' : 'queued';
  const initialStage = initialStatus;
  const initialDetail = isWaitingForSerp
    ? 'Waiting for SERP crawl to complete before launching Newborn Fleet…'
    : `Queued — dispatching ${clampedShards} GitHub Actions Fleet runner${clampedShards === 1 ? '' : 's'}…`;
  const initialPct = isWaitingForSerp ? 1 : 2;
  const initialTelemetry = overnightScopeAll === false
    ? { shards: {}, funnel: {}, overnight_scope_all: false }
    : { shards: {}, funnel: {} };

  let createdRow = null;
  if (dedupHours !== null && effectiveFolderId !== null) {
    const claimNowIso = new Date(nowMs).toISOString();
    const isScheduledRehunt = runType === 'scheduled_rehunt';
    const lockKey = isScheduledRehunt ? `newborn_rehunt_ws:${wid}` : `newborn_rehunt:${wid}:${effectiveFolderId}`;
    createdRow = await runInTx(sql, async (tx) => {
      if (typeof sql.begin === 'function') {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${lockKey}));`;
      }
      const claimedRows = await tx`
        INSERT INTO newborn_runs (
          run_type, status, execution_mode, progress_stage, progress_detail, progress_pct,
          folder_id, cluster_id, chained_after_intake_batch_id, seed_queries, selected_keywords, config_snapshot,
          shards_total, shards_completed, shards_failed, cookie_mode, telemetry, started_at, workspace_id
        )
        SELECT
          ${runType}, ${initialStatus}, 'fleet', ${initialStage}, ${initialDetail}, ${initialPct},
          ${effectiveFolderId}, ${numericClusterId}, ${cleanChainedBatchId},
          ${jsonbParam(tx, combinedKeywords)}, ${jsonbParam(tx, combinedKeywords)}, ${jsonbParam(tx, configSnapshot)},
          ${clampedShards}, 0, 0, 'pending', ${jsonbParam(tx, initialTelemetry)}, NOW(), ${wid}
        WHERE NOT EXISTS (
          SELECT 1 FROM newborn_runs nr
          WHERE nr.workspace_id = ${wid}
            AND (nr.folder_id = ${effectiveFolderId} OR (${isScheduledRehunt}::boolean = TRUE AND nr.run_type = 'scheduled_rehunt'))
            AND nr.status IN ('waiting_for_serp', 'queued', 'running')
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
        reason: isScheduledRehunt ? 'workspace_rehunt_active' : 'already_queued_or_running',
        workspace_id: wid,
        folder_id: effectiveFolderId
      };
    }
  } else {
    const rows = await sql`
      INSERT INTO newborn_runs (
        run_type, status, execution_mode, progress_stage, progress_detail, progress_pct,
        folder_id, cluster_id, chained_after_intake_batch_id, seed_queries, selected_keywords, config_snapshot,
        shards_total, shards_completed, shards_failed, cookie_mode, telemetry, started_at, workspace_id
      )
      VALUES (
        ${runType}, ${initialStatus}, 'fleet', ${initialStage}, ${initialDetail}, ${initialPct},
        ${effectiveFolderId}, ${numericClusterId}, ${cleanChainedBatchId},
        ${jsonbParam(sql, combinedKeywords)}, ${jsonbParam(sql, combinedKeywords)}, ${jsonbParam(sql, configSnapshot)},
        ${clampedShards}, 0, 0, 'pending', ${jsonbParam(sql, initialTelemetry)}, NOW(), ${wid}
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

  if (isWaitingForSerp) {
    await invalidateEdgeCache(`ws:${wid}:newborn`).catch(() => {});
    return {
      ok: true,
      queued: false,
      chained: true,
      status: 'waiting_for_serp',
      chained_after_intake_batch_id: cleanChainedBatchId,
      deduplicated: false,
      execution_mode: 'fleet',
      run_id: runRowId,
      cluster_id: numericClusterId,
      shards_total: clampedShards,
      workflow: 'newborn-hunter.yml',
      repo: cleanRepo,
      pin_graph_rules: wsSettings?.pin_graph_rules || null,
      run: projectWireNewbornRun(createdRow)
    };
  }

  const concurrencyScope = runType === 'scheduled_rehunt' ? 'scheduled_rehunt' : 'manual';
  const ghRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'newborn-hunter.yml',
    allowPat: true,
    inputs: {
      mode: 'db_run',
      workspace_id: String(wid),
      run_id: String(runRowId),
      cluster_id: numericClusterId ? String(numericClusterId) : '',
      shards: String(clampedShards),
      force: 'true',
      concurrency_scope: concurrencyScope,
      trigger_source: effectiveTriggerSource
    }
  });

  if (!ghRes.ok) {
    const safeErr = redactSecrets(ghRes.error || 'Failed to dispatch newborn-hunter.yml workflow.').slice(0, 1000);
    await sql`
      UPDATE newborn_runs
      SET status = 'failed', progress_stage = 'failed', progress_detail = ${safeErr}, error_message = ${safeErr}, completed_at = NOW()
      WHERE id = ${runRowId};
    `.catch((dbErr) => {
      if (isFatalPgSqlError(dbErr)) throw dbErr;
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
    pin_graph_rules: wsSettings?.pin_graph_rules || null,
    run: projectWireNewbornRun(createdRow)
  };
}
