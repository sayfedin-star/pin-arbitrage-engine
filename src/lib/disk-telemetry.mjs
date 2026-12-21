/**
 * src/lib/disk-telemetry.mjs
 *
 * Layer-2 Zero-Dependency Disk & PostgreSQL Storage Telemetry Leaf (`<= 140 NL`, 0 SCCs).
 * Combines Node 22 `fs.statfsSync` filesystem capacity telemetry with PostgreSQL
 * `pg_database_size(current_database())` and top-5 `pg_total_relation_size` table stats.
 *
 * Alert Levels:
 * - `ok`: usage_pct < 70
 * - `warning`: 70 <= usage_pct < 85
 * - `critical`: usage_pct >= 85
 * - `unknown`: filesystem statfs unavailable (honest fallback; never fakes 0%/ok)
 */

import fs from 'node:fs';
import { isFatalPgSqlError } from '../db/retry.mjs';

const DISK_WARNING_PCT = 70;
const DISK_CRITICAL_PCT = 85;

function classifyDiskAlertLevel(usagePct) {
  if (typeof usagePct !== 'number' || !Number.isFinite(usagePct)) return 'unknown';
  if (usagePct >= DISK_CRITICAL_PCT) return 'critical';
  if (usagePct >= DISK_WARNING_PCT) return 'warning';
  return 'ok';
}

function toSafeNonNegNum(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function resolveCandidatePaths(
  statfsPath,
  env,
  { platform = process.platform, existsSyncFn = fs.existsSync } = {}
) {
  const candidates = [];
  const pushUnique = (val) => {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  pushUnique(statfsPath);
  pushUnique(env?.PAE_DISK_PATH);
  pushUnique(env?.PGDATA);
  if (platform !== 'win32') {
    let hasDataMount = false;
    try {
      hasDataMount = typeof existsSyncFn === 'function' ? Boolean(existsSyncFn('/data')) : false;
    } catch (_) {
      hasDataMount = false;
    }
    if (hasDataMount) pushUnique('/data');
  }
  try {
    pushUnique(process.cwd());
  } catch (_) {}
  if (platform !== 'win32') pushUnique('/');
  return candidates;
}

function readFilesystemStats({
  statfsPath = null,
  env = process.env,
  statfsSyncFn = null,
  existsSyncFn = fs.existsSync,
  platform = process.platform
} = {}) {
  const statFn = typeof statfsSyncFn === 'function' ? statfsSyncFn : fs.statfsSync;
  if (typeof statFn !== 'function') {
    return {
      available: false,
      mount_path: null,
      total_bytes: null,
      used_bytes: null,
      free_bytes: null,
      usage_pct: null,
      alert_level: 'unknown'
    };
  }
  const candidates = resolveCandidatePaths(statfsPath, env, { platform, existsSyncFn });
  for (const targetPath of candidates) {
    try {
      const st = statFn(targetPath);
      if (!st || typeof st !== 'object') continue;
      const bsize = Number(st.bsize || st.frsize || 0);
      const blocks = Number(st.blocks || 0);
      const availBlocks = Number(st.bavail !== undefined ? st.bavail : st.bfree);
      if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(blocks) || blocks <= 0) continue;
      const totalBytes = Math.max(0, Math.round(blocks * bsize));
      const freeBytes = Number.isFinite(availBlocks) && availBlocks >= 0
        ? Math.max(0, Math.min(totalBytes, Math.round(availBlocks * bsize)))
        : 0;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      const usagePct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null;
      return {
        available: true,
        mount_path: targetPath,
        total_bytes: totalBytes,
        used_bytes: usedBytes,
        free_bytes: freeBytes,
        usage_pct: usagePct,
        alert_level: classifyDiskAlertLevel(usagePct)
      };
    } catch (_) {
      // Try next fallback mount/path cleanly
    }
  }
  return {
    available: false,
    mount_path: null,
    total_bytes: null,
    used_bytes: null,
    free_bytes: null,
    usage_pct: null,
    alert_level: 'unknown'
  };
}

async function readPostgresStorageStats(sql) {
  if (!sql || typeof sql !== 'function') {
    return { database_size_bytes: null, top_tables: [] };
  }
  const querySql = sql.noRetry || sql;
  try {
    const [dbRows, tableRows] = await Promise.all([
      querySql`SELECT pg_database_size(current_database())::bigint AS database_size_bytes;`,
      querySql`
        SELECT
          c.relname AS table_name,
          pg_total_relation_size(c.oid)::bigint AS total_bytes,
          pg_relation_size(c.oid)::bigint AS table_bytes,
          pg_indexes_size(c.oid)::bigint AS index_bytes,
          GREATEST(0, COALESCE(c.reltuples, 0))::bigint AS estimated_rows
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
        ORDER BY pg_total_relation_size(c.oid) DESC, c.relname ASC
        LIMIT 5;
      `
    ]);
    const dbRow = Array.isArray(dbRows) ? dbRows[0] : null;
    const databaseSizeBytes = toSafeNonNegNum(dbRow?.database_size_bytes);
    const topTables = (Array.isArray(tableRows) ? tableRows : [])
      .filter((r) => r && typeof r.table_name === 'string' && r.table_name.trim())
      .slice(0, 5)
      .map((r) => ({
        table_name: r.table_name.trim(),
        total_bytes: toSafeNonNegNum(r.total_bytes) ?? 0,
        table_bytes: toSafeNonNegNum(r.table_bytes) ?? 0,
        index_bytes: toSafeNonNegNum(r.index_bytes) ?? 0,
        estimated_rows: toSafeNonNegNum(r.estimated_rows) ?? 0
      }));
    return { database_size_bytes: databaseSizeBytes, top_tables: topTables };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return { database_size_bytes: null, top_tables: [] };
  }
}

/**
 * Collects live host volume capacity + PostgreSQL database & top-5 table storage telemetry.
 * Propagates fatal PG SQLSTATE errors (`22*`/`23*`/`42*`) immediately via `isFatalPgSqlError`.
 */
export async function collectDiskTelemetry({
  sql = null,
  env = process.env,
  statfsPath = null,
  statfsSyncFn = null,
  existsSyncFn = fs.existsSync,
  platform = process.platform
} = {}) {
  const fsStats = readFilesystemStats({ statfsPath, env, statfsSyncFn, existsSyncFn, platform });
  const pgStats = await readPostgresStorageStats(sql);
  return {
    ...fsStats,
    thresholds: {
      warning_pct: DISK_WARNING_PCT,
      critical_pct: DISK_CRITICAL_PCT
    },
    database_size_bytes: pgStats.database_size_bytes,
    top_tables: pgStats.top_tables,
    collected_at: new Date().toISOString()
  };
}
