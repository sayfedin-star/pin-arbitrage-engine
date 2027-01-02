/**
 * tests/285-h5-uuid-and-lease-ssot.test.mjs
 *
 * Wave 2 Regression Suite (H5 UUID Validator SSOT + Contract #7 Unified Keyword Lease SSOT):
 *  1. `RFC4122_UUID_RE`, `isValidUuid`, `assertValidUuid` edge cases
 *  2. Unified `releaseKeywordCrawlLease` strict `TypeError`, nullable vs scoped `workspaceId`,
 *     invalid `keywordId` guard, transient retry vs in-tx single-attempt, fatal PG rethrow
 *  3. `scripts/lib/keyword-velocity-db.mjs` no longer exports `releaseKeywordCrawlLease`
 *  4. Consumer integration across `serp-crawler`, `seed-drain-lease`,
 *     `cluster-intel-seeds-queue`, and `cluster-intel-staging`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { RFC4122_UUID_RE, isValidUuid, assertValidUuid } from '../src/lib/validators.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { releaseKeywordCrawlLease } from '../src/modules/keywords/serp-crawler-dual.mjs';
import {
  parseOptionalLeaseUuid,
  claimClusterSeedDispatchLeasesTx
} from '../src/modules/related-pins/seed-drain-lease.mjs';
import { parseDispatchLeaseToken } from '../scripts/lib/cluster-intel-seeds-queue.mjs';
import { finalizeRelatedSeedStatuses } from '../scripts/lib/cluster-intel-staging.mjs';
import * as keywordVelocityDb from '../scripts/lib/keyword-velocity-db.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const VALID_V1 = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const VALID_V4 = '550e8400-e29b-41d4-a716-446655440000';
const VALID_V5 = '886313e1-3b8a-5372-9b90-0c9aee199e5d';
const INVALID_NIL = '00000000-0000-0000-0000-000000000000';
const INVALID_V6 = '1ef00000-0000-6000-8000-000000000000';
const INVALID_VARIANT = '550e8400-e29b-41d4-7716-446655440000';

function makePgErr(code, msg = 'pg error') {
  return Object.assign(new Error(msg), { code, sqlState: code });
}

describe('H5 RFC-4122 UUID Validator SSOT', () => {
  it('validates v1-v5 UUIDs (trimmed, case-insensitive) and rejects malformed/non-RFC4122 inputs', () => {
    for (const ok of [VALID_V1, VALID_V4, VALID_V4.toUpperCase(), `  ${VALID_V5}  `]) {
      const trimmed = ok.trim();
      assert.equal(RFC4122_UUID_RE.test(trimmed), true, `Expected regex match for ${trimmed}`);
      assert.equal(isValidUuid(ok), true, `Expected isValidUuid=true for ${JSON.stringify(ok)}`);
      assert.equal(assertValidUuid(ok, 'tok'), trimmed);
    }

    for (const bad of [
      INVALID_NIL, INVALID_V6, INVALID_VARIANT,
      '', '   ', 'not-a-uuid', `${VALID_V4}:extra`, `prefix:${VALID_V4}`,
      null, undefined, 42, {}, [VALID_V4]
    ]) {
      assert.equal(isValidUuid(bad), false, `Expected isValidUuid=false for ${JSON.stringify(bad)}`);
      assert.throws(
        () => assertValidUuid(bad, 'leaseTok'),
        (err) => err instanceof TypeError && /leaseTok/.test(err.message),
        `Expected TypeError mentioning label for ${JSON.stringify(bad)}`
      );
    }
  });
});

describe('Contract #7 Unified releaseKeywordCrawlLease SSOT', () => {
  it('removes duplicate releaseKeywordCrawlLease export from scripts/lib/keyword-velocity-db.mjs', () => {
    assert.equal('releaseKeywordCrawlLease' in keywordVelocityDb, false);
    assert.equal(keywordVelocityDb.releaseKeywordCrawlLease, undefined);
  });

  it('throws TypeError with 0 SQL calls on invalid/missing effectiveToken and returns false on invalid keywordId', async () => {
    const sql = createMockSql(() => []);
    for (const bad of [undefined, null, '', '   ', INVALID_NIL, INVALID_V6, INVALID_VARIANT, 123, {}]) {
      await assert.rejects(
        () => releaseKeywordCrawlLease(sql, { workspaceId: 1, keywordId: 77, effectiveToken: bad }),
        (err) => err instanceof TypeError && /effectiveToken/.test(err.message)
      );
    }
    await assert.rejects(() => releaseKeywordCrawlLease(sql), (err) => err instanceof TypeError);
    assert.equal(sql.calls.length, 0);

    const tok = crypto.randomUUID();
    for (const badKid of [undefined, null, 0, -5, 1.5, 'abc', '']) {
      assert.equal(await releaseKeywordCrawlLease(sql, { workspaceId: 1, keywordId: badKid, effectiveToken: tok }), false);
    }
    assert.equal(await releaseKeywordCrawlLease(null, { workspaceId: 1, keywordId: 77, effectiveToken: tok }), false);
    assert.equal(sql.calls.length, 0);
  });

  it('supports nullable workspaceId vs scoped positive int workspaceId and prefers sql.noRetry', async () => {
    const innerCalls = [];
    const innerNoRetry = async (strings, ...vals) => {
      innerCalls.push({ sql: strings.join('?'), values: vals });
      return [];
    };
    const outerSql = createMockSql(() => { throw new Error('outer sql should not be called'); });
    outerSql.noRetry = innerNoRetry;

    const tok = VALID_V4.toUpperCase();
    assert.equal(await releaseKeywordCrawlLease(outerSql, { keywordId: 88, effectiveToken: ` ${tok} ` }), true);
    assert.equal(await releaseKeywordCrawlLease(outerSql, { workspaceId: 0, keywordId: '88', effectiveToken: VALID_V4 }), true);
    assert.equal(await releaseKeywordCrawlLease(outerSql, { workspaceId: 7, keywordId: 88, effectiveToken: VALID_V4 }), true);
    assert.equal(outerSql.calls.length, 0);
    assert.equal(innerCalls.length, 3);
    assert.deepEqual(innerCalls[0].values, [88, tok, null, null]);
    assert.deepEqual(innerCalls[1].values, [88, VALID_V4, null, null]);
    assert.deepEqual(innerCalls[2].values, [88, VALID_V4, 7, 7]);
    assert.match(innerCalls[0].sql, /\?\:\:int IS NULL OR workspace_id = \?/i);
  });

  it('retries transient errors outside tx, skips retry inside tx, and rethrows fatal PG SQLSTATEs immediately', async () => {
    const tok = crypto.randomUUID();

    // Transient error succeeds on retry #2
    let transientAttempt = 0;
    const recoverSql = createMockSql(() => {
      transientAttempt += 1;
      if (transientAttempt === 1) throw makePgErr('ECONNRESET', 'connection reset');
      return [];
    });
    assert.equal(await releaseKeywordCrawlLease(recoverSql, { workspaceId: 2, keywordId: 12, effectiveToken: tok }), true);
    assert.equal(transientAttempt, 2, 'Transient connection error outside tx must retry and recover');

    // Inside transaction (`savepoint` without `begin`): executes directly with NO retry
    let txAttempt = 0;
    const txSql = createMockSql(() => {
      txAttempt += 1;
      throw makePgErr('ECONNRESET', 'connection reset inside tx');
    });
    txSql.begin = undefined;
    txSql.savepoint = async (_name, fn) => fn(txSql);
    assert.equal(await releaseKeywordCrawlLease(txSql, { workspaceId: 2, keywordId: 12, effectiveToken: tok }), false);
    assert.equal(txAttempt, 1, 'Inside-tx lease release must execute directly without retrying');

    // Fatal PG SQLSTATE rethrows immediately (1 attempt)
    for (const code of ['22P02', '42703', '25P02']) {
      let fatalAttempt = 0;
      const fatalSql = createMockSql(() => {
        fatalAttempt += 1;
        throw makePgErr(code, `fatal ${code}`);
      });
      await assert.rejects(
        () => releaseKeywordCrawlLease(fatalSql, { workspaceId: 2, keywordId: 12, effectiveToken: tok }),
        (err) => err?.code === code
      );
      assert.equal(fatalAttempt, 1, `Fatal PG SQLSTATE ${code} must rethrow immediately without retry`);
    }
  });
});

describe('H5 Consumer Integration (serp-crawler, seed-drain-lease, queue, staging)', () => {
  it('enforces RFC-4122 UUIDs in crawlKeywordSERP (rejects nil/v6, accepts trimmed valid UUID)', async () => {
    const baseMock = () => createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 10, keyword: 'test', target_pin_count: 25, metadata: {} }];
      if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) return [];
      return [];
    });

    const badSql = baseMock();
    await crawlKeywordSERP(badSql, 10, { workspaceId: 1, force: true, cookie: '', lease_token: INVALID_NIL });
    const badAcq = badSql.calls.find((c) => /INSERT INTO workspace_keywords/i.test(c.sql));
    assert.match(String(badAcq.values[2]), RFC4122_UUID_RE);
    assert.notEqual(String(badAcq.values[2]), INVALID_NIL);
    assert.match(badAcq.sql, /INTERVAL '90 seconds'/i, 'Invalid caller token must fall back to fresh 90s token');

    const okSql = baseMock();
    await crawlKeywordSERP(okSql, 10, { workspaceId: 1, force: true, cookie: '', lease_token: `  ${VALID_V4}  ` });
    const okAcq = okSql.calls.find((c) => /INSERT INTO workspace_keywords/i.test(c.sql));
    assert.equal(okAcq.values[2], VALID_V4);
    assert.match(okAcq.sql, /INTERVAL '15 minutes'/i);
  });

  it('validates & lowercases UUIDs in seed-drain-lease, cluster-intel-seeds-queue, and cluster-intel-staging', async () => {
    // seed-drain-lease
    assert.equal(parseOptionalLeaseUuid(`  ${VALID_V4.toUpperCase()}  `), VALID_V4);
    assert.equal(parseOptionalLeaseUuid(INVALID_NIL), null);
    assert.equal(parseOptionalLeaseUuid(INVALID_V6), null);
    assert.equal(parseOptionalLeaseUuid(INVALID_VARIANT), null);
    assert.equal(parseOptionalLeaseUuid(12345), null);

    const leaseTx = createMockSql(() => [{ pin_id: '1234567890123' }]);
    await assert.rejects(
      () => claimClusterSeedDispatchLeasesTx(leaseTx, { pinIds: ['1234567890123'], dispatchLeaseToken: INVALID_NIL }),
      (err) => err instanceof TypeError && /dispatchLeaseToken/.test(err.message)
    );
    assert.equal(leaseTx.calls.length, 0);
    const claimed = await claimClusterSeedDispatchLeasesTx(leaseTx, {
      pinIds: ['1234567890123'],
      dispatchLeaseToken: ` ${VALID_V5.toUpperCase()} `
    });
    assert.deepEqual(claimed, ['1234567890123']);
    assert.equal(leaseTx.calls[0].values[1], VALID_V5);

    // cluster-intel-seeds-queue
    assert.equal(parseDispatchLeaseToken(` ${VALID_V1.toUpperCase()} `, [], {}), VALID_V1);
    assert.equal(parseDispatchLeaseToken(null, ['node', 'script', `--dispatch-lease-token=${VALID_V4.toUpperCase()}`], {}), VALID_V4);
    assert.equal(parseDispatchLeaseToken(null, [], { DISPATCH_LEASE_TOKEN: ` ${VALID_V5.toUpperCase()} ` }), VALID_V5);
    for (const bad of [INVALID_NIL, INVALID_V6, INVALID_VARIANT, 'bad-tok']) {
      assert.equal(parseDispatchLeaseToken(bad, [], {}), null);
    }

    // cluster-intel-staging
    const stagingOkSql = createMockSql(() => []);
    await finalizeRelatedSeedStatuses(stagingOkSql, {
      seeds: [{ pin_id: '1234567890123' }],
      workspaceFilterId: 1,
      checkSeedsFailed: true,
      callerLeaseToken: `  ${VALID_V4.toUpperCase()}  `
    });
    const updOk = stagingOkSql.calls.find((c) => /UPDATE campaign_pin_graph_seeds/i.test(c.sql));
    assert.ok(updOk.values.includes(VALID_V4), 'Valid trimmed lowercase UUID must reach SQL query');

    const stagingBadSql = createMockSql(() => []);
    await finalizeRelatedSeedStatuses(stagingBadSql, {
      seeds: [{ pin_id: '1234567890123' }],
      workspaceFilterId: 1,
      checkSeedsFailed: true,
      callerLeaseToken: INVALID_V6
    });
    const updBad = stagingBadSql.calls.find((c) => /UPDATE campaign_pin_graph_seeds/i.test(c.sql));
    assert.equal(updBad.values.includes(INVALID_V6), false, 'Invalid v6 UUID must be normalized to null');
    assert.equal(updBad.values[updBad.values.length - 1], null);
  });
});
