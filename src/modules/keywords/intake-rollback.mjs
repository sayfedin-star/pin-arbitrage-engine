/**
 * src/modules/keywords/intake-rollback.mjs
 *
 * Post-commit fleet dispatch failure rollback & truthful HTTP 502/503 error helpers (`< 200 LOC`).
 * Transactional rollback implementations live in `./intake-rollback-tx.mjs` and are re-exported
 * here to preserve existing import contracts cleanly.
 */

import { jsonbParam } from '../../db/client.mjs';
import { createHttpError, redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  INTAKE_BATCH_RETENTION_DAYS,
  MAX_INTAKE_BATCHES_PER_ROW
} from './intake-helpers.mjs';
import {
  normalizePositiveIds,
  markFailedNewbornRun,
  rollbackIntakeBatchMetadata
} from './intake-rollback-metadata.mjs';
import { rollbackSurgicalIntakeBatch } from './intake-rollback-tx.mjs';

export {
  markFailedNewbornRun,
  rollbackSurgicalIntakeBatch,
  rollbackIntakeBatchMetadata
};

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
                    WHEN NOT (e.value ? 'created_at') THEN TRUE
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
  const status = isMissingToken ? 503 : (rawStatus === 503 ? 503 : 502);
  const code = isMissingToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED';
  const rawMsg = dispatchRes?.message || dispatchRes?.error || `Failed to dispatch ${workflowFile}.`;
  const cleanMsg = redactSecrets(String(rawMsg));
  const finalMsg = partialDispatch
    ? `Partial fleet dispatch (${dispatchedPipelines.join(', ') || 'prior pipeline'} already dispatched; batch preserved): ${cleanMsg}`
    : cleanMsg;
  const err = createHttpError(status, finalMsg, { code });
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
