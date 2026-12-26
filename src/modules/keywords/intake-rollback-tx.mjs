/**
 * src/modules/keywords/intake-rollback-tx.mjs
 *
 * Transactional surgical mixed-batch rollback (`< 340 LOC`).
 * Acquires deterministic `FOR UPDATE` row locks on `tracked_keywords`, `workspace_keywords`,
 * and `keyword_folder_items` before reading/mutating child rows, delegates metadata stripping
 * to `./intake-rollback-metadata.mjs`, delegates orphan reaping to the canonical 9-FK
 * `reapUnreferencedTrackedKeywordsTx`, and rethrows fatal PG SQLSTATE errors (`22*`/`23*`/`42*`).
 */

import { runInTx, jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId, invalidateWorkspaceCache } from '../workspaces/context.mjs';
import {
  lockTrackedKeywordsForUpdateTx,
  reapUnreferencedTrackedKeywordsTx
} from '../workspaces/tracked-keyword-reaper.mjs';
import { invalidateNewbornRunCache } from '../newborn/run-read-cache.mjs';
import { restoreIntakeExpansionsAndFolderClusterTx } from './intake-folder-tx.mjs';

export function normalizePositiveIds(arr) {
  return Array.from(new Set(
    (Array.isArray(arr) ? arr : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )).sort((a, b) => a - b);
}

function buildTrackedMetaStripBranchSql(tx, { metaColSql, wsMetaKey, cleanBatchId }) {
  return tx`
    WHEN jsonb_typeof(${metaColSql}->${wsMetaKey}) = 'object'
      AND jsonb_typeof(${metaColSql}->${wsMetaKey}->'batches') = 'object'
      AND (${metaColSql}->${wsMetaKey}->'batches') ? ${cleanBatchId}::text
    THEN CASE
      WHEN (${metaColSql}->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}::text THEN
        jsonb_set(
          ${metaColSql} #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text],
          ARRAY[${wsMetaKey}],
          ((${metaColSql} #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text])->${wsMetaKey})
            || COALESCE(
              (
                SELECT jsonb_build_object(
                  'intake_batch_id', e.key,
                  'country', COALESCE(e.value->'country', ${metaColSql}->${wsMetaKey}->'country'),
                  'run_expansion', COALESCE(e.value->'run_expansion', ${metaColSql}->${wsMetaKey}->'run_expansion')
                )
                FROM jsonb_each((${metaColSql}->${wsMetaKey}->'batches') - ${cleanBatchId}::text) AS e(key, value)
                WHERE jsonb_typeof(e.value) = 'object'
                ORDER BY (e.value->>'created_at') DESC NULLS LAST, e.key DESC
                LIMIT 1
              ),
              '{}'::jsonb
            ),
          true
        )
      ELSE ${metaColSql} #- ARRAY[${wsMetaKey}, 'batches', ${cleanBatchId}::text]
    END
  `;
}

export async function stripTrackedKeywordBatchMetaTx(tx, { wsMetaKey, cleanBatchId, keywordIds }) {
  if (!cleanBatchId || !Array.isArray(keywordIds) || keywordIds.length === 0) return;
  const stripBranchSql = buildTrackedMetaStripBranchSql(tx, { metaColSql: tx`metadata`, wsMetaKey, cleanBatchId });
  await tx`
    UPDATE tracked_keywords
    SET metadata = CASE
          WHEN jsonb_typeof(metadata->${wsMetaKey}) = 'object'
            AND (CASE WHEN jsonb_typeof(metadata->${wsMetaKey}->'batches') = 'object'
              THEN (metadata->${wsMetaKey}->'batches') - ${cleanBatchId}::text ELSE '{}'::jsonb END) = '{}'::jsonb
            AND (COALESCE(metadata->${wsMetaKey}->>'intake_batch_id', '') = ''
              OR (metadata->${wsMetaKey}->>'intake_batch_id') = ${cleanBatchId}::text)
          THEN metadata - ${wsMetaKey}
          ${stripBranchSql}
          ELSE metadata
        END,
        updated_at = NOW()
    WHERE id = ANY(${keywordIds}::int[])
      AND jsonb_typeof(metadata) = 'object'
      AND metadata ? ${wsMetaKey};
  `;
}

async function restoreTrackedKeywordBatchMetaTx(tx, { wsMetaKey, cleanBatchId, withPriorTkMeta }) {
  if (!cleanBatchId || !Array.isArray(withPriorTkMeta) || withPriorTkMeta.length === 0) return;
  const stripBranchSql = buildTrackedMetaStripBranchSql(tx, { metaColSql: tx`tk.metadata`, wsMetaKey, cleanBatchId });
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
          ${stripBranchSql}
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

function extractBatchKeys(metaObj, nestedKey = 'intake_batches') {
  const obj = (metaObj && typeof metaObj === 'object' && !Array.isArray(metaObj)) ? metaObj[nestedKey] : null;
  return (obj && typeof obj === 'object' && !Array.isArray(obj))
    ? Object.keys(obj).filter((k) => typeof k === 'string' && k.trim()).sort()
    : [];
}

function prepareSurgicalBatchDelta(batchDelta, explicitCreatedFolderId = null) {
  const wid = parsePositiveWorkspaceId(batchDelta.workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanBatchId = typeof batchDelta.batchId === 'string' && batchDelta.batchId.trim() ? batchDelta.batchId.trim() : null;
  const targetFolderId = Number.isInteger(Number(batchDelta.targetFolderId)) && Number(batchDelta.targetFolderId) > 0 ? Number(batchDelta.targetFolderId) : null;
  const rawCreatedFid = explicitCreatedFolderId ?? batchDelta.createdFolderId ?? null;
  const createdFolderId = Number.isInteger(Number(rawCreatedFid)) && Number(rawCreatedFid) > 0 ? Number(rawCreatedFid) : null;
  const newTkIds = normalizePositiveIds(batchDelta.newlyInsertedTrackedKeywordIds);
  const newWkIds = normalizePositiveIds(batchDelta.newlyInsertedWorkspaceKeywordIds);
  const newKfiIds = normalizePositiveIds(batchDelta.newlyInsertedFolderItemKeywordIds);
  const priorKfis = (Array.isArray(batchDelta.priorFolderItems) ? batchDelta.priorFolderItems : [])
    .map((r) => ({ keyword_id: Number(r?.keyword_id), is_active: r?.is_active !== false, serp_top_n: (r?.serp_top_n === null || r?.serp_top_n === undefined) ? null : Number(r.serp_top_n) }))
    .filter((r) => Number.isInteger(r.keyword_id) && r.keyword_id > 0)
    .sort((a, b) => a.keyword_id - b.keyword_id);

  const priorWkMap = new Map();
  for (const r of (Array.isArray(batchDelta.priorWorkspaceKeywords) ? batchDelta.priorWorkspaceKeywords : [])) {
    const kid = Number(r?.keyword_id);
    if (!Number.isInteger(kid) || kid <= 0 || priorWkMap.has(kid)) continue;
    const priorMeta = (r?.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata)) ? r.metadata : {};
    const priorBatchId = (typeof priorMeta.intake_batch_id === 'string' && priorMeta.intake_batch_id.trim())
      ? priorMeta.intake_batch_id.trim()
      : null;
    priorWkMap.set(kid, {
      keyword_id: kid,
      prior_is_active: r?.is_active !== false,
      prior_batch_id: priorBatchId,
      prior_batch_keys: Array.isArray(r?.prior_batch_keys) ? r.prior_batch_keys : extractBatchKeys(priorMeta, 'intake_batches')
    });
  }
  if (cleanBatchId) {
    for (const id of newWkIds) {
      if (!priorWkMap.has(id)) {
        priorWkMap.set(id, { keyword_id: id, prior_is_active: true, prior_batch_id: null, prior_batch_keys: [] });
      }
    }
  }
  const wkRestoreEntries = Array.from(priorWkMap.values()).sort((a, b) => a.keyword_id - b.keyword_id);

  const wsMetaKey = `intake_ws_${wid}`;
  const priorTks = (Array.isArray(batchDelta.priorTrackedKeywords) ? batchDelta.priorTrackedKeywords : [])
    .filter((r) => Number.isInteger(Number(r?.id)) && Number(r.id) > 0);
  const withPriorTkMeta = [];
  const stripOnlyTkSet = new Set(newTkIds);
  for (const r of priorTks) {
    const id = Number(r.id);
    const meta = (r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata)) ? r.metadata : {};
    const priorWs = meta[wsMetaKey];
    if (priorWs && typeof priorWs === 'object' && !Array.isArray(priorWs)) {
      stripOnlyTkSet.delete(id);
      withPriorTkMeta.push({ id, prior_ws_meta: priorWs, prior_batch_keys: extractBatchKeys(priorWs, 'batches') });
    } else {
      stripOnlyTkSet.add(id);
    }
  }
  withPriorTkMeta.sort((a, b) => a.id - b.id);
  const withoutPriorTkMetaIds = Array.from(stripOnlyTkSet).sort((a, b) => a - b);
  const allAffectedKeywordIds = normalizePositiveIds([
    ...newTkIds, ...newWkIds, ...newKfiIds,
    ...wkRestoreEntries.map((r) => r.keyword_id),
    ...priorKfis.map((r) => r.keyword_id),
    ...withPriorTkMeta.map((r) => r.id),
    ...withoutPriorTkMetaIds
  ]);

  return {
    wid, cleanBatchId, targetFolderId, createdFolderId, wsMetaKey,
    newTkIds, newWkIds, newKfiIds, priorKfis,
    wkRestoreEntries, withPriorTkMeta, withoutPriorTkMetaIds,
    priorKeywordExpansions: Array.isArray(batchDelta.priorKeywordExpansions) ? batchDelta.priorKeywordExpansions : [],
    stampedSourceClusterFolder: batchDelta.stampedSourceClusterFolder || null,
    allAffectedKeywordIds
  };
}

/**
 * Transactional surgical mixed-batch rollback when ZERO fleet workflows dispatched (`502/503`).
 * Also removes any newly created `keyword_folders` row (`createdFolderId`) -> strictly 0 orphan folders.
 */
export async function rollbackSurgicalIntakeBatch(sql, {
  batchDelta = null,
  failedNewbornRunId = null,
  createdFolderId = null
} = {}) {
  if (!sql || typeof sql !== 'function' || !batchDelta || typeof batchDelta !== 'object') {
    return { rolled_back: false };
  }
  const d = prepareSurgicalBatchDelta(batchDelta, createdFolderId);
  const numericRunId = Number(failedNewbornRunId);
  let deletedCreatedFolder = false;

  try {
    await runInTx(sql, async (tx) => {
      await lockTrackedKeywordsForUpdateTx(tx, d.allAffectedKeywordIds);
      if (d.allAffectedKeywordIds.length > 0) {
        await tx`
          SELECT wk.keyword_id FROM workspace_keywords wk
          WHERE wk.workspace_id = ${d.wid} AND wk.keyword_id = ANY(${d.allAffectedKeywordIds}::int[])
          ORDER BY wk.keyword_id ASC FOR UPDATE;
        `;
      }
      if (d.targetFolderId !== null && d.allAffectedKeywordIds.length > 0) {
        await tx`
          SELECT kfi.keyword_id FROM keyword_folder_items kfi
          WHERE kfi.folder_id = ${d.targetFolderId} AND kfi.workspace_id = ${d.wid}
            AND kfi.keyword_id = ANY(${d.allAffectedKeywordIds}::int[])
          ORDER BY kfi.keyword_id ASC FOR UPDATE;
        `;
      }

      if (Number.isInteger(numericRunId) && numericRunId > 0) {
        await tx`
          DELETE FROM newborn_runs
          WHERE id = ${numericRunId} AND workspace_id = ${d.wid}
            AND github_run_id IS NULL AND status IN ('waiting_for_serp', 'queued', 'pending', 'failed');
        `;
      }

      const hasOtherIntakeBatchSql = tx`(
        jsonb_typeof(wk.metadata) = 'object'
        AND (
          (jsonb_typeof(wk.metadata->'intake_batches') = 'object'
            AND EXISTS (
              SELECT 1 FROM jsonb_object_keys(wk.metadata->'intake_batches') AS b(k)
              WHERE (${d.cleanBatchId}::text IS NULL OR b.k <> ${d.cleanBatchId}::text)
            ))
          OR (COALESCE(wk.metadata->>'intake_batch_id', '') <> ''
            AND (${d.cleanBatchId}::text IS NULL OR wk.metadata->>'intake_batch_id' <> ${d.cleanBatchId}::text))
        )
      )`;
      const noChildKeywordDataSql = (wsCol, kwCol) => tx`
        NOT EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${wsCol} AND ksp.keyword_id = ${kwCol})
        AND NOT EXISTS (SELECT 1 FROM keyword_serp_guest_unresolved ksgu WHERE ksgu.workspace_id = ${wsCol} AND ksgu.keyword_id = ${kwCol})
        AND NOT EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${wsCol} AND kspp.keyword_id = ${kwCol})
        AND NOT EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wsCol} AND wnp.source_keyword_id = ${kwCol})
      `;

      if (d.targetFolderId !== null && d.newKfiIds.length > 0) {
        await tx`
          DELETE FROM keyword_folder_items kfi
          WHERE kfi.folder_id = ${d.targetFolderId}
            AND kfi.workspace_id = ${d.wid}
            AND kfi.keyword_id = ANY(${d.newKfiIds}::int[])
            AND NOT EXISTS (
              SELECT 1 FROM workspace_keywords wk
              WHERE wk.workspace_id = kfi.workspace_id AND wk.keyword_id = kfi.keyword_id
                AND (wk.last_crawled_at IS NOT NULL OR ${hasOtherIntakeBatchSql})
            )
            AND ${noChildKeywordDataSql(tx`kfi.workspace_id`, tx`kfi.keyword_id`)};
        `;
      }

      if (d.targetFolderId !== null && d.priorKfis.length > 0) {
        await tx`
          UPDATE keyword_folder_items AS kfi
          SET is_active = x.is_active, serp_top_n = x.serp_top_n
          FROM jsonb_to_recordset(${jsonbParam(tx, d.priorKfis)}) AS x(keyword_id int, is_active boolean, serp_top_n int)
          WHERE kfi.folder_id = ${d.targetFolderId} AND kfi.workspace_id = ${d.wid} AND kfi.keyword_id = x.keyword_id
            AND NOT EXISTS (
              SELECT 1 FROM workspace_keywords wk
              WHERE wk.workspace_id = kfi.workspace_id AND wk.keyword_id = kfi.keyword_id
                AND jsonb_typeof(wk.metadata) = 'object' AND ${d.cleanBatchId}::text IS NOT NULL
                AND COALESCE(wk.metadata->>'intake_batch_id', '') <> ''
                AND (wk.metadata->>'intake_batch_id') <> ${d.cleanBatchId}::text
            );
        `;
      }

      if (d.newWkIds.length > 0) {
        await tx`
          DELETE FROM workspace_keywords wk
          WHERE wk.workspace_id = ${d.wid}
            AND wk.keyword_id = ANY(${d.newWkIds}::int[])
            AND wk.last_crawled_at IS NULL
            AND NOT ${hasOtherIntakeBatchSql}
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = wk.workspace_id AND kfi.keyword_id = wk.keyword_id)
            AND ${noChildKeywordDataSql(tx`wk.workspace_id`, tx`wk.keyword_id`)};
        `;
      }

      if (d.wkRestoreEntries.length > 0) {
        await tx`
          WITH target_rows AS (
            SELECT
              wk.workspace_id, wk.keyword_id, wk.is_active AS cur_is_active, wk.metadata AS cur_meta,
              x.prior_is_active, x.prior_batch_id, x.prior_batch_keys,
              CASE
                WHEN ${d.cleanBatchId}::text IS NULL THEN
                  CASE WHEN jsonb_typeof(wk.metadata->'intake_batches') = 'object' THEN wk.metadata->'intake_batches' ELSE '{}'::jsonb END
                WHEN jsonb_typeof(wk.metadata->'intake_batches') = 'object' THEN (wk.metadata->'intake_batches') - ${d.cleanBatchId}::text
                ELSE '{}'::jsonb
              END AS remaining_batches,
              CASE
                WHEN ${d.cleanBatchId}::text IS NULL THEN wk.metadata
                WHEN jsonb_typeof(wk.metadata) <> 'object' THEN '{}'::jsonb
                WHEN jsonb_typeof(wk.metadata->'intake_batches') = 'object'
                  AND ((wk.metadata #- ARRAY['intake_batches', ${d.cleanBatchId}::text])->'intake_batches') = '{}'::jsonb
                THEN wk.metadata - 'intake_batches'
                WHEN jsonb_typeof(wk.metadata->'intake_batches') = 'object'
                THEN wk.metadata #- ARRAY['intake_batches', ${d.cleanBatchId}::text]
                ELSE wk.metadata
              END AS stripped_meta
            FROM workspace_keywords wk
            JOIN jsonb_to_recordset(${jsonbParam(tx, d.wkRestoreEntries)})
              AS x(keyword_id int, prior_is_active boolean, prior_batch_id text, prior_batch_keys jsonb)
              ON wk.keyword_id = x.keyword_id
            WHERE wk.workspace_id = ${d.wid}
          ),
          resolved_rows AS (
            SELECT
              t.*,
              (
                EXISTS (
                  SELECT 1 FROM jsonb_object_keys(t.remaining_batches) AS b(k)
                  WHERE NOT (COALESCE(t.prior_batch_keys, '[]'::jsonb) ? b.k)
                )
                OR (${d.cleanBatchId}::text IS NOT NULL AND jsonb_typeof(t.cur_meta) = 'object'
                  AND COALESCE(t.cur_meta->>'intake_batch_id', '') <> '' AND (t.cur_meta->>'intake_batch_id') <> ${d.cleanBatchId}::text)
              ) AS has_concurrent_batch,
              (
                SELECT e.key FROM jsonb_each(t.remaining_batches) AS e(key, value)
                WHERE jsonb_typeof(e.value) = 'object'
                ORDER BY (
                  CASE
                    WHEN (e.value->>'created_at') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]'
                    THEN (e.value->>'created_at')::timestamptz ELSE NULL
                  END
                ) DESC NULLS LAST, e.key DESC LIMIT 1
              ) AS latest_remaining_batch_id
            FROM target_rows t
          )
          UPDATE workspace_keywords AS wk
          SET is_active = CASE
                WHEN r.has_concurrent_batch THEN TRUE
                WHEN ${d.cleanBatchId}::text IS NULL OR jsonb_typeof(r.cur_meta) <> 'object'
                  OR r.cur_meta->>'intake_batch_id' IS NULL OR r.cur_meta->>'intake_batch_id' = ${d.cleanBatchId}::text
                THEN r.prior_is_active ELSE r.cur_is_active
              END,
              metadata = CASE
                WHEN ${d.cleanBatchId}::text IS NULL THEN r.cur_meta
                WHEN jsonb_typeof(r.cur_meta) <> 'object' THEN '{}'::jsonb
                WHEN (r.cur_meta->>'intake_batch_id') = ${d.cleanBatchId}::text AND r.has_concurrent_batch AND r.latest_remaining_batch_id IS NOT NULL
                THEN jsonb_set(r.stripped_meta, '{intake_batch_id}', to_jsonb(r.latest_remaining_batch_id), true)
                WHEN (r.cur_meta->>'intake_batch_id') = ${d.cleanBatchId}::text AND r.prior_batch_id IS NOT NULL
                THEN jsonb_set(r.stripped_meta, '{intake_batch_id}', to_jsonb(r.prior_batch_id), true)
                WHEN (r.cur_meta->>'intake_batch_id') = ${d.cleanBatchId}::text AND r.latest_remaining_batch_id IS NOT NULL
                THEN jsonb_set(r.stripped_meta, '{intake_batch_id}', to_jsonb(r.latest_remaining_batch_id), true)
                WHEN (r.cur_meta->>'intake_batch_id') = ${d.cleanBatchId}::text THEN r.stripped_meta - 'intake_batch_id'
                ELSE r.stripped_meta
              END,
              updated_at = NOW()
          FROM resolved_rows r
          WHERE wk.workspace_id = r.workspace_id AND wk.keyword_id = r.keyword_id;
        `;
      }

      if (d.cleanBatchId && d.withoutPriorTkMetaIds.length > 0) {
        await stripTrackedKeywordBatchMetaTx(tx, { wsMetaKey: d.wsMetaKey, cleanBatchId: d.cleanBatchId, keywordIds: d.withoutPriorTkMetaIds });
      }
      if (d.cleanBatchId && d.withPriorTkMeta.length > 0) {
        await restoreTrackedKeywordBatchMetaTx(tx, { wsMetaKey: d.wsMetaKey, cleanBatchId: d.cleanBatchId, withPriorTkMeta: d.withPriorTkMeta });
      }
      if (d.priorKeywordExpansions.length > 0 || d.stampedSourceClusterFolder) {
        await restoreIntakeExpansionsAndFolderClusterTx(tx, { workspaceId: d.wid, priorExpansions: d.priorKeywordExpansions, stampedSourceClusterFolder: d.stampedSourceClusterFolder });
      }
      if (d.newTkIds.length > 0) await reapUnreferencedTrackedKeywordsTx(tx, d.newTkIds, { alreadyLocked: true });
      if (d.createdFolderId !== null) {
        const delFolders = await tx`
          DELETE FROM keyword_folders kf
          WHERE kf.id = ${d.createdFolderId} AND kf.workspace_id = ${d.wid}
            AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id)
            AND NOT EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.folder_id = kf.id AND ctp.workspace_id = kf.workspace_id)
            AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.folder_id = kf.id AND fci.workspace_id = kf.workspace_id)
            AND NOT EXISTS (SELECT 1 FROM folder_pinned_domains fpd WHERE fpd.folder_id = kf.id AND fpd.workspace_id = kf.workspace_id)
            AND NOT EXISTS (SELECT 1 FROM newborn_runs nr WHERE nr.folder_id = kf.id AND nr.workspace_id = kf.workspace_id)
          RETURNING id;
        `;
        deletedCreatedFolder = Array.isArray(delFolders) && delFolders.length > 0;
      }
    });
    if (Number.isInteger(numericRunId) && numericRunId > 0) {
      invalidateNewbornRunCache(numericRunId, d.wid);
    }
    if (d.createdFolderId !== null) {
      invalidateFolderCache(d.createdFolderId, d.wid);
      invalidateWorkspaceCache(sql);
    }
    return { rolled_back: true, deleted_created_folder: deletedCreatedFolder };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[intake-rollback] surgical rollback warning:', redactSecrets(err?.message || String(err)));
    return { rolled_back: false };
  }
}
