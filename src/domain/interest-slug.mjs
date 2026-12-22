/**
 * Deterministic Cross-Layer Interest-Term Slugifier (`src/domain/interest-slug.mjs`)
 *
 * Layer-0 pure leaf (imports ONLY `./normalizers.mjs`, 0 cycles, < 180 LOC).
 * Guarantees 1:1 byte-identical Pinterest `/ideas/<slug>/` slugification across:
 *   1. Node.js backend (`slugifyInterestTerm`)
 *   2. Browser shell (`window.PAE.slugifyInterestTerm` in `public/shell/pae-sanitize.js`)
 *   3. PostgreSQL 16 (`interestSlugPgExprSql`, Alpine/Docker/musl/`C`-locale immune —
 *      zero `[[:alnum:]]` or `\p{L}` reliance, single-pass atomic entity decoding)
 */

import { decodeHtmlEntities } from './normalizers.mjs';
import { makeRawSqlFragment } from '../lib/sql-guards.mjs';

const ACUTE_ACCENT_RE = /\u00B4+/g;
const COMBINING_MARKS_RE = /[\u0300-\u036f]+/g;
const APOSTROPHE_MODIFIERS_RE = /['\u2019\u2018\u201B\u02BC`\u00B4]+/g;
const NON_ALNUM_RUN_RE = /[^a-z0-9]+/g;
const EDGE_HYPHENS_RE = /^-+|-+$/g;
const SLUG_ASCII_BUF = typeof Buffer !== 'undefined' ? Buffer.allocUnsafe(512) : null;
const DIGITS_ONLY_RE = /^[0-9]+$/;
const CANONICAL_INTEREST_ID_RE = /^[1-9][0-9]{0,29}$/;

/**
 * Canonical L0 Pinterest interest ID normalizer.
 * Rejects `'0'`, `/^0+$/`, empty values, booleans/objects, and non-digit strings;
 * accepts canonical positive digit strings matching `/^[1-9][0-9]*$/` (up to 30 digits).
 *
 * @param {unknown} raw
 * @returns {string|null}
 */
export function normalizePinterestInterestId(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean' || typeof raw === 'object') return null;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !DIGITS_ONLY_RE.test(trimmed)) return null;
  const canonical = trimmed.replace(/^0+/, '');
  return CANONICAL_INTEREST_ID_RE.test(canonical) ? canonical : null;
}

/**
 * Returns `true` iff `raw` normalizes to a canonical positive Pinterest interest ID.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isValidPinterestInterestId(raw) {
  return normalizePinterestInterestId(raw) !== null;
}

const FORBIDDEN_SQL_EXPR_RE = /[;\\$\r\n\0]|--|\/\*|\*\/|::\s*jsonb\b/i;
const SAFE_SQL_EXPR_RE = /^[a-zA-Z0-9_.\s()'":,->]+$/;

const SINGLE_PASS_ENTITY_RE = '(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)';

/**
 * Deterministically normalizes a Pinterest interest/annotation term into its canonical
 * lowercase hyphenated `/ideas/<slug>/` slug:
 *   - Decodes HTML entities (`&amp;`, `&#39;`, `&rsquo;`, `&trade;`, etc.) in ONE atomic pass
 *   - Strips U+00B4 acute accents before NFKD decomposition
 *   - Applies Unicode `NFKD` + strips combining diacritical marks `[\u0300-\u036f]`
 *   - Strips ASCII + curly/modifier apostrophes (`'`, `’`, `‘`, `‛`, `ʼ`, `` ` ``, `´`) BEFORE word splitting
 *   - Lowercases ASCII output, replaces `[^a-z0-9]+` with `'-'`, trims edge hyphens
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function slugifyInterestTerm(raw) {
  if (typeof raw === 'string' && SLUG_ASCII_BUF !== null) {
    const len = raw.length;
    if (len === 0) return '';
    if (len <= 512) {
      let w = 0;
      let pendingDash = false;
      let allClean = true;
      let asciiOnly = true;
      for (let i = 0; i < len; i++) {
        const c = raw.charCodeAt(i);
        if (c >= 128 || c === 38) { asciiOnly = false; break; }
        if (c === 39 || c === 96) { allClean = false; continue; }
        if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
          if (pendingDash) { if (w > 0) SLUG_ASCII_BUF[w++] = 45; pendingDash = false; }
          SLUG_ASCII_BUF[w++] = c;
        } else if (c >= 65 && c <= 90) {
          allClean = false;
          if (pendingDash) { if (w > 0) SLUG_ASCII_BUF[w++] = 45; pendingDash = false; }
          SLUG_ASCII_BUF[w++] = c + 32;
        } else {
          if (c !== 45 || pendingDash || w === 0) allClean = false;
          pendingDash = true;
        }
      }
      if (asciiOnly) {
        if (pendingDash) allClean = false;
        if (allClean) return raw;
        return w === 0 ? '' : SLUG_ASCII_BUF.toString('latin1', 0, w);
      }
    }
  }
  const decoded = decodeHtmlEntities(raw);
  if (!decoded) return '';
  return decoded
    .replace(ACUTE_ACCENT_RE, '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(APOSTROPHE_MODIFIERS_RE, '')
    .toLowerCase()
    .replace(NON_ALNUM_RUN_RE, '-')
    .replace(EDGE_HYPHENS_RE, '');
}

function assertSafeSqlColumnOrExpr(columnOrExprSql) {
  const expr = String(columnOrExprSql || '').trim();
  if (!expr || FORBIDDEN_SQL_EXPR_RE.test(expr) || !SAFE_SQL_EXPR_RE.test(expr)) {
    throw new TypeError(`Invalid SQL column or expression for interestSlugPgExprSql: ${JSON.stringify(columnOrExprSql)}`);
  }
  return expr;
}

const SINGLE_PASS_TOKEN_CASE_SQL = [
  "CASE WHEN rm.m[1] IS NULL THEN rm.m[2]",
  "WHEN SUBSTRING(rm.m[1] FROM 2 FOR 1) = '#' THEN CASE WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val) ELSE rm.m[1] END",
  "ELSE CASE LOWER(rm.m[1])",
  "WHEN '&amp;' THEN '&'",
  "WHEN '&lt;' THEN '<'",
  "WHEN '&gt;' THEN '>'",
  "WHEN '&quot;' THEN '\"'",
  "WHEN '&apos;' THEN ''''",
  "WHEN '&nbsp;' THEN ' '",
  "WHEN '&rsquo;' THEN U&'\\2019'",
  "WHEN '&lsquo;' THEN U&'\\2018'",
  "WHEN '&rdquo;' THEN U&'\\201D'",
  "WHEN '&ldquo;' THEN U&'\\201C'",
  "WHEN '&ndash;' THEN U&'\\2013'",
  "WHEN '&mdash;' THEN U&'\\2014'",
  "WHEN '&hellip;' THEN U&'\\2026'",
  "WHEN '&copy;' THEN U&'\\00A9'",
  "WHEN '&reg;' THEN U&'\\00AE'",
  "WHEN '&trade;' THEN U&'\\2122'",
  "ELSE rm.m[1] END END"
].join(' ');

const SINGLE_PASS_CP_LATERAL_SQL = "CROSS JOIN LATERAL (SELECT CASE WHEN rm.m[1] IS NULL OR SUBSTRING(rm.m[1] FROM 2 FOR 1) <> '#' THEN NULL WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6 THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int ELSE -1 END ELSE CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7 THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int ELSE -1 END END AS val) cp";

function buildSinglePassEntityDecodeRawSql(innerSql) {
  return `COALESCE((SELECT string_agg(${SINGLE_PASS_TOKEN_CASE_SQL}, '' ORDER BY rm.ord) FROM regexp_matches(${innerSql}, '${SINGLE_PASS_ENTITY_RE}', 'g') WITH ORDINALITY AS rm(m, ord) ${SINGLE_PASS_CP_LATERAL_SQL}), '')`;
}

function buildFinishSlugRawSql(innerSql) {
  return `BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(${innerSql}, U&'\\00B4', '')), NFKD), U&'[\\0300-\\036f]+', '', 'g'), U&'\\0027\\2019\\2018\\201B\\02BC\\0060\\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')`;
}

function buildInterestSlugNoAmpRawSql(expr) {
  return `LEFT(${buildFinishSlugRawSql(`COALESCE(${expr}, '')`)}, 255)`;
}

function buildInterestSlugCaseRawSql(expr) {
  const coalesced = `COALESCE(${expr}, '')`;
  const noEntitySlug = buildFinishSlugRawSql(coalesced);
  const decodedSlug = buildFinishSlugRawSql(buildSinglePassEntityDecodeRawSql(coalesced));
  return `LEFT((CASE WHEN BTRIM(${coalesced}) <> '' AND TRANSLATE(${coalesced}, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ', '') = '' AND POSITION('  ' IN BTRIM(${coalesced})) = 0 THEN REPLACE(LOWER(BTRIM(${coalesced})), ' ', '-') WHEN TRANSLATE(${coalesced}, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -''', '') = '' THEN BTRIM(regexp_replace(TRANSLATE(LOWER(${coalesced}), '''', ''), '[ -]+', '-', 'g'), '-') WHEN POSITION('&' IN ${coalesced}) = 0 THEN ${noEntitySlug} ELSE ${decodedSlug} END), 255)`;
}

function buildInterestSlugCaseFragSql(sql, colFrag) {
  const finish = (innerFrag) => sql`BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(${innerFrag}, U&'\\00B4', '')), NFKD), U&'[\\0300-\\036f]+', '', 'g'), U&'\\0027\\2019\\2018\\201B\\02BC\\0060\\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')`;
  const decoded = sql`COALESCE((SELECT string_agg(CASE WHEN rm.m[1] IS NULL THEN rm.m[2] WHEN SUBSTRING(rm.m[1] FROM 2 FOR 1) = '#' THEN CASE WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val) ELSE rm.m[1] END ELSE CASE LOWER(rm.m[1]) WHEN '&amp;' THEN '&' WHEN '&lt;' THEN '<' WHEN '&gt;' THEN '>' WHEN '&quot;' THEN '"' WHEN '&apos;' THEN '''' WHEN '&nbsp;' THEN ' ' WHEN '&rsquo;' THEN U&'\\2019' WHEN '&lsquo;' THEN U&'\\2018' WHEN '&rdquo;' THEN U&'\\201D' WHEN '&ldquo;' THEN U&'\\201C' WHEN '&ndash;' THEN U&'\\2013' WHEN '&mdash;' THEN U&'\\2014' WHEN '&hellip;' THEN U&'\\2026' WHEN '&copy;' THEN U&'\\00A9' WHEN '&reg;' THEN U&'\\00AE' WHEN '&trade;' THEN U&'\\2122' ELSE rm.m[1] END END, '' ORDER BY rm.ord) FROM regexp_matches(COALESCE(${colFrag}, ''), '(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)', 'g') WITH ORDINALITY AS rm(m, ord) CROSS JOIN LATERAL (SELECT CASE WHEN rm.m[1] IS NULL OR SUBSTRING(rm.m[1] FROM 2 FOR 1) <> '#' THEN NULL WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6 THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int ELSE -1 END ELSE CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7 THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int ELSE -1 END END AS val) cp), '')`;
  const noEntitySlug = finish(sql`COALESCE(${colFrag}, '')`);
  const decodedSlug = finish(decoded);
  return sql`LEFT((CASE WHEN BTRIM(COALESCE(${colFrag}, '')) <> '' AND TRANSLATE(COALESCE(${colFrag}, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ', '') = '' AND POSITION('  ' IN BTRIM(COALESCE(${colFrag}, ''))) = 0 THEN REPLACE(LOWER(BTRIM(COALESCE(${colFrag}, ''))), ' ', '-') WHEN TRANSLATE(COALESCE(${colFrag}, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -''', '') = '' THEN BTRIM(regexp_replace(TRANSLATE(LOWER(COALESCE(${colFrag}, '')), '''', ''), '[ -]+', '-', 'g'), '-') WHEN POSITION('&' IN COALESCE(${colFrag}, '')) = 0 THEN ${noEntitySlug} ELSE ${decodedSlug} END), 255)`;
}

/**
 * Subquery-free immutable PG16 B-Tree expression fragment for `&`-free strings
 * (`WHERE POSITION('&' IN COALESCE(col, '')) = 0`), bounded to `LEFT(..., 255)`
 * in 1:1 parity with `idx_tk_interest_slug` and `idx_ke_interest_slug`.
 */
export function interestSlugNoAmpPgExprSql(sql, columnOrExprSql) {
  const expr = assertSafeSqlColumnOrExpr(columnOrExprSql);
  return makeRawSqlFragment(sql, buildInterestSlugNoAmpRawSql(expr));
}

/**
 * Returns a PostgreSQL 16 SQL expression fragment producing output byte-for-byte identical
 * to `slugifyInterestTerm(...)` regardless of Alpine/Docker/musl/`C` locale.
 *
 * Uses a regex-free ASCII fast-path when clean / `'&'`-free and decodes all named +
 * decimal/hex numeric HTML entities in ONE atomic `regexp_matches` pass (never
 * double-decoding smuggled `&amp;`, `&#38;`, `&#x26;`, or `&amp&#59;`).
 * Never uses `[[:alnum:]]` or `\p{L}`; relies strictly on `normalize(..., NFKD)`,
 * `U&'[\0300-\036f]+'`, `translate(...)` for apostrophes, ASCII `LOWER(...)`, and
 * `BTRIM(regexp_replace(..., '[^a-z0-9]+', '-', 'g'), '-')`.
 *
 * @param {Function|null} sql - postgres.js SQL tagged template (or null/mock)
 * @param {string|object} columnOrExprSql - Safe SQL column/expression string or SQL fragment
 * @returns {object}
 */
export function interestSlugPgExprSql(sql, columnOrExprSql) {
  if (columnOrExprSql && typeof columnOrExprSql === 'object') {
    if (typeof sql !== 'function') {
      throw new TypeError('interestSlugPgExprSql requires a postgres.js sql tag when passing a fragment object');
    }
    return buildInterestSlugCaseFragSql(sql, columnOrExprSql);
  }

  const expr = assertSafeSqlColumnOrExpr(columnOrExprSql);
  const rawSql = buildInterestSlugCaseRawSql(expr);
  return makeRawSqlFragment(sql, rawSql);
}
