/**
 * scripts/lib/keyword-fleet-consolidate.mjs
 *
 * Stage 2 Fleet Velocity, Hub Summary Pre-Warm, Bounded Phase-1B Resume Evaluation
 * & Executive Report Consolidator (retention pruning & ANALYZE live in Stage 6 `maintenance-retention.mjs`).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { toIsoOrNull } from '../../src/utils.mjs';
import { redactCredentialSecrets } from '../../src/lib/ci-redaction.mjs';
import { getSystemSettings, resolveEffectiveDailyFreshnessCap } from '../../src/modules/system/system-settings-store.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { activeNewbornCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import { buildCampaignNotDismissedPinSql } from '../../src/modules/workspaces/campaign-dismissals-sql.mjs';
import { linkEligibleSerpCreatorsToFoldersSql } from '../../src/modules/keywords/folders-creators-discovery.mjs';
import { refreshFolderSummaryStats } from '../../src/modules/keywords/folder-summary-stats.mjs';
import { validateIntakeBatchId } from '../../src/modules/keywords/intake-helpers.mjs';
import { isWildcardTarget, splitCsv } from './fleet-matrix.mjs';
import { appendStepSummary, writeGitHubOutput } from './fleet-runner.mjs';
import { parseOptionalWorkspaceId } from './keyword-fleet-dispatch-queries.mjs';
import { loadDailyPulseManifestSnapshot, evaluateAndDispatchDailyPulseResume } from './keyword-fleet-manifest.mjs';
import {
  countDueVelocityPins, evaluateAndDispatchPhase1AResume,
  shouldRetainPhase1BWorkBatches, isTerminalPhase1BIncomplete
} from './keyword-fleet-resume.mjs';
import { refreshRollingWindowGainsBatch, pruneConsumedAndExpiredIntakeMetadata } from './keyword-fleet-gains.mjs';
import { consolidateFolderCluster, consolidateSingleKeyword, consolidateGlobalBroadcast } from './keyword-fleet-consolidate-modes.mjs';
import { cleanupPhase1BWorkBatchesForRun, inspectPhase1BRunQueueSummary } from './phase1b-work-batches.mjs';

export { refreshRollingWindowGainsBatch };

/**
 * Idempotent set-based Page-1 Newborn Catch run in Stage 1 `consolidate` after Phase 1B commits
 * on both Pass 1 and Pass 2. Excludes `keyword_ignored_pins` and folder-scoped
 * `campaign_dismissed_pins` BEFORE deterministic multi-folder deduplication.
 */
