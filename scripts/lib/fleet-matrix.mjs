/**
 * scripts/lib/fleet-matrix.mjs
 *
 * Deterministic modulo partition, dynamic shard sizing, GitHub Actions output/summary,
 * terminal progress bar, and CLI flag parsing helpers for `scripts/lib/fleet-runner.mjs`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';

export const DEFAULT_FLEET_WORKER_TOTAL = 20;
const COMPACT_MATRIX_ITEM_THRESHOLD = 40;
export const COMPACT_MATRIX_BYTE_THRESHOLD = 220 * 1024;
const GITHUB_OUTPUT_MATRIX_MAX_BYTES = 256 * 1024;

/**
 * Determines whether a Stage-0 fleet dispatch should emit a compact matrix payload
 * backed by deterministic PG16 `ROW_NUMBER()` slicing in Stage-1 workers (`> 40` items
 * or `>= 220 KB` serialized JSON, regardless of whether an `intake_batch_id` is set).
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

  if (options.workerIndex !== undefined && options.workerIndex !== null && String(options.workerIndex).trim() !== '') {
    const parsedIdx = Number(options.workerIndex);
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= workerTotal) {
      throw new RangeError(`Invalid workerIndex "${options.workerIndex}": must be an integer in [0, ${workerTotal - 1}].`);
    }
    workerIndex = parsedIdx;
    hasExplicitIndex = true;
  } else if (env.SHARD_NUMBER !== undefined && String(env.SHARD_NUMBER).trim() !== '') {
    const parsedShardNum = Number(env.SHARD_NUMBER);
    if (!Number.isInteger(parsedShardNum) || parsedShardNum < 1 || parsedShardNum > workerTotal) {
      throw new RangeError(`Invalid SHARD_NUMBER "${env.SHARD_NUMBER}": must be an integer in [1, ${workerTotal}].`);
    }
    workerIndex = parsedShardNum - 1;
    hasExplicitIndex = true;
  } else if (env.WORKER_INDEX !== undefined && String(env.WORKER_INDEX).trim() !== '') {
    const parsedIdx = Number(env.WORKER_INDEX);
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= workerTotal) {
      throw new RangeError(`Invalid WORKER_INDEX "${env.WORKER_INDEX}": must be an integer in [0, ${workerTotal - 1}].`);
    }
    workerIndex = parsedIdx;
    hasExplicitIndex = true;
  } else if (env.SHARD_INDEX !== undefined && String(env.SHARD_INDEX).trim() !== '') {
    const parsedIdx = Number(env.SHARD_INDEX);
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx >= workerTotal) {
      throw new RangeError(`Invalid SHARD_INDEX "${env.SHARD_INDEX}": must be an integer in [0, ${workerTotal - 1}].`);
    }
    workerIndex = parsedIdx;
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
 * Scales Stage-0 fleet matrix worker count (`1..maxWorkers`) to actual items & Day-1
 * pin workload when dynamic shard sizing is enabled (`DYNAMIC_SHARD_SIZING=true` or
 * `GITHUB_ACTIONS=true`):
 * - Returns `1` ONLY when `forceSingleWorker === true` OR (`itemCount <= 1 && effectivePinWorkload <= 10`).
 * - Guarantees `20` (capped by `maxWorkers`) whenever `itemCount >= 20 || effectivePinWorkload > 100`.
 * - Scales proportionally `2..19` between those bounds.
 * - Preserves `workUnits` compatibility for legacy callers and `safeMax` when dynamic sizing is off.
 */
export function resolveDynamicFleetWorkerCount({
  itemCount = null,
  effectivePinWorkload = null,
  workUnits = null,
  minWorkers = 1,
  maxWorkers = DEFAULT_FLEET_WORKER_TOTAL,
  forceSingleWorker = false,
  env = process.env
} = {}) {
  const safeMax = Math.max(1, Math.min(DEFAULT_FLEET_WORKER_TOTAL, Math.floor(Number(maxWorkers) || DEFAULT_FLEET_WORKER_TOTAL)));
  const safeMin = Math.max(1, Math.min(safeMax, Math.floor(Number(minWorkers) || 1)));
  if (forceSingleWorker) return 1;

  const flagRaw = String(env?.DYNAMIC_SHARD_SIZING ?? '').trim().toLowerCase();
  const isGha = ['true', '1'].includes(String(env?.GITHUB_ACTIONS ?? '').trim().toLowerCase());
  const enabled = flagRaw === 'true' || flagRaw === '1' || (flagRaw !== 'false' && flagRaw !== '0' && isGha);
  if (!enabled) return safeMax;

  const hasExplicitDimensions =
    (itemCount !== null && itemCount !== undefined) ||
    (effectivePinWorkload !== null && effectivePinWorkload !== undefined);
  if (hasExplicitDimensions) {
    const items = Number.isFinite(Number(itemCount)) ? Math.max(0, Number(itemCount)) : 0;
    const workload = Number.isFinite(Number(effectivePinWorkload)) ? Math.max(0, Number(effectivePinWorkload)) : 0;
    if (items <= 1 && workload <= 10) {
      return Math.max(safeMin, Math.min(safeMax, 1));
    }
    if (items >= DEFAULT_FLEET_WORKER_TOTAL || workload > 100) {
      return safeMax;
    }
    const fromItems = items > 1 ? Math.ceil(items) : 1;
    const fromWorkload = workload > 10 ? (Math.ceil((workload - 10) / 5) + 1) : 1;
    const scaled = Math.max(2, Math.min(DEFAULT_FLEET_WORKER_TOTAL - 1, Math.max(fromItems, fromWorkload)));
    return Math.max(safeMin, Math.min(safeMax, scaled));
  }

  const resolvedUnits = workUnits === null || workUnits === undefined ? DEFAULT_FLEET_WORKER_TOTAL : workUnits;
  const units = Number.isFinite(Number(resolvedUnits)) ? Math.ceil(Number(resolvedUnits)) : safeMax;
  return Math.max(safeMin, Math.min(safeMax, units));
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
