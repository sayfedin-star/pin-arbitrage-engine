/**
 * src/modules/keywords/intake-dispatch.mjs
 *
 * Fleet/Direct SERP dispatch and Newborn discovery dispatch execution helpers
 * extracted from `intake-orchestrator.mjs`.
 */

import { isCampaignFolderMetadataPaused, isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { crawlKeywordSERP } from './serp-crawler.mjs';
import { runNewbornDiscovery } from '../newborn/orchestrator.mjs';
import { createFleetBackedNewbornRun } from '../newborn/run-queue-fleet.mjs';
import { validateNewbornPreflightSurfaces } from '../newborn/rehunt-scheduler.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';
import { buildIntakeSurfaceOverrides } from './intake-helpers.mjs';

export async function executeIntakeSerpAndFleetDispatch(sql, {
  useFleetDispatch,
  runExpansion,
  runSerp,
  registeredKeywords,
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
        const dispatchRes = await dispatchGitHubWorkflow(options.env, {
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
        if (runExpansion && !expansionPaused) {
          expansionSummary.dispatched = Boolean(dispatchRes?.ok);
          expansionSummary.workflow = 'keyword-intelligence-velocity.yml';
          expansionSummary.intake_batch_id = intakeBatchId;
          if (!dispatchRes?.ok) expansionSummary.errors.push(dispatchRes?.error || 'WORKFLOW_DISPATCH_FAILED');
        }
        if (runSerp && !serpDisabled) {
          serpResults.push({
            dispatched: Boolean(dispatchRes?.ok),
            execution_mode: 'fleet',
            workflow: 'keyword-intelligence-velocity.yml',
            intake_batch_id: intakeBatchId,
            keywords: registeredKeywords.map((k) => k.keyword),
            ...(dispatchRes?.ok ? {} : { error: dispatchRes?.error || 'WORKFLOW_DISPATCH_FAILED' })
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
            env: options.env || null,
            ctx: options.ctx || null
          });
          serpResults.push({ keyword_id: kw.id, keyword: kw.keyword, ...crawlRes });
        } catch (err) {
          serpResults.push({ keyword_id: kw.id, keyword: kw.keyword, success: false, error: err?.message || String(err) });
        }
      }
    }
  }

  return serpResults;
}

export async function executeIntakeNewbornDispatch(sql, {
  runNewborn,
  registeredKeywords,
  folderRow,
  folderId,
  wid,
  cleanKeywords,
  mergedPinGraphRules,
  useFleetDispatch,
  workspaceSettings,
  settingsBundle,
  options
}) {
  let newbornRun = null;
  const intakeSurfaces = buildIntakeSurfaceOverrides(options.surfaces || options.paths);
  const newbornOverrides = {
    pin_graph_rules: mergedPinGraphRules,
    enable_related_pins: false,
    discovery: {
      surfaces: {
        ...(intakeSurfaces || {}),
        related_pin_snowball: { enabled: false }
      },
      snowball: { enabled: false, max_hops: 0 }
    }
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
          if (preflight.warnings.length > 0 && newbornRun && typeof newbornRun === 'object') {
            newbornRun.preflight_warnings = preflight.warnings;
            newbornRun.stripped_surfaces = preflight.stripped_surfaces;
          }
        } catch (err) {
          newbornRun = { success: false, execution_mode: 'fleet', error: err?.message || String(err) };
        }
      } else {
        try {
          newbornRun = await runNewbornDiscovery(sql, {
            workspaceId: wid,
            folderId,
            seedQueries: cleanKeywords,
            enableRelatedPins: false,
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
        } catch (err) {
          newbornRun = { success: false, error: err?.message || String(err) };
        }
      }
    }
  }
  return newbornRun;
}
