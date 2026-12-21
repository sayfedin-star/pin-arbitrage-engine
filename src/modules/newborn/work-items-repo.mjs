/**
 * src/modules/newborn/work-items-repo.mjs
 *
 * Layer-4a Relational Work-Queue Repository over `public.newborn_run_work_items` (`<= 340 NL`).
 * Supports Stage-0 seeding, resume-safe shard rebalancing, partial-index shard reads,
 * per-chunk completion marking, deadlock-free cross-shard board claims, and Stage-2 summaries.
 */

import { jsonbParam } from '../../db/client.mjs';
import { withDbRetry } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { parseJsonObject, sanitizeForJsonb } from '../../utils.mjs';

const VALID_ITEM_KINDS = new Set(['keyword', 'pivot', 'board']);
const VALID_TERMINAL_ITEM_STATUSES = new Set(['completed', 'skipped', 'failed']);
const WORK_ITEM_BATCH_SIZE = 500;

export function normalizeWorkItemKey(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 255);
}

/** Resolves a deterministic canonical key (`<= 255` chars) for cross-shard board deduplication. */
export function resolveCanonicalBoardWorkKey(board) {
  if (!board || typeof board !== 'object') return '';
  const bid = String(board.board_id ?? board.id ?? '').trim();
  if (bid) return bid.slice(0, 255);
  const rawPath = String(board.clean_path || board.url || '').trim().toLowerCase().replace(/\/+$/, '');
  return rawPath ? `path:${rawPath}`.slice(0, 255) : '';
}

const compareKeyAsc = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

/** Seeds globally deduplicated `('keyword' | 'pivot')` work items in monotonic `(item_kind, item_key)` order. */
export async function seedRunWorkItems(sql, { runId, workspaceId, items = [] } = {}) {
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !rid || !wid || !Array.isArray(items) || items.length === 0) {
    return { insertedCount: 0, totalInput: 0 };
  }

  const deduped = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const kind = String(item.item_kind || '').trim().toLowerCase();
    if (!VALID_ITEM_KINDS.has(kind)) continue;
    const key = kind === 'board' ? String(item.item_key || '').trim().slice(0, 255) : normalizeWorkItemKey(item.item_key);
    if (!key) continue;
    const shardIndex = Math.max(0, Math.min(32767, Math.floor(Number(item.shard_index) || 0)));
    const payload = (item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload))
      ? sanitizeForJsonb(item.payload)
      : {};
    deduped.set(`${kind}:${key}`, { item_kind: kind, item_key: key, shard_index: shardIndex, payload });
  }

  const sorted = Array.from(deduped.values()).sort(
    (a, b) => compareKeyAsc(a.item_kind, b.item_kind) || compareKeyAsc(a.item_key, b.item_key)
  );
  if (sorted.length === 0) return { insertedCount: 0, totalInput: 0 };

  let insertedCount = 0;
  for (let i = 0; i < sorted.length; i += WORK_ITEM_BATCH_SIZE) {
    const chunk = sorted.slice(i, i + WORK_ITEM_BATCH_SIZE);
    const inserted = await withDbRetry(() => sql`
      INSERT INTO newborn_run_work_items (run_id, workspace_id, item_kind, item_key, shard_index, status, payload)
      SELECT ${rid}::bigint, ${wid}::int, r.item_kind, r.item_key, r.shard_index, 'pending', COALESCE(r.payload, '{}'::jsonb)
      FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS r(item_kind text, item_key text, shard_index smallint, payload jsonb)
      ORDER BY r.item_kind ASC, r.item_key ASC
      ON CONFLICT (run_id, item_kind, item_key) DO NOTHING
      RETURNING item_kind, item_key, shard_index;
    `);
    insertedCount += Array.isArray(inserted) ? inserted.length : 0;
  }
  return { insertedCount, totalInput: sorted.length };
}

