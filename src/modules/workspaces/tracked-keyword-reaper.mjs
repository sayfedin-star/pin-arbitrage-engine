/**
 * src/modules/workspaces/tracked-keyword-reaper.mjs
 *
 * Canonical `tracked_keywords` row-locking & 9-FK orphan-reaping SSOT (`< 170 LOC`).
 * Shared by `src/modules/workspaces/entity-lifecycle.mjs` and
 * `src/modules/keywords/intake-rollback-tx.mjs` so EVERY orphan reap:
 *  1. Acquires `SELECT tk.id FROM tracked_keywords tk ... ORDER BY tk.id ASC FOR UPDATE`
 *     BEFORE reading/mutating child tables or evaluating `NOT EXISTS` (eliminating the PG16
 *     `READ COMMITTED` / EvalPlanQual snapshot `S1` race against concurrent sibling workspaces).
 *  2. Enforces `NOT EXISTS` across ALL 9 referencing foreign keys on `tracked_keywords(id)`:
 *     `workspace_keywords`, `keyword_folder_items`, `keyword_serp_positions`,
 *     `keyword_serp_guest_unresolved`, `keyword_serp_promoted_pins`, `keyword_ignored_pins`,
 *     `workspace_newborn_pins`, `keyword_expansions (seed_keyword_id)`, and
 *     `keyword_expansions (tracked_keyword_id)`.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';

function normalizeSortedKeywordIds(ids) {
  return Array.from(new Set(
    (Array.isArray(ids) ? ids : [])
      .map((id) => parseStrictPositiveInt(id))
      .filter((n) => n !== null)
  )).sort((a, b) => a - b);
}

/**
 * Locks candidate `tracked_keywords` rows in deterministic ascending PK order (`FOR UPDATE`)
 * inside an active transaction so concurrent `FOR KEY SHARE` FK inserts serialize cleanly
 * and subsequent statements observe a fresh MVCC snapshot.
 */
export async function lockTrackedKeywordsForUpdateTx(tx, candidateKeywordIds) {
  if (!tx || typeof tx !== 'function') return [];
  const sortedIds = normalizeSortedKeywordIds(candidateKeywordIds);
  if (sortedIds.length === 0) return [];
  await tx`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE tk.id = ANY(${sortedIds}::int[])
    ORDER BY tk.id ASC
    FOR UPDATE;
  `;
  return sortedIds;
}

/**
 * Selects candidate `tracked_keywords` IDs that have ZERO referencing rows across ALL 9
 * foreign-key tables referencing `tracked_keywords(id)`. Caller must hold `FOR UPDATE`.
 */
export async function findUnreferencedTrackedKeywordIdsTx(tx, candidateKeywordIds) {
  if (!tx || typeof tx !== 'function') return [];
  const sortedIds = normalizeSortedKeywordIds(candidateKeywordIds);
  if (sortedIds.length === 0) return [];
  const rows = await tx`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE tk.id = ANY(${sortedIds}::int[])
      AND NOT EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM keyword_serp_guest_unresolved ksgu WHERE ksgu.keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.source_keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.seed_keyword_id = tk.id)
      AND NOT EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.tracked_keyword_id = tk.id)
    ORDER BY tk.id ASC;
  `;
  return normalizeSortedKeywordIds((rows || []).map((r) => r?.id));
}

/**
 * Atomically locks (unless `alreadyLocked: true`) and deletes ONLY genuinely unreferenced
 * `tracked_keywords` rows with ZERO references across ALL 9 referencing FK tables.
 */
export async function reapUnreferencedTrackedKeywordsTx(
  tx,
  candidateKeywordIds,
  { alreadyLocked = false, useUnaliasedDelete = false } = {}
) {
  if (!tx || typeof tx !== 'function') return [];
  const sortedIds = normalizeSortedKeywordIds(candidateKeywordIds);
  if (sortedIds.length === 0) return [];

  if (!alreadyLocked) {
    await lockTrackedKeywordsForUpdateTx(tx, sortedIds);
  }

  const deletedRows = useUnaliasedDelete
    ? await tx`
        DELETE FROM tracked_keywords WHERE id = ANY(${sortedIds}::int[])
          AND NOT EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_serp_guest_unresolved ksgu WHERE ksgu.keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.source_keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.seed_keyword_id = tracked_keywords.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.tracked_keyword_id = tracked_keywords.id)
        RETURNING id;
      `
    : await tx`
        DELETE FROM tracked_keywords tk
        WHERE tk.id = ANY(${sortedIds}::int[])
          AND NOT EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_serp_guest_unresolved ksgu WHERE ksgu.keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.source_keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.seed_keyword_id = tk.id)
          AND NOT EXISTS (SELECT 1 FROM keyword_expansions ke WHERE ke.tracked_keyword_id = tk.id)
        RETURNING tk.id;
      `;
  return normalizeSortedKeywordIds((deletedRows || []).map((r) => r?.id));
}
