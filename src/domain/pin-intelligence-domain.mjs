/**
 * src/domain/pin-intelligence-domain.mjs
 *
 * Canonical domain normalization, visibility SQL predicates, and English word lemmatizer leaf.
 * Re-exported via `src/domain/pin-intelligence.mjs`.
 */

import { assertSafeSqlColumn, makeRawSqlFragment } from '../lib/sql-guards.mjs';

/**
 * Canonical 32-char lowercase hex Pinterest image signature (MD5/content hash from pinimg URLs).
 */
export const IMAGE_SIG_RE = /^[0-9a-f]{32}$/;

const MAX_FQDN_LENGTH = 253;

export const EXTERNAL_FQDN_REGEX_SOURCE = '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$';
export const BLOCKED_TLD_REGEX_SOURCE = '(^|\\.)(local|internal|lan|home|corp|test|example|invalid|arpa|onion|localhost)$';
export const PINTEREST_INTERNAL_REGEX_SOURCE = '(^|\\.)(pinterest\\.([a-z.]+|xn--[a-z0-9-]{1,58}[a-z0-9])|pinimg\\.([a-z.]+|xn--[a-z0-9-]{1,58}[a-z0-9])|pin\\.it)$';

export const PINTEREST_INTERNAL_DOMAIN_SQL_REGEX = PINTEREST_INTERNAL_REGEX_SOURCE;
export const PINTEREST_INTERNAL_HOST_RE = new RegExp(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, 'i');

const EXTERNAL_FQDN_RE = new RegExp(EXTERNAL_FQDN_REGEX_SOURCE);
const BLOCKED_TLD_RE = new RegExp(BLOCKED_TLD_REGEX_SOURCE, 'i');
const PINTEREST_INTERNAL_RE = PINTEREST_INTERNAL_HOST_RE;

export const PLACEHOLDER_DOMAIN_LIST = Object.freeze([
  'uploaded by user',
  'uploaded by pinner',
  'uploaded-by-user',
  'organic',
  'unknown',
  'n/a',
  'none',
  'null',
  'undefined',
  'localhost'
]);

