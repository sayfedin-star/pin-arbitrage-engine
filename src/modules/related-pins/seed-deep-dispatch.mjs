/**
 * src/modules/related-pins/seed-deep-dispatch.mjs
 *
 * Unified Related Pins Workflow Dispatcher (`<= 418 NL`, 0 SCCs):
 *   1. Manual `seed_deep` (Pin Dossier, Campaign Pin Graph Seeds, Basket Snowball, Camera Lens)
 *   2. Watchlist Pins `watchlist_pins` fleet launcher
 *   3. Atomic pre-leased, round-robin 1-workspace-per-hop stranded seed drainer
 *      (`drainStrandedCampaignGraphSeeds`), delegating lease/cursor SQL to `./seed-drain-lease.mjs`.
 */

import { runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import { createHttpError, isValidPinId, redactSecrets } from '../../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  resolveVerifiedFolder,
  parsePositiveWorkspaceId,
  evaluateOvernightTailCutoff
} from '../workspaces/context.mjs';
import { assertPinVisibleWithAnchor } from '../workspaces/ownership-sql.mjs';
import { bulkCreateClusterSeedsService } from './seed-writer.mjs';
import {
  MAX_RELATED_DRAIN_PER_DAY,
  parseOptionalLeaseUuid,
  selectAndClaimNextDrainWorkspace,
  rollbackClaimedDispatchLease,
  persistDrainSuccessState
} from './seed-drain-lease.mjs';

const RELATED_CRAWLER_WORKFLOW = 'related-pins-crawler.yml';

function normalizeValidatedSeedPinIds(pinIds) {
  const rawList = Array.isArray(pinIds) ? pinIds : (pinIds === null || pinIds === undefined ? [] : [pinIds]);
  if (rawList.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !isValidPinId(String(id).trim()))) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }
  return Array.from(new Set(rawList.map((id) => String(id).trim())))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 50);
}

function preflightRelatedFleetAuth(env) {
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (githubToken && githubRepo) return null;
  return {
    ok: false,
    status: 503,
    missingToken: !githubToken,
    error: !githubToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING',
    message: !githubToken
      ? 'GITHUB_TOKEN or GITHUB_PAT is required to dispatch Related Pins Fleet (`related-pins-crawler.yml`).'
      : 'Missing GITHUB_REPOSITORY in environment.'
  };
}

async function buildSeedPayloadsWithTitles(sql, cleanPinIds, fallbackPrefix) {
  const labelRows = typeof sql === 'function'
    ? await sql`SELECT pin_id, title FROM universal_master_pins WHERE pin_id = ANY(${cleanPinIds}::text[]);`
    : [];
  const titleByPin = new Map((labelRows || []).map((r) => [String(r.pin_id), String(r.title || '').trim()]));
  return cleanPinIds.map((pid) => ({
    pin_id: pid,
    label: (titleByPin.get(pid) || `${fallbackPrefix} ${pid}`).slice(0, 250),
    is_competitor: false
  }));
}

