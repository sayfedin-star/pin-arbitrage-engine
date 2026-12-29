/**
 * scripts/lib/fleet-matrix.mjs
 *
 * Shared pure leaf primitives for operational scripts & distributed fleets:
 * - Plain-object, timestamp coercion, numeric rounding/clamping, boolean/CSV parsers
 * - Deterministic modulo partition, dynamic shard sizing & bounded matrix serialization
 * - GitHub Actions outputs, step summaries, Markdown tables & fleet stage CLI parsing
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { toTimestampMs, toIsoOrNull, roundTo } from '../../src/utils.mjs';

export { toTimestampMs, toIsoOrNull, roundTo };

export const DEFAULT_FLEET_WORKER_TOTAL = 20;
const DIVISORS_OF_20 = Object.freeze([1, 2, 4, 5, 10, 20]);
const COMPACT_MATRIX_ITEM_THRESHOLD = 40;
export const COMPACT_MATRIX_BYTE_THRESHOLD = 96 * 1024;
const GITHUB_OUTPUT_MATRIX_MAX_BYTES = 256 * 1024;

export function formatUtcTimestamp(val, { timeOnly = false, fallback = 'Pending' } = {}) {
  const iso = toIsoOrNull(val);
  if (!iso) return fallback;
  return timeOnly ? `${iso.slice(11, 16)} UTC` : `${iso.replace('T', ' ').slice(0, 16)} UTC`;
}

export function clampInt(val, fallback, min = null, max = null) {
  const parsed = parseInt(String(val ?? '').trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  let out = parsed;
  if (min !== null && out < min) out = min;
  if (max !== null && out > max) out = max;
  return out;
}

export function toPositiveIntOrNull(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseBoolFlag(val, fallback = false) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const lower = String(val).trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
  if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  return fallback;
}

export function splitCsv(raw, { lower = false, unique = false } = {}) {
  if (!raw) return [];
  const items = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((s) => {
      const trimmed = String(s || '').trim();
      return lower ? trimmed.toLowerCase() : trimmed;
    })
    .filter(Boolean);
  return unique ? Array.from(new Set(items)) : items;
}

export function parseCsvPositiveInts(raw) {
  return splitCsv(raw)
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isInteger(n) && n > 0);
}

export function isWildcardTarget(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return !clean || clean === 'all' || clean === 'cron' || clean === '*';
}

export function formatLocaleNumber(num) {
  const val = Number(num);
  return Number.isFinite(val) ? val.toLocaleString() : '0';
}

export function formatSignedDelta(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num === 0) return '—';
  return num > 0 ? `+${num.toLocaleString()}` : num.toLocaleString();
}

/**
 * Determines whether a Stage-0 fleet dispatch should emit a compact matrix payload
 * backed by deterministic PG16 `ROW_NUMBER()` slicing in Stage-1 workers (`> 40` items
 * or `>= 96 KiB` serialized JSON, regardless of whether an `intake_batch_id` is set).
 */
export function shouldUseCompactMatrix({
  itemCount = 0,
  matrixTasks = null,
  maxItems = COMPACT_MATRIX_ITEM_THRESHOLD,
  maxBytes = COMPACT_MATRIX_BYTE_THRESHOLD
} = {}) {
  if (Number(itemCount) > Number(maxItems)) return true;
  if (matrixTasks !== null && matrixTasks !== undefined) {
    const raw = typeof matrixTasks === 'string' ? matrixTasks : JSON.stringify(matrixTasks);
    if (Buffer.byteLength(raw, 'utf8') >= Number(maxBytes)) return true;
  }
  return false;
}

/**
 * Serializes a GitHub Actions matrix payload and enforces the strict `< 256 KB`
 * `$GITHUB_OUTPUT` byte ceiling before writing output files.
 */
export function serializeFleetMatrixJson(
  matrixTasks,
  { maxBytes = GITHUB_OUTPUT_MATRIX_MAX_BYTES, label = 'matrix_tasks' } = {}
) {
  const matrixJson = JSON.stringify(Array.isArray(matrixTasks) ? matrixTasks : []);
  const bytes = Buffer.byteLength(matrixJson, 'utf8');
  if (bytes >= maxBytes) {
    throw new RangeError(`${label} payload (${bytes} bytes) exceeds GitHub Actions output limit (${maxBytes} bytes).`);
  }
  return { matrixJson, bytes };
}

function parseBoundedPartitionInt(rawVal, name, min, max) {
  const parsed = Number(rawVal);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`Invalid ${name} "${rawVal}": must be an integer in [${min}, ${max}].`);
  }
  return parsed;
}

/**
 * Validates and resolves 20-worker modulo slice coordinates (`workerIndex`, `workerTotal`, `workerSlot`).
 * Supports both `WORKER_INDEX`/`WORKER_TOTAL` (0-based) and `SHARD_NUMBER`/`SHARD_TOTAL` (1-based).
 */