async function catchPage1NewbornPinsSql(sql, {
  workspaceId = null,
  folderId = null,
  keywordIds = null,
  nowMs = Date.now(),
  nowIso = null
} = {}) {
  if (typeof sql !== 'function') return { staged_count: 0 };
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cleanFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const hasKwScope = Array.isArray(keywordIds);
  const cleanKids = hasKwScope
    ? Array.from(new Set(keywordIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b)
    : null;
  if (hasKwScope && cleanKids.length === 0) return { staged_count: 0 };

  const parsedExplicitIsoMs = typeof nowIso === 'string' && nowIso.trim() ? Date.parse(nowIso) : Number.NaN;
  const parsedNowMs = nowMs === null || nowMs === undefined ? Number.NaN : Number(nowMs);
  const safeNowMs = Number.isFinite(parsedExplicitIsoMs) ? parsedExplicitIsoMs : (Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now());
  const effectiveNowIso = new Date(safeNowMs).toISOString();
  const widClause = cleanWid !== null ? sql`AND ksp.workspace_id = ${cleanWid} AND kf.workspace_id = ${cleanWid}` : sql``;
  const folderClause = cleanFid !== null ? sql`AND kf.id = ${cleanFid}` : sql``;
  const kwClause = cleanKids !== null ? sql`AND ksp.keyword_id = ANY(${cleanKids}::int[])` : sql``;
  const staged = await sql`
    WITH ranked_candidates AS (
      SELECT DISTINCT ON (ksp.workspace_id, ksp.pin_id)
        ksp.workspace_id, ksp.pin_id, kf.id AS folder_id, ksp.keyword_id AS source_keyword_id,
        LEFT(COALESCE(tk.keyword, ''), 240) AS seed_query,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999)) AS best_rank,
        ksp.rank_position, ksp.guest_rank_position,
        ump.board_name AS discovery_board_name, ump.board_url AS discovery_board_url,
        COALESCE(ump.save_count, 0)::double precision AS saves, COALESCE(ump.repin_count, 0)::double precision AS repins,
        GREATEST(0, COALESCE(ws.min_repin_count, 1500)) AS min_repins,
        GREATEST(0.0, EXTRACT(EPOCH FROM (${effectiveNowIso}::timestamptz - ump.created_at_pinterest)) / 86400.0) AS age_days,
        CASE WHEN jsonb_typeof(ump.metadata->'pinner') = 'object' AND (ump.metadata->'pinner'->>'follower_count') ~ '^[0-9]+([.][0-9]+)?$'
          THEN GREATEST(0.0, (ump.metadata->'pinner'->>'follower_count')::double precision) ELSE NULL::double precision END AS follower_count,
        CASE WHEN jsonb_typeof(ump.metadata->'pinner') = 'object' AND (ump.metadata->'pinner'->>'pin_count') ~ '^[0-9]+$'
          THEN (ump.metadata->'pinner'->>'pin_count')::bigint ELSE NULL::bigint END AS pinner_pin_count
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id AND kfi.is_active = TRUE
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ksp.workspace_id
      WHERE ksp.is_displaced = FALSE AND (ksp.rank_position <= 25 OR ksp.guest_rank_position <= 25)
        AND (ksp.auth_last_seen_at >= ${effectiveNowIso}::timestamptz - INTERVAL '24 hours' OR ksp.guest_last_seen_at >= ${effectiveNowIso}::timestamptz - INTERVAL '24 hours')
        AND ${liveMasterPinPredicateSql(sql, 'ump')} AND ump.is_hydrated = TRUE AND ump.created_at_pinterest IS NOT NULL
        AND GREATEST(0.0, EXTRACT(EPOCH FROM (${effectiveNowIso}::timestamptz - ump.created_at_pinterest)) / 86400.0) <= GREATEST(1, LEAST(3650, COALESCE(ws.max_pin_age_days, 30)))
        AND (GREATEST(0, COALESCE(ws.min_repin_count, 1500)) <= 0 OR COALESCE(ump.repin_count, 0) >= GREATEST(0, COALESCE(ws.min_repin_count, 1500)))
        AND ${activeNewbornCampaignFilterSql(sql, 'kf')} ${widClause} ${folderClause} ${kwClause}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        AND ${buildCampaignNotDismissedPinSql(sql, { workspaceIdExpr: 'kf.workspace_id', folderIdExpr: 'kf.id', pinIdExpr: 'ksp.pin_id' })}
        AND NOT EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_d WHERE wnp_d.workspace_id = ksp.workspace_id AND wnp_d.pin_id = ksp.pin_id AND wnp_d.stage = 'discarded')
      ORDER BY ksp.workspace_id ASC, ksp.pin_id ASC, best_rank ASC, kf.id ASC, ksp.keyword_id ASC
    ),
    scored AS (
      SELECT rc.*, LEAST(100.0, GREATEST(0.0, ROUND(((rc.saves + rc.repins * 1.5) / GREATEST(1.0, rc.age_days))::numeric, 2)::double precision)) AS golden_score,
        CASE WHEN rc.follower_count IS NOT NULL AND rc.saves > 0 THEN ROUND((rc.saves / GREATEST(rc.follower_count, 50.0))::numeric, 4)::double precision ELSE NULL::double precision END AS outlier_ratio
      FROM ranked_candidates rc
    )
    INSERT INTO workspace_newborn_pins (
      workspace_id, pin_id, stage, qualified, folder_id, source_keyword_id, first_surface, discovered_surfaces,
      seed_query, discovery_board_name, discovery_board_url, golden_score, is_golden_pin, outlier_ratio,
      last_polled_at, first_seen_at, last_seen_at, updated_at, metadata
    )
    SELECT
      d.workspace_id, d.pin_id, 'discovered', TRUE, d.folder_id, d.source_keyword_id,
      'serp_dual_capture', '["serp_dual_capture"]'::jsonb, d.seed_query, d.discovery_board_name, d.discovery_board_url,
      d.golden_score, (d.golden_score >= 10.0 OR d.repins >= GREATEST(20, d.min_repins)), d.outlier_ratio,
      NOW(), NOW(), NOW(), NOW(),
      jsonb_build_object('captured_from', 'serp_dual_capture', 'rank_position', d.rank_position, 'guest_rank_position', d.guest_rank_position, 'pinner_follower_count', d.follower_count, 'pinner_pin_count', d.pinner_pin_count)
    FROM scored d ORDER BY d.workspace_id ASC, d.pin_id ASC
    ON CONFLICT (workspace_id, pin_id) DO UPDATE SET
      qualified = TRUE, folder_id = COALESCE(workspace_newborn_pins.folder_id, EXCLUDED.folder_id),
      source_keyword_id = COALESCE(workspace_newborn_pins.source_keyword_id, EXCLUDED.source_keyword_id),
      seed_query = COALESCE(NULLIF(workspace_newborn_pins.seed_query, ''), EXCLUDED.seed_query),
      golden_score = GREATEST(workspace_newborn_pins.golden_score, EXCLUDED.golden_score),
      is_golden_pin = workspace_newborn_pins.is_golden_pin OR EXCLUDED.is_golden_pin,
      outlier_ratio = COALESCE(EXCLUDED.outlier_ratio, workspace_newborn_pins.outlier_ratio),
      discovered_surfaces = CASE WHEN workspace_newborn_pins.discovered_surfaces ? 'serp_dual_capture' THEN workspace_newborn_pins.discovered_surfaces ELSE workspace_newborn_pins.discovered_surfaces || '["serp_dual_capture"]'::jsonb END,
      last_polled_at = NOW(), last_seen_at = NOW(), updated_at = NOW()
    WHERE workspace_newborn_pins.stage <> 'discarded'
    RETURNING workspace_id, pin_id;
  `;

  return { staged_count: Array.isArray(staged) ? staged.length : 0 };
}

export { catchPage1NewbornPinsSql as catchPage1NewbornPinsSqlForTest };

/**
 * Stage 2: Fleet Velocity & Report Consolidation Engine
 */
export async function runKeywordFleetConsolidate({ sql, env = process.env }) {
  const manifestKey = String(env?.MANIFEST_KEY || '').trim();
  const stage1bResult = String(env?.STAGE1B_RESULT || '').trim().toLowerCase();
  const useInDagResume = String(env?.TRIGGER_SOURCE || '').trim().toLowerCase() === 'overnight'
    || String(env?.IN_DAG_RESUME || '').trim().toLowerCase() === 'true';
  const ghOut = env?.GITHUB_OUTPUT || null;
  let primaryErr = null, cleanupFatalErr = null, result = null, queueSummary = null;
  let anyResumeDispatched = false, outputsWritten = false;
  try {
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

    if (outcome.skipped) {
      result = { mode, skipped: true };
    } else {

    const isWildcard = !intakeBatchId && isWildcardTarget(targetKeyword);
    const isGlobalSweep = mode === 'keyword_sweep' && !folderIdInput && !intakeBatchId && isWildcard && workspaceId === null;
    const effectiveWid = outcome.workspaceId ?? workspaceId;
    const effectiveFid = outcome.folderId ?? folderIdInput;

    const manifest = manifestKey
      ? await loadDailyPulseManifestSnapshot(sql, manifestKey).catch((err) => { if (isFatalPgSqlError(err)) throw err; return null; })
      : null;
    const sysSettings = await getSystemSettings(sql);
    const enforceDailyFreshnessCap = resolveEffectiveDailyFreshnessCap(sysSettings, { env });
    const runStartedAt = manifest?.runStartedAt || toIsoOrNull(env?.RUN_STARTED_AT) || null;
    const velocityKeywordIds = (manifest?.velocityKeywordIds?.length ? manifest.velocityKeywordIds : outcome.keywordIds) || [];
    let preMutationRemainingDue = undefined;
    if (stage1bResult !== 'skipped' && stage1bResult !== 'cancelled' && typeof sql === 'function') {
      try {
        preMutationRemainingDue = await countDueVelocityPins(sql, {
          todayUtcIso: manifest?.targetUtcDate || new Date().toISOString().slice(0, 10),
          workspaceId: effectiveWid, folderId: effectiveFid,
          targetKeyword: isWildcard ? '' : targetKeyword, intakeBatchId, velocityKeywordIds,
          enforceDailyFreshnessCap, runStartedAt
        });
      } catch (snapErr) {
        if (isFatalPgSqlError(snapErr)) throw snapErr;
        console.warn('[!] Pre-mutation remaining_due snapshot warning:', redactCredentialSecrets(snapErr?.message || String(snapErr)));
        preMutationRemainingDue = null;
      }
    }

    const hasExplicitTargets = !isWildcard && splitCsv(targetKeyword, { lower: true, unique: true }).length > 0;
    const useKwFilter = (mode === 'pin_partition' && hasExplicitTargets) || (!effectiveFid && Boolean(intakeBatchId)) || (!intakeBatchId && hasExplicitTargets);
    let newbornPage1Staged = 0;
    try {
      const nbRes = await catchPage1NewbornPinsSql(sql, {
        workspaceId: effectiveWid, folderId: effectiveFid,
        ...(useKwFilter && Array.isArray(outcome.keywordIds) ? { keywordIds: outcome.keywordIds } : {})
      });
      newbornPage1Staged = Number(nbRes?.staged_count || 0);
      if (newbornPage1Staged > 0) console.log(`  ✓ Staged ${newbornPage1Staged} Page-1 Newborn candidate(s) via set-based consolidate catch.`);
    } catch (nbErr) {
      if (isFatalPgSqlError(nbErr)) throw nbErr;
      console.warn('[!] Page-1 Newborn consolidate catch non-fatal warning:', redactCredentialSecrets(nbErr?.message || String(nbErr)));
    }

    // Run campaign creator auto-linking AFTER Page-1 Newborn catch so newly staged newborn pins participate in the same pass.
    let linkedSerpCreators = 0;
    try {
      const linkRes = await linkEligibleSerpCreatorsToFoldersSql(sql, {
        workspaceId: effectiveWid, folderId: effectiveFid,
        ...(useKwFilter && Array.isArray(outcome.keywordIds) ? { keywordIds: outcome.keywordIds } : {})
      });
      linkedSerpCreators = Number(linkRes?.linked || 0);
      if (linkedSerpCreators > 0) console.log(`  ✓ Linked ${linkedSerpCreators} eligible campaign creator(s) across ${linkRes.folder_ids.length} campaign folder(s).`);
    } catch (linkErr) {
      if (isFatalPgSqlError(linkErr)) throw linkErr;
      console.warn('[!] Campaign creator folder auto-link non-fatal warning:', redactCredentialSecrets(linkErr?.message || String(linkErr)));
    }

    console.log('[*] Consolidating authentic rolling window gains (7d)...');
    const updatedGainsCount = await refreshRollingWindowGainsBatch(sql, { clearStaleGlobal: isGlobalSweep });
    console.log(`  ✓ Rolling Window Gains Consolidated: ${updatedGainsCount} pins updated.`);

    let folderSummaryRefreshed = 0;
    try {
      if (effectiveFid && effectiveWid !== null) {
        folderSummaryRefreshed += Number((await refreshFolderSummaryStats(sql, effectiveWid, [effectiveFid], { chunkSize: 10 }))?.refreshed || 0);
      } else if (effectiveWid !== null) {
        folderSummaryRefreshed += Number((await refreshFolderSummaryStats(sql, effectiveWid, null, { chunkSize: 10 }))?.refreshed || 0);
      } else {
        const wsRows = await sql`SELECT DISTINCT workspace_id::int AS workspace_id FROM keyword_folders ORDER BY workspace_id ASC;`;
        for (const row of wsRows || []) {
          const wid = Number(row?.workspace_id || 0);
          if (Number.isInteger(wid) && wid > 0) {
            folderSummaryRefreshed += Number((await refreshFolderSummaryStats(sql, wid, null, { chunkSize: 10 }))?.refreshed || 0);
          }
        }
      }
      if (folderSummaryRefreshed > 0) console.log(`  ✓ Pre-warmed Hub folder summary snapshots (${folderSummaryRefreshed} folder(s), chunk=10).`);
    } catch (statsErr) {
      if (isFatalPgSqlError(statsErr)) throw statsErr;
      console.warn('[!] Hub folder summary warmup non-fatal warning:', redactCredentialSecrets(statsErr?.message || String(statsErr)));
    }

    let phase1aResumeRes = { needs_phase1a_resume: false, phase1a_resume_dispatched: false, remaining_phase1a_due: 0, reason: 'skipped' };
    try {
      phase1aResumeRes = await evaluateAndDispatchPhase1AResume(sql, {
        env, manifestKey,
        phase1aSoftWallClockHit: manifest ? Boolean(manifest.phase1aSoftWallClockHit) : undefined,
        phase1aAuthDeferredCount: manifest ? Number(manifest.phase1aAuthDeferredCount || 0) : undefined,
        triggerSource: env.TRIGGER_SOURCE || '', todayUtcIso: manifest?.targetUtcDate || undefined,
        workspaceId: effectiveWid, folderId: effectiveFid, targetKeyword: isWildcard ? '' : targetKeyword, intakeBatchId
      });
      if (phase1aResumeRes.phase1a_resume_dispatched) console.log(`  ↻ Dispatched Phase-1A SERP self-resume (${phase1aResumeRes.resume_count}/${phase1aResumeRes.max_resumes}, remaining_phase1a=${phase1aResumeRes.remaining_phase1a_due}).`);
      else if (phase1aResumeRes.needs_phase1a_resume && phase1aResumeRes.reason === 'in_dag_phase1a_resume_requested') console.log(`  ↻ Signaled in-DAG Phase-1A resume (${phase1aResumeRes.resume_count}/${phase1aResumeRes.max_resumes}, remaining_phase1a=${phase1aResumeRes.remaining_phase1a_due}).`);
      else if (phase1aResumeRes.reason === 'no_recoverable_auth_cookies') console.warn(`  [!] Daily Pulse Phase-1A resume skipped (no recoverable auth cookies, remaining_phase1a=${phase1aResumeRes.remaining_phase1a_due}).`);
      else if (phase1aResumeRes.capped) console.warn(`  [!] Daily Pulse Phase-1A self-resume cap reached (${phase1aResumeRes.resume_count}/${phase1aResumeRes.max_resumes}, remaining_phase1a=${phase1aResumeRes.remaining_phase1a_due}).`);
      else if (phase1aResumeRes.reason === 'no_progress') console.warn(`  [!] Daily Pulse Phase-1A self-resume halted (no progress: remaining=${phase1aResumeRes.remaining_phase1a_due}, prev=${phase1aResumeRes.prev_remaining_phase1a_due}).`);
    } catch (p1aErr) {
      if (isFatalPgSqlError(p1aErr)) throw p1aErr;
      console.warn('[!] Daily Pulse Phase-1A self-resume evaluation warning:', redactCredentialSecrets(p1aErr?.message || String(p1aErr)));
    }

    if (manifestKey && stage1bResult !== 'skipped' && stage1bResult !== 'cancelled' && typeof sql === 'function') {
      try {
        queueSummary = await inspectPhase1BRunQueueSummary(sql, manifestKey);
      } catch (qErr) {
        if (isFatalPgSqlError(qErr)) throw qErr;
        console.warn('[!] Phase-1B queue summary reconciliation warning:', redactCredentialSecrets(qErr?.message || String(qErr)));
      }
    }

    let resumeRes = { resume_dispatched: false, needs_resume: false, remaining_due: null, reason: 'skipped' };
    let resumeEvalFailed = false;
    if (phase1aResumeRes.needs_phase1a_resume) {
      resumeRes = {
        resume_dispatched: false, needs_resume: false,
        remaining_due: Number.isInteger(preMutationRemainingDue) ? preMutationRemainingDue : null,
        reason: 'deferred_to_phase1a_resume'
      };
    } else {
      try {
        let resumeSoftWallClockHit = manifest ? Boolean(manifest.softWallClockHit) : undefined;
        let resumeTransientDeferredCount = manifest ? Number(manifest.transientDeferredCount || 0) : undefined;
        if (queueSummary?.wasSeeded && queueSummary.unfinishedBatches === 0) {
          resumeSoftWallClockHit = false;
          resumeTransientDeferredCount = 0;
        } else if (queueSummary && (queueSummary.unfinishedBatches > 0 || queueSummary.seedingIncomplete)) {
          const manifestDef = Math.max(0, Math.trunc(Number(manifest?.transientDeferredCount) || 0));
          resumeSoftWallClockHit = Boolean(manifest?.softWallClockHit);
          resumeTransientDeferredCount = Math.max(manifestDef, Math.max(1, Number(queueSummary.unfinishedPins || 0)));
        }
        resumeRes = await evaluateAndDispatchDailyPulseResume(sql, {
          env, manifestKey, softWallClockHit: resumeSoftWallClockHit,
          transientDeferredCount: resumeTransientDeferredCount, queueSummary,
          remainingDueOverride: preMutationRemainingDue, enforceDailyFreshnessCap, runStartedAt,
          triggerSource: env.TRIGGER_SOURCE || '', todayUtcIso: manifest?.targetUtcDate || undefined,
          workspaceId: effectiveWid, folderId: effectiveFid, targetKeyword: isWildcard ? '' : targetKeyword, intakeBatchId, velocityKeywordIds
        });
        const deferredTag = resumeRes.transient_deferred_count > 0 ? `, transient_deferred=${resumeRes.transient_deferred_count}` : '';
        if (resumeRes.resume_dispatched) console.log(`  ↻ Dispatched Phase-1B-only self-resume (${resumeRes.resume_count}/${resumeRes.max_resumes}, remaining=${resumeRes.remaining_due}${deferredTag}).`);
        else if (resumeRes.needs_resume && resumeRes.reason === 'in_dag_resume_requested') console.log(`  ↻ Signaled in-DAG Phase-1B pass-2 resume (${resumeRes.resume_count}/${resumeRes.max_resumes}, remaining=${resumeRes.remaining_due}${deferredTag}).`);
        else if (resumeRes.capped) console.warn(`  [!] Daily Pulse self-resume cap reached (${resumeRes.resume_count}/${resumeRes.max_resumes}, remaining=${resumeRes.remaining_due}${deferredTag}).`);
        else if (resumeRes.reason === 'no_progress') console.warn(`  [!] Daily Pulse self-resume halted (no progress: remaining=${resumeRes.remaining_due}, prev=${resumeRes.prev_remaining_due}${deferredTag}).`);
      } catch (resumeErr) {
        if (isFatalPgSqlError(resumeErr)) throw resumeErr;
        resumeEvalFailed = true;
        console.warn('[!] Daily Pulse self-resume evaluation warning:', redactCredentialSecrets(resumeErr?.message || String(resumeErr)));
      }
    }
    anyResumeDispatched = Boolean(resumeRes.resume_dispatched || phase1aResumeRes.phase1a_resume_dispatched);
    const phase1bIncompleteTerminal = Boolean(
      (!anyResumeDispatched && resumeEvalFailed) ||
      isTerminalPhase1BIncomplete({ resumeRes, phase1aResumeRes, anyResumeDispatched, useInDagResume, queueSummary })
    );
    await writeGitHubOutput('needs_resume', resumeRes.needs_resume ? 'true' : 'false', ghOut);
    await writeGitHubOutput('resume_dispatched', anyResumeDispatched ? 'true' : 'false', ghOut);
    await writeGitHubOutput('remaining_due', Number.isInteger(resumeRes.remaining_due) && resumeRes.remaining_due >= 0 ? String(resumeRes.remaining_due) : '', ghOut);
    await writeGitHubOutput('needs_phase1a_resume', phase1aResumeRes.needs_phase1a_resume ? 'true' : 'false', ghOut);
    const remP1a = Number.isInteger(phase1aResumeRes.remaining_phase1a_due) && phase1aResumeRes.remaining_phase1a_due >= 0 ? phase1aResumeRes.remaining_phase1a_due : 0;
    await writeGitHubOutput('remaining_phase1a_due', String(remP1a), ghOut);
    await writeGitHubOutput('phase1b_incomplete_terminal', phase1bIncompleteTerminal ? 'true' : 'false', ghOut);
    outputsWritten = true;

    if (intakeBatchId) {
      try {
        const pruned = await pruneConsumedAndExpiredIntakeMetadata(sql, { intakeBatchId, workspaceId, isGlobalSweep: false });
        if (pruned.wk_pruned > 0 || pruned.tk_pruned > 0) console.log(`  ✓ Pruned intake metadata: workspace_keywords=${pruned.wk_pruned}, tracked_keywords=${pruned.tk_pruned}`);
      } catch (pruneErr) {
        if (isFatalPgSqlError(pruneErr)) throw pruneErr;
        console.warn('[!] Intake metadata prune non-fatal warning:', redactCredentialSecrets(pruneErr?.message || String(pruneErr)));
      }
    }

    appendStepSummary(outcome.mdReport, stepSummaryPath);
    result = {
      mode, skipped: false, linked_serp_creators: linkedSerpCreators, newborn_page1_staged: newbornPage1Staged,
      folder_summary_refreshed: folderSummaryRefreshed, needs_resume: Boolean(resumeRes.needs_resume),
      resume_dispatched: anyResumeDispatched, phase1b_incomplete_terminal: phase1bIncompleteTerminal,
      needs_phase1a_resume: Boolean(phase1aResumeRes.needs_phase1a_resume),
      remaining_phase1a_due: remP1a, phase1a_resume: phase1aResumeRes, resume: resumeRes
    };
    }
  } catch (err) {
    primaryErr = err;
    if (!outputsWritten && !anyResumeDispatched && ghOut) {
      await writeGitHubOutput('phase1b_incomplete_terminal', 'true', ghOut).catch(() => {});
    }
  } finally {
    if (manifestKey && typeof sql === 'function' && !shouldRetainPhase1BWorkBatches({ primaryErr, stage1bResult, queueSummary })) {
      try {
        await cleanupPhase1BWorkBatchesForRun(sql, manifestKey);
      } catch (cleanupErr) {
        if (isFatalPgSqlError(cleanupErr)) cleanupFatalErr = cleanupErr;
        else console.warn('[!] Phase-1B work-batches cleanup warning:', redactCredentialSecrets(cleanupErr?.message || String(cleanupErr)));
      }
    }
  }
  if (primaryErr) {
    if (cleanupFatalErr) {
      console.error('[!] Secondary fatal Phase-1B work-batches cleanup error (preserving primary error):', redactCredentialSecrets(cleanupFatalErr?.message || String(cleanupFatalErr)));
    }
    throw primaryErr;
  }
  if (cleanupFatalErr) throw cleanupFatalErr;
  return result;
}
