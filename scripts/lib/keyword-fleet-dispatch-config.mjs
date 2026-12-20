/**
 * scripts/lib/keyword-fleet-dispatch-config.mjs
 *
 * Stage 0/1 per-keyword intake batch config resolver (`run_expansion`, `country`, `capsule_mode`)
 * for `keyword-fleet-dispatch*.mjs`, `keyword-fleet-expansion.mjs`, and `keyword-velocity-pools.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { parseJsonObject } from '../../src/utils.mjs';
import { isPlainObject, toPositiveIntOrNull } from './fleet-matrix.mjs';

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
