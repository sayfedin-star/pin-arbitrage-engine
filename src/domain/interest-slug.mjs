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

const APOS_ENTITY_RE = '&(rsquo|lsquo|#0*8217|#0*8216|#x0*2019|#x0*2018|#0*39|#x0*27|apos);';
const QUOT_ENTITY_RE = '&(rdquo|ldquo|quot|#0*34|#x0*22);';
const SPACE_ENTITY_RE = '&(ndash|#0*8211|#x0*2013|mdash|#0*8212|#x0*2014|nbsp|#0*160|#x0*a0|hellip|copy|reg|trade|lt|#0*60|gt|#0*62);';
const AMP_ENTITY_RE = '&(amp|#0*38|#x0*26);';
const NUM_ENTITY_MATCH_RE = '(&#(?:[0-9]+|[xX][0-9a-fA-F]+);)|([^&]+|&)';

function buildNumericEntityDecodeRawSql(innerSql) {
  return `COALESCE((SELECT string_agg(CASE WHEN rm.m[1] IS NULL THEN rm.m[2] WHEN cp.val = 38 THEN '&#38;' WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val) ELSE rm.m[1] END, '' ORDER BY rm.ord) FROM regexp_matches(${innerSql}, '${NUM_ENTITY_MATCH_RE}', 'g') WITH ORDINALITY AS rm(m, ord) CROSS JOIN LATERAL (SELECT CASE WHEN rm.m[1] IS NULL THEN NULL WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6 THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int ELSE -1 END ELSE CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7 THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int ELSE -1 END END AS val) cp), '')`;
}

function buildFinishSlugRawSql(innerSql) {
  const ampDecoded = `regexp_replace(${innerSql}, '${AMP_ENTITY_RE}', '&', 'gi')`;
  return `BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(${ampDecoded}, U&'\\00B4', '')), NFKD), U&'[\\0300-\\036f]+', '', 'g'), U&'\\0027\\2019\\2018\\201B\\02BC\\0060\\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')`;
}

function buildInterestSlugCaseRawSql(expr) {
  const s3 = `regexp_replace(regexp_replace(regexp_replace(COALESCE(${expr}, ''), '${APOS_ENTITY_RE}', '''', 'gi'), '${QUOT_ENTITY_RE}', '"', 'gi'), '${SPACE_ENTITY_RE}', ' ', 'gi')`;
  const slowNoNum = buildFinishSlugRawSql(s3);
  const slowWithNum = buildFinishSlugRawSql(buildNumericEntityDecodeRawSql(s3));
  return `(CASE WHEN BTRIM(COALESCE(${expr}, '')) <> '' AND TRANSLATE(COALESCE(${expr}, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ', '') = '' AND POSITION('  ' IN BTRIM(COALESCE(${expr}, ''))) = 0 THEN REPLACE(LOWER(BTRIM(COALESCE(${expr}, ''))), ' ', '-') WHEN TRANSLATE(COALESCE(${expr}, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -''', '') = '' THEN BTRIM(regexp_replace(TRANSLATE(LOWER(COALESCE(${expr}, '')), '''', ''), '[ -]+', '-', 'g'), '-') WHEN POSITION('&#' IN COALESCE(${expr}, '')) = 0 THEN ${slowNoNum} ELSE ${slowWithNum} END)`;
}

function buildInterestSlugCaseFragSql(sql, colFrag) {
  const s3 = sql`regexp_replace(regexp_replace(regexp_replace(COALESCE(${colFrag}, ''), '&(rsquo|lsquo|#0*8217|#0*8216|#x0*2019|#x0*2018|#0*39|#x0*27|apos);', '''', 'gi'), '&(rdquo|ldquo|quot|#0*34|#x0*22);', '"', 'gi'), '&(ndash|#0*8211|#x0*2013|mdash|#0*8212|#x0*2014|nbsp|#0*160|#x0*a0|hellip|copy|reg|trade|lt|#0*60|gt|#0*62);', ' ', 'gi')`;
  const finish = (innerFrag) => sql`BTRIM(regexp_replace(LOWER(translate(regexp_replace(normalize(LOWER(translate(regexp_replace(${innerFrag}, '&(amp|#0*38|#x0*26);', '&', 'gi'), U&'\\00B4', '')), NFKD), U&'[\\0300-\\036f]+', '', 'g'), U&'\\0027\\2019\\2018\\201B\\02BC\\0060\\00B4', '')), '[^a-z0-9]+', '-', 'g'), '-')`;
  const numDecoded = sql`COALESCE((SELECT string_agg(CASE WHEN rm.m[1] IS NULL THEN rm.m[2] WHEN cp.val = 38 THEN '&#38;' WHEN cp.val BETWEEN 1 AND 1114111 AND NOT (cp.val BETWEEN 55296 AND 57343) THEN chr(cp.val) ELSE rm.m[1] END, '' ORDER BY rm.ord) FROM regexp_matches(${s3}, '(&#(?:[0-9]+|[xX][0-9a-fA-F]+);)|([^&]+|&)', 'g') WITH ORDINALITY AS rm(m, ord) CROSS JOIN LATERAL (SELECT CASE WHEN rm.m[1] IS NULL THEN NULL WHEN SUBSTRING(rm.m[1] FROM 3 FOR 1) IN ('x', 'X') THEN CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0')) <= 6 THEN ('x' || LPAD(COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 4 FOR LENGTH(rm.m[1]) - 4), '0'), ''), '0'), 8, '0'))::bit(32)::int ELSE -1 END ELSE CASE WHEN LENGTH(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0')) <= 7 THEN COALESCE(NULLIF(LTRIM(SUBSTRING(rm.m[1] FROM 3 FOR LENGTH(rm.m[1]) - 3), '0'), ''), '0')::int ELSE -1 END END AS val) cp), '')`;
  const slowNoNum = finish(s3);
  const slowWithNum = finish(numDecoded);
  return sql`(CASE WHEN BTRIM(COALESCE(${colFrag}, '')) <> '' AND TRANSLATE(COALESCE(${colFrag}, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ', '') = '' AND POSITION('  ' IN BTRIM(COALESCE(${colFrag}, ''))) = 0 THEN REPLACE(LOWER(BTRIM(COALESCE(${colFrag}, ''))), ' ', '-') WHEN TRANSLATE(COALESCE(${colFrag}, ''), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -''', '') = '' THEN BTRIM(regexp_replace(TRANSLATE(LOWER(COALESCE(${colFrag}, '')), '''', ''), '[ -]+', '-', 'g'), '-') WHEN POSITION('&#' IN COALESCE(${colFrag}, '')) = 0 THEN ${slowNoNum} ELSE ${slowWithNum} END)`;
}

/**
 * Returns a PostgreSQL 16 SQL expression fragment producing output byte-for-byte identical
 * to `slugifyInterestTerm(...)` regardless of Alpine/Docker/musl/`C` locale.
 *
 * Uses a regex-free ASCII fast-path for clean ASCII terms and decodes decimal/hex numeric
 * HTML entities single-pass (never double-decoding `&amp;#233;` or `&#38;#233;`).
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
