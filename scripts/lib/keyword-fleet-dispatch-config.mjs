/**
 * scripts/lib/keyword-fleet-dispatch-config.mjs
 *
 * Stage 0/1 per-keyword intake batch config resolver (`run_expansion`, `country`, `capsule_mode`)
 * for `keyword-fleet-dispatch*.mjs`, `keyword-fleet-expansion.mjs`, and `keyword-velocity-pools.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseJsonObject } from '../../src/utils.mjs';
import { isPlainObject } from '../../src/domain/normalizers.mjs';
import { clampSerpTopN } from '../../src/lib/validators.mjs';
import { resolveOptionAShardCount, toPositiveIntOrNull } from './fleet-matrix.mjs';

function resolveRowIntakeBatchEntry(row, effectiveWid = null, intakeBatchId = null) {
  if (!row || typeof row !== 'object') return null;
  const validWid = toPositiveIntOrNull(effectiveWid);
  const widKey = validWid !== null ? `intake_ws_${validWid}` : null;
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;
  const wkMeta = parseJsonObject(row?.wk_metadata, { fallback: {}, unwrapDoubleEncoded: true });
  const wkBatches = isPlainObject(wkMeta?.intake_batches) ? wkMeta.intake_batches : null;

  if (cleanBatchId) {
    if (wkBatches && isPlainObject(wkBatches[cleanBatchId])) return wkBatches[cleanBatchId];
    if (widKey) {
      const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
      const tkBatch = isPlainObject(tkMeta?.[widKey]?.batches) ? tkMeta[widKey].batches[cleanBatchId] : null;
      if (isPlainObject(tkBatch)) return tkBatch;
    }
    return null;
  } else {
    const latestBatchId = typeof wkMeta?.intake_batch_id === 'string' ? wkMeta.intake_batch_id.trim() : '';
    if (latestBatchId && wkBatches && isPlainObject(wkBatches[latestBatchId])) {
      return wkBatches[latestBatchId];
    }
  }
  if (widKey) {
    const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
    if (isPlainObject(tkMeta?.[widKey])) return tkMeta[widKey];
  }
  return null;
}

/**
 * Evaluates per-keyword `run_expansion` eligibility (P1-6) honoring explicit env overrides,
 * batch `run_expansion: false`, and mixed-basket `expand_keywords` / `skip_expansion_keywords`.
 */
export function shouldExpandKeywordRow(row, { env = {}, effectiveWid = null, intakeBatchId = null } = {}) {
  const explicitEnv = String(env?.RUN_KEYWORD_EXPANSION ?? '').trim().toLowerCase();
  if (explicitEnv === 'false' || explicitEnv === '0') return false;
  if (explicitEnv === 'true' || explicitEnv === '1') return true;

  const entry = resolveRowIntakeBatchEntry(row, effectiveWid, intakeBatchId);
  if (!entry) return true;
  if (entry.run_expansion === false) return false;

  const kwLower = String(row?.keyword || '').trim().toLowerCase();
  if (Array.isArray(entry.expand_keywords)) {
    if (!kwLower) return false;
    return entry.expand_keywords.some((k) => String(k || '').trim().toLowerCase() === kwLower);
  }
  if (Array.isArray(entry.skip_expansion_keywords)) {
    if (!kwLower) return true;
    return !entry.skip_expansion_keywords.some((k) => String(k || '').trim().toLowerCase() === kwLower);
  }
  return entry.run_expansion !== false;
}

export function resolveStage0ExpansionConfig(env = {}, keywordRows = [], effectiveWid = null, intakeBatchId = null) {
  const explicitEnv = String(env?.RUN_KEYWORD_EXPANSION ?? '').trim().toLowerCase();
  const rows = Array.isArray(keywordRows) ? keywordRows : [];
  const intakeEntries = rows
    .map((row) => resolveRowIntakeBatchEntry(row, effectiveWid, intakeBatchId))
    .filter(Boolean);

  const eligibleRows = rows.filter((row) => shouldExpandKeywordRow(row, { env, effectiveWid, intakeBatchId }));
  let shouldRun = true;
  if (explicitEnv === 'true' || explicitEnv === 'false' || explicitEnv === '1' || explicitEnv === '0') {
    shouldRun = explicitEnv !== 'false' && explicitEnv !== '0';
  } else if (rows.length > 0) {
    shouldRun = eligibleRows.length > 0;
  }

  const envCountry = String(env?.TREND_COUNTRY ?? '').trim().toUpperCase();
  const metaCountry = intakeEntries
    .map((m) => String(m?.country ?? '').trim().toUpperCase())
    .find((c) => /^[A-Z]{2}$/.test(c));
  const country = (/^[A-Z]{2}$/.test(envCountry) ? envCountry : '') || metaCountry || 'US';
  return { shouldRun, country, eligibleRows };
}