function dispatchRelatedCrawlerWorkflow(env, {
  mode, pinIds, maxPages, workspaceId, folderId = null, forceRecrawl = false,
  triggerSource = 'manual', dispatchLeaseToken = null, chainScopeAll = false
}) {
  const cleanTrigger = ['manual', 'related_drain', 'fanout', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : 'manual';
  const cleanLeaseToken = parseOptionalLeaseUuid(dispatchLeaseToken);
  return dispatchGitHubWorkflow(env, {
    workflowFile: RELATED_CRAWLER_WORKFLOW,
    allowPat: true,
    timeoutMs: 10_000,
    inputs: {
      mode,
      seed_pin_id: pinIds.join(','),
      max_pages: String(maxPages),
      workspace_id: String(workspaceId),
      folder_id: folderId !== null ? String(folderId) : '',
      force_recrawl: forceRecrawl ? 'true' : 'false',
      trigger_source: cleanTrigger,
      ...(cleanLeaseToken ? { dispatch_lease_token: cleanLeaseToken } : {}),
      ...(chainScopeAll ? { chain_scope_all: 'true' } : {})
    }
  });
}

function buildDispatchErrorResult(ghRes, fallbackMsg = 'Failed to dispatch related-pins-crawler.yml workflow.') {
  return {
    ok: false,
    status: ghRes.missingToken ? 503 : (ghRes.status || 502),
    missingToken: Boolean(ghRes.missingToken),
    error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
    message: redactSecrets(ghRes.error || fallbackMsg)
  };
}

/**
 * Registers/re-queues explicit pin seed(s) in `cluster_seeds` (+ `campaign_pin_graph_seeds` when
 * `folderId` is supplied) and immediately dispatches `related-pins-crawler.yml` in `seed_deep` mode.
 */
export async function launchManualRelatedSeedDeep(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  pinIds = [],
  maxPages = 20,
  forceRecrawl = false,
  sourceType = 'manual',
  env = null,
  verifiedFolder = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinIds = normalizeValidatedSeedPinIds(pinIds);
  if (cleanPinIds.length === 0) {
    throw createHttpError(400, 'Provide valid numeric pin_id values (10-30 digits).', { code: 'BAD_REQUEST' });
  }

  const fid = folderId !== null && folderId !== undefined && folderId !== '' ? Number(folderId) : null;
  if (fid !== null) {
    if (!Number.isInteger(fid) || fid <= 0) {
      throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
    }
    await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  }

  for (const pid of cleanPinIds) {
    await assertPinVisibleWithAnchor(sql, pid, wid);
  }

  const clampedPages = Math.max(1, Math.min(200, Math.round(Number(maxPages) || 20)));
  // Pre-flight GitHub token validation strictly before mutating DB seed state
  const authErr = preflightRelatedFleetAuth(env);
  if (authErr) return authErr;

  const seedPayloads = await buildSeedPayloadsWithTitles(sql, cleanPinIds, 'Pin');

  if (typeof sql === 'function') {
    await runInTx(sql, async (tx) => {
      await bulkCreateClusterSeedsService(tx, seedPayloads, { workspaceId: wid, folderId: fid, sourceType, status: 'queued' });
      if (fid !== null) {
        await tx`
          UPDATE campaign_pin_graph_seeds
          SET status = 'queued'
          WHERE folder_id = ${fid}
            AND workspace_id = ${wid}
            AND seed_pin_id = ANY(${cleanPinIds}::text[])
            AND (${Boolean(forceRecrawl)}::boolean = TRUE OR status IN ('failed', 'queued'));
        `;
      }
    });
  }

  const ghRes = await dispatchRelatedCrawlerWorkflow(env, {
    mode: 'seed_deep', pinIds: cleanPinIds, maxPages: clampedPages, workspaceId: wid, folderId: fid, forceRecrawl
  });

  if (!ghRes.ok) {
    if (typeof sql === 'function' && fid !== null) {
      try {
        await sql`
          UPDATE campaign_pin_graph_seeds
          SET status = 'failed'
          WHERE workspace_id = ${wid}
            AND folder_id = ${fid}
            AND seed_pin_id = ANY(${cleanPinIds}::text[])
            AND status = 'queued';
        `;
      } catch (dbErr) {
        if (isFatalPgSqlError(dbErr)) throw dbErr;
        console.error(
          `[related-pins/seed-deep-dispatch] Failed rolling back queued campaign_pin_graph_seeds (ws=${wid}):`,
          redactSecrets(dbErr?.message || String(dbErr))
        );
      }
    }
    return buildDispatchErrorResult(ghRes);
  }

  return {
    ok: true, dispatched: true, mode: 'seed_deep', workflow: RELATED_CRAWLER_WORKFLOW,
    repo: ghRes.githubRepo, workspace_id: wid, folder_id: fid,
    seed_pin_ids: cleanPinIds, seed_count: cleanPinIds.length,
    max_pages: clampedPages, force_recrawl: Boolean(forceRecrawl)
  };
}

/**
 * Registers Watchlist Pin seed(s) in `cluster_seeds` and dispatches `related-pins-crawler.yml`
 * in `mode: 'watchlist_pins'`. Pre-flights GitHub credentials strictly before mutating DB state.
 */
export async function launchWatchlistPinsRelatedFleet(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  pinIds = [],
  maxPages = 20,
  forceRecrawl = false,
  env = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanPinIds = normalizeValidatedSeedPinIds(pinIds);
  if (cleanPinIds.length === 0) {
    return {
      ok: true, dispatched: false, mode: 'watchlist_pins', workflow: RELATED_CRAWLER_WORKFLOW,
      workspace_id: wid, seed_pin_ids: [], seed_count: 0
    };
  }

  const clampedPages = Math.max(1, Math.min(200, Math.round(Number(maxPages) || 20)));
  const authErr = preflightRelatedFleetAuth(env);
  if (authErr) return authErr;

  const seedPayloads = await buildSeedPayloadsWithTitles(sql, cleanPinIds, 'Watchlist Pin');

  if (typeof sql === 'function') {
    await runInTx(sql, async (tx) => {
      await bulkCreateClusterSeedsService(tx, seedPayloads, { workspaceId: wid, folderId: null, sourceType: 'manual', status: 'queued' });
    });
  }

  const ghRes = await dispatchRelatedCrawlerWorkflow(env, {
    mode: 'watchlist_pins', pinIds: cleanPinIds, maxPages: clampedPages, workspaceId: wid, forceRecrawl
  });
  if (!ghRes.ok) return buildDispatchErrorResult(ghRes);

  return {
    ok: true, dispatched: true, mode: 'watchlist_pins', workflow: RELATED_CRAWLER_WORKFLOW,
    repo: ghRes.githubRepo, workspace_id: wid,
    seed_pin_ids: cleanPinIds, seed_count: cleanPinIds.length,
    max_pages: clampedPages, force_recrawl: Boolean(forceRecrawl)
  };
}

/**
 * Scans active campaigns for stranded `campaign_pin_graph_seeds` rows left in `status = 'queued'`
 * past `staleMinutes`, atomically acquires `pg_advisory_xact_lock` + pre-leases `cluster_seeds`
 * with a UUID `dispatch_lease_token`, and dispatches at most 1 workspace per hop in persistent
 * round-robin order (preventing multi-workspace starvation and static concurrency cancellations).
 */
export async function drainStrandedCampaignGraphSeeds(sql, {
  workspaceId = null, dryRun = false, staleMinutes = 15, limitPerWorkspace = 25,
  source = 'scheduled', triggerSource = null, enforceCutoff = undefined,
  maxDailyDrains = MAX_RELATED_DRAIN_PER_DAY, nowMs = Date.now(), env = null
} = {}) {
  const cleanSource = String(source || 'scheduled').trim() || 'scheduled';
  const lowerSource = cleanSource.toLowerCase();
  const effectiveTrigger = ['manual', 'related_drain', 'fanout', 'overnight_tail'].includes(String(triggerSource || '').trim())
    ? String(triggerSource).trim()
    : (lowerSource === 'overnight_tail' ? 'overnight_tail' : 'related_drain');
  const isChainDrain = lowerSource === 'related_drain' || lowerSource === 'overnight_tail' || effectiveTrigger === 'overnight_tail';
  const shouldEnforceCutoff = enforceCutoff !== undefined
    ? Boolean(enforceCutoff)
    : (lowerSource === 'overnight_tail' || effectiveTrigger === 'overnight_tail');
  if (shouldEnforceCutoff) {
    const cutoff = evaluateOvernightTailCutoff({ env: env || process.env, nowMs });
    if (cutoff.past_cutoff) {
      return {
        source: cleanSource, trigger_source: effectiveTrigger, cutoff_reached: true,
        cutoff_utc: cutoff.cutoff_utc, current_utc: cutoff.current_utc, reason: 'morning_cutoff_reached',
        scanned_workspaces: 0, dispatched_count: 0, skipped_count: 0, error_count: 0, dispatched: [], skipped: [], errors: []
      };
    }
  }
  const safeMaxDrains = Math.max(1, Math.min(50, Math.floor(Number(maxDailyDrains) || MAX_RELATED_DRAIN_PER_DAY)));
  if (!sql || typeof sql !== 'function') {
    return { source: cleanSource, trigger_source: effectiveTrigger, cutoff_reached: false, scanned_workspaces: 0, dispatched_count: 0, skipped_count: 0, error_count: 0, dispatched: [], skipped: [], errors: [] };
  }
  const filterWid = parsePositiveWorkspaceId(workspaceId);
  const rawStale = Number(staleMinutes);
  const safeStaleMin = Number.isFinite(rawStale) ? Math.max(0, Math.min(10_080, Math.round(rawStale))) : 15;
  const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limitPerWorkspace) || 25)));
  const todayUtcIso = new Date(nowMs).toISOString().slice(0, 10);
  const isGlobalScope = filterWid === null;

  const { scannedWorkspaces, selectedClaim, dispatched, skipped, errors } = await selectAndClaimNextDrainWorkspace(sql, {
    filterWid, safeStaleMin, safeLimit, todayUtcIso, isChainDrain, safeMaxDrains,
    effectiveTrigger, dryRun, preflightAuthFn: () => preflightRelatedFleetAuth(env)
  });

  if (selectedClaim) {
    let ghRes;
    try {
      ghRes = await dispatchRelatedCrawlerWorkflow(env, {
        mode: 'seed_deep',
        pinIds: selectedClaim.claimedPinIds,
        maxPages: selectedClaim.maxPages,
        workspaceId: selectedClaim.wid,
        triggerSource: effectiveTrigger,
        dispatchLeaseToken: selectedClaim.dispatchLeaseToken,
        chainScopeAll: isGlobalScope
      });
    } catch (dispErr) {
      await rollbackClaimedDispatchLease(sql, selectedClaim);
      throw dispErr;
    }

    if (ghRes.ok) {
      const nextCount = isChainDrain ? (selectedClaim.currentDrains + 1) : selectedClaim.currentDrains;
      await persistDrainSuccessState(sql, {
        wid: selectedClaim.wid,
        isChainDrain,
        updateRrCursor: isGlobalScope,
        nextCount,
        safeMaxDrains,
        todayUtcIso,
        seedCount: selectedClaim.claimedPinIds.length,
        nowMs
      });
      dispatched.push({
        workspace_id: selectedClaim.wid,
        mode: 'seed_deep',
        trigger_source: effectiveTrigger,
        chain_scope_all: isGlobalScope,
        dispatch_lease_token: selectedClaim.dispatchLeaseToken,
        seed_count: selectedClaim.claimedPinIds.length,
        seed_pin_ids: selectedClaim.claimedPinIds,
        workflow: RELATED_CRAWLER_WORKFLOW,
        ...(isChainDrain ? { drain_count: nextCount, max_daily_drains: safeMaxDrains } : {})
      });
    } else {
      await rollbackClaimedDispatchLease(sql, selectedClaim);
      const errRes = buildDispatchErrorResult(ghRes, 'Failed to dispatch stranded campaign_pin_graph_seeds workflow.');
      errors.push({ workspace_id: selectedClaim.wid, status: errRes.status, error: errRes.error, message: errRes.message });
    }
  }

  return {
    source: cleanSource, trigger_source: effectiveTrigger, cutoff_reached: false, scanned_workspaces: scannedWorkspaces,
    dispatched_count: dispatched.length, skipped_count: skipped.length, error_count: errors.length,
    dispatched, skipped, errors
  };
}
