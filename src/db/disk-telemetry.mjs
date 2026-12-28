/**
 * src/db/disk-telemetry.mjs
 *
 * Layer-2 Zero-Dependency Async Disk & PostgreSQL Storage Telemetry Leaf (`<= 280 NL`, 0 SCCs).
 * Combines async Node 22 `fs.promises.statfs` filesystem capacity telemetry with PostgreSQL
 * `pg_database_size(current_database())` and top-5 `pg_total_relation_size` table stats behind
 * a short TTL + singleflight coalescer so `/api/health` and `/api/workspaces/storage` never
 * block the event loop or thrash PG catalogs.
 *
 * Alert Levels:
 * - `ok`: usage_pct < 70
 * - `warning`: 70 <= usage_pct < 85
 * - `critical`: usage_pct >= 85
 * - `unknown`: filesystem statfs unavailable (honest fallback; never fakes 0%/ok)
 */

import fs from 'node:fs';
import { isFatalPgSqlError } from './retry.mjs';

const DISK_WARNING_PCT = 70;
const DISK_CRITICAL_PCT = 85;
const DEFAULT_DISK_TELEMETRY_TTL_MS = 20_000;
const MAX_DISK_CACHE_ENTRIES = 64;

const OBJECT_REF_IDS = new WeakMap();
let nextObjectRefId = 1;
const diskTelemetryCache = new Map();
const diskTelemetryInflight = new Map();

function getRefId(ref) {
  if (!ref || (typeof ref !== 'object' && typeof ref !== 'function')) return 0;
  let id = OBJECT_REF_IDS.get(ref);
  if (!id) {
    id = nextObjectRefId++;
    OBJECT_REF_IDS.set(ref, id);
  }
  return id;
}

function cloneDiskTelemetrySnapshot(snap) {
  return {
    ...snap,
    thresholds: snap.thresholds ? { ...snap.thresholds } : { warning_pct: DISK_WARNING_PCT, critical_pct: DISK_CRITICAL_PCT },
    top_tables: Array.isArray(snap.top_tables) ? snap.top_tables.map((t) => ({ ...t })) : []
  };
}

function resolveTelemetryTtlMs(cacheTtlMs, env) {
  if (cacheTtlMs !== undefined && cacheTtlMs !== null) {
    const n = Number(cacheTtlMs);
    return Number.isFinite(n) && n >= 0 ? Math.min(300_000, Math.trunc(n)) : DEFAULT_DISK_TELEMETRY_TTL_MS;
  }
  const raw = env?.PAE_DISK_TELEMETRY_TTL_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.min(300_000, Math.trunc(n));
  }
  return DEFAULT_DISK_TELEMETRY_TTL_MS;
}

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

async function pathExistsAsync(targetPath, { existsSyncFn = null, accessFn = null } = {}) {
  try {
    if (typeof existsSyncFn === 'function') return Boolean(await existsSyncFn(targetPath));
    const checkAccess = typeof accessFn === 'function' ? accessFn : fs.promises?.access;
    if (typeof checkAccess !== 'function') return false;
    await checkAccess(targetPath);
    return true;
  } catch (_) {
    return false;
  }
}

async function resolveCandidatePaths(
  statfsPath,
  env,
  { platform = process.platform, existsSyncFn = null, accessFn = null } = {}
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
    const hasDataMount = await pathExistsAsync('/data', { existsSyncFn, accessFn });
    if (hasDataMount) pushUnique('/data');
  }
  try {
    pushUnique(process.cwd());
  } catch (_) {}
  if (platform !== 'win32') pushUnique('/');
  return candidates;
}

async function readFilesystemStats({
  statfsPath = null,
  env = process.env,
  statfsFn = null,
  statfsSyncFn = null,
  existsSyncFn = null,
  accessFn = null,
  platform = process.platform
} = {}) {
  const statFn = typeof statfsFn === 'function'
    ? statfsFn
    : (typeof statfsSyncFn === 'function' ? statfsSyncFn : fs.promises?.statfs);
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
  const candidates = await resolveCandidatePaths(statfsPath, env, { platform, existsSyncFn, accessFn });
  for (const targetPath of candidates) {
    try {
      const st = await statFn(targetPath);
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
          GREATEST(0, pg_table_size(c.oid) - CASE WHEN c.reltoastrelid <> 0 THEN COALESCE(pg_total_relation_size(c.reltoastrelid), 0) ELSE 0 END)::bigint AS table_bytes,
          CASE WHEN c.reltoastrelid <> 0 THEN COALESCE(pg_total_relation_size(c.reltoastrelid), 0) ELSE 0 END::bigint AS toast_bytes,
          pg_indexes_size(c.oid)::bigint AS index_bytes,
          GREATEST(0, COALESCE(c.reltuples, 0))::bigint AS estimated_rows,
          COALESCE(st.n_dead_tup, 0)::bigint AS dead_tuples
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_stat_user_tables st ON st.relid = c.oid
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
        toast_bytes: toSafeNonNegNum(r.toast_bytes) ?? 0,
        index_bytes: toSafeNonNegNum(r.index_bytes) ?? 0,
        estimated_rows: toSafeNonNegNum(r.estimated_rows) ?? 0,
        dead_tuples: toSafeNonNegNum(r.dead_tuples) ?? 0
      }));
    return { database_size_bytes: databaseSizeBytes, top_tables: topTables };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return { database_size_bytes: null, top_tables: [] };
  }
}

