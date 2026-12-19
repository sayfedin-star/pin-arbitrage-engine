/**
 * scripts/lib/creator-velocity-board-gate.mjs
 *
 * Owner-Locked Nightly Board Sync Quota Gate for Phase 1A (`creator-velocity-phase1a.mjs`).
 * Restricts automatic nightly `BoardsResource/get` metadata sync strictly to creators that are
 * either:
 *   1. Explicitly watchlisted (`workspace_watchlist`, `entity_type = 'creator'`, bare
 *      `ww.is_paused = FALSE`, with `full_sweep` OR `watchlist_daily_metrics_enabled = TRUE`), OR
 *   2. Explicitly promoted to `full_sweep` in an active campaign folder (`folder_competitor_items`).
 * Excludes all `serp_auto / metrics_only` SERP-discovered creators from nightly `www` board quota
 * while manual on-demand board syncs remain 100% unrestricted (`ownerLockedBoardsMeta = false`).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { activeCreatorFolderFilterSql } from '../../src/lib/sql-guards.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { sleep, randomJitterMs } from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';

async function filterOwnerLockedNightlyBoardTargets(targetSql, targetIds = [], { workspaceId = null } = {}) {
  const cleanIds = [...new Set(
    (Array.isArray(targetIds) ? targetIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )];
  if (!targetSql || typeof targetSql !== 'function' || cleanIds.length === 0) {
    return new Set();
  }
  const scopedWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0
    ? Number(workspaceId)
    : null;

  const rows = await targetSql`
    SELECT cp.id
    FROM public.competitor_profiles cp
    WHERE cp.id = ANY(${cleanIds}::int[])
      AND (
        EXISTS (
          SELECT 1
          FROM public.workspace_watchlist ww
          LEFT JOIN public.workspace_settings ws ON ws.workspace_id = ww.workspace_id
          WHERE ww.entity_type = 'creator'
            AND ww.entity_key = cp.username
            AND ww.is_paused = FALSE
            AND (${scopedWid}::int IS NULL OR ww.workspace_id = ${scopedWid})
            AND (
              (ww.sweep_mode = 'full_sweep' AND COALESCE(ws.watchlist_full_sweep_enabled, TRUE) = TRUE)
              OR COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
            )
        )
        OR EXISTS (
          SELECT 1
          FROM public.folder_competitor_items fci
          JOIN public.keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          WHERE fci.competitor_id = cp.id
            AND fci.is_active = TRUE
            AND (${scopedWid}::int IS NULL OR kf.workspace_id = ${scopedWid})
            AND ${activeCreatorFolderFilterSql(targetSql, 'kf')}
            AND LOWER(COALESCE(fci.tracking_mode, '')) = 'full_sweep'
        )
      );
  `;

  const eligible = new Set();
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const id = Number(row?.id);
    if (Number.isInteger(id) && id > 0) eligible.add(id);
  }
  return eligible;
}

export async function syncPhase1ABoardsMetadataPass(
  targetSql,
  liveBoardTargets = [],
  {
    ownerLockedBoardsMeta = true,
    workspaceId = null,
    syncBoardsMetadataFn = null,
    concurrency = 4,
    skipJitter = false,
    signal = null
  } = {}
) {
  if (!Array.isArray(liveBoardTargets) || liveBoardTargets.length === 0 || typeof syncBoardsMetadataFn !== 'function' || signal?.aborted) {
    return { boardsSyncedCount: 0, eligibleBoardsCount: 0, skippedBoardsCount: 0 };
  }

  let eligibleTargets = liveBoardTargets;
  if (ownerLockedBoardsMeta) {
    const targetIds = liveBoardTargets.map((t) => t.competitorId).filter((id) => Number.isInteger(id) && id > 0);
    try {
      const allowedIds = await filterOwnerLockedNightlyBoardTargets(targetSql, targetIds, { workspaceId });
      eligibleTargets = liveBoardTargets.filter((t) => allowedIds.has(Number(t.competitorId)));
    } catch (gateErr) {
      if (isFatalPgSqlError(gateErr)) throw gateErr;
      console.warn('[!] [Phase 1A] Owner-locked nightly board gate warning (failing closed):', redactSecrets(gateErr?.message || String(gateErr)));
      eligibleTargets = [];
    }
  }

  const skippedBoardsCount = Math.max(0, liveBoardTargets.length - eligibleTargets.length);
  if (eligibleTargets.length === 0 || signal?.aborted) {
    return { boardsSyncedCount: 0, eligibleBoardsCount: 0, skippedBoardsCount };
  }

  const baselineMap = new Map();
  try {
    const eligibleIds = eligibleTargets.map((t) => t.competitorId).filter((id) => Number.isInteger(id) && id > 0);
    if (eligibleIds.length > 0) {
      const bRows = await targetSql`
        SELECT id, boards_baseline_indexed_at
        FROM competitor_profiles
        WHERE id = ANY(${eligibleIds}::int[]);
      `;
      for (const r of (Array.isArray(bRows) ? bRows : [])) {
        baselineMap.set(Number(r.id), !r.boards_baseline_indexed_at);
      }
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[creator-velocity-board-gate] Baseline lookup warning:', redactSecrets(err?.message || String(err)));
  }

  let boardsSyncedCount = 0;
  const boardsSem = new Semaphore(Math.max(1, Math.min(4, Number(concurrency) || 4)));
  const settled = await Promise.allSettled(eligibleTargets.map((t) => boardsSem.run(async () => {
    if (signal?.aborted) return;
    try {
      const isBaseline = baselineMap.has(t.competitorId) ? baselineMap.get(t.competitorId) : undefined;
      const bmRes = await syncBoardsMetadataFn(targetSql, {
        competitorId: t.competitorId,
        username: t.username,
        ...(isBaseline !== undefined ? { isBaseline } : {}),
        ...(signal ? { signal } : {})
      });
      if (bmRes?.ok) boardsSyncedCount += 1;
    } catch (bmErr) {
      if (isFatalPgSqlError(bmErr)) throw bmErr;
      console.warn(`[!] [Phase 1A] Boards metadata sync warning for ${redactCreator(t.username, { id: t.competitorId })}:`, redactSecrets(bmErr?.message || String(bmErr)));
    } finally {
      if (!skipJitter) await sleep(randomJitterMs(100, 220));
    }
  })));
  const firstFatal = settled.find((s) => s.status === 'rejected' && isFatalPgSqlError(s.reason));
  if (firstFatal) throw firstFatal.reason;

  return { boardsSyncedCount, eligibleBoardsCount: eligibleTargets.length, skippedBoardsCount };
}