const FORBIDDEN_DOMAIN_SQL_EXPR_RE = /[;\r\n\0]|--|\/\*|\*\/|\$[a-zA-Z0-9_$]/;
const SAFE_DOMAIN_SQL_EXPR_RE = /^[a-zA-Z0-9_.\s(),':/?#@*+\-[\]^\\$]+$/;
const SQL_PLACEHOLDER_IN_CLAUSE = PLACEHOLDER_DOMAIN_LIST
  .map((token) => `'${token.replace(/'/g, "''")}'`)
  .join(', ');
const BLOCKED_TLD_LIST = Object.freeze(
  (BLOCKED_TLD_REGEX_SOURCE.match(/\(([a-z|]+)\)\$$/)?.[1] || '')
    .split('|')
    .filter(Boolean)
);
if (BLOCKED_TLD_LIST.length === 0) {
  throw new Error('BLOCKED_TLD_REGEX_SOURCE must end with a (tld|...)$ alternation');
}
const BLOCKED_TLD_SQL_IN_CLAUSE = BLOCKED_TLD_LIST.map((tld) => `'${tld}'`).join(', ');

function assertSafeDomainSqlExpr(exprSql) {
  const expr = String(exprSql || '').trim();
  if (!expr || FORBIDDEN_DOMAIN_SQL_EXPR_RE.test(expr) || !SAFE_DOMAIN_SQL_EXPR_RE.test(expr)) {
    throw new TypeError(`Invalid SQL expression for domain predicate: ${JSON.stringify(exprSql)}`);
  }
  return expr;
}

export function isPinterestInternalDomain(rawInput) {
  if (rawInput === null || rawInput === undefined || rawInput === '') return false;
  const clean = extractCandidateHostname(typeof rawInput === 'string' ? rawInput : String(rawInput));
  if (!clean) return false;
  return PINTEREST_INTERNAL_HOST_RE.test(clean);
}

export function canonicalExternalDomainSqlExpr(colExpr) {
  const col = assertSafeSqlColumn(colExpr);
  return `REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(LOWER(BTRIM(COALESCE(${col}, ''), E' \\t\\r\\n\\f')), '^https?://', ''), '[/?#].*$', ''), '^.*@', ''), ':[0-9]*$', ''), '\\.+$', ''), '^www\\.', '')`;
}

export function eligibleExternalDomainWhereSql(canonicalExpr = 'domain') {
  const expr = assertSafeDomainSqlExpr(canonicalExpr);
  const tld = `SPLIT_PART(${expr}, '.', -1)`;
  const fastFqdn = `POSITION('.' IN ${expr}) > 1 AND TRANSLATE(${expr}, 'abcdefghijklmnopqrstuvwxyz0123456789.-', '') = '' AND LEFT(${expr}, 1) <> '-' AND RIGHT(${expr}, 1) NOT IN ('.', '-') AND POSITION('..' IN ${expr}) = 0 AND POSITION('.-' IN ${expr}) = 0 AND POSITION('-.' IN ${expr}) = 0 AND LENGTH(${tld}) >= 2 AND TRANSLATE(${tld}, 'abcdefghijklmnopqrstuvwxyz', '') = ''`;
  const fqdn = `(CASE WHEN LENGTH(${expr}) <= 63 AND POSITION('xn--' IN ${expr}) = 0 THEN (${fastFqdn}) ELSE ${expr} ~ '${EXTERNAL_FQDN_REGEX_SOURCE}' END)`;
  return `(${expr} IS NOT NULL AND ${expr} <> '' AND LENGTH(${expr}) <= 253 AND ${expr} NOT IN (${SQL_PLACEHOLDER_IN_CLAUSE}) AND ${fqdn} AND NOT (${tld} IN (${BLOCKED_TLD_SQL_IN_CLAUSE}) AND ${expr} ~* '${BLOCKED_TLD_REGEX_SOURCE}') AND NOT (POSITION('pin' IN ${expr}) > 0 AND ${expr} ~* '${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}'))`;
}

export function canonicalExternalDomainSql(sql, colExpr) {
  return makeRawSqlFragment(sql, canonicalExternalDomainSqlExpr(colExpr));
}

export function eligibleExternalDomainSql(sql, canonicalExpr = 'domain') {
  const expr = assertSafeDomainSqlExpr(canonicalExpr);
  if (typeof sql === 'function') {
    const e = makeRawSqlFragment(sql, expr);
    const tld = makeRawSqlFragment(sql, `SPLIT_PART(${expr}, '.', -1)`);
    const fastFqdn = makeRawSqlFragment(
      sql,
      `POSITION('.' IN ${expr}) > 1 AND TRANSLATE(${expr}, 'abcdefghijklmnopqrstuvwxyz0123456789.-', '') = '' AND LEFT(${expr}, 1) <> '-' AND RIGHT(${expr}, 1) NOT IN ('.', '-') AND POSITION('..' IN ${expr}) = 0 AND POSITION('.-' IN ${expr}) = 0 AND POSITION('-.' IN ${expr}) = 0 AND LENGTH(SPLIT_PART(${expr}, '.', -1)) >= 2 AND TRANSLATE(SPLIT_PART(${expr}, '.', -1), 'abcdefghijklmnopqrstuvwxyz', '') = ''`
    );
    return sql`(${e} IS NOT NULL AND ${e} <> '' AND LENGTH(${e}) <= 253 AND NOT (${e} = ANY(${PLACEHOLDER_DOMAIN_LIST}::text[])) AND (CASE WHEN LENGTH(${e}) <= 63 AND POSITION('xn--' IN ${e}) = 0 THEN (${fastFqdn}) ELSE ${e} ~ ${EXTERNAL_FQDN_REGEX_SOURCE} END) AND NOT (${tld} = ANY(${BLOCKED_TLD_LIST}::text[]) AND ${e} ~* ${BLOCKED_TLD_REGEX_SOURCE}) AND NOT (POSITION('pin' IN ${e}) > 0 AND ${e} ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}))`;
  }
  return makeRawSqlFragment(null, eligibleExternalDomainWhereSql(expr));
}

const PLACEHOLDER_DOMAIN_TOKENS = new Set(PLACEHOLDER_DOMAIN_LIST);

const ORGANIC_DOMAIN_TOKENS = new Set([
  'uploaded by user',
  'uploaded by pinner',
  'uploaded-by-user',
  'organic'
]);

/**
 * Deterministic candidate hostname extractor in 1:1 parity with PG16 `canonicalExternalDomainSqlExpr`:
 * trims ASCII whitespace, lowercases, strips `http(s)://`, path/query/hash, `user:pass@` credentials,
 * trailing numeric `:port`, trailing dots, and leading `www.` in any combination.
 */
export function extractCandidateHostname(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed
    .replace(/^https?:\/\//, '')
    .replace(/[/?#][\s\S]*$/, '')
    .replace(/^[\s\S]*@/, '')
    .replace(/:[0-9]*$/, '')
    .replace(/\.+$/, '')
    .replace(/^www\./, '');
}

/**
 * Canonical domain normalizer SSOT.
 * Normalizes any domain or URL into a clean lowercase root host without 'www.'.
 */
export function normalizeCleanDomain(
  rawInput,
  {
    strictFqdn = false,
    preserveOrganic = false,
    excludeInternal = false,
    fallbackUrl = '',
    defaultFallback = ''
  } = {}
) {
  const tryNormalizeSingle = (val) => {
    if (!val || typeof val !== 'string') return { domain: '', isOrganic: false };
    const trimmed = val.trim().toLowerCase();
    if (!trimmed) return { domain: '', isOrganic: false };

    if (ORGANIC_DOMAIN_TOKENS.has(trimmed)) {
      return { domain: '', isOrganic: true };
    }
    if (PLACEHOLDER_DOMAIN_TOKENS.has(trimmed)) {
      return { domain: '', isOrganic: false };
    }

    const cleaned = extractCandidateHostname(trimmed);
    if (!cleaned) return { domain: '', isOrganic: false };
    if (ORGANIC_DOMAIN_TOKENS.has(cleaned)) {
      return { domain: '', isOrganic: true };
    }
    if (PLACEHOLDER_DOMAIN_TOKENS.has(cleaned)) {
      return { domain: '', isOrganic: false };
    }

    if (excludeInternal) {
      if (PINTEREST_INTERNAL_RE.test(cleaned) || BLOCKED_TLD_RE.test(cleaned)) {
        return { domain: '', isOrganic: false };
      }
    }

    if (strictFqdn) {
      if (cleaned.length > MAX_FQDN_LENGTH || !EXTERNAL_FQDN_RE.test(cleaned)) {
        return { domain: '', isOrganic: false };
      }
    }

    return { domain: cleaned, isOrganic: false };
  };

  const primary = tryNormalizeSingle(rawInput);
  if (primary.domain) return primary.domain;

  if (fallbackUrl) {
    const secondary = tryNormalizeSingle(fallbackUrl);
    if (secondary.domain) return secondary.domain;
    if (secondary.isOrganic && preserveOrganic) {
      return 'uploaded by user';
    }
  }

  if (primary.isOrganic && preserveOrganic) {
    return 'uploaded by user';
  }

  return defaultFallback;
}

/**
 * Canonical strict external domain normalizer preset (`strictFqdn: true, excludeInternal: true`).
 * Rejects Pinterest-internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`), local/reserved TLDs,
 * and non-FQDN strings while preserving all external domains.
 */
export function normalizeExternalDomain(rawInput, options = {}) {
  return normalizeCleanDomain(rawInput, {
    strictFqdn: true,
    excludeInternal: true,
    ...options
  });
}

const IRREGULAR_LEMMAS = new Map([
  ['berries', 'berry'],
  ['cherries', 'cherry'],
  ['strawberries', 'strawberry'],
  ['blueberries', 'blueberry'],
  ['raspberries', 'raspberry'],
  ['blackberries', 'blackberry'],
  ['cranberries', 'cranberry'],
  ['cookies', 'cookie'],
  ['brownies', 'brownie'],
  ['smoothies', 'smoothie'],
  ['pies', 'pie'],
  ['fries', 'fry'],
  ['potatoes', 'potato'],
  ['tomatoes', 'tomato'],
  ['heroes', 'hero'],
  ['loaves', 'loaf'],
  ['knives', 'knife'],
  ['leaves', 'leaf'],
  ['halves', 'half'],
  ['wives', 'wife'],
  ['lives', 'life'],
  ['shelves', 'shelf'],
  ['wolves', 'wolf'],
  ['calves', 'calf'],
  ['scarves', 'scarf'],
  ['children', 'child'],
  ['women', 'woman'],
  ['men', 'man'],
  ['teeth', 'tooth'],
  ['feet', 'foot'],
  ['geese', 'goose'],
  ['mice', 'mouse'],
  ['dishes', 'dish'],
  ['watches', 'watch'],
  ['boxes', 'box'],
  ['lunches', 'lunch'],
  ['olives', 'olive'],
  ['cloves', 'clove'],
  ['gloves', 'glove'],
  ['chives', 'chive'],
  ['doves', 'dove'],
  ['stoves', 'stove'],
  ['groves', 'grove'],
  ['sleeves', 'sleeve'],
  ['caves', 'cave'],
  ['waves', 'wave'],
  ['curves', 'curve'],
  ['brunches', 'brunch'],
  ['sandwiches', 'sandwich'],
  ['peaches', 'peach'],
  ['batches', 'batch'],
  ['sauces', 'sauce'],
  ['spices', 'spice'],
  ['slices', 'slice'],
  ['juices', 'juice'],
  ['recipes', 'recipe'],
  ['ideas', 'idea'],
  ['styles', 'style'],
  ['designs', 'design'],
  ['outfits', 'outfit'],
  ['dresses', 'dress'],
  ['glasses', 'glass'],
  ['classes', 'class'],
  ['bushes', 'bush'],
  ['brushes', 'brush'],
  ['shoes', 'shoe'],
  ['canoes', 'canoe'],
  ['horseshoes', 'horseshoe'],
  ['toes', 'toe']
]);

const KEEP_S_WORDS = new Set([
  'glass', 'dress', 'class', 'grass', 'brass', 'pass', 'mass', 'bass', 'gas',
  'canvas', 'christmas', 'xmas', 'texas', 'vegas', 'paris', 'hummus', 'asparagus',
  'couscous', 'citrus', 'hibiscus', 'cactus', 'octopus', 'status', 'focus',
  'bonus', 'lotus', 'virus', 'genius', 'radius', 'census', 'chorus', 'circus',
  'clothes', 'pants', 'jeans', 'shorts', 'tights', 'leggings', 'scissors',
  'sunglasses', 'stairs', 'outdoors', 'indoors', 'athletics',
  'gymnastics', 'politics', 'economics', 'mathematics', 'physics', 'ethics',
  'news', 'series', 'species', 'means', 'lens', 'mess', 'stress', 'press',
  'success', 'process', 'access', 'address', 'express', 'mattress', 'waitress',
  'actress', 'princess', 'hostess', 'goddess', 'fitness', 'wellness', 'business',
  'darkness', 'kindness', 'happiness', 'illness', 'weakness', 'witness', 'awareness',
  'grits', 'tapas'
]);

const WORD_LEMMA_CACHE = new Map();

/**
 * Normalizes a single lowercase English word token to its singular lemma.
 */
export function normalizeWordLemma(word) {
  if (!word || typeof word !== 'string') return '';
  const cached = WORD_LEMMA_CACHE.get(word);
  if (cached !== undefined) return cached;

  const clean = word.toLowerCase().trim().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  let result = clean;
  if (clean.length <= 2) {
    result = clean;
  } else if (IRREGULAR_LEMMAS.has(clean)) {
    result = IRREGULAR_LEMMAS.get(clean);
  } else if (KEEP_S_WORDS.has(clean)) {
    result = clean;
  } else if (clean.endsWith('ies') && clean.length > 4) {
    result = clean.slice(0, -3) + 'y';
  } else if (clean.endsWith('ves') && clean.length > 4) {
    const stem = clean.slice(0, -3);
    if (stem.endsWith('kni') || stem.endsWith('wi') || stem.endsWith('li')) {
      result = stem + 'fe';
    } else if (/(?:loa|lea|hal|shel|wol|cal|scar|thie|el|shea|hoo|sel|roo)$/.test(stem)) {
      result = stem + 'f';
    } else {
      result = clean.slice(0, -1);
    }
  } else if (clean.endsWith('oes') && clean.length > 4) {
    result = clean.slice(0, -2);
  } else if ((clean.endsWith('ches') || clean.endsWith('shes') || clean.endsWith('xes') || clean.endsWith('zes') || clean.endsWith('sses')) && clean.length > 4) {
    result = clean.slice(0, -2);
  } else if (clean.endsWith('s') && !clean.endsWith('ss') && !clean.endsWith('us') && !clean.endsWith('is') && clean.length > 3) {
    result = clean.slice(0, -1);
  }

  if (WORD_LEMMA_CACHE.size < 25000) {
    WORD_LEMMA_CACHE.set(word, result);
  }
  return result;
}