/** Re-balances remaining `'pending'` `('keyword', 'pivot')` rows evenly across `0..effectiveShards-1`. */
export async function rebalancePendingRunWorkItems(sql, { runId, workspaceId, effectiveShards = 1 } = {}) {
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !rid || !wid) {
    return { pendingTotal: 0, effectiveShards: 0, pendingKeywords: 0, pendingPivots: 0, reassignedCount: 0 };
  }

  const pendingRows = await sql`
    SELECT item_kind, item_key, shard_index
    FROM newborn_run_work_items
    WHERE run_id = ${rid} AND workspace_id = ${wid} AND item_kind IN ('keyword', 'pivot') AND status = 'pending'
    ORDER BY item_kind ASC, item_key ASC;
  `;
  const rows = Array.isArray(pendingRows) ? pendingRows : [];
  if (rows.length === 0) {
    return { pendingTotal: 0, effectiveShards: 0, pendingKeywords: 0, pendingPivots: 0, reassignedCount: 0 };
  }

  const maxRequested = Math.max(1, Math.min(20, Math.floor(Number(effectiveShards) || 1)));
  const targetShards = Math.max(1, Math.min(maxRequested, rows.length));
  let pendingKeywords = 0;
  let pendingPivots = 0;
  const updates = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    if (r.item_kind === 'keyword') pendingKeywords += 1;
    else if (r.item_kind === 'pivot') pendingPivots += 1;
    const nextShard = idx % targetShards;
    if (Number(r.shard_index) !== nextShard) updates.push({ item_kind: r.item_kind, item_key: r.item_key, shard_index: nextShard });
  }

  let reassignedCount = 0;
  for (let i = 0; i < updates.length; i += WORK_ITEM_BATCH_SIZE) {
    const chunk = updates.slice(i, i + WORK_ITEM_BATCH_SIZE);
    const updated = await withDbRetry(() => sql`
      WITH target_shards AS (
        SELECT r.item_kind, r.item_key, r.shard_index
        FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS r(item_kind text, item_key text, shard_index smallint)
        ORDER BY r.item_kind ASC, r.item_key ASC
      )
      UPDATE newborn_run_work_items nrwi
      SET shard_index = ts.shard_index
      FROM target_shards ts
      WHERE nrwi.run_id = ${rid} AND nrwi.workspace_id = ${wid}
        AND nrwi.item_kind = ts.item_kind AND nrwi.item_key = ts.item_key
        AND nrwi.status = 'pending' AND nrwi.shard_index IS DISTINCT FROM ts.shard_index
      RETURNING nrwi.item_kind, nrwi.item_key;
    `);
    reassignedCount += Array.isArray(updated) ? updated.length : 0;
  }
  return { pendingTotal: rows.length, effectiveShards: targetShards, pendingKeywords, pendingPivots, reassignedCount };
}

/** Reads a shard's remaining `'pending'` work items via partial index `idx_nrwi_run_shard_pending`. */
export async function fetchPendingShardWorkItems(sql, { runId, workspaceId, shardIndex = 0, kinds = ['keyword', 'pivot'] } = {}) {
  const empty = { keywords: [], keywordPayloads: new Map(), pivots: [], totalPending: 0 };
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !rid || !wid) return empty;
  const sIdx = Math.max(0, Math.floor(Number(shardIndex) || 0));
  const cleanKinds = Array.from(new Set(
    (Array.isArray(kinds) ? kinds : ['keyword', 'pivot']).map((k) => String(k || '').trim().toLowerCase()).filter((k) => VALID_ITEM_KINDS.has(k))
  ));
  if (cleanKinds.length === 0) return empty;

  const rows = await sql`
    SELECT item_kind, item_key, shard_index, payload
    FROM newborn_run_work_items
    WHERE run_id = ${rid} AND workspace_id = ${wid} AND shard_index = ${sIdx}
      AND item_kind = ANY(${cleanKinds}::text[]) AND status = 'pending'
    ORDER BY item_kind ASC, item_key ASC;
  `;
  const keywords = [];
  const keywordPayloads = new Map();
  const pivots = [];
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const payload = parseJsonObject(row?.payload, { fallback: {} });
    const key = normalizeWorkItemKey(row?.item_key);
    if (!key) continue;
    if (row.item_kind === 'keyword') {
      const queryStr = String(payload.query || key).trim().toLowerCase() || key;
      keywords.push(queryStr);
      keywordPayloads.set(queryStr, payload);
    } else if (row.item_kind === 'pivot') {
      pivots.push({
        item_key: key,
        query: String(payload.query || key).trim() || key,
        root_seed_query: String(payload.root_seed_query || '').trim().toLowerCase() || null,
        source_url: String(payload.source_url || '/ideas/').trim() || '/ideas/',
        interest_id: payload.interest_id ? String(payload.interest_id).trim() : null,
        target_pins: Number(payload.target_pins) > 0 ? Math.round(Number(payload.target_pins)) : null,
        payload
      });
    }
  }
  return { keywords, keywordPayloads, pivots, totalPending: keywords.length + pivots.length };
}

