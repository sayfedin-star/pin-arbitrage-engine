/**
 * src/modules/keywords/intake-orchestrator.mjs
 *
 * Modular Keyword Intake Orchestrator (`POST /api/keywords/intake`, `< 500 LOC`).
 * Coordinates keyword registration, campaign linking, 4-source zero-cookie expansion
 * (`typeahead`, `interest`, `trends` -> `keyword_expansions` & `trends_cache`),
 * optional SERP crawl (with post-SERP Newborn Dual Capture + Creator auto-enrollment +
 * Smart Related Pins auto-trigger), and optional Newborn discovery run.
 */

import { Semaphore } from '../../utils.mjs';
import { runInTx } from '../../db/client.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle,
  parsePositiveWorkspaceId,
  buildRelatedPinsStatus,
  invalidateWorkspaceCache
} from '../workspaces/context.mjs';
import { mergeCampaignPinGraphRules } from '../related-pins/rule-evaluator.mjs';
import { batchRegisterKeywords, clampSerpTopN } from './settings.mjs';
import { fetchKeywordTypeahead } from './typeahead.mjs';
import {
  normalizeTrendCountry,
  fetchPinterestInterestVolume,
  fetchPinterestTrends
} from './trends-service.mjs';
import {
  persistTypeaheadExpansions,
  persistInterestExpansions
} from './expansion-engine.mjs';
import { assertGitHubDispatchPreflight } from '../../http/github-workflow-preflight.mjs';
import { isCampaignFolderMetadataPaused, isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { checkPinterestCircuitBreaker, createHttpError } from '../../http/security-and-response.mjs';
import {
  normalizeIntakeKeywordList,
  generateIntakeBatchId,
  resolveEnabledOverride,
  parseCampaignSelectionInputs,
  createCampaignRequiredError,
  findCampaignFolderByName,
  findOrCreateCampaignFolderTx
} from './intake-helpers.mjs';
import { linkKeywordExpansionsOnIntakeTx } from './intake-folder-tx.mjs';
import { assertClusterInWorkspace } from '../newborn/run-queue-state.mjs';
import {
  executeIntakeSerpAndFleetDispatch,
  executeIntakeNewbornDispatch
} from './intake-dispatch.mjs';

function parseIntakeBooleanFlag(val, defaultVal = true) {
  if (val === undefined || val === null) return defaultVal;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (!lower) return defaultVal;
    if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
    if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
  }
  return Boolean(val);
}

/**
 * Executes modular keyword intake for a workspace / campaign folder.
 */
