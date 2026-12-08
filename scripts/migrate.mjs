#!/usr/bin/env node

/**
 * scripts/migrate.mjs
 *
 * Canonical Unified Migration Runner for Pin Arbitrage Engine (PAE)
 * Applies SQL schema migrations sequentially from scripts/migrations/
 * while tracking idempotent execution status and SHA-256 checksums in schema_migrations.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
import {
  splitSqlStatements,
  calculateChecksum,
  parseVersionParts,
  isConcurrentlyStatement,
  validateMigrationContent
} from './lib/migrate-sql-parser.mjs';
import {
  isAppliedMapCanonicalV6,
  isCleanSlateBaselineMigration,
  isV6CleanSlateSchemaPresent,
  runCleanSlateRetirementCleanup
} from './lib/migrate-cleanup.mjs';

export { splitSqlStatements, calculateChecksum, validateMigrationContent };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Auto-load .env in Node runtime (skipped in test mode to prevent live DB side effects)
const isTestRuntime = process.env.NODE_ENV === 'test' || process.env.ENVIRONMENT === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
if (!isTestRuntime && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(); } catch (_) {}
}

export const MIGRATION_ADVISORY_LOCK_ID = 706165027;

const MIGRATION_CLIENT_OPTIONS = Object.freeze({
  max: 1,
  max_lifetime: false,
  applicationName: 'pae-migrate',
  connection: {
    statement_timeout: 300000,
    lock_timeout: 30000
  }
});

async function ensureSchemaMigrationsTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      checksum VARCHAR(64),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
}

async function getAppliedMigrations(sql) {
  await ensureSchemaMigrationsTable(sql);
  const rows = await sql`
    SELECT version, name, checksum, applied_at
    FROM schema_migrations
    ORDER BY version ASC;
  `;
  const map = new Map();
  const byName = new Map();
  for (const r of rows) {
    const v = String(r.version || '').trim();
    if (!v) continue;
    const n = String(r.name || '').trim();
    const entry = { version: v, name: n, checksum: r.checksum, applied_at: r.applied_at };
    map.set(v, entry);
    if (n) byName.set(n, entry);
  }
  Object.defineProperty(map, 'byName', { value: byName, enumerable: false, configurable: true });
  return map;
}

function findAppliedMigration(appliedMap, migration, allFiles = null) {
  if (!appliedMap || appliedMap.size === 0 || !migration) return null;
  if (isCleanSlateBaselineMigration(migration)) {
    return isAppliedMapCanonicalV6(appliedMap, allFiles) ? appliedMap.get('001') : null;
  }
  const byName = appliedMap.byName instanceof Map ? appliedMap.byName : null;
  const baseName = migration.filename ? migration.filename.replace(/\.sql$/i, '') : null;
  const matchesName = (entry, extra = null) => !migration.name || !entry.name ||
    entry.name === migration.name || entry.name === migration.filename ||
    (extra && entry.name === extra) || (baseName && entry.name === baseName);

  const lookupByName = (candidateName) => {
    if (!candidateName) return null;
    if (byName && byName.has(candidateName)) return byName.get(candidateName);
    for (const entry of appliedMap.values()) {
      if (entry && entry.name === candidateName) return entry;
    }
    return null;
  };

  if (migration.version && appliedMap.has(migration.version)) {
    const entry = appliedMap.get(migration.version);
    if (matchesName(entry)) return entry;
  }
  if (Array.isArray(migration.aliases)) {
    for (const alias of migration.aliases) {
      if (appliedMap.has(alias) && matchesName(appliedMap.get(alias), alias)) return appliedMap.get(alias);
      const aliasHit = lookupByName(alias);
      if (aliasHit) return aliasHit;
    }
  }
  const nameHit = lookupByName(migration.name);
  if (nameHit) return nameHit;
  if (baseName) {
    if (appliedMap.has(baseName)) return appliedMap.get(baseName);
    return lookupByName(baseName);
  }
  return null;
}

/**
 * Discovers and naturally sorts SQL migration files in the migrations directory,
 * computing exact SHA-256 checksums for each file.
 */
