/**
 * src/modules/keywords/intake-rollback.mjs
 *
 * Post-commit fleet dispatch failure rollback & truthful HTTP 502/503 error helpers (`< 450 LOC`).
 * - `rollbackSurgicalIntakeBatch`: transactional mixed-batch rollback on total dispatch failure (`0` workflows dispatched).
 * - `markFailedNewbornRun`: marks only a failed Newborn run row on partial multi-workflow dispatch without touching live keyword batches.
 * - `rollbackIntakeBatchMetadata`: strips batch metadata for pre-existing batch syncs (`keywords-sync-batch.mjs`).
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { createHttpError, redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  INTAKE_BATCH_RETENTION_DAYS,
  MAX_INTAKE_BATCHES_PER_ROW
} from './intake-helpers.mjs';

function normalizePositiveIds(arr) {
  return Array.from(new Set(
    (Array.isArray(arr) ? arr : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )).sort((a, b) => a - b);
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

/**
 * Marks a queued/pending/running `newborn_runs` row as `'failed'` without rolling back
 * any committed keyword/folder rows or sibling workflow batches (used on partial dispatch).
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
  await sql`
    UPDATE newborn_runs
    SET status = 'failed',
        progress_stage = 'failed',
        progress_detail = COALESCE(NULLIF(progress_detail, ''), ${safeErr}),
        error_message = COALESCE(NULLIF(error_message, ''), ${safeErr}),
        completed_at = COALESCE(completed_at, NOW())
    WHERE id = ${numericRunId}
      AND workspace_id = ${wid}
      AND status IN ('queued', 'pending', 'running');
  `.catch((err) => {
    console.warn('[intake-rollback] newborn_runs mark-failed warning:', redactSecrets(err?.message || String(err)));
  });
  return { marked: true };
}

/**
 * Transactional surgical mixed-batch rollback when ZERO fleet workflows dispatched (`502/503`).
 * Deletes only rows newly inserted by this batch and restores prior state on pre-existing rows
 * without clobbering concurrent same-workspace batches or sibling workspaces.
 */
