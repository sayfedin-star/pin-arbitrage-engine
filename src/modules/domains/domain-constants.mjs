/**
 * src/modules/domains/domain-constants.mjs
 *
 * Canonical Domain Visibility Policy constants, Pinterest-internal host predicate,
 * and PostgreSQL 16 canonical external FQDN + IDN punycode SQL SSOT helpers.
 *
 * Product Visibility Policy:
 * Keep 100% of external websites visible (`youtube.com`, `facebook.com`, `instagram.com`,
 * `tiktok.com`, `amazon.com`, `etsy.com`, `amzn.to`, `bit.ly`, and all other external domains).
 * Exclude ONLY Pinterest's own internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`),
 * reserved/local pseudo-TLDs, linkless placeholders, and non-FQDN strings.
 */

import {
  EXTERNAL_FQDN_REGEX_SOURCE,
  BLOCKED_TLD_REGEX_SOURCE,
  PINTEREST_INTERNAL_REGEX_SOURCE,
  PLACEHOLDER_DOMAIN_LIST,
  extractCandidateHostname
} from '../../domain/pin-intelligence-domain.mjs';
import { assertSafeSqlColumn } from '../../lib/sql-guards.mjs';

export const PINTEREST_INTERNAL_DOMAIN_SQL_REGEX = PINTEREST_INTERNAL_REGEX_SOURCE;
export const PINTEREST_INTERNAL_HOST_RE = new RegExp(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, 'i');
export const REGIONAL_SHARED_HOST_SQL_REGEX = '(^|\\.)(amazon|blogspot|ebay|pinterest)\\.[a-z]{2,3}(\\.[a-z]{2})?$';
export const EXTERNAL_FQDN_SQL_REGEX = EXTERNAL_FQDN_REGEX_SOURCE;
export const BLOCKED_TLD_SQL_REGEX = BLOCKED_TLD_REGEX_SOURCE;
export const PLACEHOLDER_DOMAINS_SQL_LIST = PLACEHOLDER_DOMAIN_LIST;

const FORBIDDEN_DOMAIN_SQL_EXPR_RE = /[;\r\n\0]|--|\/\*|\*\/|\$[a-zA-Z0-9_$]/;
const SAFE_DOMAIN_SQL_EXPR_RE = /^[a-zA-Z0-9_.\s(),':/?#@*+\-[\]^\\$]+$/;
const SQL_PLACEHOLDER_IN_CLAUSE = PLACEHOLDER_DOMAINS_SQL_LIST
  .map((token) => `'${token.replace(/'/g, "''")}'`)
  .join(', ');
const BLOCKED_TLD_SQL_IN_CLAUSE = (BLOCKED_TLD_SQL_REGEX.match(/\(([a-z|]+)\)\$$/)?.[1] || '')
  .split('|')
  .map((tld) => `'${tld}'`)
  .join(', ');
if (!BLOCKED_TLD_SQL_IN_CLAUSE) throw new Error('BLOCKED_TLD_SQL_REGEX must end with a (tld|...)$ alternation');

function assertSafeDomainSqlExpr(exprSql) {
  const expr = String(exprSql || '').trim();
  if (!expr || FORBIDDEN_DOMAIN_SQL_EXPR_RE.test(expr) || !SAFE_DOMAIN_SQL_EXPR_RE.test(expr)) {
    throw new TypeError(`Invalid SQL expression for domain predicate: ${JSON.stringify(exprSql)}`);
  }
  return expr;
}

function makeRawFragment(sql, rawSql) {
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

/**
 * Returns true ONLY for Pinterest's own internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`),
 * stripping scheme, credentials, path/query/hash, `:port`, trailing dots, and `^www\.` cleanly.
 * External websites (YouTube, Amazon, Etsy, Instagram, shorteners, etc.) always return false.
 */
export function isPinterestInternalDomain(rawInput) {
  if (rawInput === null || rawInput === undefined || rawInput === '') return false;
  const clean = extractCandidateHostname(typeof rawInput === 'string' ? rawInput : String(rawInput));
  if (!clean) return false;
  return PINTEREST_INTERNAL_HOST_RE.test(clean);
}

/**
 * Pure PostgreSQL 16 SQL expression stripping trim/lowercase/scheme/path/query/hash/creds/port/trailing-dots/`^www\.`
 * in strict 1:1 parity with `extractCandidateHostname`.
 */
export function canonicalExternalDomainSqlExpr(colExpr) {
  const col = assertSafeSqlColumn(colExpr);
  return `REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(BTRIM(COALESCE(${col}, ''), E' \\t\\r\\n\\f')), '^https?://', ''), '[/?#].*$', ''), '^.*@', ''), ':[0-9]*$', ''), '\\.+$', ''), '^www\\.', '')`;
}

/**
 * Pure PostgreSQL 16 boolean WHERE predicate over a canonical domain column or expression
 * matching `normalizeExternalDomain` 1:1 (max length 253, unified FQDN + valid IDN punycode,
 * rejecting placeholders, blocked pseudo-TLDs, and Pinterest-internal hosts).
 */
export function eligibleExternalDomainWhereSql(canonicalExpr = 'domain') {
  const expr = assertSafeDomainSqlExpr(canonicalExpr);
  const tld = `SPLIT_PART(${expr}, '.', -1)`;
  // Pure-C ASCII FQDN fast path: total length <= 63 bounds every label <= 61 chars and the
  // absence of `xn--` rules out the punycode TLD branch, so it is set-equal to the FQDN regex.
  const fastFqdn = `POSITION('.' IN ${expr}) > 1 AND TRANSLATE(${expr}, 'abcdefghijklmnopqrstuvwxyz0123456789.-', '') = '' AND LEFT(${expr}, 1) <> '-' AND RIGHT(${expr}, 1) NOT IN ('.', '-') AND POSITION('..' IN ${expr}) = 0 AND POSITION('.-' IN ${expr}) = 0 AND POSITION('-.' IN ${expr}) = 0 AND LENGTH(${tld}) >= 2 AND TRANSLATE(${tld}, 'abcdefghijklmnopqrstuvwxyz', '') = ''`;
  const fqdn = `(CASE WHEN LENGTH(${expr}) <= 63 AND POSITION('xn--' IN ${expr}) = 0 THEN (${fastFqdn}) ELSE ${expr} ~ '${EXTERNAL_FQDN_SQL_REGEX}' END)`;
  // The FQDN conjunct admits only lowercase ASCII, so the literal TLD / 'pin' guards below are
  // exact pre-filters: each regex can only match when its guard holds.
  return `(${expr} IS NOT NULL AND ${expr} <> '' AND LENGTH(${expr}) <= 253 AND ${expr} NOT IN (${SQL_PLACEHOLDER_IN_CLAUSE}) AND ${fqdn} AND NOT (${tld} IN (${BLOCKED_TLD_SQL_IN_CLAUSE}) AND ${expr} ~* '${BLOCKED_TLD_SQL_REGEX}') AND NOT (POSITION('pin' IN ${expr}) > 0 AND ${expr} ~* '${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}'))`;
}

/**
 * Live `postgres.js` / mock SQL fragment wrapper for `canonicalExternalDomainSqlExpr`.
 */
export function canonicalExternalDomainSql(sql, colExpr) {
  return makeRawFragment(sql, canonicalExternalDomainSqlExpr(colExpr));
}

/**
 * Live `postgres.js` / mock SQL fragment wrapper for `eligibleExternalDomainWhereSql`.
 */
export function eligibleExternalDomainSql(sql, canonicalExpr = 'domain') {
  return makeRawFragment(sql, eligibleExternalDomainWhereSql(canonicalExpr));
}
