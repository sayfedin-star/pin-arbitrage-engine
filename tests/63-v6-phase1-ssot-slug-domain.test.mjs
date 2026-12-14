/**
 * tests/63-v6-phase1-ssot-slug-domain.test.mjs
 *
 * Offline Behavioral Regression Locks for Stage-0 Deep-Seam SSOT Remediation:
 *  1. `src/lib/live-pin-sql.mjs`: tombstone predicate, JS detector, canonical metadata merge, raw JSONB annotation SQL
 *  2. `src/domain/interest-slug.mjs` + `public/shell/pae-sanitize.js`: S3-1 (`&trade;`) & S3-2 single-pass entity parity
 *  3. `src/domain/pin-intelligence-domain.mjs` + `src/modules/domains/domain-constants.mjs`: unified FQDN + IDN punycode SSOT
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  LIVE_MASTER_PIN_PREDICATE_SQL,
  liveMasterPinPredicateSql,
  isPinTombstoned,
  buildCanonicalTombstoneMetadata,
  normalizeAnnotationTagForGin,
  visualAnnotationHasTagGinSql,
  RAW_JSONB_ANNOTATION_TERMS_SQL,
  rawJsonbAnnotationTermsSql
} from '../src/lib/live-pin-sql.mjs';
import {
  slugifyInterestTerm,
  interestSlugPgExprSql
} from '../src/domain/interest-slug.mjs';
import {
  IMAGE_SIG_RE,
  EXTERNAL_FQDN_REGEX_SOURCE,
  BLOCKED_TLD_REGEX_SOURCE,
  PINTEREST_INTERNAL_REGEX_SOURCE,
  PLACEHOLDER_DOMAIN_LIST,
  extractCandidateHostname,
  normalizeCleanDomain,
  normalizeExternalDomain,
  normalizeWordLemma
} from '../src/domain/pin-intelligence-domain.mjs';
import {
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  PINTEREST_INTERNAL_HOST_RE,
  EXTERNAL_FQDN_SQL_REGEX,
  BLOCKED_TLD_SQL_REGEX,
  PLACEHOLDER_DOMAINS_SQL_LIST,
  isPinterestInternalDomain,
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql,
  canonicalExternalDomainSql,
  eligibleExternalDomainSql
} from '../src/modules/domains/domain-constants.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function loadBrowserPae() {
  const sandbox = {
    window: null,
    globalThis: null,
    URL,
    console,
    Date,
    Number,
    String,
    Object,
    Array,
    RegExp,
    Math,
    document: {
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }
    },
    location: { pathname: '/keywords', search: '', href: 'http://localhost/keywords' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    URLSearchParams
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(PAE_SHELL_TEXT, sandbox);
  return sandbox;
}

describe('63A. Live-Pin Tombstone & Raw JSONB Annotation SSOT (src/lib/live-pin-sql.mjs)', () => {
  it('generates safe live-pin SQL predicates and supports both sql.unsafe and fallback fragments', () => {
    const mockSql = createMockSql(() => []);
    const rawDefault = LIVE_MASTER_PIN_PREDICATE_SQL();
    const rawCustom = LIVE_MASTER_PIN_PREDICATE_SQL('p2');
    assert.ok(rawDefault.includes("jsonb_typeof(ump.metadata) = 'object'"));
    assert.ok(rawDefault.includes("ump.metadata->>'is_deleted'") && rawDefault.includes("<> 'true'"));
    assert.ok(rawDefault.includes("NOT IN ('archived_404', 'deleted_404', 'deleted_410')"));
    assert.ok(rawDefault.includes("LOWER(BTRIM(COALESCE(ump.metadata->>'deleted_status', ''))) NOT IN ('archived_404', 'deleted_404', 'deleted_410')"));
    assert.ok(rawDefault.includes("LOWER(BTRIM(COALESCE(ump.metadata->>'status', ''))) NOT IN ('archived_404', 'deleted_404', 'deleted_410')"));
    assert.ok(rawDefault.includes('pg_column_size(ump.metadata) > 1024 AND ump.daily_save_velocity IS NOT NULL'), 'Default predicate enables velocity TOAST skip');
    const rawWriteGuard = LIVE_MASTER_PIN_PREDICATE_SQL('ump', { hasVelocityColumn: false });
    assert.equal(rawWriteGuard.includes('pg_column_size(ump.metadata) > 1024'), false, 'Explicit hasVelocityColumn=false disables TOAST skip for write guards');
    assert.ok(rawCustom.includes('p2.metadata->>\'deleted_status\'') && rawCustom.includes('p2.metadata->>\'status\''));

    const liveFrag = liveMasterPinPredicateSql(mockSql, 'ump');
    assert.equal(liveFrag.text, rawDefault);
    const fallbackFrag = liveMasterPinPredicateSql(null, 'p2');
    assert.deepEqual([fallbackFrag.__sqlFrag, fallbackFrag.strings[0], fallbackFrag.raw[0], fallbackFrag.toString()], [true, rawCustom, rawCustom, rawCustom]);
    assert.deepEqual(fallbackFrag.args, []);

    for (const badAlias of ['', 'ump; DROP TABLE x', 'ump.meta', '1bad', 'ump -- c']) {
      assert.throws(() => LIVE_MASTER_PIN_PREDICATE_SQL(badAlias), TypeError);
      assert.throws(() => liveMasterPinPredicateSql(mockSql, badAlias), TypeError);
    }
  });

  it('detects tombstoned pins across object, nested metadata, and JSON-stringified shapes and merges cleanly', () => {
    for (const dead of [
      { is_deleted: true },
      { is_deleted: 'true' },
      { is_deleted: ' TRUE ' },
      { deleted_status: 'archived_404' },
      { deleted_status: 'deleted_404' },
      { deleted_status: 'deleted_410' },
      { deleted_status: ' DELETED_410 ' },
      { status: 'archived_404' },
      { status: 'deleted_404' },
      { status: 'deleted_410' },
      { status: ' ARCHIVED_404 ' },
      { metadata: { is_deleted: true } },
      { metadata: { deleted_status: 'deleted_404' } },
      { metadata: { status: 'deleted_404' } },
      { extra_meta: { status: 'deleted_410' } },
      { ump_metadata: { deleted_status: 'archived_404' } },
      { metadata: JSON.stringify({ is_deleted: true }) },
      { metadata: JSON.stringify(JSON.stringify({ deleted_status: 'archived_404' })) },
      JSON.stringify({ status: 'archived_404' })
    ]) {
      assert.equal(isPinTombstoned(dead), true, `Expected tombstoned for ${JSON.stringify(dead)}`);
    }
    for (const live of [
      null, undefined, '', '{broken-json', [], { is_deleted: false },
      { is_deleted: 'false', status: 'active' }, { metadata: { status: 'hydrated' } },
      { metadata: JSON.stringify({ is_deleted: false, status: 'ok' }) }
    ]) {
      assert.equal(isPinTombstoned(live), false, `Expected live for ${JSON.stringify(live)}`);
    }

    const prev = { save_count: 420, source: 'serp', nested: { k: 1 } };
    const ts1 = '2026-12-10T01:02:03.000Z';
    const ts2 = '2026-12-12T04:05:06.000Z';
    const merged = buildCanonicalTombstoneMetadata(prev, ts1);
    assert.deepEqual(merged, {
      save_count: 420,
      source: 'serp',
      nested: { k: 1 },
      is_deleted: true,
      deleted_status: 'archived_404',
      deleted_at: ts1
    });
    assert.equal('is_deleted' in prev, false, 'Must not mutate caller prevMeta');
    const restamped = buildCanonicalTombstoneMetadata(merged, ts2);
    assert.equal(restamped.deleted_at, ts1, 'Must preserve existing deleted_at timestamp');
    const fromJson = buildCanonicalTombstoneMetadata(JSON.stringify({ board_id: 'b1' }), ts2);
    assert.deepEqual(fromJson, { board_id: 'b1', is_deleted: true, deleted_status: 'archived_404', deleted_at: ts2 });
  });

  it('builds safe raw JSONB annotation SQL extractor ignoring non-string primitives with zero HTML pre-decoding', () => {
    const mockSql = createMockSql(() => []);
    const rawSql = RAW_JSONB_ANNOTATION_TERMS_SQL();
    assert.ok(rawSql.includes("WHEN jsonb_typeof(elem) = 'string' THEN elem #>> '{}'"));
    assert.ok(rawSql.includes("WHEN jsonb_typeof(elem) = 'object' AND jsonb_typeof(elem->'name') = 'string' THEN elem->>'name'"));
    assert.ok(rawSql.includes("ELSE NULL END AS term"));
    assert.ok(rawSql.includes("jsonb_array_elements(CASE WHEN jsonb_typeof(ump.visual_annotations) = 'array' THEN ump.visual_annotations ELSE '[]'::jsonb END) AS elem"));
    assert.equal(rawSql.includes('&amp;'), false);

    const customFrag = rawJsonbAnnotationTermsSql(mockSql, 'p.tags');
    assert.ok(customFrag.text.includes('jsonb_typeof(p.tags)'));
    const fallbackFrag = rawJsonbAnnotationTermsSql(null, 'p.tags');
    assert.equal(fallbackFrag.__sqlFrag, true);
    assert.equal(fallbackFrag.toString(), RAW_JSONB_ANNOTATION_TERMS_SQL('p.tags'));
    for (const badCol of ['', 'ump.visual_annotations; DROP TABLE x', 'ump.a -- x', '1bad']) {
      assert.throws(() => RAW_JSONB_ANNOTATION_TERMS_SQL(badCol), TypeError);
    }
  });

  it('normalizes visual-annotation tags for functional GIN index parity (exact entity decoding, ASCII-space trim, lowercase, non-slugification)', () => {
    assert.equal(normalizeAnnotationTagForGin("  Chef&rsquo;s Knife &amp; Board  "), 'chef\u2019s knife & board');
    assert.equal(normalizeAnnotationTagForGin('  One-Pot Pasta  '), 'one-pot pasta');
    assert.equal(normalizeAnnotationTagForGin({ name: ' &ldquo;Quick&rdquo; &lsquo;Bites&rsquo; &#39;A&#x27; &apos;B&apos; &quot;C&quot; &lt;3&gt;&nbsp;OK ' }), '\u201cquick\u201d \u2018bites\u2019 \'a\' \'b\' "c" <3> ok');
    // &amp; is replaced last so double-encoded &amp;rsquo; is decoded once to &rsquo; (never double-decoded)
    assert.equal(normalizeAnnotationTagForGin('Chef&amp;rsquo;s'), 'chef&rsquo;s');
    // Non-ASCII whitespace (e.g., \t or \u00A0) is NOT trimmed by ASCII-space TRIM (' '), matching PG16 TRIM(val)
    assert.equal(normalizeAnnotationTagForGin('\tTabbed Tag\t'), '\ttabbed tag\t');
    assert.equal(normalizeAnnotationTagForGin('   '), '');
    assert.equal(normalizeAnnotationTagForGin(null), '');
    assert.equal(normalizeAnnotationTagForGin(['bad']), '');
    assert.equal(normalizeAnnotationTagForGin(2026), '2026');

    const mockSql = createMockSql(() => []);
    const ginFrag = visualAnnotationHasTagGinSql(mockSql, "Chef&rsquo;s Knife &amp; Board");
    assert.ok(String(ginFrag.sql || ginFrag.text || '').includes('pae_extract_annotation_tags(ump.visual_annotations) @> ARRAY['));
    assert.deepEqual(ginFrag.values, ['chef\u2019s knife & board']);
    const fallbackGin = visualAnnotationHasTagGinSql(null, 'One-Pot Pasta', 'p.visual_annotations');
    assert.deepEqual([fallbackGin.__sqlFrag, fallbackGin.values], [true, ['one-pot pasta']]);
    assert.equal(String(visualAnnotationHasTagGinSql(null, '   ').text), 'FALSE');
    assert.throws(() => visualAnnotationHasTagGinSql(mockSql, 'ok', 'ump.va; DROP TABLE x'), TypeError);
  });
});

describe('63B. Interest Slug Single-Pass 3-Way Parity (S3-1 & S3-2)', () => {
  it('enforces Node <-> Browser parity across all 16 named entities, &trade;, smuggled &amp;/&#38;, and numeric boundaries', () => {
    const win = loadBrowserPae();
    const browserSlugify = win.PAE.slugifyInterestTerm;
    const browserDecode = win.PAE.decodeHtmlEntities;
    assert.equal(typeof browserSlugify, 'function');
    assert.equal(win.PAEFormatters.slugifyInterestTerm, browserSlugify);

    const cases = [
      // S3-1: &trade; -> U+2122 -> NFKD 'TM' -> 'tm'
      ['Acme&trade; Decor', 'acmetm-decor'],
      ['ACME&TRADE; Home', 'acmetm-home'],
      ['Brand&#8482; &amp; Co&#x2122;', 'brandtm-cotm'],
      // S3-2: smuggled single-pass anti-double-decode vectors
      ['&&&#97;mp;test', 'amp-test'],
      ['&amp&#59;test', 'amp-test'],
      ['&#38&#59;test', '38-test'],
      ['caf&amp;#233;', 'caf-233'],
      ['men&amp;#39;s fashion', 'men-39-s-fashion'],
      ['caf&#38;#233;', 'caf-233'],
      ['caf&#x26;#233;', 'caf-233'],
      ['men&#38;#39;s fashion', 'men-39-s-fashion'],
      ['&amp;trade; widget', 'trade-widget'],
      ['&&amp;test', 'test'],
      // All remaining named entities
      ['A&lt;B&gt;C&quot;D&apos;E&nbsp;F', 'a-b-c-de-f'],
      ['Women&rsquo;s &lsquo;Cozy&rsquo; &ldquo;Fall&rdquo; &ndash; 2026 &mdash; Look&hellip;', 'womens-cozy-fall-2026-look'],
      ['Studio &copy; 2026 &reg; Edition', 'studio-2026-edition'],
      // Numeric entities, leading zeros, boundaries, invalid/surrogates/overflows verbatim
      ['Caf&#00000233; D&#x000E9;cor', 'cafe-decor'],
      ['Men&#180;s &#x00B4;Style', 'mens-style'],
      ['Null &#0; and &#x0; stays', 'null-0-and-x0-stays'],
      ['Surrogate &#55296; &#57343; &#xD800; &#xDFFF; raw', 'surrogate-55296-57343-xd800-xdfff-raw'],
      ['Overflow &#1114112; &#999999999; &#x110000; raw', 'overflow-1114112-999999999-x110000-raw'],
      ['MaxValid &#1114111; &#x10FFFF; ok', 'maxvalid-ok'],
      ['Unknown &eacute; &foo; entity', 'unknown-eacute-foo-entity'],
      ['Trailing &', 'trailing'],
      ['', '']
    ];

    for (const [input, expected] of cases) {
      assert.equal(slugifyInterestTerm(input), expected, `Node slugify(${JSON.stringify(input)})`);
      assert.equal(browserSlugify(input), expected, `Browser slugify(${JSON.stringify(input)})`);
    }
    assert.equal(browserDecode('Acme&trade;'), 'Acme\u2122');
    assert.equal(browserDecode('&&&#97;mp;test'), '&&amp;test');
  });

  it('produces identical single-pass PG16 SQL across raw string, sql fragment, and null-sql callers', () => {
    const mockSql = createMockSql(() => []);
    const strFrag = interestSlugPgExprSql(mockSql, 't.raw_term');
    const objFrag = interestSlugPgExprSql(mockSql, mockSql`t.raw_term`);
    const nullFrag = interestSlugPgExprSql(null, 't.raw_term');

    assert.equal(strFrag.text, objFrag.text, 'Raw SQL and tagged fragment SQL must match byte-for-byte');
    assert.equal(strFrag.text, nullFrag.toString());
    assert.equal(objFrag.values.length, 0);
    assert.ok(strFrag.text.includes("POSITION('&' IN COALESCE(t.raw_term, '')) = 0"));
    assert.ok(strFrag.text.includes("'(&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);)|([^&]+|&)'"));
    assert.ok(strFrag.text.includes("WHEN '&trade;' THEN U&'\\2122'"));
    assert.equal(strFrag.text.includes('&(amp|#0*38|#x0*26);'), false, 'Legacy second-pass &amp; regex must be removed');
    assert.throws(() => interestSlugPgExprSql(null, mockSql`t.raw_term`), TypeError);
    assert.throws(() => interestSlugPgExprSql(mockSql, 't.raw_term; DROP TABLE x'), TypeError);
  });
});

describe('63C. Unified External FQDN + IDN Punycode Domain SSOT (Owner Override #3, S9-1, S9-2)', () => {
  it('enforces unified hostname extraction, IDN punycode, blocked pseudo-TLDs, and Pinterest-internal exclusions', () => {
    assert.equal(IMAGE_SIG_RE.test('0123456789abcdef0123456789abcdef'), true);
    assert.equal(normalizeWordLemma('berries'), 'berry');
    assert.equal(EXTERNAL_FQDN_SQL_REGEX, EXTERNAL_FQDN_REGEX_SOURCE);
    assert.equal(BLOCKED_TLD_SQL_REGEX, BLOCKED_TLD_REGEX_SOURCE);
    assert.equal(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, PINTEREST_INTERNAL_REGEX_SOURCE);
    assert.deepEqual(PLACEHOLDER_DOMAINS_SQL_LIST, PLACEHOLDER_DOMAIN_LIST);

    const validCases = [
      ['WWW.Example.COM.', 'example.com'],
      ['example.com:8080', 'example.com'],
      ['example.com.:8080', 'example.com'],
      ['https://user:pass@WWW.Example.COM.:8443/a/b?c=1#d', 'example.com'],
      ['user:pass@sub.example.co.uk:443/path?x@y#z', 'sub.example.co.uk'],
      ['example.xn--p1ai', 'example.xn--p1ai'],
      ['https://www.example.xn--p1ai.:443/page', 'example.xn--p1ai'],
      ['xn--bcher-kva.example.com', 'xn--bcher-kva.example.com'],
      ['xn--bcher-kva.xn--p1ai', 'xn--bcher-kva.xn--p1ai'],
      [`${'a'.repeat(63)}.com`, `${'a'.repeat(63)}.com`],
      [`example.xn--${'a'.repeat(59)}`, `example.xn--${'a'.repeat(59)}`],
      ['youtube.com', 'youtube.com'],
      ['https://www.amazon.com/dp/B0123', 'amazon.com'],
      ['etsy.com', 'etsy.com'],
      ['tiktok.com', 'tiktok.com'],
      ['facebook.com', 'facebook.com'],
      ['instagram.com', 'instagram.com'],
      ['amzn.to', 'amzn.to'],
      ['bit.ly', 'bit.ly']
    ];
    for (const [raw, expected] of validCases) {
      assert.equal(normalizeExternalDomain(raw), expected, `normalizeExternalDomain(${JSON.stringify(raw)})`);
      assert.equal(isPinterestInternalDomain(raw), false, `isPinterestInternalDomain(${JSON.stringify(raw)})`);
    }

    const pinterestInternalCases = [
      'pin.it', 'pin.it.', 'www.pin.it.', 'WWW.PIN.IT.:443/x', 'https://user:pass@pin.it.:443/abc?q=1#h',
      'pinterest.com', 'pinterest.com:443', 'pinterest.com.:443/pin/1', 'www.pinterest.co.uk.',
      'i.pinimg.com', 's-media-cache-ak0.pinimg.co.uk:443', 'pinterest.xn--p1ai'
    ];
    for (const raw of pinterestInternalCases) {
      assert.equal(isPinterestInternalDomain(raw), true, `Expected Pinterest internal: ${raw}`);
      assert.equal(normalizeExternalDomain(raw), '', `Expected rejected external: ${raw}`);
    }
    assert.equal(PINTEREST_INTERNAL_HOST_RE.test(extractCandidateHostname('WWW.PIN.IT.:443/x')), true);

    const rejectedInvalidCases = [
      '', '   ', 'localhost', 'sub.localhost', 'uploaded by user', 'organic', 'n/a', 'none', 'null', 'undefined',
      'my_blog.com', 'sub.my_blog.com', '-bad.com', 'bad-.com', 'bad..com', '.leading.com', 'singlelabel',
      '1.2.3.4', 'https://192.0.2.1/path', 'http://203.0.113.5:8080/x', 'http://127.0.0.1/',
      '[::1]', 'https://[::1]:8080/', 'example.com:badport', 'example.com:80:90',
      `${'a'.repeat(64)}.com`, `example.xn--${'a'.repeat(60)}`, 'example.xn--', 'example.xn--a', 'example.xn--a-',
      `${'a.'.repeat(126)}com`,
      'foo.local', 'foo.internal', 'foo.lan', 'foo.home', 'foo.corp',
      'foo.test', 'foo.example', 'foo.invalid', 'foo.arpa', 'foo.onion', 'foo.localhost'
    ];
    for (const raw of rejectedInvalidCases) {
      assert.equal(normalizeExternalDomain(raw), '', `Expected rejected invalid domain: ${JSON.stringify(raw)}`);
    }

    // Organic preservation when explicitly requested via normalizeCleanDomain
    assert.equal(normalizeCleanDomain('Uploaded by user', { preserveOrganic: true, strictFqdn: true, excludeInternal: true }), 'uploaded by user');

    // Browser pae-sanitize.js hasExternalHost parity via isTrueIdeaPin
    const win = loadBrowserPae();
    const ideaBase = { is_story_pin: true, story_pin_data: { id: 'sp1', page_count: 2 } };
    assert.equal(win.PAE.isTrueIdeaPin({ ...ideaBase, destination_url: 'https://user:pass@example.xn--p1ai.:443/p' }), false);
    assert.equal(win.PAE.isTrueIdeaPin({ ...ideaBase, domain: 'foo.local' }), true);
    assert.equal(win.PAE.isTrueIdeaPin({ ...ideaBase, domain: 'my_blog.com' }), true);
    assert.equal(win.PAE.isTrueIdeaPin({ ...ideaBase, domain: 'pin.it.' }), true);
    assert.equal(win.PAE.isTrueIdeaPin({ ...ideaBase, domain: '1.2.3.4' }), true);
  });

  it('builds safe PG16 canonical domain SQL expressions and WHERE predicates with fragment wrappers', () => {
    const mockSql = createMockSql(() => []);
    const canonExpr = canonicalExternalDomainSqlExpr('ump.clean_domain');
    assert.ok(canonExpr.includes('COALESCE(ump.clean_domain, \'\')'));
    assert.ok(canonExpr.includes("'^https?://'") && canonExpr.includes("'[/?#].*$'") && canonExpr.includes("'^.*@'"));
    assert.ok(canonExpr.includes("':[0-9]*$'") && canonExpr.includes("'\\.+$'") && canonExpr.includes("'^www\\.'"));

    const whereCol = eligibleExternalDomainWhereSql('sed.domain');
    const whereComposed = eligibleExternalDomainWhereSql(canonExpr);
    for (const w of [whereCol, whereComposed]) {
      assert.ok(w.includes('LENGTH(') && w.includes('<= 253'));
      assert.ok(w.includes(EXTERNAL_FQDN_SQL_REGEX));
      assert.ok(w.includes(BLOCKED_TLD_SQL_REGEX));
      assert.ok(w.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX));
      assert.ok(w.includes("'uploaded by user'"));
    }

    const canonFrag = canonicalExternalDomainSql(mockSql, 'ump.clean_domain');
    const whereFrag = eligibleExternalDomainSql(mockSql, 'sed.domain');
    const nullCanon = canonicalExternalDomainSql(null, 'ump.clean_domain');
    const nullWhere = eligibleExternalDomainSql(null, 'sed.domain');
    assert.equal(canonFrag.text, canonExpr);
    assert.equal(whereFrag.text, whereCol);
    assert.equal(nullCanon.__sqlFrag, true);
    assert.equal(nullCanon.toString(), canonExpr);
    assert.equal(nullWhere.__sqlFrag, true);
    assert.equal(nullWhere.toString(), whereCol);

    for (const bad of ['', 'ump.clean_domain; DROP TABLE x', 'd -- comment', 'd /* x */', '$1']) {
      assert.throws(() => canonicalExternalDomainSqlExpr(bad), TypeError);
      assert.throws(() => eligibleExternalDomainWhereSql(bad), TypeError);
    }
  });
});