/** Marks completed (or skipped/failed) work items per chunk in `newborn_run_work_items`. */
export async function markWorkItemsCompleted(sql, { runId, workspaceId, items = [], status = 'completed' } = {}) {
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  const cleanStatus = VALID_TERMINAL_ITEM_STATUSES.has(String(status || '').trim().toLowerCase())
    ? String(status).trim().toLowerCase()
    : 'completed';
  if (typeof sql !== 'function' || !rid || !wid || !Array.isArray(items) || items.length === 0) return { updatedCount: 0 };

  const deduped = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const kind = String(item.item_kind || '').trim().toLowerCase();
    if (!VALID_ITEM_KINDS.has(kind)) continue;
    const key = kind === 'board' ? String(item.item_key || '').trim().slice(0, 255) : normalizeWorkItemKey(item.item_key);
    if (key) deduped.set(`${kind}:${key}`, { item_kind: kind, item_key: key });
  }
  const sorted = Array.from(deduped.values()).sort(
    (a, b) => compareKeyAsc(a.item_kind, b.item_kind) || compareKeyAsc(a.item_key, b.item_key)
  );
  if (sorted.length === 0) return { updatedCount: 0 };

  let updatedCount = 0;
  for (let i = 0; i < sorted.length; i += WORK_ITEM_BATCH_SIZE) {
    const chunk = sorted.slice(i, i + WORK_ITEM_BATCH_SIZE);
    const rows = await withDbRetry(() => sql`
      WITH done_items AS (
        SELECT r.item_kind, r.item_key
        FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS r(item_kind text, item_key text)
        ORDER BY r.item_kind ASC, r.item_key ASC
      )
      UPDATE newborn_run_work_items nrwi
      SET status = ${cleanStatus}, completed_at = NOW()
      FROM done_items d
      WHERE nrwi.run_id = ${rid} AND nrwi.workspace_id = ${wid}
        AND nrwi.item_kind = d.item_kind AND nrwi.item_key = d.item_key AND nrwi.status = 'pending'
      RETURNING nrwi.item_kind, nrwi.item_key;
    `);
    updatedCount += Array.isArray(rows) ? rows.length : 0;
  }
  return { updatedCount };
}

/**
 * Marks deterministic poison-pill work items `'failed'` and merges redacted `last_error` and
 * `failed_at` metadata into `payload` so operators can inspect them without stranding the shard.
 */
