/**
 * scripts/lib/migrate-sql-parser.mjs
 *
 * PostgreSQL lexical SQL splitter, SHA-256 checksum calculator, version parser,
 * and static pre-flight validator for `scripts/migrate.mjs`.
 */

import crypto from 'node:crypto';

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
      if (char === '\n') inLineComment = false;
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
      if (char === '"') inDoubleQuote = false;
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
      if (hasExecutableSql(stmt)) statements.push(stmt);
      current = '';
      continue;
    }

    current += char;
  }

  const finalStmt = current.trim();
  if (hasExecutableSql(finalStmt)) statements.push(finalStmt);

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
 * Parses a migration version/filename prefix (e.g. '027a', '027b_concurrent_index_hygiene.sql')
 * into numeric prefix + lowercase alphabetic suffix for deterministic sorting and cap comparisons.
 */
export function parseVersionParts(raw) {
  const token = String(raw || '').trim().split('_')[0].replace(/\.sql$/i, '');
  const match = token.match(/^(\d+)([a-z]*)$/i);
  if (!match) return { num: NaN, suffix: '' };
  return { num: parseInt(match[1], 10), suffix: match[2].toLowerCase() };
}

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

export function isConcurrentlyStatement(stmt) {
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
