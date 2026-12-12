/**
 * src/modules/keywords/intake-rollback-metadata.mjs
 *
 * Surgical `tracked_keywords` & `workspace_keywords` intake-batch metadata stripping helpers
 * (`< 240 LOC`). Acquires deterministic `FOR UPDATE` locks and removes ONLY `cleanBatchId`
 * from JSONB `batches`/`intake_batches` maps without clobbering concurrent sibling batches.
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { lockTrackedKeywordsForUpdateTx } from '../workspaces/tracked-keyword-reaper.mjs';

export function normalizePositiveIds(arr) {
  return Array.from(new Set(
    (Array.isArray(arr) ? arr : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )).sort((a, b) => a - b);
}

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
        AND status IN ('queued', 'pending', 'running');
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[intake-rollback] newborn_runs mark-failed warning:', redactSecrets(err?.message || String(err)));
  }
  return { marked: true };
}

/**
 * Surgically removes ONLY `cleanBatchId` from `tracked_keywords.metadata[wsMetaKey]` when no
 * prior `wsMetaKey` existed before this batch; deletes `wsMetaKey` ONLY if zero sibling batches remain.
 */
export async function stripTrackedKeywordBatchMetaTx(tx, { wsMetaKey, cleanBatchId, keywordIds }) {
  if (!cleanBatchId || !Array.isArray(keywordIds) || keywordIds.length === 0) return;
  await tx`
    UPDATE tracked_keywords
    SET metadata = CASE
          WHEN jsonb_typeof(metadata->${wsMetaKey}) = 'object'
            AND (CASE WHEN jsonb_typeof(metadata->${wsMetaKey}->'batches') = 'object'
              THEN (metadata->${wsMetaKey}->'batches') - ${cleanBatchId}::text ELSE '{}'::jsonb END) = '{}'::jsonb
            AND (COALESCE(metadata->${wsMetaKey}->>'intake_batch_id', '') = ''
              OR (metadata->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}::text)
          THEN metadata - ${wsMetaKey}
          WHEN jsonb_typeof(metadata->${wsMetaKey}) = 'object'
            AND jsonb_typeof(metadata->${wsMetaKey}->'batches') = 'object'
            AND (metadata->${wsMetaKey}->'batches') ? ${cleanBatchId}::text
          THEN CASE
            WHEN (metadata->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}::text THEN
              jsonb_set(
                metadata #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text],
                ARRAY[${wsMetaKey}],
                ((metadata #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text])->${wsMetaKey})
                  || COALESCE(
                    (
                      SELECT jsonb_build_object(
                        'intake_batch_id', e.key,
                        'country', COALESCE(e.value->'country', metadata->${wsMetaKey}->'country'),
                        'run_expansion', COALESCE(e.value->'run_expansion', metadata->${wsMetaKey}->'run_expansion')
                      )
                      FROM jsonb_each((metadata->${wsMetaKey}->'batches') - ${cleanBatchId}::text) AS e(key, value)
                      WHERE jsonb_typeof(e.value) = 'object'
                      ORDER BY (e.value->>'created_at') DESC NULLS LAST, e.key DESC
                      LIMIT 1
                    ),
                    '{}'::jsonb
                  ),
                true
              )
            ELSE metadata #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text]
          END
          ELSE metadata
        END,
        updated_at = NOW()
    WHERE id = ANY(${keywordIds}::int[])
      AND jsonb_typeof(metadata) = 'object'
      AND metadata ? ${wsMetaKey};
  `;
}

/**
 * Restores `prior_ws_meta` on `tracked_keywords` ONLY if no concurrent sibling batch arrived;
 * otherwise surgically strips ONLY `cleanBatchId` from `batches` and preserves live sibling metadata.
 */
export async function restoreTrackedKeywordBatchMetaTx(tx, { wsMetaKey, cleanBatchId, withPriorTkMeta }) {
  if (!cleanBatchId || !Array.isArray(withPriorTkMeta) || withPriorTkMeta.length === 0) return;
  await tx`
    UPDATE tracked_keywords AS tk
    SET metadata = CASE
          WHEN jsonb_typeof(tk.metadata->${wsMetaKey}) = 'object'
            AND (tk.metadata->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}::text
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_object_keys(
                CASE WHEN jsonb_typeof(tk.metadata->${wsMetaKey}->'batches') = 'object'
                  THEN (tk.metadata->${wsMetaKey}->'batches') - ${cleanBatchId}::text
                  ELSE '{}'::jsonb END
              ) AS b(k)
              WHERE NOT (COALESCE(x.prior_batch_keys, '[]'::jsonb) ? b.k)
            )
          THEN jsonb_set(tk.metadata, ARRAY[${wsMetaKey}], x.prior_ws_meta, true)
          WHEN jsonb_typeof(tk.metadata->${wsMetaKey}) = 'object'
            AND jsonb_typeof(tk.metadata->${wsMetaKey}->'batches') = 'object'
            AND (tk.metadata->${wsMetaKey}->'batches') ? ${cleanBatchId}::text
          THEN CASE
            WHEN (tk.metadata->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}::text THEN
              jsonb_set(
                tk.metadata #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text],
                ARRAY[${wsMetaKey}],
                ((tk.metadata #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text])->${wsMetaKey})
                  || COALESCE(
                    (
                      SELECT jsonb_build_object(
                        'intake_batch_id', e.key,
                        'country', COALESCE(e.value->'country', tk.metadata->${wsMetaKey}->'country'),
                        'run_expansion', COALESCE(e.value->'run_expansion', tk.metadata->${wsMetaKey}->'run_expansion')
                      )
                      FROM jsonb_each((tk.metadata->${wsMetaKey}->'batches') - ${cleanBatchId}::text) AS e(key, value)
                      WHERE jsonb_typeof(e.value) = 'object'
                      ORDER BY (e.value->>'created_at') DESC NULLS LAST, e.key DESC
                      LIMIT 1
                    ),
                    '{}'::jsonb
                  ),
                true
              )
            ELSE tk.metadata #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text]
          END
          ELSE tk.metadata
        END,
        updated_at = NOW()
    FROM jsonb_to_recordset(${jsonbParam(tx, withPriorTkMeta)})
      AS x(id int, prior_ws_meta jsonb, prior_batch_keys jsonb)
    WHERE tk.id = x.id
      AND jsonb_typeof(tk.metadata) = 'object'
      AND tk.metadata ? ${wsMetaKey};
  `;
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