export function resolveWorkerPartition(options = {}) {
  const env = options.env || process.env || {};
  const defaultTotal = options.defaultTotal ?? DEFAULT_FLEET_WORKER_TOTAL;

  const rawTotal = options.workerTotal ?? env.WORKER_TOTAL ?? env.SHARD_TOTAL;
  let workerTotal = defaultTotal;
  if (rawTotal !== undefined && rawTotal !== null && String(rawTotal).trim() !== '') {
    const parsedTotal = Number(rawTotal);
    if (!Number.isInteger(parsedTotal) || parsedTotal < 1) {
      throw new RangeError(`Invalid workerTotal "${rawTotal}": must be a positive integer >= 1.`);
    }
    workerTotal = parsedTotal;
  }

  let workerIndex = 0;
  let hasExplicitIndex = false;
  const hasVal = (v) => v !== undefined && v !== null && String(v).trim() !== '';

  if (hasVal(options.workerIndex)) {
    workerIndex = parseBoundedPartitionInt(options.workerIndex, 'workerIndex', 0, workerTotal - 1);
    hasExplicitIndex = true;
  } else if (hasVal(env.SHARD_NUMBER)) {
    workerIndex = parseBoundedPartitionInt(env.SHARD_NUMBER, 'SHARD_NUMBER', 1, workerTotal) - 1;
    hasExplicitIndex = true;
  } else if (hasVal(env.WORKER_INDEX)) {
    workerIndex = parseBoundedPartitionInt(env.WORKER_INDEX, 'WORKER_INDEX', 0, workerTotal - 1);
    hasExplicitIndex = true;
  } else if (hasVal(env.SHARD_INDEX)) {
    workerIndex = parseBoundedPartitionInt(env.SHARD_INDEX, 'SHARD_INDEX', 0, workerTotal - 1);
    hasExplicitIndex = true;
  }

  return {
    workerIndex,
    workerTotal,
    workerSlot: workerIndex + 1,
    hasExplicitIndex
  };
}

/**
 * Single parameterized Option A+ dynamic shard-sizing kernel across all distributed fleets:
 * - `workload <= 0` -> `0`
 * - `workload < minFloorThreshold` -> `1`
 * - Otherwise `clamp(Math.ceil(workload / itemsPerShard), minShards, maxShards)`
 * - When `snapToDivisorsOf20 === true` (Related Pins `plan-enrich` `% 20`-indexed fleet; Phase 1B
 *   Velocity uses the dynamic `SKIP LOCKED` work-batch queue), snaps upward to `[1, 2, 4, 5, 10, 20]`
 *   strictly bounded by the largest divisor of 20 `<= maxShards` (e.g. `6 -> 5`, `12 -> 10`, `16 -> 10`, `4 -> 4`, `20 -> 20`).
 */
export function resolveOptionAShardCount({
  workload = 0,
  itemsPerShard = 1,
  minFloorThreshold = 0,
  minShards = 1,
  maxShards = DEFAULT_FLEET_WORKER_TOTAL,
  snapToDivisorsOf20 = false
} = {}) {
  const numWorkload = Number(workload);
  if (!Number.isFinite(numWorkload) || numWorkload <= 0) return 0;

  const rawMax = Number(maxShards);
  const safeMax = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(DEFAULT_FLEET_WORKER_TOTAL, Math.floor(rawMax)))
    : DEFAULT_FLEET_WORKER_TOTAL;
  const rawMin = Number(minShards);
  const safeMin = Number.isFinite(rawMin)
    ? Math.max(1, Math.min(safeMax, Math.floor(rawMin)))
    : 1;
  const rawItems = Number(itemsPerShard);
  const safeItems = Number.isFinite(rawItems) && rawItems > 0 ? rawItems : 1;
  const rawFloor = Number(minFloorThreshold);
  const safeFloor = Number.isFinite(rawFloor) && rawFloor > 0 ? rawFloor : 0;

  if (numWorkload < safeFloor) return 1;

  let count = Math.max(safeMin, Math.min(safeMax, Math.ceil(numWorkload / safeItems)));
  if (snapToDivisorsOf20) {
    const allowed = DIVISORS_OF_20.filter((d) => d <= safeMax);
    const maxAllowed = allowed[allowed.length - 1] ?? 1;
    count = allowed.find((d) => d >= count) ?? maxAllowed;
  }
  return count;
}

/**
 * Appends a `key=value` pair to `$GITHUB_OUTPUT` when running in GitHub Actions.
 */
export async function writeGitHubOutput(key, value, githubOutputPath = process.env.GITHUB_OUTPUT || null) {
  if (!githubOutputPath) return false;
  try {
    const strVal = String(value ?? '');
    if (strVal.includes('\n') || strVal.includes('\r')) {
      const delimiter = `PAE_EOF_${crypto.randomBytes(8).toString('hex')}`;
      fs.appendFileSync(githubOutputPath, `${key}<<${delimiter}\n${strVal}\n${delimiter}\n`, 'utf8');
    } else {
      fs.appendFileSync(githubOutputPath, `${key}=${strVal}\n`, 'utf8');
    }
    return true;
  } catch (err) {
    console.warn(`[!] Failed writing to GITHUB_OUTPUT: ${err.message}`);
    return false;
  }
}