export async function markWorkItemsFailed(sql, { runId, workspaceId, items = [], failedAtIso = null } = {}) {
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !rid || !wid || !Array.isArray(items) || items.length === 0) return { updatedCount: 0 };

  const failedAt = typeof failedAtIso === 'string' && failedAtIso.trim() ? failedAtIso.trim() : new Date().toISOString();
  const deduped = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const kind = String(item.item_kind || '').trim().toLowerCase();
    if (!VALID_ITEM_KINDS.has(kind)) continue;
    const key = kind === 'board' ? String(item.item_key || '').trim().slice(0, 255) : normalizeWorkItemKey(item.item_key);
    if (!key) continue;
    const errMsg = String(item.error ?? item.last_error ?? 'work_item_failed').trim().slice(0, 300) || 'work_item_failed';
    deduped.set(`${kind}:${key}`, {
      item_kind: kind,
      item_key: key,
      error_patch: sanitizeForJsonb({ last_error: errMsg, failed_at: failedAt })
    });
  }
  const sorted = Array.from(deduped.values()).sort(
    (a, b) => compareKeyAsc(a.item_kind, b.item_kind) || compareKeyAsc(a.item_key, b.item_key)
  );
  if (sorted.length === 0) return { updatedCount: 0 };

  let updatedCount = 0;
  for (let i = 0; i < sorted.length; i += WORK_ITEM_BATCH_SIZE) {
    const chunk = sorted.slice(i, i + WORK_ITEM_BATCH_SIZE);
    const rows = await withDbRetry(() => sql`
      WITH failed_items AS (
        SELECT r.item_kind, r.item_key, r.error_patch
        FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS r(item_kind text, item_key text, error_patch jsonb)
        ORDER BY r.item_kind ASC, r.item_key ASC
      )
      UPDATE newborn_run_work_items nrwi
      SET
        status = 'failed',
        payload = COALESCE(nrwi.payload, '{}'::jsonb) || COALESCE(f.error_patch, '{}'::jsonb),
        completed_at = NOW()
      FROM failed_items f
      WHERE nrwi.run_id = ${rid} AND nrwi.workspace_id = ${wid}
        AND nrwi.item_kind = f.item_kind AND nrwi.item_key = f.item_key AND nrwi.status = 'pending'
      RETURNING nrwi.item_kind, nrwi.item_key;
    `);
    updatedCount += Array.isArray(rows) ? rows.length : 0;
  }
  return { updatedCount };
}

function isPgDeadlockError(err) {
  const code = String(err?.code || err?.sqlState || '').trim().toUpperCase();
  return code === '40P01' || /deadlock detected/i.test(String(err?.message || ''));
}

async function withDeadlockSafeDbRetry(operation, { maxDeadlockRetries = 3, baseDelayMs = 25 } = {}) {
  let attempt = 0;
  while (true) {
    try {
      return await withDbRetry(operation);
    } catch (err) {
      if (!isPgDeadlockError(err) || attempt >= maxDeadlockRetries) throw err;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt + Math.floor(Math.random() * 25)));
    }
  }
}

/**
 * Deadlock-free cross-shard `board_more_ideas` claim (1 batch per chunk):
 * monotonic `ORDER BY r.item_key ASC` + `ON CONFLICT (run_id, item_kind, item_key) DO NOTHING RETURNING item_key`
 * wrapped in `withDbRetry` + explicit `40P01` deadlock retry belt-and-suspenders.
 */