function storeCachedDiskTelemetry(cacheKey, snapshot, ttlMs, nowMs) {
  if (ttlMs <= 0) return;
  for (const [k, entry] of diskTelemetryCache.entries()) {
    if (entry.expiresAt <= nowMs) diskTelemetryCache.delete(k);
  }
  while (diskTelemetryCache.size >= MAX_DISK_CACHE_ENTRIES) {
    const oldestKey = diskTelemetryCache.keys().next().value;
    if (oldestKey === undefined) break;
    diskTelemetryCache.delete(oldestKey);
  }
  diskTelemetryCache.set(cacheKey, { value: snapshot, expiresAt: nowMs + ttlMs });
}

/**
 * Collects live host volume capacity + PostgreSQL database & top-5 table storage telemetry
 * using async `fs.promises.statfs` + TTL/singleflight coalescing.
 * Propagates fatal PG SQLSTATE errors (`22*`/`23*`/`42*`) immediately via `isFatalPgSqlError`.
 */
export async function collectDiskTelemetry({
  sql = null,
  env = process.env,
  statfsPath = null,
  statfsFn = null,
  statfsSyncFn = null,
  existsSyncFn = null,
  accessFn = null,
  platform = process.platform,
  forceRefresh = false,
  cacheTtlMs = null,
  nowFn = Date.now
} = {}) {
  const querySql = (sql && typeof sql === 'function') ? (sql.noRetry || sql) : null;
  const ttlMs = resolveTelemetryTtlMs(cacheTtlMs, env);
  const clock = typeof nowFn === 'function' ? nowFn : Date.now;
  const nowMs = clock();
  const cacheKey = [
    getRefId(querySql),
    typeof statfsPath === 'string' ? statfsPath.trim() : '',
    typeof env?.PAE_DISK_PATH === 'string' ? env.PAE_DISK_PATH.trim() : '',
    typeof env?.PGDATA === 'string' ? env.PGDATA.trim() : '',
    String(platform || ''),
    getRefId(statfsFn),
    getRefId(statfsSyncFn),
    getRefId(existsSyncFn),
    getRefId(accessFn)
  ].join('|');

  if (!forceRefresh && ttlMs > 0) {
    const cached = diskTelemetryCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cloneDiskTelemetrySnapshot(cached.value);
    }
    if (cached) diskTelemetryCache.delete(cacheKey);
    const pending = diskTelemetryInflight.get(cacheKey);
    if (pending) {
      return cloneDiskTelemetrySnapshot(await pending);
    }
  }

  const runCollect = async () => {
    const [fsStats, pgStats] = await Promise.all([
      readFilesystemStats({ statfsPath, env, statfsFn, statfsSyncFn, existsSyncFn, accessFn, platform }),
      readPostgresStorageStats(querySql)
    ]);
    const snapshot = {
      ...fsStats,
      thresholds: {
        warning_pct: DISK_WARNING_PCT,
        critical_pct: DISK_CRITICAL_PCT
      },
      database_size_bytes: pgStats.database_size_bytes,
      top_tables: pgStats.top_tables,
      collected_at: new Date(clock()).toISOString()
    };
    storeCachedDiskTelemetry(cacheKey, snapshot, ttlMs, clock());
    return snapshot;
  };

  if (forceRefresh || ttlMs <= 0) {
    return cloneDiskTelemetrySnapshot(await runCollect());
  }

  const promise = runCollect().finally(() => {
    if (diskTelemetryInflight.get(cacheKey) === promise) {
      diskTelemetryInflight.delete(cacheKey);
    }
  });
  diskTelemetryInflight.set(cacheKey, promise);
  return cloneDiskTelemetrySnapshot(await promise);
}