/**
 * Appends Markdown telemetry to `$GITHUB_STEP_SUMMARY` when running in GitHub Actions.
 */
export function appendStepSummary(markdown, stepSummaryPath = process.env.GITHUB_STEP_SUMMARY || null) {
  if (!stepSummaryPath || !markdown) return false;
  try {
    fs.appendFileSync(stepSummaryPath, String(markdown), 'utf8');
    return true;
  } catch (err) {
    console.warn(`[!] Failed writing to GITHUB_STEP_SUMMARY: ${err.message}`);
    return false;
  }
}

function sanitizeMarkdownTableCell(val) {
  return String(val ?? '').replace(/[\r\n]+/g, ' ').replace(/(?<!\\)\|/g, '\\|');
}

export function renderMarkdownTable(headers, rows, alignments = []) {
  const safeHeaders = (Array.isArray(headers) ? headers : []).map(sanitizeMarkdownTableCell);
  const alignToken = (a) => (a === 'center' ? ':---:' : (a === 'right' ? '---:' : ':---'));
  const lines = [
    `| ${safeHeaders.join(' | ')} |`,
    `| ${safeHeaders.map((_, i) => alignToken(alignments[i])).join(' | ')} |`,
    ...(Array.isArray(rows) ? rows : []).map((cells) => `| ${(Array.isArray(cells) ? cells : []).map(sanitizeMarkdownTableCell).join(' | ')} |`)
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Renders a unicode terminal progress bar: `[████░░░░] 50.0% (5/10)`
 */
export function renderProgressBar(current, total, width = 30) {
  const safeTotal = Math.max(1, total);
  const ratio = total > 0 ? Math.min(1, Math.max(0, current / safeTotal)) : 0;
  const filled = Math.round(width * ratio);
  const empty = width - filled;
  const bar = '█'.repeat(filled) + '░'.repeat(empty);
  const pct = (ratio * 100).toFixed(1);
  return `[${bar}] ${pct}% (${current}/${total})`;
}

/**
 * Parses CLI flags (`--key=value`, `--key value`, `--boolean-flag`) into a null-prototype object.
 * Honors `--` end-of-flags terminator and optional `booleanFlags` allowlist.
 */
export function parseCliFlags(argv = process.argv.slice(2), options = {}) {
  const flags = Object.create(null);
  const positionals = [];
  const args = Array.isArray(argv) ? argv : [];
  const booleanSet = new Set(
    Array.isArray(options?.booleanFlags) || options?.booleanFlags instanceof Set
      ? Array.from(options.booleanFlags).map((f) => String(f).replace(/^--/, '').trim())
      : []
  );

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const token = String(args[i] ?? '');
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const body = token.slice(2);
    const eqIdx = body.indexOf('=');
    if (eqIdx !== -1) {
      const k = body.slice(0, eqIdx).trim();
      const v = body.slice(eqIdx + 1).trim();
      if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
        flags[k] = v;
      }
    } else {
      const k = body.trim();
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (booleanSet.has(k)) {
        flags[k] = true;
        continue;
      }
      const next = args[i + 1];
      if (next !== undefined && !String(next).startsWith('--')) {
        flags[k] = String(next).trim();
        i++;
      } else {
        flags[k] = true;
      }
    }
  }

  return { flags, positionals };
}

/**
 * Parses an optional CLI `WORKSPACE_ID` (`undefined | null | '' | 'all'` -> `null`,
 * positive safe integer -> number, invalid values including `0` -> throws `RangeError`).
 */
export function parseOptionalWorkspaceId(rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  if (typeof rawVal === 'boolean') {
    throw new RangeError(`Invalid WORKSPACE_ID "${rawVal}": must be a positive integer or "all".`);
  }
  const clean = String(rawVal).trim();
  if (!clean || clean.toLowerCase() === 'all') return null;
  if (!/^\d+$/.test(clean)) {
    throw new RangeError(`Invalid WORKSPACE_ID "${rawVal}": must be a positive integer or "all".`);
  }
  const parsed = Number(clean);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`Invalid WORKSPACE_ID "${rawVal}": must be a positive integer or "all".`);
  }
  return parsed;
}

/**
 * Parses an optional CLI positive safe integer (`undefined | null | ''` -> `null`,
 * strict positive integer -> number, invalid values including `0`, negatives, `'all'`,
 * booleans, or non-numeric strings -> throws `RangeError`).
 */
export function parseOptionalPositiveInt(rawVal, label = 'ID') {
  if (rawVal === undefined || rawVal === null) return null;
  if (typeof rawVal === 'boolean') {
    throw new RangeError(`Invalid ${label} "${rawVal}": must be a positive integer.`);
  }
  const clean = String(rawVal).trim();
  if (!clean) return null;
  if (!/^\d+$/.test(clean)) {
    throw new RangeError(`Invalid ${label} "${rawVal}": must be a positive integer.`);
  }
  const parsed = Number(clean);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`Invalid ${label} "${rawVal}": must be a positive integer.`);
  }
  return parsed;
}