export async function runModularKeywordIntake(sql, options = {}) {
  if (!sql) throw createHttpError(400, 'Database connection is required for keyword intake.', { code: 'DB_UNAVAILABLE' });
  const wid = parsePositiveWorkspaceId(options.workspaceId ?? options.workspace_id) || DEFAULT_WORKSPACE_ID;

  const cleanKeywords = normalizeIntakeKeywordList(options);
  if (cleanKeywords.length === 0) {
    throw createHttpError(400, 'At least one keyword (min 2 chars) is required in keywords, keyword, or seed_keyword.', { code: 'BAD_REQUEST' });
  }

  const hasExplicitCountry = options.country !== undefined && options.country !== null && String(options.country).trim() !== '';
  const explicitCountry = hasExplicitCountry ? normalizeTrendCountry(options.country, { defaultCountry: null }) : null;
  if (hasExplicitCountry && !explicitCountry) {
    throw createHttpError(400, 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).', { code: 'BAD_REQUEST' });
  }

  const { parsedFolderId, cleanNewFolderName, createFolderSpec, sourceClusterId } = parseCampaignSelectionInputs(options);
  if (!parsedFolderId && !cleanNewFolderName) {
    throw createCampaignRequiredError('Campaign selection is required: provide a valid folder_id, create_folder, or a non-empty new_folder_name.');
  }
  const sourceClusterRow = sourceClusterId !== null
    ? await assertClusterInWorkspace(sql, sourceClusterId, wid)
    : null;
  const safeCountry = explicitCountry || normalizeTrendCountry(sourceClusterRow?.country, { defaultCountry: 'US' }) || 'US';
  let folderId = null;
  let folderRow = null;
  if (parsedFolderId !== null) {
    folderRow = await assertFolderInWorkspace(sql, parsedFolderId, wid);
    folderId = Number(folderRow.id);
  } else if (cleanNewFolderName) {
    const existingFolder = await findCampaignFolderByName(sql, wid, cleanNewFolderName);
    if (existingFolder?.id) {
      folderRow = existingFolder;
      folderId = Number(existingFolder.id);
    }
  }

  const runExpansion = parseIntakeBooleanFlag(options.run_expansion, true);
  const rawSerpToggle = options.run_serp !== undefined
    ? options.run_serp
    : options.crawl_serp;
  const defaultSerpOn = folderRow
    ? folderRow.serp_crawl_enabled !== false
    : (createFolderSpec ? createFolderSpec.serp_crawl_enabled !== false : true);
  const runSerp = parseIntakeBooleanFlag(rawSerpToggle, defaultSerpOn);
  const rawNewbornToggle = options.extract_newborn_pins !== undefined
    ? options.extract_newborn_pins
    : options.run_newborn;
  const defaultNewbornOn = folderRow
    ? folderRow.newborn_crawl_enabled !== false
    : (createFolderSpec ? createFolderSpec.newborn_crawl_enabled !== false : true);
  const runNewborn = parseIntakeBooleanFlag(rawNewbornToggle, defaultNewbornOn);

  const settingsBundle = await getWorkspaceSettingsBundle(sql, wid, {
    includeNewborn: Boolean(runNewborn),
    includeCookieEnc: Boolean((runSerp || runNewborn) && !options.cookie),
    env: options.env || null
  });
  const workspaceSettings = settingsBundle.wsSettings;
  const wsDefaultTopN = clampSerpTopN(workspaceSettings?.default_serp_top_n, 25);
  const explicitTopN = options.serp_top_n ?? options.target_pin_count ?? options.max_serp_pins ?? null;
  if (explicitTopN !== null && explicitTopN !== '' && typeof explicitTopN !== 'number' && typeof explicitTopN !== 'string') {
    throw createHttpError(400, 'serp_top_n must be a positive number.', { code: 'BAD_REQUEST' });
  }
  const effectiveSerpTopN = clampSerpTopN(
    explicitTopN ?? folderRow?.serp_top_n ?? createFolderSpec?.serp_top_n ?? wsDefaultTopN,
    wsDefaultTopN
  );

  const mergedPinGraphRules = mergeCampaignPinGraphRules(
    workspaceSettings?.pin_graph_rules || {},
    folderRow?.pin_graph_rules || createFolderSpec?.pin_graph_rules || {},
    options.pin_graph_rules || {}
  );
  const enabledOverride = resolveEnabledOverride(options.enable_related_pins);
  const relatedPinsStatus = buildRelatedPinsStatus(mergedPinGraphRules, { enabledOverride });
  if (options.capsule_mode !== undefined && options.capsule_mode !== null && typeof options.capsule_mode !== 'string') {
    throw createHttpError(400, 'capsule_mode must be a string.', { code: 'BAD_REQUEST' });
  }
  const wsDefaultCapsuleMode = workspaceSettings?.default_capsule_mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
  const rawCapsuleMode = typeof options.capsule_mode === 'string' ? options.capsule_mode.trim().toLowerCase() : '';
  const capsuleMode = rawCapsuleMode === 'raw_capsule' ? 'raw_capsule' : (rawCapsuleMode === 'smart_compound' ? 'smart_compound' : wsDefaultCapsuleMode);

  const rawExec = options.execution_mode ?? options.executionMode;
  if (rawExec !== undefined && rawExec !== null && typeof rawExec !== 'string') {
    throw createHttpError(400, 'execution_mode must be a string.', { code: 'BAD_REQUEST' });
  }
  const effectiveExecMode = String(rawExec ?? workspaceSettings?.execution_mode ?? 'fleet').trim().toLowerCase();
  const useFleetDispatch = effectiveExecMode !== 'direct';

  const folderMetaPaused = folderRow ? isCampaignFolderMetadataPaused(folderRow.metadata) : false;
  const serpBlockedByFolder = Boolean(runSerp && folderRow && (folderRow.serp_crawl_enabled === false || folderMetaPaused) && !options.force);
  const expansionBlockedByFolder = Boolean(runExpansion && folderMetaPaused && !options.force);
  const newbornBlockedByFolder = Boolean(runNewborn && folderRow && isNewbornFolderPaused(folderRow) && !options.force);
  const willDispatchKeywordWorkflow = Boolean(useFleetDispatch && ((runExpansion && !expansionBlockedByFolder) || (runSerp && !serpBlockedByFolder)));
  const willDispatchNewbornWorkflow = Boolean(useFleetDispatch && runNewborn && !newbornBlockedByFolder);

  if (willDispatchKeywordWorkflow || willDispatchNewbornWorkflow) {
    assertGitHubDispatchPreflight(options.env || {}, { allowPat: true });
  }

  if (!useFleetDispatch && (runExpansion || runSerp || runNewborn)) {
    const cb = await checkPinterestCircuitBreaker(options.env || {});
    if (cb?.active) {
      const err = new Error(`Pinterest rate-limit circuit breaker is active. Operations cooling down for ${cb.remaining_seconds}s.`);
      err.status = 429;
      err.code = 'PINTEREST_RATE_LIMITED';
      err.retryAfter = cb.remaining_seconds;
      err.reason = cb.reason;
      throw err;
    }
  }

  if (options.category !== undefined && options.category !== null && typeof options.category !== 'string') {
    throw createHttpError(400, 'category must be a string.', { code: 'BAD_REQUEST' });
  }
  const category = String(options.category || 'General').trim() || 'General';
  const shouldPrepareFleetBatch = Boolean(willDispatchKeywordWorkflow);
  const intakeBatchId = shouldPrepareFleetBatch ? generateIntakeBatchId(wid) : null;
  const intakePatch = shouldPrepareFleetBatch
    ? { [`intake_ws_${wid}`]: { country: safeCountry, run_expansion: Boolean(runExpansion) } }
    : null;
  let createdNewFolder = false;
  let stampedSourceClusterFolder = null;
  const registeredKeywords = await runInTx(sql, async (tx) => {
    if (folderId === null && cleanNewFolderName) {
      const folderRes = await findOrCreateCampaignFolderTx(tx, {
        ...(createFolderSpec || {}),
        workspaceId: wid,
        name: cleanNewFolderName,
        sourceClusterId
      });
      folderRow = folderRes.folder;
      folderId = Number(folderRow.id);
      createdNewFolder = folderRes.created;
    } else if (folderId !== null && sourceClusterId !== null && folderRow && folderRow.source_cluster_id == null) {
      const stamped = await tx`
        UPDATE keyword_folders
        SET source_cluster_id = ${sourceClusterId}, updated_at = NOW()
        WHERE id = ${folderId} AND workspace_id = ${wid} AND source_cluster_id IS NULL
        RETURNING id;
      `;
      if (Array.isArray(stamped) && stamped.length > 0) {
        stampedSourceClusterFolder = { folderId, sourceClusterId };
      }
      folderRow = { ...folderRow, source_cluster_id: sourceClusterId };
    }
    const registered = await batchRegisterKeywords(tx, {
      keywords: cleanKeywords,
      category,
      country: safeCountry,
      target_pin_count: effectiveSerpTopN,
      workspaceId: wid,
      folderId,
      intakeBatchId,
      intakeBatchMeta: shouldPrepareFleetBatch
        ? { country: safeCountry, run_expansion: Boolean(runExpansion), folder_id: folderId, serp_top_n: effectiveSerpTopN }
        : null,
      trackedIntakePatch: intakePatch,
      verifiedFolder: folderRow,
      clusterId: sourceClusterId
    });
    const expLinkRes = await linkKeywordExpansionsOnIntakeTx(tx, {
      workspaceId: wid,
      folderId,
      clusterId: sourceClusterId,
      registeredKeywords: registered
    });
    if (registered?.batchDelta) {
      registered.batchDelta.createdFolderId = createdNewFolder ? folderId : null;
      registered.batchDelta.priorKeywordExpansions = expLinkRes?.priorExpansions || [];
      registered.batchDelta.stampedSourceClusterFolder = stampedSourceClusterFolder;
    }
    return registered;
  });
  if (createdNewFolder && folderId) {
    invalidateFolderCache(folderId, wid);
    invalidateWorkspaceCache(sql);
  }

  const linkedToFolderCount = folderId ? registeredKeywords.length : 0;

  const expansionSummary = {
    enabled: runExpansion,
    execution_mode: useFleetDispatch ? 'fleet' : 'direct',
    typeahead_upserted: 0,
    interest_upserted: 0,
    trends_fetched: 0,
    trends_upserted: 0,
    total_upserted: 0,
    errors: []
  };

  if (!useFleetDispatch && runExpansion && registeredKeywords.length > 0) {
    if (expansionBlockedByFolder) {
      expansionSummary.skipped = true;
      expansionSummary.reason = 'FOLDER_CRAWLING_PAUSED';
    } else {
      const expSem = new Semaphore(3);
      const expansionOpts = typeof options.run_expansion === 'object' && options.run_expansion !== null
        ? options.run_expansion
        : {};
      const doTypeahead = expansionOpts.typeahead !== false;
      const doInterest = expansionOpts.interest !== false;
      const doTrends = expansionOpts.trends !== false;

      await Promise.allSettled(registeredKeywords.map((kw) => expSem.run(async () => {
        if (doTypeahead) {
          try {
            const taRes = await fetchKeywordTypeahead(kw.keyword);
            if (taRes?.success && Array.isArray(taRes.suggestions) && taRes.suggestions.length > 0) {
              const up = await persistTypeaheadExpansions(sql, {
                workspaceId: wid,
                folderId,
                seedKeywordId: kw.id,
                seedTerm: kw.keyword,
                suggestions: taRes.suggestions,
                country: safeCountry
              });
              expansionSummary.typeahead_upserted += Number(up?.upserted_count || 0);
            }
          } catch (err) {
            expansionSummary.errors.push(`typeahead:${kw.keyword}:${err?.message || err}`);
          }
        }

        if (doInterest) {
          try {
            const intRes = await fetchPinterestInterestVolume(kw.keyword, {
              sql,
              workspaceId: wid,
              folderId,
              clusterId: sourceClusterId,
              seedKeywordId: kw.id,
              country: safeCountry,
              persistExpansions: false
            });
            if (intRes && (Array.isArray(intRes.seo_related_objects) || Array.isArray(intRes.seo_related_interests) || Array.isArray(intRes.ideas_pivots))) {
              const up = await persistInterestExpansions(sql, {
                workspaceId: wid,
                folderId,
                clusterId: sourceClusterId,
                seedKeywordId: kw.id,
                seedTerm: kw.keyword,
                relatedInterests: intRes.seo_related_objects || intRes.seo_related_interests || [],
                ideasPivots: (intRes.ideas_pivots || []).map((p) => ({ name: p.full_name || p.label, id: p.id, url: p.url })),
                country: safeCountry
              });
              expansionSummary.interest_upserted += Number(up?.upserted_count || 0);
            }
          } catch (err) {
            expansionSummary.errors.push(`interest:${kw.keyword}:${err?.message || err}`);
          }
        }

        if (doTrends) {
          try {
            const trRes = await fetchPinterestTrends(kw.keyword, safeCountry, Boolean(options.force), {
              sql,
              workspaceId: wid,
              folderId,
              seedKeywordId: kw.id
            });
            if (trRes?.success) {
              expansionSummary.trends_fetched += 1;
              expansionSummary.trends_upserted += Number(trRes.expansions_upserted || 0);
            }
          } catch (err) {
            expansionSummary.errors.push(`trends:${kw.keyword}:${err?.message || err}`);
          }
        }
      })));
      expansionSummary.total_upserted =
        expansionSummary.typeahead_upserted +
        expansionSummary.interest_upserted +
        expansionSummary.trends_upserted;
    }
  }

  const batchDelta = registeredKeywords?.batchDelta || null;
  const dispatchState = {
    keywordWorkflowDispatched: false,
    newbornWorkflowDispatched: false,
    stagedNewbornRunId: null
  };
  const serpWillDispatchFleet = Boolean(useFleetDispatch && runSerp && !serpBlockedByFolder && registeredKeywords.length > 0 && intakeBatchId);
  const shouldChainNewbornAfterSerp = Boolean(serpWillDispatchFleet && runNewborn && !newbornBlockedByFolder);

  const newbornDispatchArgs = {
    runNewborn, registeredKeywords, batchDelta, dispatchState, folderRow, folderId, wid,
    cleanKeywords, mergedPinGraphRules, relatedPinsStatus, intakeBatchId,
    clusterId: sourceClusterId,
    chainAfterIntakeBatchId: shouldChainNewbornAfterSerp ? intakeBatchId : null,
    useFleetDispatch, workspaceSettings, settingsBundle, options
  };
  const serpDispatchArgs = {
    useFleetDispatch, runExpansion, runSerp, registeredKeywords, batchDelta, dispatchState,
    folderRow, folderId, wid, effectiveSerpTopN, intakeBatchId,
    workspaceSettings, settingsBundle, relatedPinsStatus, capsuleMode, options, expansionSummary
  };

  let serpResults;
  let newbornRun;
  if (shouldChainNewbornAfterSerp) {
    newbornRun = await executeIntakeNewbornDispatch(sql, newbornDispatchArgs);
    serpResults = await executeIntakeSerpAndFleetDispatch(sql, {
      ...serpDispatchArgs,
      stagedNewbornRunId: newbornRun?.run_id ?? dispatchState.stagedNewbornRunId ?? null
    });
  } else {
    serpResults = await executeIntakeSerpAndFleetDispatch(sql, serpDispatchArgs);
    newbornRun = await executeIntakeNewbornDispatch(sql, newbornDispatchArgs);
  }

  return {
    success: true,
    workspace_id: wid,
    folder_id: folderId,
    folder_created: createdNewFolder,
    ...(sourceClusterId !== null ? { source_cluster_id: sourceClusterId } : {}),
    intake_batch_id: intakeBatchId,
    execution_mode: useFleetDispatch ? 'fleet' : 'direct',
    effective_serp_top_n: effectiveSerpTopN,
    country: safeCountry,
    capsule_mode: capsuleMode,
    keywords: registeredKeywords,
    linked_to_folder_count: linkedToFolderCount,
    expansions_summary: expansionSummary,
    serp_results: serpResults,
    newborn_run: newbornRun,
    related_pins_status: relatedPinsStatus
  };
}
