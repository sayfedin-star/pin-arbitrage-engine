/**
 * src/modules/keywords/intake-dispatch.mjs
 *
 * Fleet/Direct SERP dispatch and Newborn discovery dispatch execution helpers
 * extracted from `intake-orchestrator.mjs`.
 */

import { isCampaignFolderMetadataPaused, isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import { crawlKeywordSERP } from './serp-crawler.mjs';
import { runNewbornDiscovery } from '../newborn/orchestrator.mjs';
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
  intakeBatchId,
  workspaceSettings,
  settingsBundle,
  relatedPinsStatus,
  capsuleMode,
  options,
  expansionSummary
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
              max_pins: String(effectiveSerpTopN),
              max_serp_pins: String(effectiveSerpTopN),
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
          const anyPriorDispatched = Boolean(dispatchState?.newbornWorkflowDispatched);
          if (anyPriorDispatched) {
            invalidateWorkspaceCaches(wid, {
              scopes: ['keywords', 'folders', 'newborn', 'pulse', 'domains', 'creators', 'search']
            });
          } else {
            if (batchDelta) {
              await rollbackSurgicalIntakeBatch(sql, { batchDelta, failedNewbornRunId: null });
            } else {
              await rollbackIntakeBatchMetadata(sql, {
                workspaceId: wid,
                keywordIds: registeredKeywords.map((k) => k.id),
                intakeBatchId,
                clearTrackedIntakeKey: true
              });
            }
          }
          throw buildGitHubDispatchFailureError(dispatchRes, 'keyword-intelligence-velocity.yml', {
            partialDispatch: anyPriorDispatched,
            dispatchedPipelines: anyPriorDispatched ? ['newborn_fleet'] : [],
            failedPipeline: 'keyword_fleet',
            intakeBatchId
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
            keywords: registeredKeywords.map((k) => k.keyword)
          });
        }
      }
    }
  } else if (runSerp && registeredKeywords.length > 0) {
    if (folderRow && (folderRow.serp_crawl_enabled === false || folderMetaPaused) && !options.force) {
      serpResults.push({ skipped: true, reason: serpDisabledReason, folder_id: folderId });
    } else {
      const resolvedCookieObj = options.cookie
        ? { rawCookie: String(options.cookie).trim(), hasCookie: String(options.cookie).trim().length > 10, decryptFailed: false, source: 'override' }
        : settingsBundle.resolvedCookie;

      for (const kw of registeredKeywords) {
        try {
          const crawlRes = await crawlKeywordSERP(sql, kw.id, {
            cookie: resolvedCookieObj?.rawCookie ?? '',
            wsSettings: workspaceSettings,
            resolvedCookie: resolvedCookieObj,
            workspaceId: wid,
            folderId,
            folder_serp_top_n: effectiveSerpTopN,
            folder_pin_graph_rules: folderRow?.pin_graph_rules || {},
            pin_graph_rules: options.pin_graph_rules || {},
            enable_related_pins: Boolean(relatedPinsStatus.enabled),
            capsule_mode: capsuleMode,
            skip_top_enrich: options.skip_top_enrich === true,
            force: Boolean(options.force),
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
  relatedPinsStatus = null,
  intakeBatchId = null,
  useFleetDispatch,
  workspaceSettings,
  settingsBundle,
  options
}) {
  let newbornRun = null;
  const intakeSurfaces = buildIntakeSurfaceOverrides(options.surfaces || options.paths);
  const enableRelatedPins = Boolean(relatedPinsStatus?.enabled);
  const newbornOverrides = {
    pin_graph_rules: mergedPinGraphRules,
    enable_related_pins: enableRelatedPins,
    ...(intakeSurfaces
      ? {
          discovery: {
            surfaces: intakeSurfaces,
            ...(intakeSurfaces.related_pin_snowball !== undefined
              ? { snowball: { enabled: intakeSurfaces.related_pin_snowball.enabled === true } }
              : {})
          }
        }
      : {})
  };
  if (runNewborn && registeredKeywords.length > 0) {
    if (folderRow && isNewbornFolderPaused(folderRow) && !options.force) {
      const nbReason = folderRow.newborn_crawl_enabled === false ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
      newbornRun = { skipped: true, reason: nbReason, folder_id: folderId };
    } else {
      const preflight = await validateNewbornPreflightSurfaces(sql, {
        workspaceId: wid,
        env: options.env || null,
        settingsOverrides: newbornOverrides,
        isSnowball: false,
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
        const keywordAlreadyDispatched = Boolean(dispatchState?.keywordWorkflowDispatched);
        const handleNewbornFleetFailure = async (failureObj, failedRunId) => {
          const failureMsg = failureObj?.message || failureObj?.error || 'Failed to dispatch newborn-hunter.yml.';
          if (keywordAlreadyDispatched) {
            await markFailedNewbornRun(sql, {
              workspaceId: wid,
              newbornRunId: failedRunId,
              failureMessage: failureMsg
            });
            invalidateWorkspaceCaches(wid, {
              scopes: ['keywords', 'folders', 'newborn', 'pulse', 'domains', 'creators', 'search']
            });
            throw buildGitHubDispatchFailureError(failureObj, 'newborn-hunter.yml', {
              partialDispatch: true,
              dispatchedPipelines: ['keyword_fleet'],
              failedPipeline: 'newborn_fleet',
              intakeBatchId,
              failedNewbornRunId: failedRunId
            });
          }
          if (batchDelta) {
            await rollbackSurgicalIntakeBatch(sql, {
              batchDelta,
              failedNewbornRunId: failedRunId
            });
          } else {
            await rollbackIntakeBatchMetadata(sql, {
              workspaceId: wid,
              keywordIds: registeredKeywords.map((k) => k.id),
              intakeBatchId,
              clearTrackedIntakeKey: true,
              newbornRunId: failedRunId,
              failureMessage: failureMsg
            });
          }
          throw buildGitHubDispatchFailureError(failureObj, 'newborn-hunter.yml');
        };

        try {
          newbornRun = await createFleetBackedNewbornRun(sql, {
            runType: 'discovery',
            seedQueries: cleanKeywords,
            folderId,
            workspaceId: wid,
            settingsOverrides: preflight.sanitized_overrides,
            env: options.env || null,
            wsSettings: workspaceSettings,
            verifiedFolder: folderRow
          });
        } catch (err) {
          if (isFatalPgSqlError(err)) throw err;
          if (err?.status === 502 || err?.status === 503 || err?.code === 'GITHUB_DISPATCH_FAILED' || err?.code === 'GITHUB_TOKEN_MISSING') {
            await handleNewbornFleetFailure(err, err?.run_id ?? null);
          }
          newbornRun = { success: false, execution_mode: 'fleet', error: redactSecrets(err?.message || String(err)) };
        }
        if (newbornRun && newbornRun.ok === false && !newbornRun.skipped) {
          await handleNewbornFleetFailure(newbornRun, newbornRun.run_id ?? null);
        }
        if (dispatchState && newbornRun && newbornRun.ok !== false && !newbornRun.skipped) {
          dispatchState.newbornWorkflowDispatched = true;
        }
        if (preflight.warnings.length > 0 && newbornRun && typeof newbornRun === 'object') {
          newbornRun.preflight_warnings = preflight.warnings;
          newbornRun.stripped_surfaces = preflight.stripped_surfaces;
        }
      } else {
        try {
          newbornRun = await runNewbornDiscovery(sql, {
            workspaceId: wid,
            folderId,
            seedQueries: cleanKeywords,
            enableRelatedPins,
            pinGraphRules: mergedPinGraphRules,
            settingsOverrides: preflight.sanitized_overrides,
            env: options.env || null,
            ctx: options.ctx || null,
            wsSettings: workspaceSettings,
            resolvedCookie: settingsBundle.resolvedCookie,
            preloadedRow: settingsBundle.newbornSettings,
            verifiedFolder: folderRow
          });
          if (preflight.warnings.length > 0 && newbornRun && typeof newbornRun === 'object') {
            newbornRun.preflight_warnings = preflight.warnings;
            newbornRun.stripped_surfaces = preflight.stripped_surfaces;
          }
          if (newbornRun && newbornRun.success !== false) {
            schedulePostCrawlFanout({
              sql,
              env: options.env || null,
              ctx: options.ctx || null,
              workspaceId: wid,
              folderId,
              source: 'intake_direct_newborn',
              scopes: ['newborn', 'folders', 'pulse', 'pins']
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
