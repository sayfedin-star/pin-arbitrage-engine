/**
 * scripts/lib/dag-migration-parity.mjs
 *
 * Dynamic `scripts/migrations/*.sql` parity, contiguous 001..N prefix,
 * 0-CRLF/0-BOM, retired-V5 absence & DDL hygiene verifier (`R2-GT-P0-01` / `R2-GT-P1-01`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_V6_MIGRATIONS,
  RETIRED_V5_MIGRATION_FILES,
  getCanonicalV6Migrations
} from './migrate-cleanup.mjs';
import { splitSqlStatements, isConcurrentlyStatement } from './migrate-sql-parser.mjs';
import { stripSqlCommentsAndLiterals } from '../../src/db/sql-readonly.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_MIGRATIONS_DIR = path.resolve(SELF_DIR, '..', 'migrations');
const STRICT_MIGRATION_RE = /^(\d{3})_([a-z0-9_]+)\.sql$/;
const RETIRED_V5_SET = new Set(RETIRED_V5_MIGRATION_FILES.map((f) => f.toLowerCase()));
const MANUAL_TX_STMT_RE = /^(?:BEGIN(?:\s+(?:WORK|TRANSACTION|ISOLATION|READ|DEFERRABLE|NOT\s+DEFERRABLE)[\s\S]*)?|START\s+TRANSACTION\b[\s\S]*|COMMIT(?:\s+(?:WORK|TRANSACTION)[\s\S]*)?)$/i;
const DELETE_SM_RE = /\bDELETE\s+FROM\s+(?:public\.)?"?schema_migrations"?\b/i;

/**
 * Dynamic `scripts/migrations/*.sql` parity & DDL hygiene verifier (`R2-GT-P0-01` / `R2-GT-P1-01`).
 */
export function verifyMigrationsDirectoryParity(
  migrationsDir = REPO_MIGRATIONS_DIR,
  { checkCanonicalParity = null } = {}
) {
  const absDir = path.resolve(migrationsDir);
  const violations = [];
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    return { ok: false, violations: [`Migrations directory does not exist: ${absDir}`], migrations: [] };
  }

  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const parsed = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      violations.push(`Stray non-file / subdirectory in migrations directory: ${entry.name}`);
      continue;
    }
    if (!/\.sql$/i.test(entry.name)) {
      violations.push(`Stray non-.sql file in migrations directory: ${entry.name}`);
      continue;
    }
    if (RETIRED_V5_SET.has(entry.name.toLowerCase())) {
      violations.push(`Retired V5/legacy migration file present on disk: ${entry.name}`);
    }
    const fullPath = path.join(absDir, entry.name);
    const rawBuf = fs.readFileSync(fullPath);
    if (rawBuf.includes(0x0d)) {
      violations.push(`${entry.name}: contains forbidden CR (0x0d) / CRLF line endings (LF-only required)`);
    }
    if (rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf) {
      violations.push(`${entry.name}: contains forbidden UTF-8 BOM (0xEF 0xBB 0xBF)`);
    }
    const sqlText = rawBuf.toString('utf8');
    let hasManualTx = false;
    let hasConcurrently = false;
    let hasDeleteSm = false;
    for (const stmt of splitSqlStatements(sqlText)) {
      if (!hasManualTx) {
        const cleanTx = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: false, stripDollarQuotes: true }).trim();
        if (MANUAL_TX_STMT_RE.test(cleanTx)) hasManualTx = true;
      }
      if (!hasConcurrently && isConcurrentlyStatement(stmt)) hasConcurrently = true;
      if (!hasDeleteSm) {
        const cleanDel = stripSqlCommentsAndLiterals(stmt, { stripQuotedLiterals: false, stripDollarQuotes: false });
        if (DELETE_SM_RE.test(cleanDel)) hasDeleteSm = true;
      }
      if (hasManualTx && hasConcurrently && hasDeleteSm) break;
    }
    if (hasManualTx) violations.push(`${entry.name}: contains forbidden manual BEGIN/COMMIT transaction control`);
    if (hasConcurrently) violations.push(`${entry.name}: contains forbidden CONCURRENTLY DDL statement`);
    if (hasDeleteSm) violations.push(`${entry.name}: contains forbidden DELETE FROM schema_migrations statement`);

    const m = STRICT_MIGRATION_RE.exec(entry.name);
    if (!m) {
      violations.push(`Unparseable or non-canonical migration filename (expected ^(\\d{3})_[a-z0-9_]+\\.sql$): ${entry.name}`);
      continue;
    }
    parsed.push({ filename: entry.name, version: m[1], num: Number(m[1]), name: m[2] });
  }

  parsed.sort((a, b) => (a.num !== b.num ? a.num - b.num : a.filename.localeCompare(b.filename)));
  if (parsed.length === 0) {
    violations.push('Migrations directory contains 0 valid canonical .sql migrations');
  } else {
    if (parsed[0].filename !== '001_clean_schema.sql') {
      violations.push(`First canonical migration must be 001_clean_schema.sql, found ${parsed[0].filename}`);
    }
    const seenPrefixes = new Set();
    const uniqueByPrefix = [];
    for (const item of parsed) {
      if (seenPrefixes.has(item.version)) {
        violations.push(`Duplicate numeric migration prefix ${item.version}: ${item.filename}`);
      } else {
        seenPrefixes.add(item.version);
        uniqueByPrefix.push(item);
      }
    }
    for (let i = 0; i < uniqueByPrefix.length; i++) {
      const expectedNum = i + 1;
      if (uniqueByPrefix[i].num !== expectedNum) {
        const expectedPfx = String(expectedNum).padStart(3, '0');
        violations.push(`Non-contiguous migration prefix: expected ${expectedPfx}_*.sql, found ${uniqueByPrefix[i].filename}`);
        break;
      }
    }
  }

  const isSameDir = process.platform === 'win32'
    ? absDir.toLowerCase() === REPO_MIGRATIONS_DIR.toLowerCase()
    : absDir === REPO_MIGRATIONS_DIR;
  const shouldCheckRepoParity = checkCanonicalParity !== null ? Boolean(checkCanonicalParity) : isSameDir;
  if (shouldCheckRepoParity) {
    const discovered = getCanonicalV6Migrations(absDir);
    const expected = CANONICAL_V6_MIGRATIONS.map((m) => `${m.version}_${m.name}.sql`);
    const actual = parsed.map((m) => m.filename);
    const discoveredNames = discovered.map((m) => `${m.version}_${m.name}.sql`);
    if (actual.length !== expected.length || actual.some((f, i) => f !== expected[i])) {
      violations.push(`Migration parity mismatch: disk=[${actual.join(', ')}] vs CANONICAL_V6_MIGRATIONS=[${expected.join(', ')}]`);
    }
    if (discoveredNames.length !== actual.length || discoveredNames.some((f, i) => f !== actual[i])) {
      violations.push(`Migration discovery mismatch: getCanonicalV6Migrations=[${discoveredNames.join(', ')}] vs disk=[${actual.join(', ')}]`);
    }
  }

  return { ok: violations.length === 0, violations, migrations: parsed.map((m) => m.filename) };
}