export function getMigrationFiles(migrationsDir = path.join(__dirname, 'migrations')) {
  if (!fs.existsSync(migrationsDir)) return [];
  const files = fs.readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => {
      const pa = parseVersionParts(a);
      const pb = parseVersionParts(b);
      if (!isNaN(pa.num) && !isNaN(pb.num)) {
        if (pa.num !== pb.num) return pa.num - pb.num;
        if (pa.suffix !== pb.suffix) return pa.suffix < pb.suffix ? -1 : 1;
      }
      return a < b ? -1 : (a > b ? 1 : 0);
    });

  return files.map((filename) => {
    const filepath = path.join(migrationsDir, filename);
    const content = fs.readFileSync(filepath, 'utf8');
    const checksum = calculateChecksum(content);
    const parts = parseVersionParts(filename);
    const numericPrefix = isNaN(parts.num) ? null : parts.num;
    const match = filename.match(/^(\d+[a-z]*)_(.*)\.sql$/i);
    const stem = filename.replace(/\.sql$/i, '');
    const version = match ? match[1].toLowerCase() : stem;
    const name = match ? match[2] : stem;
    return {
      filename,
      filepath,
      version,
      name,
      checksum,
      aliases: [stem],
      numericPrefix
    };
  });
}

async function execMigrationBodyInTx(tx, migration, statements, checksum, { reset = false } = {}) {
  await runCleanSlateRetirementCleanup(tx, migration, { reset });
  for (const stmt of statements) {
    const cleanToken = stmt
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/--.*$/gm, '')
      .trim();
    if (/^(BEGIN|COMMIT)(\s+TRANSACTION)?$/i.test(cleanToken)) continue;
    await tx.unsafe(stmt);
  }
  await tx`
    INSERT INTO schema_migrations (version, name, checksum, applied_at)
    VALUES (${migration.version}, ${migration.name}, ${checksum}, NOW())
    ON CONFLICT (version) DO UPDATE SET
      name = EXCLUDED.name,
      checksum = EXCLUDED.checksum,
      applied_at = NOW();
  `;
}

/**
 * Executes a single migration file against the database endpoint with cold-start retries.
 */
export async function applyMigration(sql, migration, { dryRun = false, reset = false, maxRetries = 3 } = {}) {
  const content = fs.readFileSync(migration.filepath, 'utf8');
  validateMigrationContent(migration, content);
  const checksum = calculateChecksum(content);

  if (dryRun) {
    console.log(`  [DRY-RUN] Would apply migration ${migration.version} (${migration.filename}) [checksum: ${checksum.slice(0, 8)}...]`);
    return { success: true, dryRun: true, version: migration.version, checksum };
  }

  const statements = splitSqlStatements(content);
  const hasConcurrently = statements.some((stmt) => isConcurrentlyStatement(stmt));
  const usePoolBegin = !hasConcurrently && typeof sql.begin === 'function' && typeof sql.unsafe === 'function';
  const useReservedManualTx = !hasConcurrently && !usePoolBegin && typeof sql.release === 'function' && typeof sql.unsafe === 'function';
  const effectiveMaxRetries = hasConcurrently ? 1 : maxRetries;
  console.log(`  [*] Applying migration ${migration.version}: ${migration.filename} (${statements.length} statements)...`);

  for (let attempt = 1; attempt <= effectiveMaxRetries; attempt++) {
    let executedNonTxStatements = 0;
    let enteredTx = false;
    try {
      if (usePoolBegin) {
        await sql.begin(async (tx) => {
          enteredTx = true;
          await execMigrationBodyInTx(tx, migration, statements, checksum, { reset });
        });
      } else if (useReservedManualTx) {
        await sql.unsafe('BEGIN');
        enteredTx = true;
        try {
          await execMigrationBodyInTx(sql, migration, statements, checksum, { reset });
          await sql.unsafe('COMMIT');
        } catch (txErr) {
          await sql.unsafe('ROLLBACK').catch(() => {});
          throw txErr;
        }
      } else {
        await runCleanSlateRetirementCleanup(sql, migration, { reset });
        for (const stmt of statements) {
          executedNonTxStatements++;
          if (typeof sql.unsafe === 'function') {
            await sql.unsafe(stmt);
          } else {
            await sql(stmt);
          }
        }
        await sql`
          INSERT INTO schema_migrations (version, name, checksum, applied_at)
          VALUES (${migration.version}, ${migration.name}, ${checksum}, NOW())
          ON CONFLICT (version) DO UPDATE SET
            name = EXCLUDED.name,
            checksum = EXCLUDED.checksum,
            applied_at = NOW();
        `;
      }

      console.log(`  ✓ [PASS] Migration ${migration.version} successfully applied.`);
      return { success: true, version: migration.version, checksum, statementsCount: statements.length };
    } catch (err) {
      const isTransient = !enteredTx
        && !err?.__paeEnteredTxCallback
        && !hasConcurrently
        && executedNonTxStatements === 0
        && /cold start|timeout|fetch failed|connection reset|ECONNRESET/i.test(err.message);
      if (attempt < effectiveMaxRetries && isTransient) {
        const backoffMs = 1000 * Math.pow(2, attempt - 1);
        console.warn(`  [~] Transient database cold start (Attempt ${attempt}/${effectiveMaxRetries}). Retrying in ${backoffMs}ms...`);
        await new Promise((r) => setTimeout(r, backoffMs));
      } else {
        console.error(`  ❌ [FAIL] Migration ${migration.version} failed:`, err.message);
        throw err;
      }
    }
  }
}

