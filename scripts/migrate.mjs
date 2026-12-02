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
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Auto-load .env in Node runtime (skipped in test mode to prevent live DB side effects)
const isTestRuntime = process.env.NODE_ENV === 'test' || process.env.ENVIRONMENT === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
if (!isTestRuntime && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(); } catch (_) {}
}

/**
 * Check if a statement has any executable SQL tokens (ignoring comments and whitespace).
 */
function hasExecutableSql(stmt) {
  if (!stmt) return false;
  const stripped = stmt
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '')
    .trim();
  return stripped.length > 0;
}

/**
 * Splits SQL script into discrete statements preserving $$ blocks, $tag$ blocks,
 * string literals (with SQL escapes), line comments (--), and block comments (/* *\/).
 */
export function splitSqlStatements(sqlText) {
  const statements = [];
  let current = '';
  let inSingleQuote = false;
  let inEscapeString = false;
  let inDoubleQuote = false;
  let inDollarQuote = false;
  let dollarTag = '';
  let inLineComment = false;
  let blockCommentDepth = 0;

  const len = sqlText.length;
  for (let i = 0; i < len; i++) {
    const char = sqlText[i];
    const nextChar = i + 1 < len ? sqlText[i + 1] : '';

    if (inLineComment) {
      current += char;
      if (char === '\n') {
        inLineComment = false;
      }
      continue;
    }

    if (blockCommentDepth > 0) {
      if (char === '/' && nextChar === '*') {
        blockCommentDepth++;
        current += '/*';
        i++;
        continue;
      }
      if (char === '*' && nextChar === '/') {
        blockCommentDepth--;
        current += '*/';
        i++;
        continue;
      }
      current += char;
      continue;
    }

    if (inDollarQuote) {
      if (char === '$' && sqlText.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length - 1;
        inDollarQuote = false;
        dollarTag = '';
        continue;
      }
      current += char;
      continue;
    }

    if (inSingleQuote) {
      current += char;
      if (inEscapeString && char === '\\' && i + 1 < len) {
        current += nextChar;
        i++;
        continue;
      }
      if (char === "'" && nextChar === "'") {
        current += "'";
        i++;
        continue;
      }
      if (char === "'") {
        inSingleQuote = false;
        inEscapeString = false;
      }
      continue;
    }

    if (inDoubleQuote) {
      current += char;
      if (char === '"' && nextChar === '"') {
        current += '"';
        i++;
        continue;
      }
      if (char === '"') {
        inDoubleQuote = false;
      }
      continue;
    }

    if (char === '-' && nextChar === '-') {
      inLineComment = true;
      current += '--';
      i++;
      continue;
    }

    if (char === '/' && nextChar === '*') {
      blockCommentDepth = 1;
      current += '/*';
      i++;
      continue;
    }

    if (char === '$') {
      // Valid PostgreSQL dollar-quote tags: $$ or $ident$ where ident starts with [A-Za-z_] (never $1$)
      const match = sqlText.slice(i).match(/^(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/);
      if (match) {
        dollarTag = match[1];
        inDollarQuote = true;
        current += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }

    if (char === "'") {
      const prev = i > 0 ? sqlText[i - 1] : '';
      const prev2 = i > 1 ? sqlText[i - 2] : '';
      inEscapeString = (prev === 'E' || prev === 'e') && !/[A-Za-z0-9_$]/.test(prev2);
      inSingleQuote = true;
      current += char;
      continue;
    }

    if (char === '"') {
      inDoubleQuote = true;
      current += char;
      continue;
    }

    if (char === ';') {
      const stmt = current.trim();
      if (hasExecutableSql(stmt)) {
        statements.push(stmt);
      }
      current = '';
      continue;
    }

    current += char;
  }

  const finalStmt = current.trim();
  if (hasExecutableSql(finalStmt)) {
    statements.push(finalStmt);
  }

  return statements;
}

/**
 * Calculates SHA-256 checksum of SQL migration content.
 */
export function calculateChecksum(content) {
  const normalized = String(content).replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Ensures schema_migrations tracking table exists on the target database.
 */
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

/**
 * Retrieves Map of currently applied migrations from schema_migrations.
 * Fails closed (throws) on SQL errors after connection and stores strictly one Map entry per unique version
 * so `applied.size` reflects exact unique applied versions (secondary name index lives on `applied.byName`).
 */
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
    const entry = {
      version: v,
      name: n,
      checksum: r.checksum,
      applied_at: r.applied_at
    };
    map.set(v, entry);
    if (n) {
      byName.set(n, entry);
    }
  }
  Object.defineProperty(map, 'byName', {
    value: byName,
    enumerable: false,
    configurable: true
  });
  return map;
}

/**
 * Checks if a migration is already applied in schema_migrations.
 * Requires matching name when both stored entry and target migration define a name,
 * preventing pre-squash legacy versions ('001:core_registry', '002:competitor_intelligence')
 * from falsely shadowing squashed canonical migrations ('001:baseline_schema', '002:wave2_hygiene_and_unification').
 */
function findAppliedMigration(appliedMap, migration) {
  if (!appliedMap || appliedMap.size === 0 || !migration) return null;
  const byName = appliedMap.byName instanceof Map ? appliedMap.byName : null;
  const baseName = migration.filename ? migration.filename.replace(/\.sql$/i, '') : null;

  const lookupByName = (candidateName) => {
    if (!candidateName) return null;
    if (byName && byName.has(candidateName)) return byName.get(candidateName);
    for (const entry of appliedMap.values()) {
      if (entry && entry.name === candidateName) return entry;
    }
    return null;
  };

  // 1. Direct version match (verified against migration name when present)
  if (migration.version && appliedMap.has(migration.version)) {
    const entry = appliedMap.get(migration.version);
    if (
      !migration.name ||
      !entry.name ||
      entry.name === migration.name ||
      entry.name === migration.filename ||
      (baseName && entry.name === baseName)
    ) {
      return entry;
    }
  }

  // 2. Known aliases
  if (Array.isArray(migration.aliases)) {
    for (const alias of migration.aliases) {
      if (appliedMap.has(alias)) {
        const aliasEntry = appliedMap.get(alias);
        if (
          !migration.name ||
          !aliasEntry.name ||
          aliasEntry.name === migration.name ||
          aliasEntry.name === alias ||
          (baseName && aliasEntry.name === baseName)
        ) {
          return aliasEntry;
        }
      }
      const aliasHit = lookupByName(alias);
      if (aliasHit) return aliasHit;
    }
  }

  // 3. Name match
  const nameHit = lookupByName(migration.name);
  if (nameHit) return nameHit;

  // 4. Filename stem match without .sql
  if (baseName) {
    if (appliedMap.has(baseName)) return appliedMap.get(baseName);
    const stemHit = lookupByName(baseName);
    if (stemHit) return stemHit;
  }
  return null;
}

/**
 * Parses a migration version/filename prefix (e.g. '027a', '027b_concurrent_index_hygiene.sql')
 * into numeric prefix + lowercase alphabetic suffix for deterministic sorting and cap comparisons.
 */
function parseVersionParts(raw) {
  const token = String(raw || '').trim().split('_')[0].replace(/\.sql$/i, '');
  const match = token.match(/^(\d+)([a-z]*)$/i);
  if (!match) return { num: NaN, suffix: '' };
  return { num: parseInt(match[1], 10), suffix: match[2].toLowerCase() };
}

/**
 * Strips SQL comments (and optionally quoted literals / dollar-quoted bodies)
 * while respecting PostgreSQL lexical rules (nested block comments, E'...' escapes, $tag$...$tag$).
 */
function stripSqlCommentsAndLiterals(sqlText, { stripQuotedLiterals = true, stripDollarQuotes = true } = {}) {
  let out = '';
  let inSingleQuote = false;
  let inEscapeString = false;
  let inDoubleQuote = false;
  let inDollarQuote = false;
  let dollarTag = '';
  let inLineComment = false;
  let blockCommentDepth = 0;

  const len = sqlText.length;
  for (let i = 0; i < len; i++) {
    const char = sqlText[i];
    const nextChar = i + 1 < len ? sqlText[i + 1] : '';

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }

    if (blockCommentDepth > 0) {
      if (char === '/' && nextChar === '*') {
        blockCommentDepth++;
        i++;
        continue;
      }
      if (char === '*' && nextChar === '/') {
        blockCommentDepth--;
        if (blockCommentDepth === 0) out += ' ';
        i++;
        continue;
      }
      continue;
    }

    if (inDollarQuote) {
      if (char === '$' && sqlText.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1;
        inDollarQuote = false;
        dollarTag = '';
        out += ' ';
        continue;
      }
      if (!stripDollarQuotes) out += char;
      continue;
    }

    if (inSingleQuote) {
      if (inEscapeString && char === '\\' && i + 1 < len) {
        if (!stripQuotedLiterals) out += char + nextChar;
        i++;
        continue;
      }
      if (char === "'" && nextChar === "'") {
        if (!stripQuotedLiterals) out += "''";
        i++;
        continue;
      }
      if (char === "'") {
        inSingleQuote = false;
        inEscapeString = false;
        out += stripQuotedLiterals ? ' ' : "'";
        continue;
      }
      if (!stripQuotedLiterals) out += char;
      continue;
    }

    if (inDoubleQuote) {
      if (char === '"' && nextChar === '"') {
        if (!stripQuotedLiterals) out += '""';
        i++;
        continue;
      }
      if (char === '"') {
        inDoubleQuote = false;
        out += stripQuotedLiterals ? ' ' : '"';
        continue;
      }
      if (!stripQuotedLiterals) out += char;
      continue;
    }

    if (char === '-' && nextChar === '-') {
      inLineComment = true;
      out += ' ';
      i++;
      continue;
    }

    if (char === '/' && nextChar === '*') {
      blockCommentDepth = 1;
      i++;
      continue;
    }

    if (char === '$') {
      const match = sqlText.slice(i).match(/^(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/);
      if (match) {
        dollarTag = match[1];
        inDollarQuote = true;
        i += dollarTag.length - 1;
        out += ' ';
        continue;
      }
    }

    if (char === "'") {
      const prev = i > 0 ? sqlText[i - 1] : '';
      const prev2 = i > 1 ? sqlText[i - 2] : '';
      inEscapeString = (prev === 'E' || prev === 'e') && !/[A-Za-z0-9_$]/.test(prev2);
      inSingleQuote = true;
      out += stripQuotedLiterals ? ' ' : "'";
      continue;
    }

    if (char === '"') {
      inDoubleQuote = true;
      out += stripQuotedLiterals ? ' ' : '"';
      continue;
    }

    out += char;
  }

  return out;
}

function isConcurrentlyStatement(stmt) {
  const clean = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: true, stripDollarQuotes: true });
  return /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|REFRESH\s+MATERIALIZED\s+VIEW|REINDEX\s+(?:INDEX|TABLE|SCHEMA|DATABASE|SYSTEM))\s+CONCURRENTLY\b/i.test(clean);
}

