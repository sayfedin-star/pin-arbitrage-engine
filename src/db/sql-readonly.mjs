/**
 * SQL Read-Only Query Classifier
 *
 * Determines whether a SQL query or template fragment is strictly read-only
 * (SELECT, EXPLAIN, SHOW, TABLE, VALUES, read-only CTE) so non-idempotent
 * mutations are never blindly re-executed on transient socket drops.
 */

/**
 * Canonical PostgreSQL lexical stripper for comments (`--`, nested `/* ... *\/`),
 * quoted literals (`'...'`, `E'...'`), double-quoted identifiers (`"..."`), and
 * dollar-quoted blocks (`$$...$$`, `$tag$...$tag$`).
 *
 * Security invariants:
 *  - `E'...'` requires a non-identifier preceding boundary (`!/[A-Za-z0-9_$]/.test(prev)`)
 *    and consumes `E'` together so no stray `E` remains.
 *  - Unclosed `$tag$` fails closed via `endIdx !== -1` lookahead so trailing mutating SQL
 *    is never swallowed.
 *  - Dedicated `"double-quoted"` state preserves `"..."` verbatim when `stripDoubleQuoted: false`
 *    (preventing `--` or `'` inside identifiers from mis-lexing while keeping identifiers visible)
 *    and emits `literalPlaceholder` when `stripDoubleQuoted: true && stripQuotedLiterals: true`.
 */
const DOLLAR_TAG_STICKY_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;
const SELECT_INTO_TARGET_RE = /(?:^|[^A-Za-z0-9_$.])(AS\s+)?INTO\s+(?:TEMPORARY\s+|TEMP\s+|UNLOGGED\s+)?(?:[A-Za-z_][A-Za-z0-9_$]*|"[^"]+")/gi;

export function stripSqlCommentsAndLiterals(
  sqlText,
  {
    literalPlaceholder = ' ',
    stripQuotedLiterals = true,
    stripDoubleQuoted = true,
    stripDollarQuotes = true,
    preserveLineCommentNewline = true
  } = {}
) {
  let out = '';
  const n = sqlText.length;
  let i = 0;

  while (i < n) {
    const ch = sqlText[i];
    const next = i + 1 < n ? sqlText[i + 1] : '';

    // 1. Line comment: -- ... \n
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sqlText[i] !== '\n') i++;
      out += ' ';
      if (i < n && sqlText[i] === '\n') {
        if (preserveLineCommentNewline) out += '\n';
        i++;
      }
      continue;
    }

    // 2. Block comment (supports PostgreSQL nested /* /* */ */)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sqlText[i] === '/' && sqlText[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sqlText[i] === '*' && sqlText[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += ' ';
      continue;
    }

    // 3. Escape string literal: E'...' / e'...' (word-boundary guarded; consumes E' together)
    const prev = i > 0 ? sqlText[i - 1] : '';
    if ((ch === 'E' || ch === 'e') && next === '\'' && !/[A-Za-z0-9_$]/.test(prev)) {
      if (!stripQuotedLiterals) out += `${ch}'`;
      i += 2;
      while (i < n) {
        if (sqlText[i] === '\\') {
          if (i + 1 < n) {
            if (!stripQuotedLiterals) out += sqlText[i] + sqlText[i + 1];
            i += 2;
            continue;
          }
          if (!stripQuotedLiterals) out += sqlText[i];
          i++;
          break;
        }
        if (sqlText[i] === '\'') {
          if (sqlText[i + 1] === '\'') {
            if (!stripQuotedLiterals) out += "''";
            i += 2;
            continue;
          }
          if (!stripQuotedLiterals) out += '\'';
          i++;
          break;
        }
        if (!stripQuotedLiterals) out += sqlText[i];
        i++;
      }
      if (stripQuotedLiterals) out += literalPlaceholder;
      continue;
    }

    // 4. Standard single-quoted string literal: '...'
    if (ch === '\'') {
      if (!stripQuotedLiterals) out += '\'';
      i++;
      while (i < n) {
        if (sqlText[i] === '\'') {
          if (sqlText[i + 1] === '\'') {
            if (!stripQuotedLiterals) out += "''";
            i += 2;
            continue;
          }
          if (!stripQuotedLiterals) out += '\'';
          i++;
          break;
        }
        if (!stripQuotedLiterals) out += sqlText[i];
        i++;
      }
      if (stripQuotedLiterals) out += literalPlaceholder;
      continue;
    }

    // 5. Double-quoted identifier: "..."
    if (ch === '"') {
      const stripThisDoubleQuote = stripDoubleQuoted && stripQuotedLiterals;
      if (!stripThisDoubleQuote) out += '"';
      i++;
      while (i < n) {
        if (sqlText[i] === '"') {
          if (sqlText[i + 1] === '"') {
            if (!stripThisDoubleQuote) out += '""';
            i += 2;
            continue;
          }
          if (!stripThisDoubleQuote) out += '"';
          i++;
          break;
        }
        if (!stripThisDoubleQuote) out += sqlText[i];
        i++;
      }
      if (stripThisDoubleQuote) out += literalPlaceholder;
      continue;
    }

    // 6. Dollar-quoted string literal: $tag$...$tag$ or $$...$$ (sticky regex — O(1) per $, fail-closed endIdx lookahead)
    if (ch === '$') {
      DOLLAR_TAG_STICKY_RE.lastIndex = i;
      const tagMatch = DOLLAR_TAG_STICKY_RE.exec(sqlText);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sqlText.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          if (stripDollarQuotes) {
            out += literalPlaceholder;
          } else {
            out += ` ${sqlText.slice(i + tag.length, endIdx)} `;
          }
          i = endIdx + tag.length;
          continue;
        }
      }
    }

    out += ch;
    i++;
  }

  return out;
}