/**
 * Runs all pending migrations sequentially against the target database.
 */
export async function runMigrations({
  dbUrl = process.env.DATABASE_URL,
  migrationsDir = path.join(__dirname, 'migrations'),
  dryRun = false,
  force = false,
  reset = false,
  allowOffline = false,
  upToVersion = null,
  singleFile = null,
  sqlClient = null,
  createClientFn = createSqlClient
} = {}) {
  if (!dbUrl && !sqlClient) {
    throw new Error('DATABASE_URL is required to run migrations.');
  }

  const ownsSqlClient = !sqlClient;
  let sql = null;
  let reservedConn = null;
  let activeSql = null;
  let lockAcquired = false;
  try {
    sql = sqlClient || createClientFn(dbUrl, MIGRATION_CLIENT_OPTIONS);
    activeSql = sql;

    let applied;
    try {
      if (typeof sql.reserve === 'function') {
        reservedConn = await sql.reserve();
        activeSql = reservedConn;
      }
      await activeSql`SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_ID});`;
      lockAcquired = true;
      applied = await getAppliedMigrations(activeSql);
    } catch (connErr) {
      const isOfflineErr =
        /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(String(connErr?.message || '')) ||
        /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(String(connErr?.code || ''));
      if (isOfflineErr && allowOffline) {
        console.warn(`[!] Database unreachable (${connErr.message}); proceeding due to --allow-offline.`);
        return { applied: 0, skipped: 0, total: 0, offline: true };
      }
      throw connErr;
    }

    const allFiles = getMigrationFiles(migrationsDir);
    console.log(`[*] PAE Migration Runner: ${allFiles.length} discovered, ${applied.size} applied${dryRun ? ' (DRY-RUN)' : ''}`);

    let targetFiles = allFiles;
    if (singleFile) {
      const cleanSearch = singleFile.trim();
      targetFiles = allFiles.filter((f) =>
        f.filename === cleanSearch ||
        f.version === cleanSearch ||
        (f.aliases && f.aliases.includes(cleanSearch)) ||
        f.filename.replace(/\.sql$/i, '') === cleanSearch
      );
      if (targetFiles.length === 0) {
        throw new Error(`Migration file or version '${singleFile}' not found in ${migrationsDir}`);
      }
    }

    const targetCap = upToVersion ? parseVersionParts(upToVersion) : null;
    const isBeyondCap = (version) => {
      if (!targetCap || isNaN(targetCap.num)) return false;
      const migParts = parseVersionParts(version);
      if (isNaN(migParts.num)) return false;
      return migParts.num > targetCap.num || (migParts.num === targetCap.num && targetCap.suffix && migParts.suffix > targetCap.suffix);
    };

    const effectiveForce = Boolean(force || reset);
    let cachedV6SchemaPresent = undefined;
    const resolveEffectiveAppliedEntry = async (mig) => {
      const entry = findAppliedMigration(applied, mig, allFiles);
      if (!entry || !isCleanSlateBaselineMigration(mig)) return entry;
      if (cachedV6SchemaPresent === undefined) {
        cachedV6SchemaPresent = await isV6CleanSlateSchemaPresent(activeSql);
      }
      if (cachedV6SchemaPresent === false) {
        return null;
      }
      return entry;
    };

    for (const mig of targetFiles) {
      if (isBeyondCap(mig.version)) break;
      const appliedEntry = await resolveEffectiveAppliedEntry(mig);
      if (!appliedEntry || effectiveForce) {
        const content = fs.readFileSync(mig.filepath, 'utf8');
        validateMigrationContent(mig, content);
      }
    }

    const results = { applied: 0, skipped: 0, total: targetFiles.length, details: [] };
    for (const mig of targetFiles) {
      if (isBeyondCap(mig.version)) {
        console.log(`  [-] Reached target cap ${upToVersion}. Halting migrations.`);
        break;
      }

      const appliedEntry = await resolveEffectiveAppliedEntry(mig);
      if (appliedEntry && !effectiveForce) {
        if (appliedEntry.checksum && appliedEntry.checksum !== mig.checksum) {
          throw new Error(
            `Checksum mismatch for applied migration ${mig.version} (${mig.filename}): ` +
            `database recorded ${appliedEntry.checksum}, disk file has ${mig.checksum}. ` +
            `Refusing to proceed without --force.`
          );
        }
        console.log(`  - [SKIPPED] Migration ${mig.version} (${mig.filename}) already applied at ${appliedEntry.applied_at}`);
        results.skipped++;
        results.details.push({ version: mig.version, status: 'skipped' });
        continue;
      }

      if (cachedV6SchemaPresent === false && isCleanSlateBaselineMigration(mig)) {
        console.log('  [*] Pre-V6 clean-slate baseline detected; executing atomic V6 retirement cleanup and baseline upgrade...');
      }

      const res = await applyMigration(activeSql, mig, { dryRun, force: effectiveForce, reset });
      if (isCleanSlateBaselineMigration(mig) && !dryRun) {
        cachedV6SchemaPresent = true;
      }
      results.applied++;
      results.details.push({ version: mig.version, status: 'applied', ...res });
    }

    console.log(`[*] Migration complete: ${results.applied} applied, ${results.skipped} skipped, ${results.total} total.`);
    return results;
  } finally {
    if (lockAcquired && activeSql) {
      await activeSql`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_ID});`.catch(() => {});
    }
    if (reservedConn && typeof reservedConn.release === 'function') {
      await Promise.resolve(reservedConn.release()).catch(() => {});
    }
    if (ownsSqlClient && sql && typeof sql.end === 'function') {
      await sql.end({ timeout: 2 }).catch(() => {});
    }
  }
}

