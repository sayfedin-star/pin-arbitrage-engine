/**
 * src/modules/keywords/intake-rollback.mjs
 *
 * Post-commit fleet dispatch failure rollback, workspace_keywords intake-batch stamping,
 * and truthful HTTP 502/503 error helpers (`< 220 LOC`, 0 SCCs).
 * Re-exports `rollbackSurgicalIntakeBatch` from `./intake-rollback-tx.mjs`.
 */

import { runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { normalizePositiveIntList as normalizePositiveIds } from '../../lib/validators.mjs';
import { createHttpError, redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { lockTrackedKeywordsForUpdateTx } from '../workspaces/tracked-keyword-reaper.mjs';
import { invalidateNewbornRunCache } from '../newborn/run-read-cache.mjs';
import { buildPrunedIntakeBatchesMetaSql } from './intake-helpers.mjs';
import {
  stripTrackedKeywordBatchMetaTx,
  rollbackSurgicalIntakeBatch
} from './intake-rollback-tx.mjs';

export { rollbackSurgicalIntakeBatch };

/**
 * Marks a queued/pending/running `newborn_runs` row as `'failed'` without rolling back
 * committed keyword/folder rows or sibling workflow batches (used on partial dispatch).
 */
export async function markFailedNewbornRun(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  newbornRunId = null,
  failureMessage = ''
} = {}) {
  const numericRunId = Number(newbornRunId);
  if (!sql || typeof sql !== 'function' || !Number.isInteger(numericRunId) || numericRunId <= 0) {
    return { marked: false };
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const safeErr = redactSecrets(String(failureMessage || 'Fleet dispatch failed.')).slice(0, 1000);
  try {
    await sql`
      UPDATE newborn_runs
      SET status = 'failed',
          progress_stage = 'failed',
          progress_detail = COALESCE(NULLIF(progress_detail, ''), ${safeErr}),
          error_message = COALESCE(NULLIF(error_message, ''), ${safeErr}),
          completed_at = COALESCE(completed_at, NOW())
      WHERE id = ${numericRunId}
        AND workspace_id = ${wid}
        AND status IN ('waiting_for_serp', 'queued', 'pending', 'running');
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[intake-rollback] newborn_runs mark-failed warning:', redactSecrets(err?.message || String(err)));
  }
  invalidateNewbornRunCache(numericRunId, wid);
  return { marked: true };
}

/**
 * Surgically rolls back partial batch metadata stamped prior to a failed GitHub workflow
 * dispatch for pre-existing keyword batches (`POST /api/keywords/sync { keyword_ids }`).
 */
export async function rollbackIntakeBatchMetadata(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  keywordIds = [],
  intakeBatchId = null,
  clearTrackedIntakeKey = true,
  newbornRunId = null,
  failureMessage = ''
} = {}) {
  if (!sql || typeof sql !== 'function') return { rolled_back: false };
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;
  const sortedIds = normalizePositiveIds(keywordIds);
  const wsMetaKey = `intake_ws_${wid}`;

  if (sortedIds.length > 0 && cleanBatchId) {
    try {
      await runInTx(sql, async (tx) => {
        await lockTrackedKeywordsForUpdateTx(tx, sortedIds);
        await tx`
          SELECT wk.keyword_id FROM workspace_keywords wk
          WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ANY(${sortedIds}::int[])
          ORDER BY wk.keyword_id ASC FOR UPDATE;
        `;

        await tx`
          UPDATE workspace_keywords
          SET metadata = CASE
                WHEN jsonb_typeof(metadata) <> 'object' THEN '{}'::jsonb
                WHEN (metadata->>'intake_batch_id') = ${cleanBatchId}::text THEN
                  CASE
                    WHEN jsonb_typeof(metadata->'intake_batches') = 'object'
                      AND ((metadata->'intake_batches') - ${cleanBatchId}::text) <> '{}'::jsonb
                    THEN jsonb_set(
                      metadata #- ARRAY['intake_batches', ${cleanBatchId}::text],
                      '{intake_batch_id}',
                      COALESCE(
                        (
                          SELECT to_jsonb(e.key)
                          FROM jsonb_each((metadata->'intake_batches') - ${cleanBatchId}::text) AS e(key, value)
                          WHERE jsonb_typeof(e.value) = 'object'
                          ORDER BY (e.value->>'created_at') DESC NULLS LAST, e.key DESC
                          LIMIT 1
                        ),
                        'null'::jsonb
                      ),
                      true
                    )
                    ELSE (metadata - 'intake_batch_id') - 'intake_batches'
                  END
                WHEN jsonb_typeof(metadata->'intake_batches') = 'object'
                  AND ((metadata->'intake_batches') - ${cleanBatchId}::text) = '{}'::jsonb
                THEN metadata - 'intake_batches'
                WHEN jsonb_typeof(metadata->'intake_batches') = 'object'
                THEN metadata #- ARRAY['intake_batches', ${cleanBatchId}::text]
                ELSE metadata
              END,
              updated_at = NOW()
          WHERE workspace_id = ${wid}
            AND keyword_id = ANY(${sortedIds}::int[]);
        `;

        if (clearTrackedIntakeKey) {
          await stripTrackedKeywordBatchMetaTx(tx, { wsMetaKey, cleanBatchId, keywordIds: sortedIds });
        }
      });
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[intake-rollback] batch metadata rollback warning:', redactSecrets(err?.message || String(err)));
    }
  }

  await markFailedNewbornRun(sql, { workspaceId: wid, newbornRunId, failureMessage });
  return { rolled_back: true };
}

/**
 * Atomically stamps a new `intake_batch_id` + `intake_batches[batchId]` entry on existing
 * `workspace_keywords` rows while pruning stale (> 7d) and excess (> 16 newest) entries.
 */
export async function stampWorkspaceKeywordsIntakeBatch(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  keywordIds = [],
  intakeBatchId,
  batchEntry
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const sortedIds = normalizePositiveIds(keywordIds);
  if (!intakeBatchId || sortedIds.length === 0) return;

  const mergedMetaSql = buildPrunedIntakeBatchesMetaSql(sql, {
    metaColSql: sql`metadata`,
    intakeBatchId,
    batchEntry
  });
  await sql`
    UPDATE workspace_keywords
    SET metadata = ${mergedMetaSql},
        updated_at = NOW()
    WHERE workspace_id = ${wid}
      AND keyword_id = ANY(${sortedIds}::int[]);
  `;
}

/**
 * Formats the HTTP response after `POST /api/keywords/sync` delegates an unknown keyword/slug
 * through `runModularKeywordIntake`.
 */
export function buildUnknownSlugSyncPayload(intakeResult, normalizedTerm, execMode) {
  const createdKw = intakeResult?.keywords?.[0] || null;
  if (execMode !== 'direct') {
    return {
      status: 202,
      body: {
        ...intakeResult,
        success: true,
        accepted: true,
        queued: true,
        dispatched: true,
        execution_mode: 'fleet',
        keyword_id: createdKw?.id ?? null,
        keyword: createdKw?.keyword || normalizedTerm
      }
    };
  }
  const serp0 = intakeResult?.serp_results?.[0] || {};
  const syncOk = serp0.success !== false;
  return {
    status: 200,
    body: {
      ...intakeResult,
      success: syncOk,
      status: syncOk ? 'success' : 'failed',
      keyword_id: createdKw?.id ?? null,
      keyword: createdKw?.keyword || normalizedTerm,
      result: {
        ...serp0,
        success: syncOk,
        status: syncOk ? 'completed' : 'failed',
        crawled_pins: Number(serp0?.crawled_pins ?? serp0?.pins_collected ?? 0),
        message: serp0?.message || (syncOk ? 'Synchronized successfully' : (serp0?.error || 'SERP synchronization failed'))
      }
    }
  };
}

/**
 * Builds a truthful HTTP 502/503 error for failed GitHub Actions workflow dispatches.
 * Strictly maps missing tokens to 503 (`GITHUB_TOKEN_MISSING`) and dispatch failures to
 * 502 or 503 (`GITHUB_DISPATCH_FAILED`) — never HTTP 200.
 */
export function buildGitHubDispatchFailureError(
  dispatchRes = null,
  workflowFile = 'keyword-intelligence-velocity.yml',
  {
    partialDispatch = false,
    dispatchedPipelines = [],
    failedPipeline = null,
    intakeBatchId = null,
    failedNewbornRunId = null
  } = {}
) {
  const isMissingToken = Boolean(
    dispatchRes?.missingToken ||
    dispatchRes?.code === 'GITHUB_TOKEN_MISSING' ||
    dispatchRes?.error === 'GITHUB_TOKEN_MISSING'
  );
  const rawStatus = Number(dispatchRes?.status ?? dispatchRes?.statusCode);
  const isRateLimited = !isMissingToken && rawStatus === 429;
  const rawCode = typeof dispatchRes?.code === 'string' && dispatchRes.code.trim()
    ? dispatchRes.code.trim()
    : (typeof dispatchRes?.error === 'string' && /^[A-Z0-9_]{3,64}$/.test(dispatchRes.error.trim())
      ? dispatchRes.error.trim()
      : null);
  const status = isMissingToken ? 503 : (isRateLimited ? 429 : (rawStatus === 503 ? 503 : 502));
  const code = isMissingToken ? 'GITHUB_TOKEN_MISSING' : (isRateLimited ? (rawCode || 'RATE_LIMITED') : 'GITHUB_DISPATCH_FAILED');
  const rawMsg = dispatchRes?.message || dispatchRes?.error || `Failed to dispatch ${workflowFile}.`;
  const cleanMsg = redactSecrets(String(rawMsg));
  const finalMsg = partialDispatch
    ? `Partial fleet dispatch (${dispatchedPipelines.join(', ') || 'prior pipeline'} already dispatched; batch preserved): ${cleanMsg}`
    : cleanMsg;
  const err = createHttpError(status, finalMsg, { code });
  const retryAfter = Number(dispatchRes?.retryAfter ?? dispatchRes?.retry_after_seconds);
  if (isRateLimited && Number.isInteger(retryAfter) && retryAfter > 0) err.retryAfter = retryAfter;
  if (isRateLimited && dispatchRes?.active_runs !== undefined) err.active_runs = Number(dispatchRes.active_runs);
  if (isRateLimited && dispatchRes?.max_active_runs !== undefined) err.max_active_runs = Number(dispatchRes.max_active_runs);
  if (partialDispatch) {
    err.partial_dispatch = true;
    err.dispatched_pipelines = dispatchedPipelines;
    if (failedPipeline) err.failed_pipeline = failedPipeline;
    if (intakeBatchId) err.intake_batch_id = intakeBatchId;
    if (Number.isInteger(Number(failedNewbornRunId)) && Number(failedNewbornRunId) > 0) {
      err.failed_newborn_run_id = Number(failedNewbornRunId);
    }
  }
  return err;
}
