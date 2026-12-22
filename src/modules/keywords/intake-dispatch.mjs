/**
 * src/modules/keywords/intake-dispatch.mjs
 *
 * Fleet/Direct SERP dispatch and Newborn discovery dispatch execution helpers
 * extracted from `intake-orchestrator.mjs`.
 */

import { isCampaignFolderMetadataPaused, isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { invalidateWorkspaceMutation } from '../workspaces/workspace-invalidation.mjs';
import { crawlKeywordSERP } from './serp-crawler.mjs';
import { runNewbornDiscovery } from '../newborn/harvester.mjs';
import { createFleetBackedNewbornRun } from '../newborn/run-queue-fleet.mjs';
import { validateNewbornPreflightSurfaces } from '../newborn/rehunt-scheduler.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';
import { schedulePostCrawlFanout } from '../fanout/post-crawl-fanout.mjs';
import { buildIntakeSurfaceOverrides } from './intake-helpers.mjs';
import {
  buildGitHubDispatchFailureError,
  markFailedNewbornRun,
  rollbackIntakeBatchMetadata,
  rollbackSurgicalIntakeBatch
} from './intake-rollback.mjs';

const ALL_INVALIDATE_SCOPES = ['keywords', 'folders', 'newborn', 'pulse', 'domains', 'creators', 'search'];
const DEFAULT_INTAKE_DEDUP_WINDOW_HOURS = 6;

function resolveIntakeDedupWindowHours(options) {
  if (options?.force === true) return null;
  const raw = options?.dedupActiveFolderWindowHours ?? options?.dedup_active_folder_window_hours;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_INTAKE_DEDUP_WINDOW_HOURS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(24, n) : null;
}

async function executeIntakeRollback(sql, {
  wid, batchDelta, registeredKeywords, intakeBatchId, failedNewbornRunId = null, failureMessage = null
}) {
  let rbRes = null;
  if (batchDelta) {
    rbRes = await rollbackSurgicalIntakeBatch(sql, { batchDelta, failedNewbornRunId });
  } else {
    rbRes = await rollbackIntakeBatchMetadata(sql, {
      workspaceId: wid, keywordIds: registeredKeywords.map((k) => k.id), intakeBatchId, clearTrackedIntakeKey: true,
      ...(failedNewbornRunId !== null ? { newbornRunId: failedNewbornRunId, failureMessage } : {})
    });
  }
  const rolledBack = rbRes?.rolled_back !== false;
  if (!rolledBack) {
    invalidateWorkspaceMutation(wid, { scopes: ALL_INVALIDATE_SCOPES });
  }
  return rolledBack;
}

async function rollbackOrInvalidateIntakeFailure(sql, {
  wid, batchDelta, registeredKeywords, intakeBatchId,
  priorDispatched, workflowFile, failureObj, failedPipeline, dispatchedPipeline, failedNewbornRunId = null, failureMessage = null
}) {
  if (priorDispatched) {
    if (failedNewbornRunId) {
      await markFailedNewbornRun(sql, { workspaceId: wid, newbornRunId: failedNewbornRunId, failureMessage });
    }
    invalidateWorkspaceMutation(wid, { scopes: ALL_INVALIDATE_SCOPES });
    throw buildGitHubDispatchFailureError(failureObj, workflowFile, {
      partialDispatch: true, dispatchedPipelines: [dispatchedPipeline], failedPipeline, intakeBatchId,
      ...(failedNewbornRunId !== null ? { failedNewbornRunId } : {})
    });
  }
  const rolledBack = await executeIntakeRollback(sql, {
    wid, batchDelta, registeredKeywords, intakeBatchId, failedNewbornRunId, failureMessage
  });
  const dispatchErr = buildGitHubDispatchFailureError(failureObj, workflowFile, failedPipeline === 'keyword_fleet'
    ? { partialDispatch: false, dispatchedPipelines: [], failedPipeline, intakeBatchId }
    : undefined);
  if (!rolledBack) dispatchErr.rollback_incomplete = true;
  throw dispatchErr;
}

function attachPreflightWarnings(runObj, preflight) {
  if (preflight.warnings.length > 0 && runObj && typeof runObj === 'object') {
    runObj.preflight_warnings = preflight.warnings;
    runObj.stripped_surfaces = preflight.stripped_surfaces;
  }
}

export async function executeIntakeSerpAndFleetDispatch(sql, {
  useFleetDispatch,
  runExpansion,
  runSerp,
  registeredKeywords,
  batchDelta = null,
  dispatchState = null,
  folderRow,
  folderId,
  wid,
  effectiveSerpTopN,
  kfiOverrideSerpTopN = null,
  intakeBatchId,
  workspaceSettings,
  settingsBundle,
  capsuleMode,
  options,
  expansionSummary,
  stagedNewbornRunId = null
}) {
  const folderMetaPaused = folderRow ? isCampaignFolderMetadataPaused(folderRow.metadata) : false;
  const serpDisabledReason = (folderMetaPaused && folderRow?.serp_crawl_enabled !== false)
    ? 'FOLDER_CRAWLING_PAUSED'
    : 'CAMPAIGN_SERP_CRAWL_DISABLED';

  const serpResults = [];
  if (useFleetDispatch) {
    if ((runExpansion || runSerp) && registeredKeywords.length > 0) {
      const serpDisabled = Boolean(runSerp && folderRow && (folderRow.serp_crawl_enabled === false || folderMetaPaused) && !options.force);
      const expansionPaused = Boolean(runExpansion && folderMetaPaused && !options.force);
      if (serpDisabled) {
        serpResults.push({ skipped: true, reason: serpDisabledReason, folder_id: folderId });
      }
      if (expansionPaused) {
        expansionSummary.dispatched = false;
        expansionSummary.skipped = true;
        expansionSummary.reason = 'FOLDER_CRAWLING_PAUSED';
      }
      const shouldDispatchWorkflow = (runExpansion && !expansionPaused) || (runSerp && !serpDisabled);
      if (shouldDispatchWorkflow) {
        let dispatchRes = null;
        try {
          dispatchRes = await dispatchGitHubWorkflow(options.env, {
            workflowFile: 'keyword-intelligence-velocity.yml',
            allowPat: true,
            timeoutMs: 8000,
            inputs: {
              target_keyword: '',
              intake_batch_id: intakeBatchId,
              folder_id: folderId ? String(folderId) : '',
              workspace_id: String(wid),
              max_serp_pins: kfiOverrideSerpTopN !== null ? String(kfiOverrideSerpTopN) : '',
              enable_serp_harvest: (runSerp && !serpDisabled) ? 'true' : 'false'
            }
          });
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          dispatchRes = {
            ok: false,
            status: err?.status ?? err?.statusCode ?? 502,
            code: err?.code || null,
            error: redactSecrets(err?.message || String(err))
          };
        }
        if (!dispatchRes?.ok) {
          await rollbackOrInvalidateIntakeFailure(sql, {
            wid, batchDelta, registeredKeywords, intakeBatchId,
            priorDispatched: Boolean(dispatchState?.newbornWorkflowDispatched),
            workflowFile: 'keyword-intelligence-velocity.yml',
            failureObj: dispatchRes, failedPipeline: 'keyword_fleet', dispatchedPipeline: 'newborn_fleet',
            failedNewbornRunId: stagedNewbornRunId ?? dispatchState?.stagedNewbornRunId ?? null,
            failureMessage: dispatchRes?.message || dispatchRes?.error || 'Failed to dispatch keyword-intelligence-velocity.yml.'
          });
        }
        if (dispatchState) dispatchState.keywordWorkflowDispatched = true;
        if (runExpansion && !expansionPaused) {
          expansionSummary.dispatched = true;
          expansionSummary.workflow = 'keyword-intelligence-velocity.yml';
          expansionSummary.intake_batch_id = intakeBatchId;
        }
        if (runSerp && !serpDisabled) {
          serpResults.push({
            dispatched: true,
            execution_mode: 'fleet',
            workflow: 'keyword-intelligence-velocity.yml',
            intake_batch_id: intakeBatchId,
            keywords_count: registeredKeywords.length
          });
        }
      }
    }
  } else if (runSerp && registeredKeywords.length > 0) {
    if (folderRow && (folderRow.serp_crawl_enabled === false || folderMetaPaused) && !options.force) {
      serpResults.push({ skipped: true, reason: serpDisabledReason, folder_id: folderId });
    } else {
      const overrideCookie = options.cookie ? String(options.cookie).trim() : '';
      const resolvedCookieObj = overrideCookie
        ? { rawCookie: overrideCookie, hasCookie: overrideCookie.length > 10, decryptFailed: false, source: 'override' }
        : settingsBundle.resolvedCookie;

      for (const kw of registeredKeywords) {
        try {
          const crawlRes = await crawlKeywordSERP(sql, kw.id, {
            cookie: resolvedCookieObj?.rawCookie ?? '',
            ...(overrideCookie
              ? { cookieSource: 'override' }
              : {
                  ...(resolvedCookieObj?.cookieId ? { cookieId: resolvedCookieObj.cookieId } : {}),
                  ...(resolvedCookieObj?.source && resolvedCookieObj.source.startsWith(`workspace:${wid}:pool:`)
                    ? { cookieSource: resolvedCookieObj.source }
                    : {})
                }),
            wsSettings: workspaceSettings,
            resolvedCookie: resolvedCookieObj,
            workspaceId: wid,
            folderId,
            folder_serp_top_n: effectiveSerpTopN,
            folder_pin_graph_rules: folderRow?.pin_graph_rules || {},
            pin_graph_rules: options.pin_graph_rules || {},
            capsule_mode: capsuleMode,
            skip_top_enrich: options.skip_top_enrich === true,
            force: Boolean(options.force),
            authLeaseMode: 'interactive',
            ...(typeof options.fetchUserResourceFn === 'function' ? { fetchUserResourceFn: options.fetchUserResourceFn } : {}),
            ...(options.probeNewCreators !== undefined ? { probeNewCreators: options.probeNewCreators } : {}),
            ...(options.awaitCreatorDiscovery === true || options.await_creator_discovery === true ? { awaitCreatorDiscovery: true } : {}),
            env: options.env || null,
            ctx: options.ctx || null
          });
          serpResults.push({ keyword_id: kw.id, keyword: kw.keyword, ...crawlRes });
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          serpResults.push({
            keyword_id: kw.id,
            keyword: kw.keyword,
            success: false,
            error: redactSecrets(err?.message || String(err))
          });
        }
      }
      if (serpResults.some((r) => r && r.success !== false)) {
        schedulePostCrawlFanout({
          sql,
          env: options.env || null,
          ctx: options.ctx || null,
          workspaceId: wid,
          folderId,
          keywordId: registeredKeywords.length === 1 ? registeredKeywords[0].id : null,
          source: 'intake_direct_serp',
          scopes: ['keywords', 'folders', 'pulse', 'pins', 'domains', 'creators']
        });
      }
    }
  }

  return serpResults;
}

export async function executeIntakeNewbornDispatch(sql, {
  runNewborn,
  registeredKeywords,
  batchDelta = null,
  dispatchState = null,
  folderRow,
  folderId,
  wid,
  cleanKeywords,
  mergedPinGraphRules,
  newbornOverrides: prebuiltOverrides = null,
  newbornPreflight: precomputedPreflight = null,
  intakeBatchId = null,
  clusterId = null,
  chainAfterIntakeBatchId = null,
  useFleetDispatch,
  workspaceSettings,
  settingsBundle,
  options
}) {
  let newbornRun = null;
  let newbornOverrides = prebuiltOverrides;
  if (!newbornOverrides) {
    const intakeSurfaces = buildIntakeSurfaceOverrides(options.surfaces || options.paths);
    const discoveryPatch = {};
    if (intakeSurfaces) discoveryPatch.surfaces = intakeSurfaces;
    if (typeof options.guest_only_discovery === 'boolean') discoveryPatch.guest_only_discovery = options.guest_only_discovery;
    if (options.capsule_mode === 'raw_capsule' || options.capsule_mode === 'smart_compound') discoveryPatch.capsule_mode = options.capsule_mode;
    newbornOverrides = {
      pin_graph_rules: mergedPinGraphRules,
      ...(Object.keys(discoveryPatch).length > 0 ? { discovery: discoveryPatch } : {})
    };
  }
  if (runNewborn && registeredKeywords.length > 0) {
    if (folderRow && isNewbornFolderPaused(folderRow) && !options.force) {
      const nbReason = folderRow.newborn_crawl_enabled === false ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
      newbornRun = { skipped: true, reason: nbReason, folder_id: folderId };
    } else {
      const preflight = precomputedPreflight || await validateNewbornPreflightSurfaces(sql, {
        workspaceId: wid,
        env: options.env || null,
        settingsOverrides: newbornOverrides,
        rawCookieOverride: options.cookie ?? null,
        wsSettings: workspaceSettings,
        resolvedCookie: settingsBundle.resolvedCookie,
        preloadedRow: settingsBundle.newbornSettings
      });
      if (!preflight.ok) {
        newbornRun = {
          skipped: true,
          reason: preflight.error,
          message: preflight.message,
          guest_dead_surfaces: preflight.guest_dead_surfaces || []
        };
      } else if (useFleetDispatch) {
        const handleNewbornFleetFailure = (failureObj, failedRunId) => rollbackOrInvalidateIntakeFailure(sql, {
          wid, batchDelta, registeredKeywords, intakeBatchId,
          priorDispatched: Boolean(dispatchState?.keywordWorkflowDispatched),
          workflowFile: 'newborn-hunter.yml', failureObj,
          failedPipeline: 'newborn_fleet', dispatchedPipeline: 'keyword_fleet',
          failedNewbornRunId: failedRunId,
          failureMessage: failureObj?.message || failureObj?.error || 'Failed to dispatch newborn-hunter.yml.'
        });

        try {
          const dedupWindowHours = resolveIntakeDedupWindowHours(options);
          newbornRun = await createFleetBackedNewbornRun(sql, {
            runType: 'discovery', seedQueries: cleanKeywords, folderId, workspaceId: wid,
            ...(clusterId !== null ? { clusterId } : {}),
            ...(chainAfterIntakeBatchId ? { chainedAfterIntakeBatchId: chainAfterIntakeBatchId } : {}),
            ...(dedupWindowHours !== null ? { dedupActiveFolderWindowHours: dedupWindowHours } : {}),
            settingsOverrides: preflight.sanitized_overrides, env: options.env || null,
            wsSettings: workspaceSettings, verifiedFolder: folderRow,
            force: Boolean(options.force)
          });
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          const isGhFailure = err?.status === 502 || err?.status === 503 || err?.code === 'GITHUB_DISPATCH_FAILED' || err?.code === 'GITHUB_TOKEN_MISSING';
          if (isGhFailure) {
            await handleNewbornFleetFailure(err, err?.run_id ?? null);
          }
          if (dispatchState?.keywordWorkflowDispatched) {
            if (err?.run_id) {
              await markFailedNewbornRun(sql, { workspaceId: wid, newbornRunId: err.run_id, failureMessage: err?.message });
            }
            invalidateWorkspaceMutation(wid, { scopes: ALL_INVALIDATE_SCOPES });
            err.partial_dispatch = true;
            err.dispatched_pipelines = ['keyword_fleet'];
            err.failed_pipeline = 'newborn_fleet';
            if (intakeBatchId) err.intake_batch_id = intakeBatchId;
            throw err;
          }
          const rolledBack = await executeIntakeRollback(sql, {
            wid, batchDelta, registeredKeywords, intakeBatchId,
            failedNewbornRunId: err?.run_id ?? null,
            failureMessage: err?.message || 'Failed to create Newborn Fleet run.'
          });
          if (!rolledBack) err.rollback_incomplete = true;
          throw err;
        }
        if (
          chainAfterIntakeBatchId
          && newbornRun
          && newbornRun.ok === false
          && !newbornRun.skipped
          && newbornRun.error === 'NEWBORN_ACTIVE_RUN_CAP_REACHED'
        ) {
          newbornRun = {
            skipped: true,
            reason: 'newborn_active_run_cap_reached',
            status: 429,
            message: newbornRun.message || 'Newborn active run cap reached; deferred while SERP intake proceeds.',
            ...(newbornRun.active_runs !== undefined ? { active_runs: newbornRun.active_runs, max_active_runs: newbornRun.max_active_runs } : {})
          };
        }
        if (newbornRun && newbornRun.ok === false && !newbornRun.skipped) {
          await handleNewbornFleetFailure(newbornRun, newbornRun.run_id ?? null);
        }
        if (dispatchState && newbornRun && newbornRun.ok !== false && !newbornRun.skipped) {
          if (newbornRun.chained === true || newbornRun.status === 'waiting_for_serp') {
            dispatchState.stagedNewbornRunId = newbornRun.run_id ?? null;
          } else {
            dispatchState.newbornWorkflowDispatched = true;
          }
        }
        attachPreflightWarnings(newbornRun, preflight);
      } else {
        try {
          newbornRun = await runNewbornDiscovery(sql, {
            workspaceId: wid, folderId,
            ...(clusterId !== null ? { clusterId } : {}),
            seedQueries: cleanKeywords,
            pinGraphRules: mergedPinGraphRules, settingsOverrides: preflight.sanitized_overrides,
            env: options.env || null, ctx: options.ctx || null, wsSettings: workspaceSettings,
            resolvedCookie: settingsBundle.resolvedCookie, preloadedRow: settingsBundle.newbornSettings, verifiedFolder: folderRow
          });
          attachPreflightWarnings(newbornRun, preflight);
          if (newbornRun && newbornRun.success !== false) {
            schedulePostCrawlFanout({
              sql, env: options.env || null, ctx: options.ctx || null, workspaceId: wid, folderId,
              source: 'intake_direct_newborn', scopes: ['newborn', 'folders', 'pulse', 'pins']
            });
          }
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          newbornRun = { success: false, error: redactSecrets(err?.message || String(err)) };
        }
      }
    }
  }
  return newbornRun;
}