function isDmlStatement(stmt) {
  const cleanTop = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: true, stripDollarQuotes: true }).trim();
  if (/^DO\b/i.test(cleanTop)) return true;
  const cleanWithBodies = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: true, stripDollarQuotes: false });
  return /\b(?:INSERT\s+INTO|UPDATE\s+(?:ONLY\s+)?[a-zA-Z_"][\s\S]*?\bSET\b|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE\s+(?:TABLE\s+)?[a-zA-Z_"])/i.test(cleanWithBodies);
}

function isStandaloneTransactionControl(stmt) {
  const clean = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: false, stripDollarQuotes: true }).trim();
  return /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION|ISOLATION|READ|DEFERRABLE|NOT\s+DEFERRABLE)[\s\S]*)?|START\s+TRANSACTION\b[\s\S]*|COMMIT(?:\s+(?:WORK|TRANSACTION)[\s\S]*)?)$/i.test(clean);
}

function hasDeleteSchemaMigrations(stmt) {
  const clean = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: false, stripDollarQuotes: false });
  return /\bDELETE\s+FROM\s+(?:public\.)?"?schema_migrations"?\b/i.test(clean);
}

/**
 * Static pre-flight guard for migrations (>= 001).
 * Rejects CRLF line endings, mixed CONCURRENTLY + DML, embedded BEGIN/COMMIT,
 * and destructive DELETE FROM schema_migrations statements.
 */