function isSafeSqlParameterValue(val) {
  if (val === null || val === undefined) return true;
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint') return true;
  if (val instanceof Date || Buffer.isBuffer(val) || ArrayBuffer.isView(val)) return true;
  if (val.constructor?.name === 'Parameter') return true;
  return false;
}

function expandSqlFragment(input, values = [], seen = new Set(), depth = 0) {
  if (depth > 12) return null; // Conservatively treat deeply nested/recursive SQL as non-read-only

  let parts = null;
  let nestedValues = values;

  if (typeof input === 'string') {
    parts = [input];
  } else if (Array.isArray(input)) {
    parts = input;
  } else if (input && typeof input === 'object') {
    if (seen.has(input)) return null;
    seen.add(input);
    if (Array.isArray(input.strings)) {
      parts = input.strings;
      if (nestedValues.length === 0) {
        if (Array.isArray(input.args)) nestedValues = input.args;
        else if (Array.isArray(input.values)) nestedValues = input.values;
      }
    } else if (Array.isArray(input.raw)) {
      parts = input.raw;
    } else {
      return null;
    }
  } else {
    return null;
  }

  let out = '';
  for (let i = 0; i < parts.length; i++) {
    out += String(parts[i] ?? '');
    if (i < nestedValues.length) {
      const v = nestedValues[i];
      if (isSafeSqlParameterValue(v)) {
        out += ' ';
      } else if (Array.isArray(v)) {
        // Plain array of primitives/JSON params (e.g. ANY(${ids})) vs array of nested SQL fragments
        let hasFragment = false;
        const expandedItems = [];
        for (const item of v) {
          if (isSafeSqlParameterValue(item)) continue;
          if (item && typeof item === 'object' && (
            Array.isArray(item.strings) || Array.isArray(item.raw) ||
            typeof item.then === 'function' || item.constructor?.name === 'Builder'
          )) {
            hasFragment = true;
            const sub = expandSqlFragment(item, [], seen, depth + 1);
            if (sub === null) return null;
            expandedItems.push(sub);
          }
        }
        out += hasFragment ? ` ${expandedItems.join(' ')} ` : ' ';
      } else if (v && typeof v === 'object') {
        const isNestedFragment =
          Array.isArray(v.strings) ||
          Array.isArray(v.raw) ||
          typeof v.then === 'function' ||
          v.constructor?.name === 'Builder' ||
          v.__paeRetryWrapped === true ||
          v.__sqlFrag === true;
        if (isNestedFragment) {
          if (v.constructor?.name === 'Builder') {
            return null; // Conservatively reject opaque postgres.js sql(...) builders
          }
          const sub = expandSqlFragment(v, [], seen, depth + 1);
          if (sub === null) return null;
          out += ` ${sub} `;
        } else {
          // Plain JSON object bound parameter
          out += ' ';
        }
      } else {
        // Functions or other unexpected interpolated values -> conservative reject
        return null;
      }
    }
  }
  return out;
}