export async function rollbackSurgicalIntakeBatch(sql, {
  batchDelta = null,
  failedNewbornRunId = null
} = {}) {
  if (!sql || typeof sql !== 'function' || !batchDelta || typeof batchDelta !== 'object') {
    return { rolled_back: false };
  }
  const wid = parsePositiveWorkspaceId(batchDelta.workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanBatchId = typeof batchDelta.batchId === 'string' && batchDelta.batchId.trim()
    ? batchDelta.batchId.trim()
    : null;
  const targetFolderId = Number.isInteger(Number(batchDelta.targetFolderId)) && Number(batchDelta.targetFolderId) > 0
    ? Number(batchDelta.targetFolderId)
    : null;
  const newTkIds = normalizePositiveIds(batchDelta.newlyInsertedTrackedKeywordIds);
  const newWkIds = normalizePositiveIds(batchDelta.newlyInsertedWorkspaceKeywordIds);
  const newKfiIds = normalizePositiveIds(batchDelta.newlyInsertedFolderItemKeywordIds);
  const priorKfis = (Array.isArray(batchDelta.priorFolderItems) ? batchDelta.priorFolderItems : [])
    .map((r) => ({
      keyword_id: Number(r?.keyword_id),
      is_active: r?.is_active !== false,
      serp_top_n: (r?.serp_top_n === null || r?.serp_top_n === undefined) ? null : Number(r.serp_top_n)
    }))
    .filter((r) => Number.isInteger(r.keyword_id) && r.keyword_id > 0)
    .sort((a, b) => a.keyword_id - b.keyword_id);
  const priorWks = (Array.isArray(batchDelta.priorWorkspaceKeywords) ? batchDelta.priorWorkspaceKeywords : [])
    .map((r) => {
      const priorMeta = (r?.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata)) ? r.metadata : {};
      const priorBatchId = (typeof priorMeta.intake_batch_id === 'string' && priorMeta.intake_batch_id.trim())
        ? priorMeta.intake_batch_id.trim()
        : null;
      return {
        keyword_id: Number(r?.keyword_id),
        prior_is_active: r?.is_active !== false,
        prior_batch_id: priorBatchId
      };
    })
    .filter((r) => Number.isInteger(r.keyword_id) && r.keyword_id > 0)
    .sort((a, b) => a.keyword_id - b.keyword_id);
  const wsMetaKey = `intake_ws_${wid}`;
  const priorTks = (Array.isArray(batchDelta.priorTrackedKeywords) ? batchDelta.priorTrackedKeywords : [])
    .filter((r) => Number.isInteger(Number(r?.id)) && Number(r.id) > 0);
  const withPriorTkMeta = [];
  const withoutPriorTkMetaIds = [];
  for (const r of priorTks) {
    const id = Number(r.id);
    const meta = (r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata)) ? r.metadata : {};
    const priorWs = meta[wsMetaKey];
    if (priorWs && typeof priorWs === 'object' && !Array.isArray(priorWs)) {
      withPriorTkMeta.push({ id, prior_ws_meta: priorWs });
    } else {
      withoutPriorTkMetaIds.push(id);
    }
  }
  withPriorTkMeta.sort((a, b) => a.id - b.id);
  withoutPriorTkMetaIds.sort((a, b) => a - b);
  const numericRunId = Number(failedNewbornRunId);

  try {
    await runInTx(sql, async (tx) => {
      if (Number.isInteger(numericRunId) && numericRunId > 0) {
        await tx`
          DELETE FROM newborn_runs
          WHERE id = ${numericRunId}
            AND workspace_id = ${wid}
            AND github_run_id IS NULL
            AND status IN ('queued', 'pending', 'failed');
        `;
      }

      if (targetFolderId !== null && newKfiIds.length > 0) {
        await tx`
          DELETE FROM keyword_folder_items
          WHERE folder_id = ${targetFolderId}
            AND workspace_id = ${wid}
            AND keyword_id = ANY(${newKfiIds}::int[]);
        `;
      }

      if (targetFolderId !== null && priorKfis.length > 0) {
        await tx`
          UPDATE keyword_folder_items AS kfi
          SET is_active = x.is_active,
              serp_top_n = x.serp_top_n
          FROM jsonb_to_recordset(${jsonbParam(tx, priorKfis)}) AS x(keyword_id int, is_active boolean, serp_top_n int)
          WHERE kfi.folder_id = ${targetFolderId}
            AND kfi.workspace_id = ${wid}
            AND kfi.keyword_id = x.keyword_id;
        `;
      }

      if (newWkIds.length > 0) {
        await tx`
          DELETE FROM workspace_keywords
          WHERE workspace_id = ${wid}
            AND keyword_id = ANY(${newWkIds}::int[]);
        `;
      }

      if (priorWks.length > 0) {
        await tx`
          WITH target_rows AS (
            SELECT
              wk.workspace_id,
              wk.keyword_id,
              wk.is_active AS cur_is_active,
              wk.metadata AS cur_meta,
              x.prior_is_active,
              x.prior_batch_id,
              CASE
                WHEN ${cleanBatchId}::text IS NULL THEN wk.metadata
                WHEN jsonb_typeof(wk.metadata) <> 'object' THEN '{}'::jsonb
                WHEN jsonb_typeof(wk.metadata->'intake_batches') = 'object'
                  AND ((wk.metadata #- ARRAY['intake_batches', ${cleanBatchId}::text])->'intake_batches') = '{}'::jsonb
                THEN wk.metadata - 'intake_batches'
                WHEN jsonb_typeof(wk.metadata->'intake_batches') = 'object'
                THEN wk.metadata #- ARRAY['intake_batches', ${cleanBatchId}::text]
                ELSE wk.metadata
              END AS stripped_meta
            FROM workspace_keywords wk
            JOIN jsonb_to_recordset(${jsonbParam(tx, priorWks)}) AS x(keyword_id int, prior_is_active boolean, prior_batch_id text)
              ON wk.keyword_id = x.keyword_id
            WHERE wk.workspace_id = ${wid}
          )
          UPDATE workspace_keywords AS wk
          SET is_active = CASE
                WHEN ${cleanBatchId}::text IS NULL
                  OR jsonb_typeof(t.cur_meta) <> 'object'
                  OR t.cur_meta->>'intake_batch_id' IS NULL
                  OR t.cur_meta->>'intake_batch_id' = ${cleanBatchId}::text
                THEN t.prior_is_active
                ELSE t.cur_is_active
              END,
              metadata = CASE
                WHEN ${cleanBatchId}::text IS NULL THEN t.cur_meta
                WHEN jsonb_typeof(t.cur_meta) <> 'object' THEN '{}'::jsonb
                WHEN (t.cur_meta->>'intake_batch_id') = ${cleanBatchId}::text AND t.prior_batch_id IS NOT NULL
                THEN jsonb_set(t.stripped_meta, '{intake_batch_id}', to_jsonb(t.prior_batch_id), true)
                WHEN (t.cur_meta->>'intake_batch_id') = ${cleanBatchId}::text
                THEN t.stripped_meta - 'intake_batch_id'
                ELSE t.stripped_meta
              END,
              updated_at = NOW()
          FROM target_rows t
          WHERE wk.workspace_id = t.workspace_id
            AND wk.keyword_id = t.keyword_id;
        `;
      }

      if (cleanBatchId && withoutPriorTkMetaIds.length > 0) {
        await tx`
          UPDATE tracked_keywords
          SET metadata = CASE
                WHEN jsonb_typeof(metadata->${wsMetaKey}) = 'object'
                  AND (metadata->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}
                THEN metadata - ${wsMetaKey}
                WHEN jsonb_typeof(metadata->${wsMetaKey}) = 'object'
                  AND jsonb_typeof(metadata->${wsMetaKey}->'batches') = 'object'
                  AND (metadata->${wsMetaKey}->'batches') ? ${cleanBatchId}
                THEN jsonb_set(metadata, ARRAY[${wsMetaKey}, 'batches'], (metadata->${wsMetaKey}->'batches') - ${cleanBatchId}, false)
                ELSE metadata
              END,
              updated_at = NOW()
          WHERE id = ANY(${withoutPriorTkMetaIds}::int[])
            AND jsonb_typeof(metadata) = 'object'
            AND metadata ? ${wsMetaKey};
        `;
      }

      if (cleanBatchId && withPriorTkMeta.length > 0) {
        await tx`
          UPDATE tracked_keywords AS tk
          SET metadata = CASE
                WHEN jsonb_typeof(tk.metadata->${wsMetaKey}) = 'object'
                  AND (tk.metadata->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}
                THEN jsonb_set(tk.metadata, ARRAY[${wsMetaKey}], x.prior_ws_meta, true)
                WHEN jsonb_typeof(tk.metadata->${wsMetaKey}) = 'object'
                  AND jsonb_typeof(tk.metadata->${wsMetaKey}->'batches') = 'object'
                  AND (tk.metadata->${wsMetaKey}->'batches') ? ${cleanBatchId}
                THEN jsonb_set(tk.metadata, ARRAY[${wsMetaKey}, 'batches'], (tk.metadata->${wsMetaKey}->'batches') - ${cleanBatchId}, false)
                ELSE tk.metadata
              END,
              updated_at = NOW()
          FROM jsonb_to_recordset(${jsonbParam(tx, withPriorTkMeta)}) AS x(id int, prior_ws_meta jsonb)
          WHERE tk.id = x.id
            AND jsonb_typeof(tk.metadata) = 'object'
            AND tk.metadata ? ${wsMetaKey};
        `;
      }

      if (newTkIds.length > 0) {
        await tx`
          DELETE FROM tracked_keywords tk
          WHERE tk.id = ANY(${newTkIds}::int[])
            AND NOT EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tk.id)
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id)
            AND NOT EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.keyword_id = tk.id)
            AND NOT EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.seed_keyword_id = tk.id OR ke.tracked_keyword_id = tk.id)
            AND NOT EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.source_keyword_id = tk.id);
        `;
      }
    });
    return { rolled_back: true };
  } catch (err) {
    console.warn('[intake-rollback] surgical rollback warning:', redactSecrets(err?.message || String(err)));
    return { rolled_back: false };
  }
}

/**
 * Rolls back partial batch metadata stamped prior to a failed GitHub workflow dispatch
 * for pre-existing keyword batches (e.g. `POST /api/keywords/sync { keyword_ids }`).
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

  await markFailedNewbornRun(sql, { workspaceId: wid, newbornRunId, failureMessage });

  return { rolled_back: true };
}
