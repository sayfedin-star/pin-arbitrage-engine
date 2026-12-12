/**
 * src/modules/keywords/keyword-batch-registration-helpers.mjs
 *
 * Pure normalization & batch-delta assembly helpers for `keyword-batch-registration.mjs`.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { MAX_INTAKE_KEYWORDS } from './intake-helpers.mjs';

export const DEFAULT_SERP_QUOTA = 25;

export function projectSafeSharedKeyword(row) {
  return {
    id: row.id,
    keyword: row.keyword,
    canonical_keyword: row.canonical_keyword || null,
    category: row.category || 'General'
  };
}

export function normalizeBatchRegistrationTerms(keywords) {
  const rawInputList = Array.isArray(keywords) ? keywords : [keywords];
  if (rawInputList.length > MAX_INTAKE_KEYWORDS) {
    throw createHttpError(
      400,
      `Keyword registration is limited to at most ${MAX_INTAKE_KEYWORDS} keywords per request (received ${rawInputList.length}).`,
      { code: 'BAD_REQUEST' }
    );
  }
  const cleanTerms = Array.from(new Set(
    rawInputList
      .map((k) => String(k || '').replace(/\s+/g, ' ').trim().toLowerCase())
      .filter((k) => k.length >= 2)
  )).sort((a, b) => a.localeCompare(b));
  if (cleanTerms.length > MAX_INTAKE_KEYWORDS) {
    throw createHttpError(
      400,
      `Keyword registration is limited to at most ${MAX_INTAKE_KEYWORDS} unique keywords per request (received ${cleanTerms.length}).`,
      { code: 'BAD_REQUEST' }
    );
  }
  return cleanTerms;
}

export function attachBatchRegistrationDelta(registered, {
  cleanBatchId,
  wid,
  targetFolderId,
  keywordIds,
  newlyInsertedTrackedKeywordIds,
  priorTrackedKeywords,
  priorWkById,
  racedExistingWkIds,
  priorFolderById,
  racedExistingFolderIds
}) {
  const newlyInsertedWorkspaceKeywordIds = keywordIds.filter(
    (id) => !priorWkById.has(id) && !racedExistingWkIds.has(id)
  );
  const newlyInsertedFolderItemKeywordIds = targetFolderId !== null
    ? keywordIds.filter((id) => !priorFolderById.has(id) && !racedExistingFolderIds.has(id))
    : [];

  // S1-4: Ensure raced existing workspace_keywords rows (missing from initial SELECT snapshot
  // because a sibling batch committed concurrently before our ON CONFLICT DO UPDATE) are still
  // recorded in priorWorkspaceKeywords so rollback surgically strips ONLY our batchId without
  // clobbering the concurrent batch's active flag or metadata.
  const mergedPriorWk = new Map(priorWkById);
  for (const kid of racedExistingWkIds) {
    if (!mergedPriorWk.has(kid)) {
      mergedPriorWk.set(kid, {
        keyword_id: kid,
        is_active: true,
        metadata: {},
        prior_batch_keys: [],
        raced: true
      });
    }
  }

  const priorWorkspaceKeywords = Array.from(mergedPriorWk.values()).sort((a, b) => a.keyword_id - b.keyword_id);
  const priorFolderItems = Array.from(priorFolderById.values()).sort((a, b) => a.keyword_id - b.keyword_id);

  Object.defineProperty(registered, 'batchDelta', {
    value: {
      batchId: cleanBatchId,
      workspaceId: wid,
      targetFolderId: targetFolderId || null,
      newlyInsertedTrackedKeywordIds,
      newlyInsertedWorkspaceKeywordIds,
      newlyInsertedFolderItemKeywordIds,
      priorWorkspaceKeywords,
      priorFolderItems,
      priorTrackedKeywords
    },
    enumerable: false,
    configurable: true
  });
  return registered;
}
