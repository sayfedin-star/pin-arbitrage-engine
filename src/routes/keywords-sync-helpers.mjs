/**
 * src/routes/keywords-sync-helpers.mjs
 *
 * Extracted helpers and batch fleet dispatcher for `POST /api/keywords/sync` (`<= 418 NL`).
 * Enforces uniform `[5, 50]` `serp_top_n` ceiling via `clampSerpTopN` and `<= 2` direct crawl pages.
 */

import { assertKeywordsInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { generateIntakeBatchId, MAX_INTAKE_KEYWORDS } from '../modules/keywords/intake-helpers.mjs';
import {
  rollbackIntakeBatchMetadata,
  stampWorkspaceKeywordsIntakeBatch
} from '../modules/keywords/intake-rollback.mjs';
import { isCampaignFolderMetadataPaused } from '../lib/sql-guards.mjs';
import { clampSerpTopN } from '../lib/validators.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import { verifyGitHubDispatchPreflight } from '../http/github-workflow-preflight.mjs';
import { jsonResponse } from '../http/security-and-response.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { primStr } from './route-helpers.mjs';

export const preflightErrorRes = (pf) => jsonResponse({
  success: false,
  error: pf?.code || 'GITHUB_TOKEN_MISSING',
  message: pf?.message || 'Fleet execution mode requires GITHUB_TOKEN or GITHUB_PAT to be configured on the server.'
}, pf?.status || 503);

export const dispatchFailureRes = (dRes) => {
  const status = dRes?.missingToken ? 503 : (dRes?.status === 503 ? 503 : 502);
  const code = dRes?.missingToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED';
  return jsonResponse({ success: false, error: code, message: dRes?.error || 'Failed to dispatch keyword-intelligence-velocity.yml' }, status);
};

export function resolveClampedSerpMaxPins(candidates) {
  for (const raw of (Array.isArray(candidates) ? candidates : [candidates])) {
    const clamped = clampSerpTopN(raw, null, { allowNull: true });
    if (clamped !== null) return clamped;
  }
  return null;
}

export function resolveClampedDirectCrawlPages(rawPagesVal) {
  if (rawPagesVal === undefined || rawPagesVal === null || rawPagesVal === '') return undefined;
  const parsed = (typeof rawPagesVal === 'number' || typeof rawPagesVal === 'string') ? Number(rawPagesVal) : NaN;
  const base = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 2;
  return Math.max(1, Math.min(2, base));
}

export async function queryKeywordsForFleetDispatch(sql, ids, numericWid) {
  return sql`
    SELECT
      tk.id,
      tk.keyword,
      COALESCE(
        (SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n))
         FROM keyword_folder_items kfi
         JOIN keyword_folders kf ON kf.id = kfi.folder_id
         WHERE kfi.keyword_id = tk.id AND kf.workspace_id = ${numericWid}),
        ws.default_serp_top_n,
        25
      )::int AS target_pin_count
    FROM tracked_keywords tk
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ${numericWid}
    WHERE tk.id = ANY(${ids}::int[]);
  `;
}

export function folderPauseErrorRes(folder, force) {
  if (!folder || force) return null;
  if (folder.serp_crawl_enabled === false) {
    return jsonResponse({ success: false, error: 'CAMPAIGN_SERP_CRAWL_DISABLED', message: 'SERP crawling is disabled for this campaign folder.' }, 409);
  }
  if (isCampaignFolderMetadataPaused(folder.metadata)) {
    return jsonResponse({ success: false, error: 'FOLDER_CRAWLING_PAUSED', message: 'Crawling is paused or fleet ingestion is blocked for this campaign folder.' }, 409);
  }
  return null;
}

export async function handleBatchKeywordIdsSync({
  sql, workspaceId, numericWid, env, reply, body, folderRow, execMode,
  invalidateKeywordMutationCaches
}) {
  if (!Array.isArray(body.keyword_ids) || body.keyword_ids.length === 0) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid non-empty array of positive integer keyword_ids is required.' }, 400);
  }
  if (body.keyword_ids.length > MAX_INTAKE_KEYWORDS) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Batch keyword sync is limited to at most ${MAX_INTAKE_KEYWORDS} keywords per request.` }, 400);
  }
  const parsedIds = [];
  for (const raw of body.keyword_ids) {
    const pid = parseStrictPositiveInt(raw);
    if (!pid) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_ids array is required.' }, 400);
    parsedIds.push(pid);
  }
  const uniqueIds = [...new Set(parsedIds)];
  if (uniqueIds.length > MAX_INTAKE_KEYWORDS) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Batch keyword sync is limited to at most ${MAX_INTAKE_KEYWORDS} unique keywords per request.` }, 400);
  }
  if (execMode === 'direct') {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Batch keyword_ids sync requires fleet execution_mode.' }, 400);
  }

  try {
    await assertKeywordsInWorkspace(sql, uniqueIds, numericWid);
  } catch (err) {
    return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409] });
  }

  const pfBatch = verifyGitHubDispatchPreflight(env, { allowPat: true });
  if (!pfBatch.ok) return preflightErrorRes(pfBatch);

  let runnableIds = uniqueIds;
  let skippedCount = 0;
  if (!folderRow && !body.force) {
    const linkedRows = await sql`
      SELECT kfi.keyword_id, kf.id AS folder_id, kf.serp_crawl_enabled, kf.metadata
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.keyword_id = ANY(${uniqueIds}::int[])
        AND kfi.workspace_id = ${numericWid}
        AND kf.workspace_id = ${numericWid};
    `;
    const byKw = new Map();
    for (const r of (Array.isArray(linkedRows) ? linkedRows : [])) {
      const kid = Number(r?.keyword_id);
      if (!Number.isInteger(kid) || kid <= 0) continue;
      if (!byKw.has(kid)) byKw.set(kid, []);
      byKw.get(kid).push(r);
    }
    runnableIds = [];
    let allSkippedDisabled = true;
    for (const kid of uniqueIds) {
      const folders = byKw.get(kid);
      if (!folders || folders.length === 0 || folders.some((f) => f && f.serp_crawl_enabled !== false && !isCampaignFolderMetadataPaused(f.metadata))) {
        runnableIds.push(kid);
      } else {
        skippedCount++;
        if (!folders.every((f) => f && f.serp_crawl_enabled === false)) allSkippedDisabled = false;
      }
    }
    if (runnableIds.length === 0) {
      return jsonResponse({
        success: false,
        error: allSkippedDisabled ? 'CAMPAIGN_SERP_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED',
        message: allSkippedDisabled
          ? 'SERP crawling is disabled for all campaign folders linked to these keywords.'
          : 'Crawling is paused or fleet ingestion is blocked for all campaign folders linked to these keywords.'
      }, 409);
    }
  }

  const kwRows = await queryKeywordsForFleetDispatch(sql, runnableIds, numericWid);
  const rowById = new Map((Array.isArray(kwRows) ? kwRows : []).map((r) => [Number(r.id), r]));
  const seenKw = new Set();
  const kws = [];
  const dispatchedIds = [];
  let maxTargetPinCount = null;
  for (const kid of runnableIds) {
    const row = rowById.get(kid);
    const term = primStr(row?.keyword).trim();
    if (!term || seenKw.has(term.toLowerCase())) continue;
    seenKw.add(term.toLowerCase());
    kws.push(term);
    dispatchedIds.push(kid);
    const tc = Number(row?.target_pin_count);
    if (Number.isFinite(tc) && tc > 0 && (maxTargetPinCount === null || tc > maxTargetPinCount)) maxTargetPinCount = tc;
  }
  if (kws.length === 0) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'No matching keywords found in workspace.' }, 404);

  const clampedDispatchMax = resolveClampedSerpMaxPins([body.max_serp_pins, body.max_pins, folderRow?.serp_top_n, maxTargetPinCount]);
  const intakeBatchId = generateIntakeBatchId(numericWid);
  const sortedDispatchIds = dispatchedIds.slice().sort((a, b) => a - b);
  await stampWorkspaceKeywordsIntakeBatch(sql, {
    workspaceId: numericWid,
    keywordIds: sortedDispatchIds,
    intakeBatchId,
    batchEntry: { created_at: new Date().toISOString(), source: 'keywords_sync_batch', run_expansion: false }
  });
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'keyword-intelligence-velocity.yml',
    allowPat: true,
    timeoutMs: 10000,
    inputs: {
      target_keyword: '',
      intake_batch_id: intakeBatchId,
      ...(folderRow ? { folder_id: String(folderRow.id) } : {}),
      workspace_id: String(numericWid),
      max_pins: clampedDispatchMax !== null ? String(clampedDispatchMax) : '',
      enable_serp_harvest: 'true'
    }
  });
  if (!dRes?.ok) {
    await rollbackIntakeBatchMetadata(sql, { workspaceId: numericWid, keywordIds: sortedDispatchIds, intakeBatchId, clearTrackedIntakeKey: false });
    return dispatchFailureRes(dRes);
  }
  await invalidateKeywordMutationCaches(workspaceId);
  return jsonResponse({
    success: true, accepted: true, queued: true, dispatched: true, execution_mode: 'fleet',
    intake_batch_id: intakeBatchId,
    dispatched_count: kws.length, skipped_count: skippedCount, keyword_ids: dispatchedIds, keywords: kws
  }, 202);
}