export async function claimBoardsBatch(sql, { runId, workspaceId, shardIndex = 0, boards = [] } = {}) {
  const claimedKeys = new Set();
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !rid || !wid || !Array.isArray(boards) || boards.length === 0) {
    return { claimedKeys, claimedCount: 0, skippedDuplicateCount: 0 };
  }

  const sIdx = Math.max(0, Math.min(32767, Math.floor(Number(shardIndex) || 0)));
  const uniqueByKey = new Map();
  for (const board of boards) {
    const key = resolveCanonicalBoardWorkKey(board);
    if (!key || uniqueByKey.has(key)) continue;
    uniqueByKey.set(key, {
      item_key: key,
      payload: sanitizeForJsonb({
        board_id: board?.board_id ? String(board.board_id).trim() : null,
        clean_path: board?.clean_path ? String(board.clean_path).trim() : null,
        seed_query: board?.seed_query ? String(board.seed_query).trim().toLowerCase() : null
      })
    });
  }

  const rows = Array.from(uniqueByKey.values()).sort((a, b) => compareKeyAsc(a.item_key, b.item_key));
  if (rows.length === 0) return { claimedKeys, claimedCount: 0, skippedDuplicateCount: 0 };

  for (let i = 0; i < rows.length; i += WORK_ITEM_BATCH_SIZE) {
    const chunk = rows.slice(i, i + WORK_ITEM_BATCH_SIZE);
    const won = await withDeadlockSafeDbRetry(() => sql`
      INSERT INTO newborn_run_work_items (run_id, workspace_id, item_kind, item_key, shard_index, status, payload, completed_at)
      SELECT ${rid}::bigint, ${wid}::int, 'board', r.item_key, ${sIdx}::smallint, 'completed', COALESCE(r.payload, '{}'::jsonb), NOW()
      FROM jsonb_to_recordset(${jsonbParam(sql, chunk)}) AS r(item_key text, payload jsonb)
      ORDER BY r.item_key ASC
      ON CONFLICT (run_id, item_kind, item_key) DO NOTHING
      RETURNING item_key;
    `);
    for (const r of (Array.isArray(won) ? won : [])) {
      const k = String(r?.item_key || '').trim();
      if (k) claimedKeys.add(k);
    }
  }
  return { claimedKeys, claimedCount: claimedKeys.size, skippedDuplicateCount: Math.max(0, rows.length - claimedKeys.size) };
}

/** Single-query work-item completion summary for Stage-0 resume detection and Stage-2 consolidation. */
export async function getRunWorkItemSummary(sql, { runId, workspaceId } = {}) {
  const empty = {
    total_work_items: 0, pending_work_items: 0, completed_work_items: 0,
    completed_keywords_count: 0, pending_keywords_count: 0,
    completed_pivots_count: 0, pending_pivots_count: 0, completed_keywords: []
  };
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (typeof sql !== 'function' || !rid || !wid) return empty;

  const rows = await sql`
    SELECT
      COUNT(*) FILTER (WHERE item_kind IN ('keyword', 'pivot'))::int AS total_work_items,
      COUNT(*) FILTER (WHERE item_kind IN ('keyword', 'pivot') AND status = 'pending')::int AS pending_work_items,
      COUNT(*) FILTER (WHERE item_kind IN ('keyword', 'pivot') AND status = 'completed')::int AS completed_work_items,
      COUNT(*) FILTER (WHERE item_kind = 'keyword' AND status = 'completed')::int AS completed_keywords_count,
      COUNT(*) FILTER (WHERE item_kind = 'keyword' AND status = 'pending')::int AS pending_keywords_count,
      COUNT(*) FILTER (WHERE item_kind = 'pivot' AND status = 'completed')::int AS completed_pivots_count,
      COUNT(*) FILTER (WHERE item_kind = 'pivot' AND status = 'pending')::int AS pending_pivots_count,
      ARRAY_AGG(item_key ORDER BY item_key ASC) FILTER (WHERE item_kind = 'keyword' AND status = 'completed') AS completed_keywords
    FROM newborn_run_work_items
    WHERE run_id = ${rid} AND workspace_id = ${wid};
  `;
  const r = Array.isArray(rows) ? rows[0] : null;
  if (!r) return empty;
  return {
    total_work_items: Number(r.total_work_items || 0),
    pending_work_items: Number(r.pending_work_items || 0),
    completed_work_items: Number(r.completed_work_items || 0),
    completed_keywords_count: Number(r.completed_keywords_count || 0),
    pending_keywords_count: Number(r.pending_keywords_count || 0),
    completed_pivots_count: Number(r.completed_pivots_count || 0),
    pending_pivots_count: Number(r.pending_pivots_count || 0),
    completed_keywords: Array.isArray(r.completed_keywords)
      ? r.completed_keywords.map((k) => normalizeWorkItemKey(k)).filter(Boolean)
      : []
  };
}
