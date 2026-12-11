/**
 * src/modules/keywords/intake-rollback.mjs
 *
 * Post-commit fleet dispatch failure rollback & truthful HTTP 502/503 error helpers (< 115 LOC).
 * Strips partial `intake_batch_id`, `intake_batches[batchId]`, and `intake_ws_<wid>` metadata
 * and marks any created `newborn_runs` row `status = 'failed'` before rethrowing 502/503.
 */

import { jsonbParam } from '../../db/client.mjs';
import { createHttpError, redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  INTAKE_BATCH_RETENTION_DAYS,
  MAX_INTAKE_BATCHES_PER_ROW
} from './intake-helpers.mjs';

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
  const sortedIds = Array.from(new Set(
    (Array.isArray(keywordIds) ? keywordIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )).sort((a, b) => a - b);
  if (!intakeBatchId || sortedIds.length === 0) return;

  await sql`
    UPDATE workspace_keywords
    SET metadata = jsonb_set(
          (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
            || ${jsonbParam(sql, { intake_batch_id: intakeBatchId })},
          '{intake_batches}',
          COALESCE(
            (
              SELECT jsonb_object_agg(pruned.k, pruned.v)
              FROM (
                SELECT e.key AS k, e.value AS v
                FROM jsonb_each(
                  COALESCE(
                    CASE WHEN jsonb_typeof(metadata->'intake_batches') = 'object' THEN metadata->'intake_batches' ELSE NULL END,
                    '{}'::jsonb
                  ) || ${jsonbParam(sql, { [intakeBatchId]: batchEntry })}
                ) AS e(key, value)
                WHERE jsonb_typeof(e.value) = 'object'
                  AND CASE
                    WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                    THEN (e.value->>'created_at')::timestamptz >= NOW() - (${INTAKE_BATCH_RETENTION_DAYS}::int * INTERVAL '1 day')
                    ELSE FALSE
                  END
                ORDER BY (
                  CASE
                    WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                    THEN (e.value->>'created_at')::timestamptz
                    ELSE NULL
                  END
                ) DESC NULLS LAST, e.key DESC
                LIMIT ${MAX_INTAKE_BATCHES_PER_ROW}
              ) AS pruned
            ),
            '{}'::jsonb
          ),
          true
        ),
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
export function buildGitHubDispatchFailureError(dispatchRes = null, workflowFile = 'keyword-intelligence-velocity.yml') {
  const isMissingToken = Boolean(
    dispatchRes?.missingToken ||
    dispatchRes?.code === 'GITHUB_TOKEN_MISSING' ||
    dispatchRes?.error === 'GITHUB_TOKEN_MISSING'
  );
  const rawStatus = Number(dispatchRes?.status);
  const status = isMissingToken ? 503 : (rawStatus === 503 ? 503 : 502);
  const code = isMissingToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED';
  const rawMsg = dispatchRes?.message || dispatchRes?.error || `Failed to dispatch ${workflowFile}.`;
  return createHttpError(status, redactSecrets(String(rawMsg)), { code });
}

/**
 * Rolls back partial batch metadata stamped prior to a failed GitHub workflow dispatch:
 * - Removes `intake_batch_id` (when matching `batchId`) and `intake_batches[batchId]` from `workspace_keywords.metadata`
 * - Removes `intake_ws_<wid>` from `tracked_keywords.metadata` (when `clearTrackedIntakeKey` is true)
 * - Marks any created `newborn_runs` row `status = 'failed'`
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
  const sortedIds = Array.from(new Set(
    (Array.isArray(keywordIds) ? keywordIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )).sort((a, b) => a - b);

  if (cleanBatchId && sortedIds.length > 0) {
    await sql`
      UPDATE workspace_keywords
      SET metadata = CASE
            WHEN jsonb_typeof(metadata) = 'object' THEN
              CASE
                WHEN jsonb_typeof(metadata->'intake_batches') = 'object'
                  AND ((metadata->'intake_batches') - ${cleanBatchId}) = '{}'::jsonb
                THEN (
                  CASE WHEN metadata->>'intake_batch_id' = ${cleanBatchId}
                    THEN (metadata - 'intake_batch_id')
                    ELSE metadata END
                ) - 'intake_batches'
                WHEN jsonb_typeof(metadata->'intake_batches') = 'object'
                THEN jsonb_set(
                  CASE WHEN metadata->>'intake_batch_id' = ${cleanBatchId}
                    THEN (metadata - 'intake_batch_id')
                    ELSE metadata END,
                  '{intake_batches}',
                  (metadata->'intake_batches') - ${cleanBatchId},
                  false
                )
                ELSE CASE WHEN metadata->>'intake_batch_id' = ${cleanBatchId}
                  THEN (metadata - 'intake_batch_id')
                  ELSE metadata END
              END
            ELSE '{}'::jsonb
          END,
          updated_at = NOW()
      WHERE workspace_id = ${wid}
        AND keyword_id = ANY(${sortedIds}::int[]);
    `.catch((err) => {
      console.warn('[intake-rollback] workspace_keywords rollback warning:', redactSecrets(err?.message || String(err)));
    });
  }

  if (clearTrackedIntakeKey && sortedIds.length > 0) {
    const wsMetaKey = `intake_ws_${wid}`;
    await sql`
      UPDATE tracked_keywords
      SET metadata = CASE
            WHEN jsonb_typeof(metadata) = 'object' THEN metadata - ${wsMetaKey}
            ELSE '{}'::jsonb
          END,
          updated_at = NOW()
      WHERE id = ANY(${sortedIds}::int[])
        AND jsonb_typeof(metadata) = 'object'
        AND metadata ? ${wsMetaKey};
    `.catch((err) => {
      console.warn('[intake-rollback] tracked_keywords rollback warning:', redactSecrets(err?.message || String(err)));
    });
  }

  const numericRunId = Number(newbornRunId);
  if (Number.isInteger(numericRunId) && numericRunId > 0) {
    const safeErr = redactSecrets(String(failureMessage || 'Fleet dispatch failed.')).slice(0, 1000);
    await sql`
      UPDATE newborn_runs
      SET status = 'failed',
          progress_stage = 'failed',
          progress_detail = COALESCE(NULLIF(progress_detail, ''), ${safeErr}),
          error_message = COALESCE(NULLIF(error_message, ''), ${safeErr}),
          completed_at = COALESCE(completed_at, NOW())
      WHERE id = ${numericRunId}
        AND workspace_id = ${wid}
        AND status IN ('queued', 'running');
    `.catch((err) => {
      console.warn('[intake-rollback] newborn_runs mark-failed warning:', redactSecrets(err?.message || String(err)));
    });
  }

  return { rolled_back: true };
}
