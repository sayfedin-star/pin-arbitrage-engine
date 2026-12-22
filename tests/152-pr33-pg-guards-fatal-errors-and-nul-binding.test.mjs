/**
 * tests/152-pr33-pg-guards-fatal-errors-and-nul-binding.test.mjs
 *
 * PR #33 Behavioral & Adversarial Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPs):
 *  1. L0 `pg-payload-guards.mjs` (all 10 exports: NUL/surrogate parity, varchar pair-safe clamp,
 *     smallint/int4/bigint/finite numeric clamps, strict UTC ISO/DATE calendar bounds, pin_id).
 *  2. P1-08: Expanded `isFatalPgSqlError` SQLSTATE & PG message classes with 0 transient/lock/HTTP overlap.
 *  3. P1-11: Centralized non-mutating O(N) `\u0000` sanitization across `sql`, `noRetry`, `tx`, `sp`,
 *     `unsafe`, `array`, `sql(rowObj)` + `BYTEA`/`jsonbParam`/fragment preservation & OID serializers.
 *  4. P1-09: `wire-sanitizer.mjs` `<= 253` hostname cap, pure ASCII `parsed.href`, `<= 2048` cap,
 *     and `Buffer.byteLength(res.slice(0, 1024), 'utf8') <= 1024` PG16 B-Tree immunity.
 *  5. P2-29 & P2-31: `utils.mjs` `toIsoOrNull` bounds + `taxonomy-manifest-planner.mjs` `jsonbParam`,
 *     pre-dedup NUL/surrogate stripping, and 0-third-party-dep static closure preservation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  stripPgNulBytes,
  stripPgNulAndLoneSurrogates,
  clampPgVarchar,
  clampPgSmallInt,
  clampPgInt4,
  clampPgBigInt,
  toFiniteNumberOr,
  toSafePgIsoTimestamp,
  toSafePgDate,
  isValidNumericPinId
} from '../src/domain/pg-payload-guards.mjs';
import {
  isFatalPgSqlError,
  isTransientPgConnectionError,
  isRetryablePgLockError,
  isStatementTimeoutError
} from '../src/db/retry.mjs';
import { attachTransactionBridge } from '../src/db/tx-bridge.mjs';
import {
  createSqlClient,
  jsonbParam,
  runInTx,
  runInSavepoint
} from '../src/db/client.mjs';
import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  formatPinterestBoardUrl
} from '../src/domain/wire-sanitizer.mjs';
import {
  sanitizeForJsonb,
  toIsoOrNull,
  jsonbParam as utilsJsonbParam
} from '../src/utils.mjs';
import {
  encodeHarvestManifestBounded,
  decodeHarvestManifest,
  saveHarvestManifestSnapshot,
  loadHarvestManifestSnapshot
} from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import { createMockSql, OID_3802_SYM } from './helpers/mock-harness.mjs';

describe('PR #33: L0 pg-payload-guards.mjs (All 10 Exports)', () => {
  it('stripPgNulBytes & stripPgNulAndLoneSurrogates are O(N), idempotent, and 100% parity-locked with sanitizeForJsonb', () => {
    assert.equal(stripPgNulBytes(null), '');
    assert.equal(stripPgNulBytes(undefined), '');
    const cleanCipher = 'enc:v1:deadbeef:cafebabe:1234567890';
    assert.equal(stripPgNulBytes(cleanCipher), cleanCipher);
    assert.equal(stripPgNulBytes('\u0000a\u0000b\u0000'), 'ab');
    assert.equal(stripPgNulBytes(12345), '12345');

    const bigNul = `${'x'.repeat(25_000)}\u0000${'y'.repeat(25_000)}`;
    assert.equal(stripPgNulBytes(bigNul).length, 50_000);

    const adversarialStrings = [
      '',
      'clean text',
      'hello 🔥 world 👨‍👩‍👧‍👦',
      'a\u0000b\u0000c',
      'a\\u0000b',
      'a\\u\\u00000000b',
      'a\\u\uD8000000b',
      'lead\uD800tail',
      'lead\uDC00tail',
      '\uDC00\uD800',
      '\uD800\u0000\uDC00',
      '\uD800\uD83D\uDE00\uDC00',
      `${'\\u'.repeat(2000)}${'0000'.repeat(2000)}`
    ];
    for (const s of adversarialStrings) {
      const cleaned = stripPgNulAndLoneSurrogates(s);
      assert.equal(cleaned, stripPgNulAndLoneSurrogates(cleaned), `Not idempotent on ${JSON.stringify(s.slice(0, 40))}`);
      assert.equal(cleaned, sanitizeForJsonb(s), `Diverged from sanitizeForJsonb on ${JSON.stringify(s.slice(0, 40))}`);
      assert.equal(cleaned.includes('\u0000'), false);
      assert.equal(cleaned.includes('\\u0000'), false);
    }
    assert.equal(stripPgNulAndLoneSurrogates(null), '');
    assert.equal(stripPgNulAndLoneSurrogates(undefined), '');
    assert.equal(stripPgNulAndLoneSurrogates('hello 🔥 world'), 'hello 🔥 world');
    assert.equal(stripPgNulAndLoneSurrogates('kw\uD800'), stripPgNulAndLoneSurrogates('kw\u0000'));
  });

  it('clampPgVarchar cleans NUL/surrogates, supports trim, and never synthesizes trailing lone high surrogates', () => {
    assert.equal(clampPgVarchar(null, 10), '');
    assert.equal(clampPgVarchar(undefined, 10), '');
    assert.equal(clampPgVarchar('  a\u0000bcde  ', 4, { trim: true }), 'abcd');
    assert.equal(clampPgVarchar(`${'a'.repeat(9)} bc`, 10, { trim: true }), 'a'.repeat(9));
    assert.equal(clampPgVarchar('  abc  ', 4, { trim: false }), '  ab');
    assert.equal(clampPgVarchar('🔥', 1), '');
    assert.equal(clampPgVarchar('a🔥', 2), 'a');
    assert.equal(clampPgVarchar('a🔥', 3), 'a🔥');
    assert.equal(clampPgVarchar('abc', 0), '');
    assert.equal(clampPgVarchar('abc', -5), '');
    const emojiClamp = clampPgVarchar('🔥'.repeat(150), 255);
    assert.ok(emojiClamp.length <= 255);
    assert.equal(emojiClamp, stripPgNulAndLoneSurrogates(emojiClamp));
  });

  it('clampPgSmallInt, clampPgInt4, clampPgBigInt & toFiniteNumberOr enforce exact PG bounds and reject toxic types', () => {
    for (const bad of [null, undefined, '', '   ', true, false, NaN, Infinity, -Infinity, {}, [], Symbol('x')]) {
      assert.equal(clampPgSmallInt(bad), null);
      assert.equal(clampPgSmallInt(bad, { fallback: 7 }), 7);
      assert.equal(clampPgInt4(bad), null);
      assert.equal(clampPgBigInt(bad), null);
      assert.equal(toFiniteNumberOr(bad, -1), -1);
    }

    assert.equal(clampPgSmallInt(12.9), 12);
    assert.equal(Object.is(clampPgSmallInt(-0.5), 0), true);
    assert.equal(clampPgSmallInt(-5), 0);
    assert.equal(clampPgSmallInt(-99999, { min: -99999 }), -32768);
    assert.equal(clampPgSmallInt(99999, { max: 99999 }), 32767);
    assert.equal(clampPgSmallInt(500, { min: 10, max: 100 }), 100);
    assert.equal(clampPgSmallInt(50000n, { max: 40000 }), 32767);

    assert.equal(clampPgInt4(3_000_000_000), 2147483647);
    assert.equal(clampPgInt4(-3_000_000_000, { min: -3_000_000_000 }), -2147483648);
    assert.equal(clampPgInt4('42.7'), 42);

    assert.equal(clampPgBigInt(1e21), Number.MAX_SAFE_INTEGER);
    assert.equal(String(clampPgBigInt(1e21)).includes('e+'), false);
    assert.equal(clampPgBigInt('1e+21'), Number.MAX_SAFE_INTEGER);
    assert.equal(clampPgBigInt(-1e21, { min: -1e21 }), -Number.MAX_SAFE_INTEGER);
    assert.equal(clampPgBigInt(10n ** 40n), Number.MAX_SAFE_INTEGER);

    assert.equal(toFiniteNumberOr('12.34', 0, { min: 0, max: 10 }), 10);
    assert.equal(toFiniteNumberOr(-5000, 0, { min: 0, max: 999.99 }), 0);
    assert.equal(Object.is(toFiniteNumberOr(-0, 1), 0), true);
  });

  it('toSafePgIsoTimestamp, toSafePgDate & isValidNumericPinId reject calendar rollovers, extreme years & malformed IDs', () => {
    assert.equal(toSafePgIsoTimestamp(new Date('2026-03-15T10:20:30.000Z')), '2026-03-15T10:20:30.000Z');
    assert.equal(toSafePgIsoTimestamp(0), '1970-01-01T00:00:00.000Z');
    assert.equal(toSafePgIsoTimestamp(1_700_000_000), '2023-11-14T22:13:20.000Z');
    assert.equal(toSafePgIsoTimestamp(1_700_000_000_000), '2023-11-14T22:13:20.000Z');
    assert.equal(toSafePgIsoTimestamp('1700000000'), '2023-11-14T22:13:20.000Z');
    assert.equal(toSafePgIsoTimestamp('2024-02-29T00:00:00Z'), '2024-02-29T00:00:00.000Z');
    assert.equal(toSafePgIsoTimestamp('2026-01-15 12:30:00+02:00'), '2026-01-15T10:30:00.000Z');
    assert.equal(toSafePgIsoTimestamp('2025-05-14 18:22:10 UTC'), '2025-05-14T18:22:10.000Z');
    assert.equal(toSafePgIsoTimestamp('2025-05-14 18:22:10 +0000'), '2025-05-14T18:22:10.000Z');
    assert.equal(toSafePgIsoTimestamp('Mon, 15 Jan 2026 12:00:00 GMT'), '2026-01-15T12:00:00.000Z');
    assert.equal(toSafePgIsoTimestamp('Tue, 14 May 2024 18:22:10 +0000 (UTC)'), '2024-05-14T18:22:10.000Z');
    assert.equal(toSafePgIsoTimestamp('Jan 15, 2026'), '2026-01-15T00:00:00.000Z');

    for (const badTs of [
      null, undefined, true, false, {}, [], NaN, Infinity, -Infinity,
      '2026-02-31', '2026-02-31T00:00:00Z', '2026-02-29', '2026-04-31T12:00:00Z',
      'Sat, 31 Feb 2026 12:00:00 GMT', 'Feb 31, 2026', '2026/02/31',
      '0099-01-01T00:00:00Z', '0085-06-15T00:00:00Z', '15 Jun 0085', '0085/06/15',
      '-000001-01-01T00:00:00Z', '+275760-09-13T00:00:00Z',
      '1969-12-31T23:59:59Z', '2101-01-01T00:00:00Z',
      new Date(-8.64e15), new Date(8.64e15), new Date('invalid')
    ]) {
      assert.equal(toSafePgIsoTimestamp(badTs), null, `Expected null for timestamp ${String(badTs)}`);
    }
    assert.equal(toSafePgIsoTimestamp('0099-01-01T00:00:00Z', { minYear: 1, maxYear: 9999 }), '0099-01-01T00:00:00.000Z');
    assert.equal(toSafePgIsoTimestamp('1984-12-31T00:00:00Z', { minYear: 1985, maxYear: 2100 }), null);
    assert.equal(toSafePgIsoTimestamp('1985-01-01T00:00:00Z', { minYear: 1985, maxYear: 2100 }), '1985-01-01T00:00:00.000Z');

    assert.equal(toSafePgDate('2026-02-28'), '2026-02-28');
    assert.equal(toSafePgDate('2024-02-29'), '2024-02-29');
    assert.equal(toSafePgDate('2026-05-10T18:00:00Z'), '2026-05-10');
    assert.equal(toSafePgDate(new Date('2026-05-10T18:00:00Z')), '2026-05-10');
    for (const badDate of [
      null, undefined, true, 1700000000000, {},
      '0099-01-01', '0099-01-01T00:00:00Z', '0085-06-15T00:00:00Z',
      '2026-02-31', '2026-02-29', '9999-99-99', '2026-02-28garbage',
      '2026-02-31T12:00:00Z', '1969-12-31', '2101-01-01', '-000001-01-01'
    ]) {
      assert.equal(toSafePgDate(badDate), null, `Expected null for date ${String(badDate)}`);
    }

    assert.equal(isValidNumericPinId('1234567890'), true);
    assert.equal(isValidNumericPinId('1'.repeat(30)), true);
    for (const badId of ['', '123456789', '1'.repeat(31), ' 1234567890 ', '12345abcde', 1234567890, null, undefined]) {
      assert.equal(isValidNumericPinId(badId), false);
    }
  });
});

describe('PR #33 P1-08: Expanded isFatalPgSqlError Classifier & Disjointness', () => {
  it('classifies all fatal SQLSTATE classes & PG B-Tree/cardinality messages with 0 overlap against transient/lock/HTTP codes', () => {
    for (const code of [
      '0A000', '21000', '22001', '22003', '22007', '22008', '22021', '22P02',
      '23502', '23503', '23505', '23514', '25P02', '28000', '28P01',
      '3D000', '3F000', '42601', '42P01', '42703', '44000', '54000', '54001', '54011'
    ]) {
      const err = Object.assign(new Error('pg error'), { code });
      assert.equal(isFatalPgSqlError(err), true, `Expected ${code} to be fatal`);
      assert.equal(isTransientPgConnectionError(err), false, `${code} must not overlap transient`);
      assert.equal(isRetryablePgLockError(err), false, `${code} must not overlap lock retry`);
      assert.equal(isStatementTimeoutError(err), false, `${code} must not overlap timeout`);
    }

    for (const msg of [
      'index row size 3072 exceeds btree version 4 maximum 2704 for index "idx_ump_dest_url_prefix"',
      'index row requires 9000 bytes, maximum size is 8191',
      'ON CONFLICT DO UPDATE command cannot affect row a second time',
      'invalid input syntax for type uuid',
      'column "missing" does not exist',
      'relation "missing" does not exist'
    ]) {
      assert.equal(isFatalPgSqlError(new Error(msg)), true, `Expected message to be fatal: ${msg}`);
    }

    for (const nonFatal of [
      '53300', '53400', '08006', '08001', '08003', '08004', '57P01', '57P02', '57P03',
      '40P01', '55P03', '40001', '57014', 'CONNECTION_CLOSED', 'ECONNRESET',
      '429', '422', '404', '500', '503'
    ]) {
      assert.equal(isFatalPgSqlError({ code: nonFatal, message: 'non-fatal' }), false, `${nonFatal} must NOT be fatal`);
    }
  });
});

describe('PR #33 P1-11: Centralized Driver-Level NUL Byte Binding Sanitization', () => {
  it('strips \\u0000 across sql, noRetry, tx, sp, unsafe, array & sql(rowObj) without mutating inputs or touching BYTEA/jsonbParam', async () => {
    const rawMock = createMockSql(() => [{ ok: true }]);
    const arrayCalls = [];
    rawMock.array = (arr, type) => {
      arrayCalls.push({ arr, type });
      return { __mockArray: true, arr, type };
    };
    const sql = attachTransactionBridge(rawMock);

    const dirtyArr = ['a\u0000b', ['c\u0000d', 'ok']];
    const cleanArr = ['clean1', 'clean2'];
    const cleanCipher = 'enc:v1:abc:def:123';
    const rawBin = Buffer.from([0x00, 0x01, 0x00, 0x7f]);
    const rawU8 = new Uint8Array([0, 2, 0, 4]);
    const rowObj = { type: 'search\u0000', title: 'hi\u0000', tags: ['t\u00001'], bin: rawBin };
    const frag = sql`AND note = ${'frag\u0000ok'}`;

    await sql`SELECT ${'root\u0000val'}, ${dirtyArr}, ${cleanArr}, ${cleanCipher}, ${rawBin}, ${rawU8}, ${jsonbParam(sql, { k: 'j\u0000v' })}, ${frag}, ${42}, ${true}, ${null}`;
    const rootCall = rawMock.calls.at(-1);
    assert.equal(rootCall.values[0], 'rootval');
    assert.deepEqual(rootCall.values[1], ['ab', ['cd', 'ok']]);
    assert.equal(rootCall.values[2], cleanArr, 'Clean array must pass through without allocation');
    assert.equal(rootCall.values[3], cleanCipher, 'enc:v1 string must pass through without allocation');
    assert.equal(rootCall.values[4], rawBin, 'Buffer with 0x00 bytes must remain untouched');
    assert.deepEqual([...rootCall.values[4]], [0, 1, 0, 127]);
    assert.equal(rootCall.values[5], rawU8, 'Uint8Array with 0x00 bytes must remain untouched');
    assert.equal(rootCall.values[6], '{"k":"jv"}');
    assert.equal(rootCall.values[7], 'fragok');
    assert.deepEqual(rootCall.values.slice(8), [42, true, null]);

    // Caller's original arrays/objects must NEVER be mutated
    assert.deepEqual(dirtyArr, ['a\u0000b', ['c\u0000d', 'ok']]);

    // sql.noRetry, sql.unsafe, sql.noRetry.unsafe, sql.array, sql(rowObj)
    await sql.noRetry`SELECT ${'nr\u0000val'}, ${['n\u00001']}`;
    assert.deepEqual(rawMock.calls.at(-1).values, ['nrval', ['n1']]);

    const unsafeParams = ['u\u00001', ['u\u00002'], rawBin];
    await sql.unsafe('SELECT $1, $2, $3', unsafeParams);
    assert.deepEqual(rawMock.calls.at(-1).values.slice(0, 2), ['u1', ['u2']]);
    assert.equal(rawMock.calls.at(-1).values[2], rawBin);
    assert.equal(unsafeParams[0], 'u\u00001', 'Caller unsafe params array must not be mutated');

    await sql.noRetry.unsafe('SELECT $1', ['nru\u00001']);
    assert.deepEqual(rawMock.calls.at(-1).values, ['nru1']);

    const arrArg = ['ar\u00001', ['ar\u00002']];
    sql.array(arrArg, 25);
    assert.deepEqual(arrayCalls.at(-1), { arr: ['ar1', ['ar2']], type: 25 });
    assert.equal(arrArg[0], 'ar\u00001', 'Caller sql.array input must not be mutated');

    const rowFrag = sql(rowObj);
    assert.equal(rowFrag.values[0].type, 'search');
    assert.equal(rowFrag.values[0].title, 'hi');
    assert.deepEqual(rowFrag.values[0].tags, ['t1']);
    assert.equal(rowFrag.values[0].bin, rawBin);
    assert.equal(rowObj.title, 'hi\u0000', 'Caller rowObj must not be mutated');

    // tx & nested savepoint sp
    await runInTx(sql, async (tx) => {
      await tx`SELECT ${'tx\u0000val'}, ${['tx\u0000arr']}, ${jsonbParam(tx, { x: 't\u0000x' })}`;
      assert.deepEqual(rawMock.calls.at(-1).values, ['txval', ['txarr'], '{"x":"tx"}']);
      await tx.unsafe('SELECT $1', ['txu\u00001']);
      assert.deepEqual(rawMock.calls.at(-1).values, ['txu1']);

      await runInSavepoint(tx, 'sp_nul_test', async (sp) => {
        await sp`SELECT ${'sp\u0000val'}, ${['sp\u0000arr']}`;
        assert.deepEqual(rawMock.calls.at(-1).values, ['spval', ['sparr']]);
        await sp.unsafe('SELECT $1', ['spu\u00001']);
        assert.deepEqual(rawMock.calls.at(-1).values, ['spu1']);
      });
    });

    // Real postgres.js client options register text/varchar/bpchar serializers without touching bytea/json
    const pgClient = createSqlClient('postgres://127.0.0.1:5432/pae_test', { max: 1 });
    try {
      for (const oid of [25, 1043, 1042]) {
        assert.equal(typeof pgClient.options.serializers[oid], 'function');
        assert.equal(pgClient.options.serializers[oid]('a\u0000b'), 'ab');
        assert.equal(pgClient.options.parsers[oid], undefined);
      }
      assert.equal(pgClient.options.types.json.to, 3802);
      const pgArrParam = pgClient.array(['p\u00001', ['p\u00002']]);
      assert.deepEqual(pgArrParam.value, ['p1', ['p2']]);
    } finally {
      await pgClient.end({ timeout: 0 });
    }
  });
});

describe('PR #33 P1-09: wire-sanitizer.mjs Hostname Cap & Pure-ASCII PG16 B-Tree Safety', () => {
  it('rejects hostnames > 253 chars and returns pure-ASCII <= 2048 URLs guaranteed <= 1024 B on LEFT(1024)', () => {
    const longHost = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example.com`;
    assert.ok(longHost.length > 253);
    assert.equal(sanitizeDestinationUrl(`https://${longHost}/page`), '');
    assert.equal(sanitizeHttpUrl(`https://${longHost}/page`), '');
    const longPinHost = `${'sub.'.repeat(65)}pinterest.com`;
    assert.equal(sanitizeDestinationUrl(`//${longPinHost}/pin/123/`), '');
    assert.equal(sanitizeHttpUrl(`//${longPinHost}/pin/123/`), '');
    assert.equal(formatPinterestBoardUrl(`https://${longPinHost}/u/b/`), '');

    // Preserves clean URLs & existing casing/slash expectations
    assert.equal(sanitizeDestinationUrl('https://chef.example.com'), 'https://chef.example.com');
    assert.equal(sanitizeDestinationUrl('https://chef.example.com/'), 'https://chef.example.com/');
    assert.equal(sanitizeHttpUrl('HTTPS://Example.COM/recipe'), 'HTTPS://Example.COM/recipe');

    // Unicode / 4-byte emoji URLs -> pure ASCII percent-encoded, <= 2048, no split %XX
    const emojiUrl = `https://pr33.example.com/${'🔥'.repeat(1100)}`;
    const safeEmoji = sanitizeDestinationUrl(emojiUrl);
    assert.ok(safeEmoji.startsWith('https://pr33.example.com/%F0%9F%94%A5'));
    assert.ok(safeEmoji.length > 1024 && safeEmoji.length <= 2048);
    assert.equal(/^[\x20-\x7E]+$/.test(safeEmoji), true, 'Must be 100% pure ASCII');
    assert.ok(Buffer.byteLength(safeEmoji.slice(0, 1024), 'utf8') <= 1024);
    assert.equal(/%(?:[0-9A-F]?)$/.test(safeEmoji), false, 'Must never end in a truncated percent escape');
    assert.equal(new URL(safeEmoji).hostname, 'pr33.example.com');

    const idnUrl = 'https://日本語.jp/パス?q=🚀';
    const safeIdn = sanitizeDestinationUrl(idnUrl);
    assert.equal(safeIdn, 'https://xn--wgv71a119e.jp/%E3%83%91%E3%82%B9?q=%F0%9F%9A%80');
    assert.equal(/^[\x20-\x7E]+$/.test(safeIdn), true);

    // P2 #1(a): Multi-byte UTF-8 %XX truncation safety across every split boundary + dangling %%20
    for (const pad of [2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026, 2027]) {
      const cut4 = sanitizeDestinationUrl(`https://example.com/${'a'.repeat(pad)}🔥`);
      assert.ok(cut4.length <= 2048);
      assert.doesNotThrow(() => decodeURIComponent(cut4), `4-byte UTF-8 cut at pad=${pad} broke decodeURIComponent`);
      const cut3 = sanitizeDestinationUrl(`https://example.com/${'a'.repeat(pad)}あ`);
      assert.ok(cut3.length <= 2048);
      assert.doesNotThrow(() => decodeURIComponent(cut3), `3-byte UTF-8 cut at pad=${pad} broke decodeURIComponent`);
    }
    const exactSplit = sanitizeDestinationUrl(`https://example.com/${'a'.repeat(2025)}🔥`);
    assert.equal(exactSplit, `https://example.com/${'a'.repeat(2025)}`);
    assert.doesNotThrow(() => decodeURIComponent(exactSplit));
    const dblPct = sanitizeDestinationUrl(`https://example.com/${'a'.repeat(2025)}%%20tail`);
    assert.equal(dblPct, `https://example.com/${'a'.repeat(2025)}`);
    assert.doesNotThrow(() => decodeURIComponent(dblPct));

    // P2 #1(b): sanitizeHttpUrl relative paths (pinterestBase & allowRelative) strip surrogates, ASCII-encode, cap <= 2048 & block smuggling
    const pinBaseEmoji = sanitizeHttpUrl(`/ideas/${'🔥'.repeat(600)}`, { pinterestBase: true });
    assert.ok(pinBaseEmoji.startsWith('https://www.pinterest.com/ideas/%F0%9F%94%A5') && pinBaseEmoji.length <= 2048);
    assert.equal(/^[\x20-\x7E]+$/.test(pinBaseEmoji), true);
    assert.doesNotThrow(() => decodeURIComponent(pinBaseEmoji));
    assert.equal(sanitizeHttpUrl('/ideas/boho\uD800/123/', { pinterestBase: true }), 'https://www.pinterest.com/ideas/boho/123/');
    assert.equal(sanitizeHttpUrl('/chef/boho\uD800/café/?q=🚀', { allowRelative: true }), '/chef/boho/caf%C3%A9/?q=%F0%9F%9A%80');
    const relLong = sanitizeHttpUrl(`/${'a'.repeat(2044)}🔥`, { allowRelative: true });
    assert.equal(relLong, `/${'a'.repeat(2044)}`);
    assert.doesNotThrow(() => decodeURIComponent(relLong));
    assert.equal(sanitizeHttpUrl('/\uD800/evil.com', { allowRelative: true }), '');
    assert.equal(sanitizeHttpUrl('/\uD800/evil.com', { pinterestBase: true }), '');

    // Huge userinfo exceeding 2048 must be rejected cleanly
    assert.equal(sanitizeDestinationUrl(`https://user:${'p'.repeat(2100)}@example.com/x`), '');
  });
});

describe('PR #33 P2-29 & P2-31: utils.mjs toIsoOrNull & taxonomy-manifest-planner.mjs', () => {
  it('hardens toIsoOrNull against extreme years & calendar rollovers and shares canonical jsonbParam', () => {
    assert.equal(jsonbParam, utilsJsonbParam);
    assert.equal(toIsoOrNull('2026-03-15T10:00:00Z'), '2026-03-15T10:00:00.000Z');
    assert.equal(toIsoOrNull('-000001-01-01T00:00:00Z'), null);
    assert.equal(toIsoOrNull('+275760-09-13T00:00:00Z'), null);
    assert.equal(toIsoOrNull('2026-02-31'), null);
    assert.equal(toIsoOrNull('2026-02-29'), null);
    assert.equal(toIsoOrNull(new Date(-8.64e15)), null);
    assert.equal(toIsoOrNull(new Date(8.64e15)), null);
  });

  it('sanitizes & dedups NUL/surrogates via jsonbParam in taxonomy-manifest-planner while keeping 0 third-party imports', async () => {
    const closure = inspectStaticImportClosure('scripts/lib/taxonomy-manifest-planner.mjs', process.cwd());
    assert.equal(closure.ok, true, `Expected 0 third-party imports: ${JSON.stringify(closure)}`);
    assert.equal(closure.bareThirdPartySpecifiers.length, 0);

    const enc = encodeHarvestManifestBounded([
      { slug: 'boho\u0000-decor\uD800', term: 'Boho \u0000 Decor \uDC00' },
      { slug: 'boho-decor', term: 'Duplicate After Clean' }
    ], { maxBytes: 4096 });
    assert.equal(enc.dbFallback, false);
    assert.deepEqual(decodeHarvestManifest(enc.manifestGzB64), [
      { slug: 'boho-decor', term: 'Boho  Decor' }
    ]);

    let storedPayload = null;
    const mockSql = createMockSql((q, vals) => {
      if (q.includes('INSERT INTO trends_cache')) {
        storedPayload = JSON.parse(vals[3]);
        return [];
      }
      if (q.includes('SELECT payload FROM trends_cache')) {
        return storedPayload ? [{ payload: storedPayload }] : [];
      }
      return [];
    });
    const origJson = mockSql.json;
    let jsonCalledWith = null;
    mockSql.json = (v) => {
      jsonCalledWith = v;
      return origJson(v);
    };

    const saved = await saveHarvestManifestSnapshot(mockSql, {
      key: `manifest:\u0000${'k'.repeat(300)}`,
      country: 'US',
      mode: 'cluster\u0000_sync\uD800',
      items: [
        { slug: 'pr33\u0000-slug-\uD800', term: 'PR33 \u0000 Term \uDC00' },
        { slug: 'pr33-slug-', term: 'Duplicate After Strip' }
      ]
    });
    assert.equal(saved.saved, true);
    assert.equal(saved.count, 1);
    assert.equal(saved.key.length, 255);
    assert.equal(saved.key.includes('\u0000'), false);
    assert.ok(jsonCalledWith && jsonCalledWith.mode === 'cluster_sync');
    assert.equal(mockSql.calls[0].paramOids[3], 3802, 'Payload must bind via OID 3802 jsonbParam');
    assert.equal(OID_3802_SYM !== undefined, true);

    const loaded = await loadHarvestManifestSnapshot(mockSql, { key: saved.key, country: 'US' });
    assert.deepEqual(loaded, [{ slug: 'pr33-slug-', term: 'PR33  Term' }]);
  });
});
