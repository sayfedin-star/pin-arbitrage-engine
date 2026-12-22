/**
 * src/modules/keywords/keyword-batch-registration.mjs
 *
 * Batched workspace-scoped keyword registration (`1..500` keywords in ~4 PG statements inside
 * a single `runInRetryableTx` transaction) and shared keyword projection helpers for `keyword-registration.mjs`.
 */

import { parseJsonObject } from '../../utils.mjs';
import { clampSerpTopN } from '../../lib/validators.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { runInRetryableTx, runInSavepoint, jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError, isRetryablePgLockError } from '../../db/retry.mjs';
import { toCanonicalKeywordLockSlug } from '../../domain/keyword-slug.mjs';
import { stripPgNulAndLoneSurrogates, clampPgVarchar, clampPgBigInt } from '../../domain/pg-payload-guards.mjs';
import { DEFAULT_WORKSPACE_ID, assertFolderInWorkspace, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { initializeFolderKeywordNewbornScheduleTx } from '../newborn/cadence-store.mjs';
import { MAX_INTAKE_KEYWORDS, MAX_INTAKE_BATCHES_PER_ROW, buildPrunedIntakeBatchesMetaSql } from './intake-helpers.mjs';
import { buildNewTrackedInsertPayloadsTx } from './keyword-knowledge-inheritance.mjs';

function compareKeywordCanonicalLockOrder(a, b) {
  const sa = toCanonicalKeywordLockSlug(a);
  const sb = toCanonicalKeywordLockSlug(b);
  if (sa !== sb) return sa < sb ? -1 : 1;
  return a < b ? -1 : (a > b ? 1 : 0);
}

export function projectSafeSharedKeyword(row) {
  return {
    id: row.id,
    keyword: row.keyword,
    canonical_keyword: row.canonical_keyword || null,
    category: row.category || 'General'
  };
}

function normalizeBatchRegistrationTerms(keywords) {
  const rawInputList = Array.isArray(keywords) ? keywords : [keywords];
  if (rawInputList.length > MAX_INTAKE_KEYWORDS) {
    throw createHttpError(
      400,
      `Keyword registration is limited to at most ${MAX_INTAKE_KEYWORDS} keywords per request (received ${rawInputList.length}).`,
      { code: 'BAD_REQUEST' }
    );
  }
  const normalizedTerms = rawInputList
    .map((k) => stripPgNulAndLoneSurrogates(k).replace(/\s+/g, ' ').trim().toLowerCase())
    .filter((k) => k.length >= 2);
  if (normalizedTerms.some((t) => t.length > 255)) {
    throw createHttpError(400, 'Each keyword must be 255 characters or fewer.', { code: 'BAD_REQUEST' });
  }
  const cleanTerms = Array.from(new Set(normalizedTerms)).sort((a, b) => a.localeCompare(b));
  if (cleanTerms.length > MAX_INTAKE_KEYWORDS) {
    throw createHttpError(
      400,
      `Keyword registration is limited to at most ${MAX_INTAKE_KEYWORDS} unique keywords per request (received ${cleanTerms.length}).`,
      { code: 'BAD_REQUEST' }
    );
  }
  return cleanTerms;
}

function attachBatchRegistrationDelta(registered, {
  cleanBatchId, wid, targetFolderId, keywordIds,
  newlyInsertedTrackedKeywordIds, priorTrackedKeywords,
  priorWkById, racedExistingWkIds, priorFolderById, racedExistingFolderIds
}) {
  const newlyInsertedWorkspaceKeywordIds = keywordIds.filter((id) => !priorWkById.has(id) && !racedExistingWkIds.has(id));
  const newlyInsertedFolderItemKeywordIds = targetFolderId !== null
    ? keywordIds.filter((id) => !priorFolderById.has(id) && !racedExistingFolderIds.has(id))
    : [];

  // S1-4: Ensure raced existing workspace_keywords rows are recorded in priorWorkspaceKeywords so
  // rollback surgically strips ONLY our batchId without clobbering concurrent peer batches.
  const mergedPriorWk = new Map(priorWkById);
  for (const kid of racedExistingWkIds) {
    if (!mergedPriorWk.has(kid)) {
      mergedPriorWk.set(kid, { keyword_id: kid, is_active: true, metadata: {}, prior_batch_keys: [], raced: true });
    }
  }

  Object.defineProperty(registered, 'batchDelta', {
    value: {
      batchId: cleanBatchId,
      workspaceId: wid,
      targetFolderId: targetFolderId || null,
      newlyInsertedTrackedKeywordIds,
      newlyInsertedWorkspaceKeywordIds,
      newlyInsertedFolderItemKeywordIds,
      priorWorkspaceKeywords: Array.from(mergedPriorWk.values()).sort((a, b) => a.keyword_id - b.keyword_id),
      priorFolderItems: Array.from(priorFolderById.values()).sort((a, b) => a.keyword_id - b.keyword_id),
      priorTrackedKeywords
    },
    enumerable: false,
    configurable: true
  });
  return registered;
}

/**
 * Batched workspace-scoped keyword registration (`1..500` keywords inside a single `runInRetryableTx`
 * transaction), stamping workspace-isolated `intake_batch_id` metadata Zero-DDL inside
 * `workspace_keywords.metadata` and optional `tracked_keywords.metadata`. Newly inserted
 * `tracked_keywords` rows are pre-filled from global knowledge and, with `clusterId`, inherit
 * the workspace cluster's `newborn_cluster_keywords` facts.
 */
export async function batchRegisterKeywords(sql, {
  keywords = [],
  category = 'General',
  country = 'US',
  target_pin_count = null,
  serp_top_n = null,
  workspaceId = null,
  folderId = null,
  intakeBatchId = null,
  intakeBatchMeta = null,
  trackedIntakePatch = null,
  verifiedFolder = null,
  clusterId = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const strippedCategory = typeof category === 'string' ? stripPgNulAndLoneSurrogates(category).trim() : '';
  if (strippedCategory.length > 100) throw createHttpError(400, 'Keyword category must be 100 characters or fewer.', { code: 'BAD_REQUEST' });
  const cleanCategory = strippedCategory || 'General';
  const cleanTerms = normalizeBatchRegistrationTerms(keywords);
  if (cleanTerms.length === 0) return [];

  let targetFolderId = null;
  if (folderId !== null && folderId !== undefined && folderId !== '') {
    const parsedFid = parseStrictPositiveInt(folderId);
    if (!parsedFid) throw createHttpError(400, 'Valid positive integer folder_id is required.', { code: 'BAD_REQUEST' });
    if (verifiedFolder && Number(verifiedFolder.id) === parsedFid && Number(verifiedFolder.workspace_id) === wid) {
      targetFolderId = parsedFid;
    } else {
      const folderRow = await assertFolderInWorkspace(sql, parsedFid, wid);
      targetFolderId = Number(folderRow.id);
    }
  }

  const rawPins = serp_top_n ?? target_pin_count;
  const kfiSerpTopN = (rawPins !== undefined && rawPins !== null && rawPins !== '') ? clampSerpTopN(rawPins, null) : null;
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;
  const cleanClusterId = (clusterId !== null && clusterId !== undefined && clusterId !== '') ? parseStrictPositiveInt(clusterId) : null;
  if (clusterId !== null && clusterId !== undefined && clusterId !== '' && !cleanClusterId) {
    throw createHttpError(400, 'Valid positive integer cluster_id is required.', { code: 'BAD_REQUEST' });
  }

  return await runInRetryableTx(sql, async (tx) => {
    // FOR KEY SHARE serializes safely against concurrent FOR UPDATE orphan reaps while allowing
    // concurrent registrations across sibling workspaces to execute without contention.
    const existingRows = await tx`
      SELECT id, keyword, canonical_keyword, category, metadata
      FROM tracked_keywords
      WHERE LOWER(keyword) = ANY(${cleanTerms}::text[])
      ORDER BY id ASC
      FOR KEY SHARE;
    `;

    const byLower = new Map();
    const priorTrackedById = new Map();
    for (const row of (Array.isArray(existingRows) ? existingRows : [])) {
      const lk = String(row?.keyword || '').trim().toLowerCase();
      const kid = Number(row?.id);
      if (lk && !byLower.has(lk)) byLower.set(lk, row);
      if (Number.isInteger(kid) && kid > 0 && !priorTrackedById.has(kid)) {
        priorTrackedById.set(kid, {
          id: kid,
          keyword: lk,
          metadata: parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true })
        });
      }
    }

    const resolvedMap = new Map();
    const missingToInsert = [];
    for (const term of cleanTerms) {
      const hit = byLower.get(term);
      if (hit?.id) resolvedMap.set(term, projectSafeSharedKeyword(hit));
      else missingToInsert.push({ keyword: term, category: cleanCategory });
    }

    const newlyInsertedTrackedSet = new Set();
    if (missingToInsert.length > 0) {
      missingToInsert.sort((a, b) => compareKeywordCanonicalLockOrder(a.keyword, b.keyword));
      const rawPayloads = await buildNewTrackedInsertPayloadsTx(tx, { missingToInsert, workspaceId: wid, clusterId: cleanClusterId, country });
      const insertPayloads = rawPayloads.map((p) => ({
        ...p,
        keyword: clampPgVarchar(p.keyword, 255, { trim: true }),
        category: clampPgVarchar(p.category, 100, { trim: true }) || 'General',
        interest_id: p.interest_id != null ? (clampPgVarchar(p.interest_id, 64, { trim: true }) || null) : null,
        search_volume: clampPgBigInt(p.search_volume, { fallback: null, min: 0 })
      })).sort((a, b) => compareKeywordCanonicalLockOrder(a.keyword, b.keyword));
      const insertedRows = await tx`
        INSERT INTO tracked_keywords (keyword, canonical_keyword, category, interest_id, search_volume, seo_breadcrumbs, taxonomy_checked_at, metadata, created_at, updated_at)
        SELECT x.keyword, NULL, x.category, x.interest_id, x.search_volume,
               COALESCE(CASE WHEN jsonb_typeof(x.seo_breadcrumbs) = 'array' THEN x.seo_breadcrumbs ELSE NULL END, '[]'::jsonb),
               x.taxonomy_checked_at,
               COALESCE(CASE WHEN jsonb_typeof(x.metadata) = 'object' THEN x.metadata ELSE NULL END, '{}'::jsonb),
               NOW(), NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, insertPayloads)}) AS x(keyword text, category text, interest_id text, search_volume bigint, seo_breadcrumbs jsonb, taxonomy_checked_at timestamptz, metadata jsonb)
        ORDER BY hashtext('kw_canon:' || LEFT(COALESCE(NULLIF(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(x.keyword, '')), '[^a-zA-Z0-9]+', '-', 'g'), '^-+|-+$', '', 'g')), ''), 'kw'), 255)) ASC, x.keyword ASC
        ON CONFLICT (keyword) DO UPDATE SET canonical_keyword = COALESCE(NULLIF(tracked_keywords.canonical_keyword, ''), NULL), updated_at = NOW()
        RETURNING id, keyword, canonical_keyword, category, metadata, (xmax = 0) AS was_inserted;
      `;
      for (const row of (Array.isArray(insertedRows) ? insertedRows : [])) {
        const lk = String(row?.keyword || '').trim().toLowerCase();
        const kid = Number(row?.id);
        if (lk && Number.isInteger(kid) && kid > 0) {
          resolvedMap.set(lk, projectSafeSharedKeyword(row));
          if (row.was_inserted === true || (row.was_inserted === undefined && !priorTrackedById.has(kid))) {
            newlyInsertedTrackedSet.add(kid);
          } else if (!priorTrackedById.has(kid)) {
            priorTrackedById.set(kid, {
              id: kid,
              keyword: lk,
              metadata: parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true })
            });
          }
        }
      }
    }

    const registered = cleanTerms
      .map((term) => resolvedMap.get(term))
      .filter((r) => r && Number.isInteger(Number(r.id)) && Number(r.id) > 0)
      .map((r) => ({
        id: Number(r.id),
        keyword: r.keyword,
        canonical_keyword: r.canonical_keyword || null,
        category: r.category || cleanCategory,
        serp_top_n: kfiSerpTopN,
        target_pin_count: kfiSerpTopN
      }));

    const keywordIds = Array.from(new Set(registered.map((r) => r.id))).sort((a, b) => a - b);
    if (keywordIds.length === 0) return [];

    const keywordIdSet = new Set(keywordIds);
    const newlyInsertedTrackedKeywordIds = Array.from(newlyInsertedTrackedSet).filter((id) => keywordIdSet.has(id)).sort((a, b) => a - b);
    const priorTrackedKeywords = Array.from(priorTrackedById.values())
      .filter((p) => keywordIdSet.has(p.id) && !newlyInsertedTrackedSet.has(p.id))
      .sort((a, b) => a.id - b.id);
    const preExistingTrackedIds = priorTrackedKeywords.map((p) => p.id);

    const priorWkById = new Map();
    const priorFolderById = new Map();
    if (preExistingTrackedIds.length > 0) {
      const existingWkRows = await tx`
        SELECT keyword_id, is_active, metadata
        FROM workspace_keywords
        WHERE workspace_id = ${wid} AND keyword_id = ANY(${preExistingTrackedIds}::int[])
        ORDER BY keyword_id ASC;
      `;
      for (const row of (Array.isArray(existingWkRows) ? existingWkRows : [])) {
        const kid = Number(row?.keyword_id);
        if (Number.isInteger(kid) && kid > 0 && keywordIdSet.has(kid) && !priorWkById.has(kid)) {
          const parsedMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
          const priorBatches = (parsedMeta?.intake_batches && typeof parsedMeta.intake_batches === 'object' && !Array.isArray(parsedMeta.intake_batches))
            ? Object.keys(parsedMeta.intake_batches).sort()
            : [];
          priorWkById.set(kid, { keyword_id: kid, is_active: row.is_active !== false, metadata: parsedMeta, prior_batch_keys: priorBatches });
        }
      }

      if (targetFolderId !== null) {
        const existingKfiRows = await tx`
          SELECT keyword_id, is_active, serp_top_n
          FROM keyword_folder_items
          WHERE folder_id = ${targetFolderId} AND workspace_id = ${wid} AND keyword_id = ANY(${preExistingTrackedIds}::int[])
          ORDER BY keyword_id ASC;
        `;
        for (const row of (Array.isArray(existingKfiRows) ? existingKfiRows : [])) {
          const kid = Number(row?.keyword_id);
          if (Number.isInteger(kid) && kid > 0 && keywordIdSet.has(kid) && !priorFolderById.has(kid)) {
            priorFolderById.set(kid, {
              keyword_id: kid,
              is_active: row.is_active !== false,
              serp_top_n: row.serp_top_n === undefined ? null : row.serp_top_n
            });
          }
        }
      }
    }

    const racedExistingWkIds = new Set();
    const nowIso = new Date().toISOString();
    let wkMutRows;
    if (cleanBatchId) {
      const batchEntry = { created_at: nowIso, ...(intakeBatchMeta && typeof intakeBatchMeta === 'object' ? intakeBatchMeta : {}) };
      const wkBatchPatch = { intake_batch_id: cleanBatchId, intake_batches: { [cleanBatchId]: batchEntry } };
      const mergedMetaSql = buildPrunedIntakeBatchesMetaSql(tx, {
        metaColSql: tx`workspace_keywords.metadata`,
        intakeBatchId: cleanBatchId,
        batchEntry
      });
      wkMutRows = await tx`
        INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active, last_crawl_status, first_tracked_at, metadata, created_at, updated_at)
        SELECT ${wid}, k_id, TRUE, 'pending', NOW(), ${jsonbParam(tx, wkBatchPatch)}, NOW(), NOW()
        FROM UNNEST(${keywordIds}::int[]) AS k_id
        ORDER BY k_id ASC
        ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET
          is_active = TRUE,
          metadata = ${mergedMetaSql},
          updated_at = NOW()
        RETURNING keyword_id, (xmax = 0) AS was_inserted;
      `;
    } else {
      wkMutRows = await tx`
        INSERT INTO workspace_keywords (workspace_id, keyword_id, is_active, last_crawl_status, first_tracked_at, created_at, updated_at)
        SELECT ${wid}, k_id, TRUE, 'pending', NOW(), NOW(), NOW()
        FROM UNNEST(${keywordIds}::int[]) AS k_id
        ORDER BY k_id ASC
        ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET is_active = TRUE, updated_at = NOW()
        RETURNING keyword_id, (xmax = 0) AS was_inserted;
      `;
    }
    for (const row of (Array.isArray(wkMutRows) ? wkMutRows : [])) {
      if (row?.was_inserted === false) racedExistingWkIds.add(Number(row.keyword_id));
    }

    if (trackedIntakePatch && typeof trackedIntakePatch === 'object' && Object.keys(trackedIntakePatch).length > 0) {
      const wsMetaKey = `intake_ws_${wid}`;
      const wsPatchVal = trackedIntakePatch[wsMetaKey];
      await tx`SELECT id FROM tracked_keywords WHERE id = ANY(${keywordIds}::int[]) ORDER BY id ASC FOR NO KEY UPDATE;`;
      if (cleanBatchId && wsPatchVal && typeof wsPatchVal === 'object' && !Array.isArray(wsPatchVal)) {
        const wsPatchPayload = { ...wsPatchVal, intake_batch_id: cleanBatchId, created_at: wsPatchVal.created_at || nowIso };
        const tkSingleBatchEntry = {
          [cleanBatchId]: { country: wsPatchPayload.country, run_expansion: wsPatchPayload.run_expansion, created_at: wsPatchPayload.created_at }
        };
        await tx`
          UPDATE tracked_keywords
          SET metadata = jsonb_set(
                (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
                  || ${jsonbParam(tx, trackedIntakePatch)},
                ARRAY[${wsMetaKey}],
                (CASE WHEN jsonb_typeof(metadata->${wsMetaKey}) = 'object' THEN metadata->${wsMetaKey} ELSE '{}'::jsonb END)
                  || ${jsonbParam(tx, wsPatchPayload)}
                  || jsonb_build_object(
                    'batches',
                    COALESCE(
                      (
                        SELECT jsonb_object_agg(pruned.k, pruned.v)
                        FROM (
                          SELECT e.key AS k, e.value AS v
                          FROM jsonb_each(
                            COALESCE(
                              CASE WHEN jsonb_typeof(metadata->${wsMetaKey}->'batches') = 'object'
                                THEN metadata->${wsMetaKey}->'batches'
                                ELSE NULL END,
                              '{}'::jsonb
                            ) || ${jsonbParam(tx, tkSingleBatchEntry)}
                          ) AS e(key, value)
                          WHERE jsonb_typeof(e.value) = 'object'
                          ORDER BY (e.value->>'created_at') DESC NULLS LAST, e.key DESC
                          LIMIT ${MAX_INTAKE_BATCHES_PER_ROW}
                        ) AS pruned
                      ),
                      '{}'::jsonb
                    )
                  ),
                true
              ),
              updated_at = NOW()
          WHERE id = ANY(${keywordIds}::int[]);
        `;
      } else {
        await tx`
          UPDATE tracked_keywords
          SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || ${jsonbParam(tx, trackedIntakePatch)},
              updated_at = NOW()
          WHERE id = ANY(${keywordIds}::int[]);
        `;
      }
    }

    const racedExistingFolderIds = new Set();
    if (targetFolderId !== null) {
      const kfiMutRows = kfiSerpTopN !== null
        ? await tx`
            INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, serp_top_n, added_at)
            SELECT ${targetFolderId}, ${wid}, k_id, ${kfiSerpTopN}, NOW()
            FROM UNNEST(${keywordIds}::int[]) AS k_id
            ORDER BY k_id ASC
            ON CONFLICT (folder_id, keyword_id) DO UPDATE SET serp_top_n = EXCLUDED.serp_top_n, is_active = TRUE
            RETURNING keyword_id, (xmax = 0) AS was_inserted;
          `
        : await tx`
            INSERT INTO keyword_folder_items (folder_id, workspace_id, keyword_id, added_at)
            SELECT ${targetFolderId}, ${wid}, k_id, NOW()
            FROM UNNEST(${keywordIds}::int[]) AS k_id
            ORDER BY k_id ASC
            ON CONFLICT (folder_id, keyword_id) DO UPDATE SET is_active = TRUE
            RETURNING keyword_id, (xmax = 0) AS was_inserted;
          `;
      for (const row of (Array.isArray(kfiMutRows) ? kfiMutRows : [])) {
        if (row?.was_inserted === false) racedExistingFolderIds.add(Number(row.keyword_id));
      }
      try {
        await runInSavepoint(tx, 'sp_init_batch_kw_newborn_sched', (sp) =>
          initializeFolderKeywordNewbornScheduleTx(sp, { workspaceId: wid, folderId: targetFolderId, keywordIds })
        );
      } catch (schedErr) {
        if (isFatalPgSqlError(schedErr) || isRetryablePgLockError(schedErr)) throw schedErr;
        console.warn('[keyword-registration] Batch Newborn schedule init warning:', schedErr?.message || String(schedErr));
      }
    }

    return attachBatchRegistrationDelta(registered, {
      cleanBatchId, wid, targetFolderId, keywordIds,
      newlyInsertedTrackedKeywordIds, priorTrackedKeywords,
      priorWkById, racedExistingWkIds, priorFolderById, racedExistingFolderIds
    });
  });
}
