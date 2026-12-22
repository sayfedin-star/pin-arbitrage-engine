/**
 * scripts/lib/keyword-fleet-consolidate.mjs
 *
 * Stage 2 Fleet Velocity, Hub Summary Pre-Warm, Bounded Phase-1B Resume Evaluation
 * & Executive Report Consolidator (retention pruning & ANALYZE live in Stage 6 `maintenance-retention.mjs`).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactCredentialSecrets } from '../../src/lib/ci-redaction.mjs';
import { linkEligibleSerpCreatorsToFoldersSql } from '../../src/modules/keywords/folders-creators-discovery.mjs';
import { refreshFolderSummaryStats } from '../../src/modules/keywords/folder-summary-stats.mjs';
import { validateIntakeBatchId } from '../../src/modules/keywords/intake-helpers.mjs';
import { isWildcardTarget } from './fleet-matrix.mjs';
import { appendStepSummary, writeGitHubOutput } from './fleet-runner.mjs';
import { parseOptionalWorkspaceId } from './keyword-fleet-dispatch-queries.mjs';
import {
  loadDailyPulseManifestSnapshot,
  evaluateAndDispatchDailyPulseResume
} from './keyword-fleet-manifest.mjs';
import {
  refreshRollingWindowGainsBatch,
  pruneConsumedAndExpiredIntakeMetadata
} from './keyword-fleet-gains.mjs';
import {
  consolidateFolderCluster,
  consolidateSingleKeyword,
  consolidateGlobalBroadcast
} from './keyword-fleet-consolidate-modes.mjs';

export { refreshRollingWindowGainsBatch };

/**
 * Stage 2: Fleet Velocity & Report Consolidation Engine
 */