function resolveRowIntakeCapsuleMode(row, effectiveWid = null, intakeBatchId = null) {
  const entry = resolveRowIntakeBatchEntry(row, effectiveWid, intakeBatchId);
  const raw = typeof entry?.capsule_mode === 'string' ? entry.capsule_mode.trim().toLowerCase() : '';
  return (raw === 'raw_capsule' || raw === 'smart_compound') ? raw : null;
}

/**
 * Loads per-keyword `capsule_mode` overrides stored in `workspace_keywords.metadata`
 * (`intake_batches`) for Fleet Stage 1A SERP harvesting (`P2-6`).
 */
export async function fetchIntakeCapsuleModeByKeywordId(sql, keywordIds = [], {
  workspaceId = null,
  intakeBatchId = null
} = {}) {
  const out = new Map();
  const wid = toPositiveIntOrNull(workspaceId);
  const cleanIds = Array.from(new Set(
    (Array.isArray(keywordIds) ? keywordIds : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
  ));
  if (typeof sql !== 'function' || wid === null || cleanIds.length === 0) return out;
  try {
    const rows = await sql`
      SELECT wk.keyword_id AS id, wk.metadata AS wk_metadata, tk.metadata AS metadata
      FROM workspace_keywords wk
      JOIN tracked_keywords tk ON tk.id = wk.keyword_id
      WHERE wk.workspace_id = ${wid}
        AND wk.keyword_id = ANY(${cleanIds}::int[]);
    `;
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const kid = Number(row?.id);
      if (!Number.isInteger(kid) || kid <= 0) continue;
      const mode = resolveRowIntakeCapsuleMode(row, wid, intakeBatchId);
      if (mode) out.set(kid, mode);
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
  }
  return out;
}

function isSerpRowUncrawled(row) {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.is_uncrawled === 'boolean') return row.is_uncrawled;
  return row.last_crawled_at === null || row.last_crawled_at === undefined || String(row.last_crawled_at).trim() === '';
}

/**
 * Cold-start / intake-safe Stage 0 Phase 1B workload & linear 1..20 shard planner.
 * - `enableSerpHarvest === false` (Pass 2, self-resume, audit-only): `expectedNewSerpPins = 0`
 * - `enableSerpHarvest === true`: intersects `serpTargetRows ∩ velocityTargetRows` by keyword `id`,
 *   counts uncrawled keywords (`wk.last_crawled_at IS NULL` / `MAX(wk_o.last_crawled_at) IS NULL`),
 *   computes `expectedNewSerpPins = uncrawledSerpVelocityKeywords * avgTopN * 1.5`,
 *   and floors `>= 1` Phase 1B shard whenever `serpVelocityRows.length > 0`.
 */
export function computePhase1BWorkloadPlan({
  existingDuePinsToday = 0,
  enableSerpHarvest = true,
  serpTargetRows = [],
  velocityTargetRows = [],
  explicitEnvSerpPins = null,
  fallbackTopN = 25,
  maxShards = 20
} = {}) {
  const safeDue = Number.isFinite(Number(existingDuePinsToday)) ? Math.max(0, Math.floor(Number(existingDuePinsToday))) : 0;
  const velocityIdSet = new Set(
    (Array.isArray(velocityTargetRows) ? velocityTargetRows : [])
      .map((r) => toPositiveIntOrNull(r?.id))
      .filter((id) => id !== null)
  );
  const serpVelocityRows = enableSerpHarvest
    ? (Array.isArray(serpTargetRows) ? serpTargetRows : []).filter((r) => velocityIdSet.has(toPositiveIntOrNull(r?.id)))
    : [];

  let uncrawledSerpVelocityKeywords = 0;
  let uncrawledTopNSum = 0;
  for (const r of serpVelocityRows) {
    if (!isSerpRowUncrawled(r)) continue;
    uncrawledSerpVelocityKeywords += 1;
    uncrawledTopNSum += clampSerpTopN(explicitEnvSerpPins ?? r.effective_serp_top_n ?? r.target_pin_count, fallbackTopN);
  }
  const avgTopN = uncrawledSerpVelocityKeywords > 0 ? (uncrawledTopNSum / uncrawledSerpVelocityKeywords) : 0;
  const expectedNewSerpPins = enableSerpHarvest && uncrawledSerpVelocityKeywords > 0
    ? Math.ceil(uncrawledSerpVelocityKeywords * avgTopN * 1.5)
    : 0;
  const phase1bWorkload = safeDue + expectedNewSerpPins;

  let shardCount = resolveOptionAShardCount({
    workload: phase1bWorkload,
    itemsPerShard: 150,
    minFloorThreshold: 51,
    minShards: 2,
    maxShards,
    snapToDivisorsOf20: false
  });
  if (shardCount === 0 && enableSerpHarvest && serpVelocityRows.length > 0) {
    shardCount = 1;
  }
  return {
    existingDuePinsToday: safeDue,
    serpVelocityCount: serpVelocityRows.length,
    uncrawledSerpVelocityKeywords,
    avgTopN,
    expectedNewSerpPins,
    phase1bWorkload,
    shardCount
  };
}
