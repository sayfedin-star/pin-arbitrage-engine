/**
 * src/modules/pins/ingest-normalizer-metrics.mjs
 *
 * Layer L3 Pure 3-State Metric Parsing, Reaction Resolution & Incoming Hydration Signal SSOT.
 * Shared by `ingest-normalizer-fields.mjs`, `ingest-normalizer.mjs`, and `catalog-hydration.mjs`
 * so save/repin/reaction nullability and unhydrated grid resource suppression never diverge.
 */

import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { normalizeReactionBreakdownObject, sumReactionBreakdown } from '../../domain/pin-intelligence-slim.mjs';
import { UNHYDRATED_GRID_REPIN_RESOURCES } from '../../core/pinterest/pin-formatter-helpers.mjs';
import { clampPgInt4, clampPgBigInt } from '../../domain/pg-payload-guards.mjs';

const UNHYDRATED_GRID_SAVE_RESOURCES = new Set(
  [...UNHYDRATED_GRID_REPIN_RESOURCES].filter((r) => r !== 'PinResource')
);

export function parseStrictNonNegMetric(raw, explicitFlag, { bigint = false } = {}) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (explicitFlag === false && num === 0) return null;
  return bigint
    ? clampPgBigInt(num, { fallback: null, min: 0 })
    : clampPgInt4(num, { fallback: null, min: 0 });
}

export function parseStrictFiniteMetric(raw, { nonNegative = false } = {}) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return nonNegative ? Math.max(0, num) : num;
}

export function parseStrictBigIntMetric(raw, { nonNegative = false } = {}) {
  if (raw === null || raw === undefined || raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  return clampPgBigInt(Math.round(num), {
    fallback: null,
    min: nonNegative ? 0 : -Number.MAX_SAFE_INTEGER,
    max: Number.MAX_SAFE_INTEGER
  });
}

export function resolveReactionCount(p, richMeta = null) {
  const rawReactions = (richMeta?.reactions && typeof richMeta.reactions === 'object' && !Array.isArray(richMeta.reactions))
    ? richMeta.reactions
    : ((p?.reaction_counts && typeof p.reaction_counts === 'object' && !Array.isArray(p.reaction_counts))
      ? p.reaction_counts
      : ((p?.reactions && typeof p.reactions === 'object' && !Array.isArray(p.reactions)) ? p.reactions : null));
  const normReactions = normalizeReactionBreakdownObject(rawReactions);
  const nonTotalKeys = normReactions ? Object.keys(normReactions).filter((k) => k !== 'total') : [];
  const breakdownSum = nonTotalKeys.length > 0
    ? sumReactionBreakdown(normReactions)
    : (normReactions && Object.prototype.hasOwnProperty.call(normReactions, 'total') ? normReactions.total : null);
  return parseStrictNonNegMetric(
    p?.total_reaction_count
    ?? p?.reaction_count
    ?? (typeof p?.reactions === 'number' ? p.reactions : null)
    ?? p?.metadata?.reaction_count
    ?? rawReactions?.total
    ?? breakdownSum
  );
}

export function isConfirmedDeletedPin(p = {}, richMeta = {}) {
  if (p?.is_missing === true && p?.confirmed_deleted !== true) return false;
  const src = String(p?._source ?? p?.source ?? '').trim().toLowerCase();
  if (src === 'pidgets' && p?.confirmed_deleted !== true) return false;
  const meta = (p?.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata)) ? p.metadata : {};
  const rawStatus = Number(p?.status ?? p?.http_status ?? meta?.http_status ?? 0);
  return Boolean(
    p?.confirmed_deleted === true ||
    rawStatus === 404 ||
    rawStatus === 410 ||
    isPinTombstoned(p) ||
    isPinTombstoned(richMeta)
  );
}

/**
 * Resolves explicit/unhydrated save & repin metrics, tombstone status, and live-scrape flags
 * under the canonical 3-state hydration invariant (`is_hydrated === (save_count !== null)`).
 */
export function extractIncomingMetricSignals(p = {}, richMeta = {}) {
  const srcTag = String(p?._source || p?.resource || '').trim();
  const isUnhydratedGridSaveSrc = Boolean(
    p?.is_search_stub || p?.is_stub || p?.stub || UNHYDRATED_GRID_SAVE_RESOURCES.has(srcTag)
  );
  const suppressAllSaves = p?.has_explicit_saves === false;
  const effSaves = p?.has_explicit_saves !== undefined
    ? p.has_explicit_saves
    : ((p?.is_hydrated === false || isUnhydratedGridSaveSrc) ? false : undefined);

  const isPidgetsRepin = p?._repin_source === 'pidgets';
  const isExplicitPinResourceRepin = Boolean(
    srcTag === 'PinResource'
    && p?._repin_unhydrated !== true
    && (p?.has_explicit_repins === true || p?._has_explicit_repins === true)
  );
  const isUnhydratedRepinSrc = Boolean(
    p?._repin_unhydrated === true
    || (UNHYDRATED_GRID_REPIN_RESOURCES.has(srcTag) && !isExplicitPinResourceRepin)
  );
  const suppressRepins = Boolean(
    p?.has_explicit_repins === false
    || (isUnhydratedRepinSrc && !isPidgetsRepin)
  );
  const effRepins = suppressRepins
    ? false
    : (isPidgetsRepin
      ? true
      : (p?.has_explicit_repins !== undefined ? p.has_explicit_repins : (p?.is_hydrated === false ? false : undefined)));

  const isDeleted = isConfirmedDeletedPin(p, richMeta);
  const saveCount = (isDeleted || suppressAllSaves)
    ? null
    : parseStrictNonNegMetric(p?.save_count ?? p?.saves, effSaves, { bigint: true });
  const repinCount = (isDeleted || suppressRepins)
    ? null
    : parseStrictNonNegMetric(p?.repin_count ?? p?.repins, effRepins, { bigint: true });
  const hasExplicitRepins = Boolean(
    !suppressRepins
    && repinCount !== null
    && (repinCount > 0 || isPidgetsRepin || isExplicitPinResourceRepin || effRepins !== false)
  );
  const isCachedCarryover = Boolean(p?.from_hydration_cache === true || p?.scrape_failed === true || p?.fromCache === true);
  const wasLiveScraped = isDeleted
    ? false
    : (p?.was_live_scraped !== undefined
      ? Boolean(p.was_live_scraped) && saveCount !== null
      : Boolean(!isCachedCarryover && saveCount !== null));

  return { isDeleted, saveCount, repinCount, hasExplicitRepins, isCachedCarryover, wasLiveScraped };
}
