/**
 * Deterministic Cross-Layer Interest-Term Slugifier (`src/domain/interest-slug.mjs`)
 *
 * Layer-0 pure leaf (imports ONLY `./normalizers.mjs`, 0 cycles, < 100 LOC).
 * Guarantees 1:1 byte-identical Pinterest `/ideas/<slug>/` slugification across:
 *   1. Node.js backend (`slugifyInterestTerm`)
 *   2. Browser shell (`window.PAE.slugifyInterestTerm` in `public/shell/pae-sanitize.js`)
 *   3. PostgreSQL 16 (`interestSlugPgExprSql`, Alpine/Docker/musl/`C`-locale immune —
 *      zero `[[:alnum:]]` or `\p{L}` reliance)
 */

import { decodeHtmlEntities } from './normalizers.mjs';

const ACUTE_ACCENT_RE = /\u00B4+/g;
const COMBINING_MARKS_RE = /[\u0300-\u036f]+/g;
const APOSTROPHE_MODIFIERS_RE = /['\u2019\u2018\u201B\u02BC`\u00B4]+/g;
const NON_ALNUM_RUN_RE = /[^a-z0-9]+/g;
const EDGE_HYPHENS_RE = /^-+|-+$/g;

const FORBIDDEN_SQL_EXPR_RE = /[;\\$\r\n\0]|--|\/\*|\*\/|::\s*jsonb\b/i;
const SAFE_SQL_EXPR_RE = /^[a-zA-Z0-9_.\s()'":,->]+$/;

/**
 * Deterministically normalizes a Pinterest interest/annotation term into its canonical
 * lowercase hyphenated `/ideas/<slug>/` slug:
 *   - Decodes HTML entities (`&amp;`, `&#39;`, `&rsquo;`, etc.)
 *   - Strips U+00B4 acute accents before NFKD decomposition
 *   - Applies Unicode `NFKD` + strips combining diacritical marks `[\u0300-\u036f]`
 *   - Strips ASCII + curly/modifier apostrophes (`'`, `’`, `‘`, `‛`, `ʼ`, `` ` ``, `´`) BEFORE word splitting
 *   - Lowercases ASCII output, replaces `[^a-z0-9]+` with `'-'`, trims edge hyphens
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function slugifyInterestTerm(raw) {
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

/**
 * Returns a PostgreSQL 16 SQL expression fragment producing output byte-for-byte identical
 * to `slugifyInterestTerm(...)` regardless of Alpine/Docker/musl/`C` locale.
 *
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
    return sql`BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(regexp_replace(regexp_replace(regexp_replace(regexp_replace(COALESCE(${columnOrExprSql}, ''), '&(rsquo|lsquo|#0*8217|#0*8216|#x0*2019|#x0*2018|#0*39|#x0*27|apos);', '''', 'gi'), '&(rdquo|ldquo|quot|#0*34|#x0*22);', '"', 'gi'), '&(ndash|#0*8211|#x0*2013|mdash|#0*8212|#x0*2014|nbsp|#0*160|#x0*a0|hellip|copy|reg|trade|lt|#0*60|gt|#0*62);', ' ', 'gi'), '&(amp|#0*38|#x0*26);', '&', 'gi'), U&'\\00B4', '')), NFKD), U&'[\\0300-\\036f]+', '', 'g'), U&'\\0027\\2019\\2018\\201B\\02BC\\0060\\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')`;
  }

  const expr = assertSafeSqlColumnOrExpr(columnOrExprSql);
  const decodedSql = `regexp_replace(regexp_replace(regexp_replace(regexp_replace(COALESCE(${expr}, ''), '&(rsquo|lsquo|#0*8217|#0*8216|#x0*2019|#x0*2018|#0*39|#x0*27|apos);', '''', 'gi'), '&(rdquo|ldquo|quot|#0*34|#x0*22);', '"', 'gi'), '&(ndash|#0*8211|#x0*2013|mdash|#0*8212|#x0*2014|nbsp|#0*160|#x0*a0|hellip|copy|reg|trade|lt|#0*60|gt|#0*62);', ' ', 'gi'), '&(amp|#0*38|#x0*26);', '&', 'gi')`;
  const rawSql = `BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(${decodedSql}, U&'\\00B4', '')), NFKD), U&'[\\0300-\\036f]+', '', 'g'), U&'\\0027\\2019\\2018\\201B\\02BC\\0060\\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')`;

  if (sql && typeof sql.unsafe === 'function') {
    return sql.unsafe(rawSql);
  }
  return {
    __sqlFrag: true,
    __isSqlFragment: true,
    text: rawSql,
    values: [],
    strings: [rawSql],
    raw: [rawSql],
    args: [],
    toString: () => rawSql
  };
}