export async function runKeywordFleetConsolidate({ sql, env = process.env }) {
  const mode = String(env.MODE || 'keyword_sweep').toLowerCase().trim();
  const targetKeyword = String(env.TARGET_KEYWORD || '').trim().toLowerCase();
  const folderIdInput = env.FOLDER_ID ? parseInt(env.FOLDER_ID, 10) : null;
  const parsedWid = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const batchCheck = validateIntakeBatchId(env.INTAKE_BATCH_ID || '', parsedWid);
  const intakeBatchId = batchCheck.ok ? batchCheck.batchId : '';
  const workspaceId = parsedWid ?? (batchCheck.ok ? batchCheck.batchWorkspaceId : null);
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;

  let outcome;
  if ((mode === 'folder_pin_partition' || folderIdInput) && folderIdInput) {
    outcome = await consolidateFolderCluster(sql, folderIdInput, env, workspaceId);
  } else if (mode === 'pin_partition' && targetKeyword) {
    outcome = await consolidateSingleKeyword(sql, targetKeyword, env, workspaceId);
  } else {
    outcome = await consolidateGlobalBroadcast(sql, env, workspaceId, targetKeyword, intakeBatchId);
  }

  if (outcome.skipped) return { mode, skipped: true };

  let linkedSerpCreators = 0;
  try {
    const linkScope = {
      workspaceId: outcome.workspaceId ?? workspaceId,
      folderId: outcome.folderId ?? folderIdInput,
      ...(Array.isArray(outcome.keywordIds) ? { keywordIds: outcome.keywordIds } : {})
    };
    const linkRes = await linkEligibleSerpCreatorsToFoldersSql(sql, linkScope);
    linkedSerpCreators = Number(linkRes?.linked || 0);
    if (linkedSerpCreators > 0) {
      console.log(`  ✓ Linked ${linkedSerpCreators} eligible SERP creator(s) across ${linkRes.folder_ids.length} campaign folder(s).`);
    }
  } catch (linkErr) {
    if (isFatalPgSqlError(linkErr)) throw linkErr;
    console.warn('[!] SERP creator folder auto-link non-fatal warning:', redactCredentialSecrets(linkErr?.message || String(linkErr)));
  }

  const isWildcard = !intakeBatchId && isWildcardTarget(targetKeyword);
  const isGlobalSweep = mode === 'keyword_sweep' && !folderIdInput && !intakeBatchId && isWildcard && workspaceId === null;
  const effectiveWid = outcome.workspaceId ?? workspaceId;
  const effectiveFid = outcome.folderId ?? folderIdInput;

  console.log('[*] Consolidating authentic rolling window gains (5d/7d/10d/15d)...');
  const updatedGainsCount = await refreshRollingWindowGainsBatch(sql, { clearStaleGlobal: isGlobalSweep });
  console.log(`  ✓ Rolling Window Gains Consolidated: ${updatedGainsCount} pins updated.`);

  let folderSummaryRefreshed = 0;
  try {
    if (effectiveFid && effectiveWid !== null) {
      const res = await refreshFolderSummaryStats(sql, effectiveWid, [effectiveFid], { chunkSize: 10 });
      folderSummaryRefreshed += Number(res?.refreshed || 0);
    } else if (effectiveWid !== null) {
      const res = await refreshFolderSummaryStats(sql, effectiveWid, null, { chunkSize: 10 });
      folderSummaryRefreshed += Number(res?.refreshed || 0);
    } else {
      const wsRows = await sql`
        SELECT DISTINCT workspace_id::int AS workspace_id
        FROM keyword_folders
        ORDER BY workspace_id ASC;
      `;
      for (const row of wsRows || []) {
        const wid = Number(row?.workspace_id || 0);
        if (!Number.isInteger(wid) || wid <= 0) continue;
        const res = await refreshFolderSummaryStats(sql, wid, null, { chunkSize: 10 });
        folderSummaryRefreshed += Number(res?.refreshed || 0);
      }
    }
    if (folderSummaryRefreshed > 0) {
      console.log(`  ✓ Pre-warmed Hub folder summary snapshots (${folderSummaryRefreshed} folder(s), chunk=10).`);
    }
  } catch (statsErr) {
    if (isFatalPgSqlError(statsErr)) throw statsErr;
    console.warn('[!] Hub folder summary warmup non-fatal warning:', redactCredentialSecrets(statsErr?.message || String(statsErr)));
  }

  let resumeRes = { resume_dispatched: false, needs_resume: false, remaining_due: 0, reason: 'skipped' };
  try {
    const manifestKey = String(env.MANIFEST_KEY || '').trim();
    const manifest = manifestKey ? await loadDailyPulseManifestSnapshot(sql, manifestKey) : null;
    const velocityKeywordIds = (manifest?.velocityKeywordIds?.length ? manifest.velocityKeywordIds : outcome.keywordIds) || [];
    resumeRes = await evaluateAndDispatchDailyPulseResume(sql, {
      env,
      manifestKey,
      softWallClockHit: Boolean(manifest?.softWallClockHit),
      transientDeferredCount: Number(manifest?.transientDeferredCount || 0),
      triggerSource: env.TRIGGER_SOURCE || '',
      workspaceId: effectiveWid,
      folderId: effectiveFid,
      targetKeyword: isWildcard ? '' : targetKeyword,
      intakeBatchId,
      velocityKeywordIds
    });
    const deferredTag = resumeRes.transient_deferred_count > 0 ? `, transient_deferred=${resumeRes.transient_deferred_count}` : '';
    if (resumeRes.resume_dispatched) {
      console.log(`  ↻ Dispatched Phase-1B-only self-resume (${resumeRes.resume_count}/${resumeRes.max_resumes}, remaining=${resumeRes.remaining_due}${deferredTag}).`);
    } else if (resumeRes.needs_resume && resumeRes.reason === 'in_dag_resume_requested') {
      console.log(`  ↻ Signaled in-DAG Phase-1B pass-2 resume (${resumeRes.resume_count}/${resumeRes.max_resumes}, remaining=${resumeRes.remaining_due}${deferredTag}).`);
    } else if (resumeRes.capped) {
      console.warn(`  [!] Daily Pulse self-resume cap reached (${resumeRes.resume_count}/${resumeRes.max_resumes}, remaining=${resumeRes.remaining_due}${deferredTag}).`);
    } else if (resumeRes.reason === 'no_progress') {
      console.warn(`  [!] Daily Pulse self-resume halted (no progress: remaining=${resumeRes.remaining_due}, prev=${resumeRes.prev_remaining_due}${deferredTag}).`);
    }
  } catch (resumeErr) {
    if (isFatalPgSqlError(resumeErr)) throw resumeErr;
    console.warn('[!] Daily Pulse self-resume evaluation warning:', redactCredentialSecrets(resumeErr?.message || String(resumeErr)));
  }
  await writeGitHubOutput('needs_resume', resumeRes.needs_resume ? 'true' : 'false', env.GITHUB_OUTPUT || null);
  await writeGitHubOutput('resume_dispatched', resumeRes.resume_dispatched ? 'true' : 'false', env.GITHUB_OUTPUT || null);
  await writeGitHubOutput('remaining_due', String(resumeRes.remaining_due || 0), env.GITHUB_OUTPUT || null);

  if (intakeBatchId) {
    try {
      const pruned = await pruneConsumedAndExpiredIntakeMetadata(sql, { intakeBatchId, workspaceId, isGlobalSweep: false });
      if (pruned.wk_pruned > 0 || pruned.tk_pruned > 0) {
        console.log(`  ✓ Pruned intake metadata: workspace_keywords=${pruned.wk_pruned}, tracked_keywords=${pruned.tk_pruned}`);
      }
    } catch (pruneErr) {
      if (isFatalPgSqlError(pruneErr)) throw pruneErr;
      console.warn('[!] Intake metadata prune non-fatal warning:', redactCredentialSecrets(pruneErr?.message || String(pruneErr)));
    }
  }

  appendStepSummary(outcome.mdReport, stepSummaryPath);
  return {
    mode,
    skipped: false,
    linked_serp_creators: linkedSerpCreators,
    folder_summary_refreshed: folderSummaryRefreshed,
    needs_resume: Boolean(resumeRes.needs_resume),
    resume_dispatched: Boolean(resumeRes.resume_dispatched),
    resume: resumeRes
  };
}