/**
 * Returns true if a SQL query is read-only (SELECT, EXPLAIN, SHOW, TABLE, read-only CTE),
 * ensuring non-idempotent mutations (INSERT, UPDATE, DELETE) are not blindly re-executed on socket drops.
 *
 * @param {string|Array<string>|object} queryInput
 * @param {Array<unknown>} [interpolatedValues]
 * @returns {boolean}
 */
export function isReadOnlyQuery(queryInput, interpolatedValues = []) {
  const text = expandSqlFragment(queryInput, Array.isArray(interpolatedValues) ? interpolatedValues : []);
  if (!text || typeof text !== 'string') {
    return false;
  }

  const stripped = stripSqlCommentsAndLiterals(text, {
    literalPlaceholder: ' __LIT__ ',
    stripDoubleQuoted: false
  }).trim();
  if (!stripped) return false;

  // Allow at most one optional trailing semicolon; reject any multi-statement semicolons
  const cleaned = stripped.replace(/;\s*$/, '').trim();
  if (!cleaned || cleaned.includes(';')) return false;

  const firstWordMatch = cleaned.match(/^([a-zA-Z]+)/);
  if (!firstWordMatch) return false;
  const firstWord = firstWordMatch[1].toUpperCase();

  if (!['SELECT', 'EXPLAIN', 'SHOW', 'TABLE', 'VALUES', 'WITH'].includes(firstWord)) {
    return false;
  }

  // Reject row-locking clauses (FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE)
  if (/\bFOR\s+(?:NO\s+KEY\s+)?(?:UPDATE|SHARE|KEY\s+SHARE)\b/i.test(cleaned)) {
    return false;
  }

  // Reject side-effecting PostgreSQL sequence, advisory-lock, session, admin, or LO functions
  if (/"?\b(?:nextval|setval|set_config|pg_notify|pg_advisory_(?:xact_)?lock(?:_shared)?|pg_try_advisory_(?:xact_)?lock(?:_shared)?|pg_advisory_unlock(?:_shared|_all)?|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|lo_create|lo_unlink|lo_import|lo_export)\b"?\s*\(/i.test(cleaned)) {
    return false;
  }

  // Reject PostgreSQL SELECT ... INTO [TEMP/UNLOGGED] table_name creation (including inside CTEs) without [\s\S]*? backtracking
  const selectIdx = cleaned.search(/\bSELECT\b/i);
  if (selectIdx !== -1) {
    const afterSelect = cleaned.slice(selectIdx + 6);
    SELECT_INTO_TARGET_RE.lastIndex = 0;
    let intoMatch;
    while ((intoMatch = SELECT_INTO_TARGET_RE.exec(afterSelect)) !== null) {
      if (!intoMatch[1]) return false;
    }
  }

  // Reject mutating DDL/DML verbs anywhere outside string literals
  if (/\b(?:INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|TRUNCATE|CREATE|REVOKE|VACUUM|REINDEX)\b/i.test(cleaned)) {
    return false;
  }

  // Reject procedural / locking / catalog-maintenance statements when used as statement or CTE starters
  // without falsely rejecting benign column names/aliases (e.g. `cluster`, `refresh`, `lock`, `call`).
  if (/(?:^|[(;])\s*(?:COPY|DO|CALL|GRANT|LOCK|CLUSTER|REFRESH)\b/i.test(cleaned)) {
    return false;
  }

  return true;
}
