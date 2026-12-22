/**
 * src/modules/keywords/intake-orchestrator.mjs
 *
 * Modular Keyword Intake Orchestrator (`POST /api/keywords/intake`, `<= 185 NL`).
 * Delegates pre-TX validation/preflight to `intake-prepare.mjs`, direct expansion to
 * `intake-direct-expansion.mjs`, Fleet/SERP/Newborn dispatch to `intake-dispatch.mjs`,
 * and `< 65 KiB` wire projection to `intake-wire.mjs`.
 */

import { runInRetryableTx } from '../../db/client.mjs';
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
    effectiveSerpTopN, kfiOverrideSerpTopN, mergedPinGraphRules, capsuleMode,
    useFleetDispatch, serpBlockedByFolder, expansionBlockedByFolder, newbornBlockedByFolder,
    newbornOverrides, newbornPreflight, category, shouldPrepareFleetBatch, intakeBatchId,
    intakePatch, intakeBatchMeta
  } = prep;

  const { folderId: preTxFolderId, folderRow: preTxFolderRow } = prep;

  const {
    registeredKeywords,
    folderId,
    folderRow,
    createdNewFolder
  } = await runInRetryableTx(sql, async (tx) => {
    let txFolderId = preTxFolderId;
    let txFolderRow = preTxFolderRow;
    let txCreatedNewFolder = false;
    let txStampedSourceClusterFolder = null;

    if (txFolderId === null && cleanNewFolderName) {
      const folderRes = await findOrCreateCampaignFolderTx(tx, {
        ...(createFolderSpec || {}),
        workspaceId: wid,
        name: cleanNewFolderName,
        sourceClusterId,
        strictCreate
      });
      txFolderRow = folderRes.folder;
      txFolderId = Number(txFolderRow.id);
      txCreatedNewFolder = folderRes.created;
    } else if (txFolderId !== null && sourceClusterId !== null && txFolderRow && txFolderRow.source_cluster_id == null) {
      const stamped = await tx`
        UPDATE keyword_folders
        SET source_cluster_id = ${sourceClusterId}, updated_at = NOW()
        WHERE id = ${txFolderId} AND workspace_id = ${wid} AND source_cluster_id IS NULL
        RETURNING id;
      `;
      if (Array.isArray(stamped) && stamped.length > 0) {
        txStampedSourceClusterFolder = { folderId: txFolderId, sourceClusterId };
      }
      txFolderRow = { ...txFolderRow, source_cluster_id: sourceClusterId };
    }

    const effectiveBatchMeta = shouldPrepareFleetBatch && intakeBatchMeta
      ? { ...intakeBatchMeta, folder_id: txFolderId }
      : null;

    const registered = await batchRegisterKeywords(tx, {
      keywords: cleanKeywords,
      category,
      country: safeCountry,
      target_pin_count: kfiOverrideSerpTopN,
      workspaceId: wid,
      folderId: txFolderId,
      intakeBatchId,
      intakeBatchMeta: effectiveBatchMeta,
      trackedIntakePatch: intakePatch,
      verifiedFolder: txFolderRow,
      clusterId: sourceClusterId
    });
    const expLinkRes = await linkKeywordExpansionsOnIntakeTx(tx, {
      workspaceId: wid,
      folderId: txFolderId,
      clusterId: sourceClusterId,
      registeredKeywords: registered
    });
    if (registered?.batchDelta) {
      registered.batchDelta.createdFolderId = txCreatedNewFolder ? txFolderId : null;
      registered.batchDelta.priorKeywordExpansions = expLinkRes?.priorExpansions || [];
      registered.batchDelta.stampedSourceClusterFolder = txStampedSourceClusterFolder;
    }
    return {
      registeredKeywords: registered,
      folderId: txFolderId,
      folderRow: txFolderRow,
      createdNewFolder: txCreatedNewFolder
    };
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
    pin_graph_rules: mergedPinGraphRules
  }, { registeredKeywords });
}