export function validateMigrationContent(migration, content, { minStrictVersion = 1 } = {}) {
  const label = migration?.filename || migration?.version || '<unknown>';
  const parts = parseVersionParts(migration?.version || migration?.filename || '');
  const numVersion = Number.isFinite(migration?.numericPrefix)
    ? migration.numericPrefix
    : parts.num;

  if (!Number.isFinite(numVersion) || numVersion < minStrictVersion) {
    return { valid: true, errors: [], skippedStrict: true };
  }

  const errors = [];
  const raw = String(content || '');

  if (/\r\n|\r/.test(raw)) {
    errors.push(`Migration ${label} contains CRLF/CR line endings; LF-only is required for migrations >= 001.`);
  }

  const statements = splitSqlStatements(raw);
  let hasConcurrently = false;
  let hasDml = false;

  for (const stmt of statements) {
    if (isStandaloneTransactionControl(stmt)) {
      errors.push(`Migration ${label} contains embedded BEGIN/COMMIT transaction control; migrate.mjs manages transactions automatically.`);
    }
    if (hasDeleteSchemaMigrations(stmt)) {
      errors.push(`Migration ${label} contains forbidden DELETE FROM schema_migrations statement.`);
    }
    if (isConcurrentlyStatement(stmt)) {
      hasConcurrently = true;
    }
    if (isDmlStatement(stmt)) {
      hasDml = true;
    }
  }

  if (hasConcurrently && hasDml) {
    errors.push(`Migration ${label} mixes CONCURRENTLY statements with DML; split transactional DML and pure CONCURRENTLY indexes into separate files.`);
  }

  if (errors.length > 0) {
    throw new Error(`Migration pre-flight validation failed for ${label}:\n  - ${errors.join('\n  - ')}`);
  }

  return { valid: true, errors: [], skippedStrict: false, hasConcurrently, statementsCount: statements.length };
}

