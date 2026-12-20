/**
 * src/modules/keywords/intake-orchestrator.mjs
 *
 * Modular Keyword Intake Orchestrator (`POST /api/keywords/intake`, `<= 185 NL`).
 * Delegates pre-TX validation/preflight to `intake-prepare.mjs`, direct expansion to
 * `intake-direct-expansion.mjs`, Fleet/SERP/Newborn dispatch to `intake-dispatch.mjs`,
 * and `< 65 KiB` wire projection to `intake-wire.mjs`.
 */

import { runInTx } from '../../db/client.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { invalidateWorkspaceCache } from '../workspaces/context.mjs';
import { batchRegisterKeywords } from './settings.mjs';
import { findOrCreateCampaignFolderTx } from './intake-helpers.mjs';
import { linkKeywordExpansionsOnIntakeTx } from './intake-folder-tx.mjs';
import { prepareModularKeywordIntake } from './intake-prepare.mjs';
import { executeDirectIntakeExpansion } from './intake-direct-expansion.mjs';
import {
  executeIntakeSerpAndFleetDispatch,
  executeIntakeNewbornDispatch
} from './intake-dispatch.mjs';
import { formatIntakeWireResponse } from './intake-wire.mjs';

/**
 * Executes modular keyword intake for a workspace / campaign folder.
 */
export async function runModularKeywordIntake(sql, options = {}) {
  const prep = await prepareModularKeywordIntake(sql, options);
  const {
    wid, cleanKeywords, safeCountry, cleanNewFolderName, createFolderSpec, sourceClusterId, strictCreate,
    runExpansion, expandKeywords, runSerp, runNewborn, settingsBundle, workspaceSettings,
    effectiveSerpTopN, kfiOverrideSerpTopN, mergedPinGraphRules, relatedPinsStatus, capsuleMode,
    useFleetDispatch, serpBlockedByFolder, expansionBlockedByFolder, newbornBlockedByFolder,
    newbornOverrides, newbornPreflight, category, shouldPrepareFleetBatch, intakeBatchId,
    intakePatch, intakeBatchMeta
  } = prep;

  let { folderId, folderRow } = prep;
  let createdNewFolder = false;
  let stampedSourceClusterFolder = null;

  const registeredKeywords = await runInTx(sql, async (tx) => {
    if (folderId === null && cleanNewFolderName) {
      const folderRes = await findOrCreateCampaignFolderTx(tx, {
        ...(createFolderSpec || {}),
        workspaceId: wid,
        name: cleanNewFolderName,
        sourceClusterId,
        strictCreate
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

    const effectiveBatchMeta = shouldPrepareFleetBatch && intakeBatchMeta
      ? { ...intakeBatchMeta, folder_id: folderId }
      : null;

    const registered = await batchRegisterKeywords(tx, {
      keywords: cleanKeywords,
      category,
      country: safeCountry,
      target_pin_count: kfiOverrideSerpTopN,
      workspaceId: wid,
      folderId,
      intakeBatchId,
      intakeBatchMeta: effectiveBatchMeta,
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

  const expansionSummary = await executeDirectIntakeExpansion(sql, {
    runExpansion,
    useFleetDispatch,
    expansionBlockedByFolder,
    registeredKeywords,
    expandKeywords,
    wid,
    folderId,
    sourceClusterId,
    safeCountry,
    options
  });

  const batchDelta = registeredKeywords?.batchDelta || null;
  const dispatchState = {
    keywordWorkflowDispatched: false,
    newbornWorkflowDispatched: false,
    stagedNewbornRunId: null
  };
  const serpWillDispatchFleet = Boolean(useFleetDispatch && runSerp && !serpBlockedByFolder && registeredKeywords.length > 0 && intakeBatchId);
  const shouldChainNewbornAfterSerp = Boolean(serpWillDispatchFleet && runNewborn && !newbornBlockedByFolder && newbornPreflight?.ok !== false);

  const newbornDispatchArgs = {
    runNewborn, registeredKeywords, batchDelta, dispatchState, folderRow, folderId, wid,
    cleanKeywords, mergedPinGraphRules, newbornOverrides, newbornPreflight, intakeBatchId,
    clusterId: sourceClusterId,
    chainAfterIntakeBatchId: shouldChainNewbornAfterSerp ? intakeBatchId : null,
    useFleetDispatch, workspaceSettings, settingsBundle, options
  };
  const serpDispatchArgs = {
    useFleetDispatch, runExpansion, runSerp, registeredKeywords, batchDelta, dispatchState,
    folderRow, folderId, wid, effectiveSerpTopN, kfiOverrideSerpTopN, intakeBatchId,
    workspaceSettings, settingsBundle, capsuleMode, options, expansionSummary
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

  return formatIntakeWireResponse({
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
  }, { registeredKeywords });
}