/**
 * Lists all migration files and their status against schema_migrations.
 */
export async function listMigrations({
  dbUrl = process.env.DATABASE_URL,
  migrationsDir = path.join(__dirname, 'migrations'),
  sqlClient = null,
  createClientFn = createSqlClient
} = {}) {
  if (!dbUrl && !sqlClient) {
    throw new Error('DATABASE_URL is required to list migrations.');
  }

  const ownsSqlClient = !sqlClient;
  let sql = null;
  try {
    sql = sqlClient || createClientFn(dbUrl, MIGRATION_CLIENT_OPTIONS);
    const applied = await getAppliedMigrations(sql);
    const allFiles = getMigrationFiles(migrationsDir);
    let cachedV6Present = undefined;
    for (const mig of allFiles) {
      let app = findAppliedMigration(applied, mig, allFiles);
      if (app && isCleanSlateBaselineMigration(mig)) {
        if (cachedV6Present === undefined) cachedV6Present = await isV6CleanSlateSchemaPresent(sql);
        if (cachedV6Present === false) app = null;
      }
      console.log(app
        ? `  [APPLIED] ${mig.version.padEnd(16)} ${mig.filename.padEnd(50)} (Applied: ${app.applied_at})`
        : `  [PENDING] ${mig.version.padEnd(16)} ${mig.filename.padEnd(50)}`);
    }
    return { appliedCount: applied.size, totalFiles: allFiles.length };
  } finally {
    if (ownsSqlClient && sql && typeof sql.end === 'function') {
      await sql.end({ timeout: 2 }).catch(() => {});
    }
  }
}

function extractOptionValue(args, prefix) {
  const arg = args.find((a) => typeof a === 'string' && a.startsWith(prefix));
  if (!arg) return null;
  const idx = arg.indexOf('=');
  return idx >= 0 ? arg.slice(idx + 1) : null;
}

/**
 * Parses CLI flags for scripts/migrate.mjs preserving '=' inside option values.
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const dryRun = args.includes('--dry-run');
  const force = args.includes('--force');
  const reset = args.includes('--reset');
  const allowOffline = args.includes('--allow-offline');
  const isList = args.includes('--list') || args.includes('--status');
  const upToVersion = extractOptionValue(args, '--up-to=');
  const singleFile = extractOptionValue(args, '--file=');
  const urlVal = extractOptionValue(args, '--url=');
  const dbUrl = urlVal !== null ? urlVal : env.DATABASE_URL;
  return { dryRun, force, reset, allowOffline, isList, upToVersion, singleFile, dbUrl };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { dryRun, force, reset, allowOffline, isList, upToVersion, singleFile, dbUrl } = parseCliArgs();
  const task = isList
    ? listMigrations({ dbUrl })
    : runMigrations({ dbUrl, dryRun, force, reset, allowOffline, upToVersion, singleFile });
  task
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[-] Fatal migration error:', err.message);
      process.exit(1);
    });
}