export const MIGRATION_ADVISORY_LOCK_ID = 706165027;

/**
 * Discovers and naturally sorts SQL migration files in the migrations directory,
 * computing exact SHA-256 checksums for each file.
 */
export function getMigrationFiles(migrationsDir = path.join(__dirname, 'migrations')) {
  if (!fs.existsSync(migrationsDir)) return [];
  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort((a, b) => {
      const pa = parseVersionParts(a);
      const pb = parseVersionParts(b);
      if (!isNaN(pa.num) && !isNaN(pb.num)) {
        if (pa.num !== pb.num) return pa.num - pb.num;
        if (pa.suffix !== pb.suffix) return pa.suffix < pb.suffix ? -1 : 1;
      }
      return a < b ? -1 : (a > b ? 1 : 0);
    });

  return files.map(filename => {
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

const MIGRATION_CLIENT_OPTIONS = Object.freeze({
  max: 1,
  max_lifetime: false,
  applicationName: 'pae-migrate',
  connection: {
    statement_timeout: 300000,
    lock_timeout: 30000
  }
});

/**
 * Executes a single migration file against the database endpoint with cold-start retries.
 */
export async function applyMigration(sql, migration, { dryRun = false, maxRetries = 3 } = {}) {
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
        });
      } else if (useReservedManualTx) {
        await sql.unsafe('BEGIN');
        enteredTx = true;
        try {
          for (const stmt of statements) {
            const cleanToken = stmt
              .replace(/\/\*[\s\S]*?\*\//g, '')
              .replace(/--.*$/gm, '')
              .trim();
            if (/^(BEGIN|COMMIT)(\s+TRANSACTION)?$/i.test(cleanToken)) continue;
            await sql.unsafe(stmt);
          }
          await sql`
            INSERT INTO schema_migrations (version, name, checksum, applied_at)
            VALUES (${migration.version}, ${migration.name}, ${checksum}, NOW())
            ON CONFLICT (version) DO UPDATE SET
              name = EXCLUDED.name,
              checksum = EXCLUDED.checksum,
              applied_at = NOW();
          `;
          await sql.unsafe('COMMIT');
        } catch (txErr) {
          await sql.unsafe('ROLLBACK').catch(() => {});
          throw txErr;
        }
      } else {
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
        await new Promise(r => setTimeout(r, backoffMs));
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
        console.warn('================================================================================');
        console.warn('🏛️  PIN ARBITRAGE ENGINE: CANONICAL MIGRATION RUNNER');
        console.warn('================================================================================');
        console.warn(`[!] Target Database:     ${String(dbUrl || '').replace(/:[^:@]+@/, ':***@')}`);
        console.warn(`[!] Status:              Database is offline or unreachable (${connErr.message}).`);
        console.warn('    Proceeding gracefully because --allow-offline was explicitly specified.');
        console.warn('================================================================================\n');
        return { applied: 0, skipped: 0, total: 0, offline: true };
      }
      throw connErr;
    }

    const allFiles = getMigrationFiles(migrationsDir);

    console.log('================================================================================');
    console.log('🏛️  PIN ARBITRAGE ENGINE: CANONICAL MIGRATION RUNNER');
    console.log('================================================================================');
    console.log(`[*] Target Database:     ${String(dbUrl || '').replace(/:[^:@]+@/, ':***@')}`);
    console.log(`[*] Migrations Directory: ${migrationsDir}`);
    console.log(`[*] Discovered Files:    ${allFiles.length}`);
    console.log(`[*] Currently Applied:   ${applied.size}`);
    if (dryRun) console.log('[*] Mode:                DRY RUN (no changes committed)');
    if (upToVersion) console.log(`[*] Target Version Cap:  ${upToVersion}`);
    console.log('--------------------------------------------------------------------------------\n');

    let targetFiles = allFiles;
    if (singleFile) {
      const cleanSearch = singleFile.trim();
      targetFiles = allFiles.filter(f =>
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
    const cappedFiles = [];
    for (const mig of targetFiles) {
      if (targetCap && !isNaN(targetCap.num)) {
        const migParts = parseVersionParts(mig.version);
        if (
          !isNaN(migParts.num) &&
          (migParts.num > targetCap.num || (migParts.num === targetCap.num && targetCap.suffix && migParts.suffix > targetCap.suffix))
        ) {
          break;
        }
      }
      cappedFiles.push(mig);
    }

    // Static pre-flight guard for all pending target migrations (>= 001) before mutating DB
    for (const mig of cappedFiles) {
      const appliedEntry = findAppliedMigration(applied, mig);
      if (!appliedEntry || force) {
        const content = fs.readFileSync(mig.filepath, 'utf8');
        validateMigrationContent(mig, content);
      }
    }

    const results = {
      applied: 0,
      skipped: 0,
      total: targetFiles.length,
      details: []
    };

    for (const mig of targetFiles) {
      if (targetCap && !isNaN(targetCap.num)) {
        const migParts = parseVersionParts(mig.version);
        if (
          !isNaN(migParts.num) &&
          (migParts.num > targetCap.num || (migParts.num === targetCap.num && targetCap.suffix && migParts.suffix > targetCap.suffix))
        ) {
          console.log(`  [-] Reached target cap ${upToVersion}. Halting migrations.`);
          break;
        }
      }

      const appliedEntry = findAppliedMigration(applied, mig);
      const isApplied = Boolean(appliedEntry);
      if (isApplied && !force) {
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

      const res = await applyMigration(activeSql, mig, { dryRun, force });
      results.applied++;
      results.details.push({ version: mig.version, status: 'applied', ...res });
    }

    console.log('\n================================================================================');
    console.log(`🏁 MIGRATION RUN COMPLETE: ${results.applied} applied, ${results.skipped} skipped, ${results.total} total.`);
    console.log('================================================================================\n');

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

    console.log('================================================================================');
    console.log('📋 MIGRATION STATUS REPORT');
    console.log('================================================================================\n');

    for (const mig of allFiles) {
      const app = findAppliedMigration(applied, mig);
      if (app) {
        console.log(`  ✅ [APPLIED] ${mig.version.padEnd(16)} ${mig.filename.padEnd(50)} (Applied: ${app.applied_at})`);
      } else {
        console.log(`  ⏳ [PENDING] ${mig.version.padEnd(16)} ${mig.filename.padEnd(50)}`);
      }
    }

    console.log('\n================================================================================\n');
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
 * Parses CLI flags for scripts/migrate.mjs preserving '=' inside option values
 * (such as PostgreSQL query parameters like '?sslmode=require&application_name=pae').
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const dryRun = args.includes('--dry-run');
  const force = args.includes('--force');
  const allowOffline = args.includes('--allow-offline');
  const isList = args.includes('--list') || args.includes('--status');
  const upToVersion = extractOptionValue(args, '--up-to=');
  const singleFile = extractOptionValue(args, '--file=');
  const urlVal = extractOptionValue(args, '--url=');
  const dbUrl = urlVal !== null ? urlVal : env.DATABASE_URL;
  return { dryRun, force, allowOffline, isList, upToVersion, singleFile, dbUrl };
}

// CLI entry point
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { dryRun, force, allowOffline, isList, upToVersion, singleFile, dbUrl } = parseCliArgs();

  if (isList) {
    listMigrations({ dbUrl })
      .then(() => process.exit(0))
      .catch(err => {
        console.error('[-] Fatal error listing migrations:', err.message);
        process.exit(1);
      });
  } else {
    runMigrations({ dbUrl, dryRun, force, allowOffline, upToVersion, singleFile })
      .then(() => process.exit(0))
      .catch(err => {
        console.error('[-] Fatal error running migrations:', err.message);
        process.exit(1);
      });
  }
}
