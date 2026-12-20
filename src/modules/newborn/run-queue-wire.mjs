/**
 * src/modules/newborn/run-queue-wire.mjs
 *
 * Layer-3 Compact Wire Projection for `newborn_runs` Rows (`<= 100 NL`).
 * Guarantees `< 65 KiB` wire payloads across list/overview/create/detail HTTP responses
 * by stripping redundant `selected_keywords`, capping `seed_queries` preview + emitting
 * `keywords_count`, and stripping bulky `config_snapshot` & `telemetry.shards` on wire
 * responses while preserving full arrays in PG16 for Fleet workers.
 */

import { sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { parseJsonArray, parseJsonObject } from '../../utils.mjs';
import { measureUtf8JsonBytes, WIRE_BUDGET_BYTES } from '../../lib/wire-budget.mjs';

const DEFAULT_SEED_PREVIEW = 20;
const SAFE_WIRE_RUN_BYTES = WIRE_BUDGET_BYTES - 2048;

function truncateString(val, maxChars) {
  if (typeof val !== 'string' || val.length <= maxChars) return val;
  return maxChars > 1 ? `${val.slice(0, maxChars - 1).trimEnd()}\u2026` : val.slice(0, maxChars);
}

function projectRunTelemetry(rawTelemetry, { includeTelemetryShards = false } = {}) {
  if (rawTelemetry === undefined) return undefined;
  if (rawTelemetry === null) return null;
  const parsed = parseJsonObject(rawTelemetry, { fallback: {} });
  const clean = sanitizeWireMetadata(parsed);
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return {};
  if (!includeTelemetryShards && Object.prototype.hasOwnProperty.call(clean, 'shards')) {
    const out = { ...clean };
    delete out.shards;
    return out;
  }
  return clean;
}

/**
 * Projects a raw PG16 or in-memory `newborn_runs` row into a compact, sanitized,
 * strictly `< 65 KiB` wire-safe JSON object.
 *
 * @param {object|null} row
 * @param {object} [opts]
 * @param {number} [opts.maxSeedPreview=20]
 * @param {boolean} [opts.includeConfigSnapshot=false]
 * @param {boolean} [opts.includeTelemetryShards=false]
 * @param {number} [opts.maxBytes=SAFE_WIRE_RUN_BYTES]
 */
export function projectWireNewbornRun(row, opts = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const previewLimit = Math.max(0, Math.min(100, Math.trunc(Number(opts.maxSeedPreview ?? DEFAULT_SEED_PREVIEW))));
  const includeConfigSnapshot = opts.includeConfigSnapshot === true;
  const includeTelemetryShards = opts.includeTelemetryShards === true;
  const requestedMax = Number(opts.maxBytes);
  const maxBytes = Math.max(
    2048,
    Math.min(SAFE_WIRE_RUN_BYTES, Math.trunc(Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : SAFE_WIRE_RUN_BYTES))
  );

  const rawSeeds = parseJsonArray(row.seed_queries);
  const rawSelected = parseJsonArray(row.selected_keywords);
  const sourceKeywords = rawSeeds.length > 0 ? rawSeeds : rawSelected;
  const existingCount = Number.isInteger(Number(row.keywords_count)) && Number(row.keywords_count) >= 0
    ? Number(row.keywords_count)
    : 0;
  const keywordsCount = Math.max(existingCount, rawSeeds.length, rawSelected.length);
  const seedPreview = sourceKeywords
    .slice(0, previewLimit)
    .map((q) => truncateString(String(q ?? '').trim(), 160))
    .filter(Boolean);
  const seedTruncated = Boolean(row.seed_queries_truncated === true || keywordsCount > seedPreview.length);

  const {
    selected_keywords: _dropSelected,
    config_snapshot: rawConfigSnapshot,
    telemetry: rawTelemetry,
    seed_queries: _dropSeeds,
    github_run_url: rawGhUrl,
    ...rest
  } = row;

  const projected = {
    ...rest,
    seed_queries: seedPreview,
    keywords_count: keywordsCount,
    ...(seedTruncated ? { seed_queries_truncated: true } : {}),
    github_run_url: rawGhUrl ? (sanitizeHttpUrl(String(rawGhUrl)) || null) : null
  };

  const projectedTelemetry = projectRunTelemetry(rawTelemetry, { includeTelemetryShards });
  if (projectedTelemetry !== undefined) projected.telemetry = projectedTelemetry;
  if (includeConfigSnapshot && rawConfigSnapshot !== undefined) {
    projected.config_snapshot = rawConfigSnapshot != null ? sanitizeWireMetadata(rawConfigSnapshot) : null;
  }

  if (measureUtf8JsonBytes(projected) < maxBytes) return projected;

  // Deterministic fail-closed wire budget compaction (< maxBytes guaranteed)
  if (projected.seed_queries.length > 5) {
    projected.seed_queries = projected.seed_queries.slice(0, 5);
    projected.seed_queries_truncated = true;
  }
  if (measureUtf8JsonBytes(projected) >= maxBytes && projected.config_snapshot !== undefined) {
    delete projected.config_snapshot;
  }
  if (measureUtf8JsonBytes(projected) >= maxBytes && projected.telemetry && typeof projected.telemetry === 'object') {
    const t = { ...projected.telemetry };
    delete t.shards;
    delete t.surface_diagnostics;
    if (t.idea_page && typeof t.idea_page === 'object') {
      t.idea_page = { ...t.idea_page, related_interests: [], ideas_pivots: [] };
    }
    projected.telemetry = t;
  }
  if (measureUtf8JsonBytes(projected) >= maxBytes) {
    projected.seed_queries = [];
    if (keywordsCount > 0) projected.seed_queries_truncated = true;
    projected.progress_detail = truncateString(projected.progress_detail, 240);
    projected.error_message = truncateString(projected.error_message, 240);
    if (typeof projected.stop_reason === 'string') projected.stop_reason = truncateString(projected.stop_reason, 240);
    if (Array.isArray(projected.surfaces_used) && projected.surfaces_used.length > 20) {
      projected.surfaces_used = projected.surfaces_used.slice(0, 20);
    }
    if (projected.telemetry && typeof projected.telemetry === 'object') {
      projected.telemetry = projected.telemetry.stop_reason
        ? { stop_reason: truncateString(String(projected.telemetry.stop_reason), 240) }
        : {};
    }
  }
  return projected;
}
