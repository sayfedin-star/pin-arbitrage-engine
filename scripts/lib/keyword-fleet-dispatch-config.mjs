/**
 * scripts/lib/keyword-fleet-dispatch-config.mjs
 *
 * Extracted Stage 0 keyword expansion config resolver for
 * `scripts/lib/keyword-fleet-dispatch-folder-queries.mjs` (`<= 418 NL`, 0 SCCs).
 */

import { parseJsonObject } from '../../src/utils.mjs';
import { isPlainObject, toPositiveIntOrNull } from './fleet-matrix.mjs';

export function resolveStage0ExpansionConfig(env = {}, keywordRows = [], effectiveWid = null, intakeBatchId = null) {
  const explicitEnv = String(env?.RUN_KEYWORD_EXPANSION ?? '').trim().toLowerCase();
  const validWid = toPositiveIntOrNull(effectiveWid);
  const widKey = validWid !== null ? `intake_ws_${validWid}` : null;
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;
  const rows = Array.isArray(keywordRows) ? keywordRows : [];
  const intakeEntries = [];

  for (const row of rows) {
    let entry = null;
    if (cleanBatchId) {
      const wkMeta = parseJsonObject(row?.wk_metadata, { fallback: {}, unwrapDoubleEncoded: true });
      const wkBatch = isPlainObject(wkMeta?.intake_batches) ? wkMeta.intake_batches[cleanBatchId] : null;
      if (isPlainObject(wkBatch)) {
        entry = wkBatch;
      } else if (widKey) {
        const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
        const tkBatches = tkMeta?.[widKey]?.batches;
        const tkBatch = isPlainObject(tkBatches) ? tkBatches[cleanBatchId] : null;
        if (isPlainObject(tkBatch)) entry = tkBatch;
      }
    }
    if (!entry && widKey) {
      const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
      const legacy = tkMeta?.[widKey];
      if (isPlainObject(legacy)) entry = legacy;
    }
    if (entry) intakeEntries.push(entry);
  }

  let shouldRun = true;
  if (explicitEnv === 'true' || explicitEnv === 'false' || explicitEnv === '1' || explicitEnv === '0') {
    shouldRun = explicitEnv !== 'false' && explicitEnv !== '0';
  } else if (intakeEntries.length > 0) {
    const hasTrue = intakeEntries.some((m) => m.run_expansion === true);
    const hasFalse = intakeEntries.some((m) => m.run_expansion === false);
    if (hasFalse && !hasTrue) shouldRun = false;
  }

  const envCountry = String(env?.TREND_COUNTRY ?? '').trim().toUpperCase();
  const metaCountry = intakeEntries
    .map((m) => String(m?.country ?? '').trim().toUpperCase())
    .find((c) => /^[A-Z]{2}$/.test(c));
  const country = (/^[A-Z]{2}$/.test(envCountry) ? envCountry : '') || metaCountry || 'US';
  return { shouldRun, country };
}
