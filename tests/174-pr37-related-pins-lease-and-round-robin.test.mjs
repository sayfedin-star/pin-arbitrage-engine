/**
 * tests/174-pr37-related-pins-lease-and-round-robin.test.mjs
 *
 * PR #37 Item 2 Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  - 174.1 Atomic `pg_advisory_xact_lock` + `cluster_seeds` pre-lease (`dispatch_lease_token`), partial-claim & double-dispatch guard
 *  - 174.2 `cluster-intel-runner.mjs` self-claim via `callerLeaseToken` vs foreign/malformed block, rotation & dedup/finalize cleanup
 *  - 174.3 Immediate lease rollback on GitHub 502 / thrown fetch error (Node 24 ref-safe), missing-token preflight, fatal PG rethrow
 *  - 174.4 Zero-starvation multi-WS fairness (WS1 > 250 seeds), persistent round-robin 1-WS/hop rotation, daily cap, single-WS & cutoff
 *  - 174.5 `related-pins-crawler.yml` + `github-workflow.mjs` contract locks (`<= 10` inputs, `DISPATCH_LEASE_TOKEN`, `chain_scope_all`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { drainStrandedCampaignGraphSeeds } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { releaseSeedCrawlLeases } from '../scripts/lib/cluster-intel-seeds-queue.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { createMockSql, loadWorkflowText, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GH_ENV = { GITHUB_TOKEN: 'ghp_pr37_related_lease_tok', GITHUB_REPOSITORY: 'owner/pae' };
const EARLY_MORNING_MS = Date.parse('2026-12-22T03:00:00.000Z');

function createStatefulRelatedDb({ queuedSeeds = [], preLeased = {}, cacheInit = {}, nowMs = EARLY_MORNING_MS } = {}) {
  const clusterSeeds = new Map();
  for (const [pid, state] of Object.entries(preLeased)) clusterSeeds.set(pid, { ...state });
  const trendsCache = new Map();
  for (const [k, v] of Object.entries(cacheInit)) trendsCache.set(k, structuredClone(v));
  const locks = [];

  const isActiveLease = (row) => Boolean(row && row.crawl_lease_until !== null && row.crawl_lease_until > nowMs);
  const unwrapJson = (v) => {
    const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };

  const sql = createMockSql((q, vals, allCalls) => {
    const curCall = allCalls[allCalls.length - 1];
    if (/SELECT\s+pg_advisory_xact_lock\(/i.test(q)) {
      locks.push({ key: String(vals[0] || ''), inTx: Boolean(curCall?.inTx) });
      return [{ pg_advisory_xact_lock: '' }];
    }
    if (/WITH\s+dedup_ws_seeds\s+AS/i.test(q)) {
      const filterWid = vals[0] ?? null;
      const limitPerWs = Number(vals[vals.length - 1] || 25);
      const activeLeasedWs = new Set(
        queuedSeeds
          .filter((s) => s.status === 'queued' && isActiveLease(clusterSeeds.get(s.pin_id)))
          .map((s) => s.workspace_id)
      );
      const byWs = new Map();
      for (const s of queuedSeeds) {
        if (s.status !== 'queued') continue;
        if (filterWid !== null && s.workspace_id !== Number(filterWid)) continue;
        if (activeLeasedWs.has(s.workspace_id)) continue;
        if (isActiveLease(clusterSeeds.get(s.pin_id))) continue;
        if (!byWs.has(s.workspace_id)) byWs.set(s.workspace_id, new Map());
        const m = byWs.get(s.workspace_id);
        if (!m.has(s.pin_id)) m.set(s.pin_id, s);
      }
      const out = [];
      for (const wid of Array.from(byWs.keys()).sort((a, b) => a - b)) {
        const list = Array.from(byWs.get(wid).values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id)).slice(0, limitPerWs);
        for (const s of list) out.push({ workspace_id: wid, pin_id: s.pin_id, workspace_pin_graph_rules: { max_pages: s.max_pages || 15 } });
      }
      return out;
    }
    if (/SELECT\s+filter_key,\s*payload\s+FROM\s+trends_cache/i.test(q)) {
      const keys = vals.find(Array.isArray) || [];
      return keys.filter((k) => trendsCache.has(k)).map((k) => ({ filter_key: k, payload: structuredClone(trendsCache.get(k)) }));
    }
    if (/INSERT\s+INTO\s+trends_cache/i.test(q)) { trendsCache.set(String(vals[1] || ''), unwrapJson(vals[2])); return []; }
    if (/INSERT\s+INTO\s+cluster_seeds[\s\S]*crawl_lease_token/i.test(q)) {
      const [token, ttlMin, pinIds] = [String(vals[1] || ''), Number(vals[2] || 5), vals.find(Array.isArray) || []];
      const claimed = [];
      for (const pid of pinIds) {
        const cur = clusterSeeds.get(pid);
        if (!cur || !isActiveLease(cur)) {
          clusterSeeds.set(pid, { crawl_lease_token: token, crawl_lease_until: nowMs + ttlMin * 60_000 });
          claimed.push({ pin_id: pid });
        }
      }
      return claimed;
    }
    if (/UPDATE\s+cluster_seeds[\s\S]*SET\s+crawl_lease_token\s*=\s*NULL/i.test(q)) {
      const [ids, tok] = [Array.isArray(vals[0]) ? vals[0] : [String(vals[0] || '')], String(vals[1] || '')];
      const released = [];
      for (const pid of ids) {
        const cur = clusterSeeds.get(pid);
        if (cur && cur.crawl_lease_token === tok) { cur.crawl_lease_token = null; cur.crawl_lease_until = null; released.push({ pin_id: pid }); }
      }
      return released;
    }
    if (/UPDATE\s+cluster_seeds[\s\S]*SET\s+crawl_lease_token\s*=\s*gen_random_uuid\(\)/i.test(q)) {
      const [pid, callerTok] = [String(vals[0] || ''), vals.length >= 2 ? String(vals[1] || '') : null];
      const cur = clusterSeeds.get(pid);
      if (!cur || (isActiveLease(cur) && !(callerTok !== null && cur.crawl_lease_token === callerTok))) return [];
      const nextTok = crypto.randomUUID();
      cur.crawl_lease_token = nextTok;
      cur.crawl_lease_until = nowMs + 15 * 60_000;
      return [{ crawl_lease_token: nextTok }];
    }
    if (/SELECT\s+pin_id,\s*label,\s*is_competitor,\s*velocity,\s*last_crawled_at\s+FROM\s+cluster_seeds/i.test(q)) {
      return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id, label: `Seed ${pin_id}`, is_competitor: false, velocity: 0, last_crawled_at: null }));
    }
    return [];
  });

  return { sql, clusterSeeds, trendsCache, locks };
}

async function withClusterEnv(vars, fn) {
  const keys = Object.keys(vars);
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const savedArgv = process.argv.slice();
  try {
    process.argv = ['node', 'cluster-intelligence.mjs'];
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    return await fn();
  } finally {
    process.argv = savedArgv;
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

describe('174.1 Atomic Advisory Lock + cluster_seeds Pre-Lease & Partial-Claim Filtering', () => {
  it('acquires pg_advisory_xact_lock in tx, claims only unleased pins, preserves foreign leases, and blocks concurrent double-dispatch', async () => {
    const foreignTok = crypto.randomUUID();
    const p1 = '174000000001';
    const p2Foreign = '174000000002';
    const p4Expired = '174000000004';
    const dispatched = [];
    const partialDb = createStatefulRelatedDb({
      queuedSeeds: [
        { workspace_id: 2, pin_id: p1, status: 'queued', max_pages: 12 },
        { workspace_id: 2, pin_id: p4Expired, status: 'queued', max_pages: 12 }
      ],
      preLeased: {
        [p2Foreign]: { crawl_lease_token: foreignTok, crawl_lease_until: EARLY_MORNING_MS + 600_000 },
        [p4Expired]: { crawl_lease_token: crypto.randomUUID(), crawl_lease_until: EARLY_MORNING_MS - 10_000 }
      }
    });
    // Wrap partialDb.sql so candidate query also emits p2Foreign (simulating race window before INSERT)
    const wrappedSql = createMockSql((q, vals, calls) => {
      const curCall = calls[calls.length - 1];
      if (/SELECT\s+pg_advisory_xact_lock\(/i.test(q)) {
        partialDb.locks.push({ key: String(vals[0] || ''), inTx: Boolean(curCall?.inTx) });
        return [{ pg_advisory_xact_lock: '' }];
      }
      if (/WITH\s+dedup_ws_seeds\s+AS/i.test(q)) {
        const ws2Leased = [p1, p4Expired].some((pid) => (partialDb.clusterSeeds.get(pid)?.crawl_lease_until || 0) > EARLY_MORNING_MS);
        if (ws2Leased) return [];
        return [
          { workspace_id: 2, pin_id: p1, workspace_pin_graph_rules: { max_pages: 12 } },
          { workspace_id: 2, pin_id: p2Foreign, workspace_pin_graph_rules: { max_pages: 12 } },
          { workspace_id: 2, pin_id: p4Expired, workspace_pin_graph_rules: { max_pages: 12 } }
        ];
      }
      if (/INSERT\s+INTO\s+cluster_seeds[\s\S]*crawl_lease_token/i.test(q)) {
        const token = String(vals[1] || '');
        const ttlMin = Number(vals[2] || 5);
        const ids = vals.find(Array.isArray) || [];
        const claimed = [];
        for (const pid of ids) {
          const cur = partialDb.clusterSeeds.get(pid);
          if (!cur || cur.crawl_lease_until === null || cur.crawl_lease_until < EARLY_MORNING_MS) {
            partialDb.clusterSeeds.set(pid, { crawl_lease_token: token, crawl_lease_until: EARLY_MORNING_MS + ttlMin * 60_000 });
            claimed.push({ pin_id: pid });
          }
        }
        return claimed;
      }
      return [];
    });

    await withMockedGlobalFetch(async (_url, init) => {
      dispatched.push(JSON.parse(String(init?.body || '{}')).inputs);
      return new Response(null, { status: 204 });
    }, async () => {
      const first = await drainStrandedCampaignGraphSeeds(wrappedSql, {
        workspaceId: 2, source: 'overnight_tail', nowMs: EARLY_MORNING_MS, env: GH_ENV
      });
      assert.equal(first.dispatched_count, 1);
      assert.deepEqual(first.dispatched[0].seed_pin_ids, [p1, p4Expired], 'Must dispatch ONLY claimed pins (excluding actively leased p2Foreign)');
      const tok = first.dispatched[0].dispatch_lease_token;
      assert.match(tok, RFC4122_UUID_RE);
      assert.deepEqual(partialDb.locks, [{ key: 'related_drain_ws:2', inTx: true }]);
      assert.equal(partialDb.clusterSeeds.get(p1).crawl_lease_token, tok);
      assert.equal(partialDb.clusterSeeds.get(p4Expired).crawl_lease_token, tok);
      assert.equal(partialDb.clusterSeeds.get(p2Foreign).crawl_lease_token, foreignTok, 'Foreign lease must NEVER be overwritten');
      assert.equal(dispatched[0].dispatch_lease_token, tok);
      assert.equal(dispatched[0].seed_pin_id, `${p1},${p4Expired}`);
      assert.equal(dispatched[0].chain_scope_all, undefined, 'Single-workspace drain must not set chain_scope_all');

      // Concurrent duplicate drain while pre-lease is active -> 0 dispatches!
      const second = await drainStrandedCampaignGraphSeeds(wrappedSql, {
        workspaceId: 2, source: 'overnight_tail', nowMs: EARLY_MORNING_MS, env: GH_ENV
      });
      assert.deepEqual([second.dispatched_count, dispatched.length], [0, 1]);
    });
  });
});

describe('174.2 cluster-intel-runner.mjs Self-Claim via dispatch_lease_token vs Foreign Block & Cleanup', () => {
  it('blocks missing/wrong/malformed tokens while lease is active, self-claims with matching token, rotates lease, and cleans up on finalize', async () => {
    const p1 = '174000000101';
    const p2 = '174000000102';
    const pForeign = '174000000103';
    const dispatchTok = crypto.randomUUID();
    const wrongTok = crypto.randomUUID();
    const foreignTok = crypto.randomUUID();

    const db = createStatefulRelatedDb({
      preLeased: {
        [p1]: { crawl_lease_token: dispatchTok, crawl_lease_until: EARLY_MORNING_MS + 300_000 },
        [p2]: { crawl_lease_token: dispatchTok, crawl_lease_until: EARLY_MORNING_MS + 300_000 },
        [pForeign]: { crawl_lease_token: foreignTok, crawl_lease_until: EARLY_MORNING_MS + 300_000 }
      }
    });

    const crawledPins = [];
    const runCrawl = async (envOverrides, opts = {}) => withClusterEnv({
      TARGET_PIN_ID: p1, WORKSPACE_ID: '1', FORCE_RECRAWL: 'true', SHARD_INDEX: '', SHARD_TOTAL: '',
      DISPATCH_LEASE_TOKEN: '', ...envOverrides
    }, () => runClusterIntelligenceMain({
      getSql: () => db.sql, sql: db.sql, noRetrySql: db.sql, sqlWithRetry: (fn) => fn(),
      enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
      buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })),
      jobMode: 'crawl',
      crawlSeedFn: async (_sql, seed) => {
        // Verify lease rotated away from dispatchTok while crawling (blocks duplicate same-token peer!)
        const cur = db.clusterSeeds.get(seed.pin_id);
        assert.notEqual(cur.crawl_lease_token, dispatchTok, 'Claim must rotate crawl_lease_token to fresh worker UUID');
        assert.match(cur.crawl_lease_token, RFC4122_UUID_RE);
        crawledPins.push(seed.pin_id);
        return { totalCandidates: 0, candidates: [], cleanCompletion: true };
      },
      ...opts
    }));

    // 1. Missing token -> blocked
    await runCrawl({ DISPATCH_LEASE_TOKEN: '' });
    // 2. Mismatched valid UUID -> blocked
    await runCrawl({ DISPATCH_LEASE_TOKEN: wrongTok });
    // 3. Malformed non-UUID -> safely treated as null (0 22P02 cast), blocked
    await runCrawl({ DISPATCH_LEASE_TOKEN: 'not-a-uuid; DROP TABLE cluster_seeds;' });
    assert.deepEqual(crawledPins, [], 'Foreign/missing/malformed workers must skip actively pre-leased seed');
    assert.equal(db.clusterSeeds.get(p1).crawl_lease_token, dispatchTok, 'Pre-lease must stay intact after blocked peer attempts');

    // 4. Matching DISPATCH_LEASE_TOKEN -> self-claims p1, rotates token, crawls, and releases lease in finally!
    await runCrawl({ DISPATCH_LEASE_TOKEN: dispatchTok });
    assert.deepEqual(crawledPins, [p1], 'Dispatched worker with matching token must claim and crawl its own pre-leased seed');
    assert.deepEqual([db.clusterSeeds.get(p1).crawl_lease_token, db.clusterSeeds.get(p1).crawl_lease_until], [null, null]);

    // 4b. Pre-aborted signal with CLI --dispatch-lease-token releases untouched pre-leased seeds; malformed tokens issue 0 SQL
    const [p3Abort, abortTok] = ['174000000104', crypto.randomUUID()];
    db.clusterSeeds.set(p3Abort, { crawl_lease_token: abortTok, crawl_lease_until: EARLY_MORNING_MS + 300_000 });
    const ac = new AbortController(); ac.abort(new Error('early_shutdown'));
    await withClusterEnv({ TARGET_PIN_ID: p3Abort, WORKSPACE_ID: '1', FORCE_RECRAWL: 'true', DISPATCH_LEASE_TOKEN: '' }, async () => {
      process.argv = ['node', 'cluster-intelligence.mjs', `--dispatch-lease-token=${abortTok}`];
      await runClusterIntelligenceMain({
        getSql: () => db.sql, sql: db.sql, noRetrySql: db.sql, sqlWithRetry: (fn) => fn(), signal: ac.signal,
        enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
        buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })), jobMode: 'crawl',
        crawlSeedFn: async () => { throw new Error('must not crawl when already aborted'); }
      });
    });
    assert.deepEqual([db.clusterSeeds.get(p3Abort).crawl_lease_token, db.clusterSeeds.get(p3Abort).crawl_lease_until], [null, null]);
    const guardSql = createMockSql(() => []);
    for (const badTok of ['tok-159', 'not-a-uuid', '', null]) {
      assert.equal(await releaseSeedCrawlLeases(guardSql, { sqlWithRetry: (fn) => fn(), pinIds: [p1], leaseToken: badTok }), 0);
    }
    assert.equal(guardSql.calls.length, 0, 'releaseSeedCrawlLeases must return 0 with 0 SQL calls on non-UUID tokens');

    // 5 & 6. Throws during finalize or evaluateSeedDedupBeforeCrawl still release callerLeaseToken (never foreign leases)
    const makeThrowCleanupSql = (failRe, errMsg) => createMockSql((q, vals) => {
      if (failRe.test(q)) throw Object.assign(new Error(errMsg), { code: '42703', sqlState: '42703' });
      if (/UPDATE\s+cluster_seeds[\s\S]*SET\s+crawl_lease_token\s*=\s*NULL/i.test(q)) {
        const [ids, tok] = [Array.isArray(vals[0]) ? vals[0] : [String(vals[0] || '')], String(vals[1] || '')];
        for (const pid of ids) {
          const cur = db.clusterSeeds.get(pid);
          if (cur && cur.crawl_lease_token === tok) { cur.crawl_lease_token = null; cur.crawl_lease_until = null; }
        }
      }
      return [];
    });
    const finThrowSql = makeThrowCleanupSql(/SELECT cs\.pin_id FROM cluster_seeds cs/i, 'finalize_boom');
    await assert.rejects(() => withClusterEnv({ TARGET_PIN_ID: `${p2},${pForeign}`, WORKSPACE_ID: '1', DISPATCH_LEASE_TOKEN: dispatchTok }, () =>
      runClusterIntelligenceMain({
        getSql: () => finThrowSql, sql: finThrowSql, noRetrySql: finThrowSql, sqlWithRetry: (fn) => fn(),
        enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
        buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })), jobMode: 'finalize'
      })
    ), (e) => e?.code === '42703');
    assert.deepEqual([db.clusterSeeds.get(p2).crawl_lease_token, db.clusterSeeds.get(pForeign).crawl_lease_token], [null, foreignTok]);

    const [pDedupThrow, dedupTok] = ['174000000105', crypto.randomUUID()];
    db.clusterSeeds.set(pDedupThrow, { crawl_lease_token: dedupTok, crawl_lease_until: EARLY_MORNING_MS + 300_000 });
    const dedupThrowSql = makeThrowCleanupSql(/WITH\s+seed_history\s+AS|FROM\s+workspace_settings/i, 'dedup_fatal');
    await assert.rejects(() => withClusterEnv({ TARGET_PIN_ID: pDedupThrow, WORKSPACE_ID: '1', FORCE_RECRAWL: 'false', DISPATCH_LEASE_TOKEN: dedupTok }, () =>
      runClusterIntelligenceMain({
        getSql: () => dedupThrowSql, sql: dedupThrowSql, noRetrySql: dedupThrowSql, sqlWithRetry: (fn) => fn(),
        enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
        buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })), jobMode: 'crawl'
      })
    ), (e) => e?.code === '42703');
    assert.equal(db.clusterSeeds.get(pDedupThrow).crawl_lease_token, null, 'Dedup throw must release callerLeaseToken in finally');
  });
});

describe('174.3 Immediate Rollback on GitHub Dispatch Failure / Throw & Fatal PG Propagation', () => {
  it('clears pre-stamped lease without incrementing counter or cursor on 502 / aborted fetch, preflights missing token, and rethrows fatal PG', async () => {
    const p1 = '174000000201';
    const pForeign = '174000000202';
    const foreignTok = crypto.randomUUID();
    const db = createStatefulRelatedDb({
      queuedSeeds: [{ workspace_id: 1, pin_id: p1, status: 'queued', max_pages: 15 }],
      preLeased: { [pForeign]: { crawl_lease_token: foreignTok, crawl_lease_until: EARLY_MORNING_MS + 600_000 } },
      cacheInit: {
        'related_drain_count:1:2026-12-22': { drain_count: 3 },
        related_drain_rr_cursor: { last_workspace_id: 3 }
      }
    });

    // A. GitHub HTTP 502 -> immediate lease rollback, 0 counter increment, cursor unchanged
    const res502 = await withMockedGlobalFetch(
      async () => new Response('Bad Gateway', { status: 502 }),
      () => drainStrandedCampaignGraphSeeds(db.sql, { source: 'overnight_tail', nowMs: EARLY_MORNING_MS, env: GH_ENV })
    );
    assert.deepEqual([res502.dispatched_count, res502.error_count, res502.errors[0].status], [0, 1, 502]);
    assert.deepEqual([db.clusterSeeds.get(p1).crawl_lease_token, db.clusterSeeds.get(p1).crawl_lease_until], [null, null]);
    assert.equal(db.clusterSeeds.get(pForeign).crawl_lease_token, foreignTok);
    assert.equal(db.trendsCache.get('related_drain_count:1:2026-12-22').drain_count, 3, 'Failed dispatch must NOT increment related_drain_count');
    assert.equal(db.trendsCache.get('related_drain_rr_cursor').last_workspace_id, 3, 'Failed dispatch must NOT advance round-robin cursor');

    // B. Node 24 Linux ref-safe abort-aware fetch error -> dispatch returns 502 network error & rolls back lease cleanly
    const resAbort = await withMockedGlobalFetch(async (_url, init) => new Promise((_, reject) => {
      const sig = init?.signal;
      let keepAlive = null;
      const fail = () => {
        if (keepAlive !== null) { clearTimeout(keepAlive); keepAlive = null; }
        reject(new Error('network_reset_simulated'));
      };
      if (sig?.aborted) { fail(); return; }
      keepAlive = setTimeout(fail, 15);
      sig?.addEventListener('abort', fail, { once: true });
    }), () => drainStrandedCampaignGraphSeeds(db.sql, { source: 'overnight_tail', nowMs: EARLY_MORNING_MS, env: GH_ENV }));
    assert.deepEqual([resAbort.dispatched_count, resAbort.error_count], [0, 1]);
    assert.equal(db.clusterSeeds.get(p1).crawl_lease_token, null);
    assert.equal(db.trendsCache.get('related_drain_count:1:2026-12-22').drain_count, 3);

    // C. Missing GITHUB_TOKEN -> preflights BEFORE pre-stamping cluster_seeds (0 INSERT cluster_seeds)
    const noTokDb = createStatefulRelatedDb({
      queuedSeeds: [{ workspace_id: 1, pin_id: p1, status: 'queued', max_pages: 15 }]
    });
    const noTokRes = await drainStrandedCampaignGraphSeeds(noTokDb.sql, {
      source: 'overnight_tail', nowMs: EARLY_MORNING_MS, env: { GITHUB_TOKEN: '', GITHUB_PAT: '', GITHUB_REPOSITORY: 'owner/pae' }
    });
    assert.deepEqual([noTokRes.dispatched_count, noTokRes.error_count, noTokRes.errors[0].error], [0, 1, 'GITHUB_TOKEN_MISSING']);
    assert.equal(noTokDb.sql.calls.some((c) => /INSERT\s+INTO\s+cluster_seeds/i.test(c.sql)), false);

    // D. Fatal PG SQLSTATE 42703 during lease rollback must propagate (never swallowed)
    const fatalRbSql = createMockSql((q, vals) => {
      if (/WITH\s+dedup_ws_seeds\s+AS/i.test(q)) return [{ workspace_id: 1, pin_id: p1, workspace_pin_graph_rules: { max_pages: 15 } }];
      if (/INSERT\s+INTO\s+cluster_seeds/i.test(q)) return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
      if (/UPDATE\s+cluster_seeds[\s\S]*SET\s+crawl_lease_token\s*=\s*NULL/i.test(q)) {
        throw Object.assign(new Error('column does not exist'), { code: '42703', sqlState: '42703' });
      }
      return [];
    });
    await assert.rejects(
      () => withMockedGlobalFetch(
        async () => new Response('Bad Gateway', { status: 502 }),
        () => drainStrandedCampaignGraphSeeds(fatalRbSql, { source: 'overnight_tail', nowMs: EARLY_MORNING_MS, env: GH_ENV })
      ),
      (err) => err?.code === '42703'
    );
  });
});

describe('174.4 Zero-Starvation Multi-Workspace Fairness (WS1 > 250 Seeds) & Persistent Round-Robin 1-WS/Hop', () => {
  it('eliminates LIMIT 250 starvation, rotates WS1 -> WS2 -> WS3 -> WS1 across hops, respects daily cap, and stops at cutoff', async () => {
    const ws1Seeds = Array.from({ length: 280 }, (_, i) => ({ workspace_id: 1, pin_id: String(110000000001 + i), status: 'queued', max_pages: 20 }));
    const ws2Seeds = Array.from({ length: 12 }, (_, i) => ({ workspace_id: 2, pin_id: String(220000000001 + i), status: 'queued', max_pages: 15 }));
    const ws3Seeds = Array.from({ length: 8 }, (_, i) => ({ workspace_id: 3, pin_id: String(330000000001 + i), status: 'queued', max_pages: 10 }));
    const db = createStatefulRelatedDb({ queuedSeeds: [...ws1Seeds, ...ws2Seeds, ...ws3Seeds] });

    const dispatchedInputs = [];
    const clearAllLeases = () => {
      for (const row of db.clusterSeeds.values()) { row.crawl_lease_token = null; row.crawl_lease_until = null; }
    };

    await withMockedGlobalFetch(async (_url, init) => {
      dispatchedInputs.push(JSON.parse(String(init?.body || '{}')).inputs);
      return new Response(null, { status: 204 });
    }, async () => {
      const hopWids = [];
      for (let hop = 1; hop <= 4; hop++) {
        const res = await drainStrandedCampaignGraphSeeds(db.sql, {
          workspaceId: null, source: 'overnight_tail', limitPerWorkspace: 25, maxDailyDrains: 10, nowMs: EARLY_MORNING_MS, env: GH_ENV
        });
        assert.equal(res.scanned_workspaces, 3, `Hop ${hop}: WS1's 280 seeds must NEVER starve WS2/WS3`);
        assert.equal(res.dispatched_count, 1, `Hop ${hop}: strictly 1 workspace dispatched per hop`);
        assert.equal(res.skipped.filter((s) => s.reason === 'round_robin_deferred').length, 2);
        hopWids.push(res.dispatched[0].workspace_id);
        clearAllLeases(); // simulate completed worker releasing leases before Chain-Drain triggers next hop
      }
      assert.deepEqual(hopWids, [1, 2, 3, 1], 'Persistent round-robin cursor must cycle WS1 -> WS2 -> WS3 -> WS1');
      assert.deepEqual(dispatchedInputs.map((i) => [i.workspace_id, i.chain_scope_all, i.trigger_source]), [
        ['1', 'true', 'overnight_tail'],
        ['2', 'true', 'overnight_tail'],
        ['3', 'true', 'overnight_tail'],
        ['1', 'true', 'overnight_tail']
      ]);
      assert.equal(dispatchedInputs[0].seed_pin_id.split(',').length, 25);
      assert.equal(dispatchedInputs[1].seed_pin_id.split(',').length, 12);
      assert.equal(dispatchedInputs[2].seed_pin_id.split(',').length, 8);

      // SQL contract check: per-workspace ROW_NUMBER() fairness, zero LIMIT 250 starvation
      const candSql = db.sql.calls.find((c) => /WITH\s+dedup_ws_seeds\s+AS/i.test(c.sql))?.sql || '';
      assert.match(candSql, /ROW_NUMBER\(\)\s+OVER\s*\(\s*PARTITION\s+BY\s+d\.workspace_id/i);
      assert.match(candSql, /r\.ws_seed_rank\s*<=\s*\$\d+/i);
      assert.equal(/\bLIMIT\s+250\b/i.test(candSql), false);

      // Cap WS2 at 10/10 while cursor is on WS1 -> next hop skips WS2 and dispatches WS3!
      db.trendsCache.set('related_drain_count:2:2026-12-22', { drain_count: 10 });
      const hop5 = await drainStrandedCampaignGraphSeeds(db.sql, {
        workspaceId: null, source: 'overnight_tail', limitPerWorkspace: 25, maxDailyDrains: 10, nowMs: EARLY_MORNING_MS, env: GH_ENV
      });
      assert.equal(hop5.dispatched[0].workspace_id, 3);
      assert.ok(hop5.skipped.some((s) => s.workspace_id === 2 && s.reason === 'related_drain_daily_cap_reached'));
      assert.equal(db.trendsCache.get('related_drain_rr_cursor').last_workspace_id, 3);
      clearAllLeases();

      // Explicit single-WS drain (workspaceId: 1) stays pinned to WS1 and does NOT clobber global RR cursor (stays 3)
      const singleWs = await drainStrandedCampaignGraphSeeds(db.sql, {
        workspaceId: 1, source: 'overnight_tail', limitPerWorkspace: 25, maxDailyDrains: 10, nowMs: EARLY_MORNING_MS, env: GH_ENV
      });
      assert.deepEqual([singleWs.dispatched_count, singleWs.dispatched[0].workspace_id, singleWs.dispatched[0].chain_scope_all], [1, 1, false]);
      assert.equal(db.trendsCache.get('related_drain_rr_cursor').last_workspace_id, 3);

      // Morning cutoff (08:00 UTC) stops cleanly with 0 DB calls and 0 dispatches
      const beforeCalls = db.sql.calls.length;
      const pastCutoff = await drainStrandedCampaignGraphSeeds(db.sql, {
        workspaceId: null, source: 'overnight_tail', nowMs: Date.parse('2026-12-22T08:00:00.000Z'), env: GH_ENV
      });
      assert.deepEqual([pastCutoff.cutoff_reached, pastCutoff.dispatched_count, db.sql.calls.length], [true, 0, beforeCalls]);
    });
  });
});

describe('174.5 related-pins-crawler.yml & github-workflow.mjs Contract Locks', () => {
  it('wires dispatch_lease_token + chain_scope_all cleanly within <=10 inputs and passes repo workflow hygiene', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.errors.length], [true, 0], `Workflow hygiene failed: ${live.errors.join(' | ')}`);

    const wf = await loadWorkflowText('related-pins-crawler.yml');
    assert.match(wf, /^\s{6}dispatch_lease_token:/m);
    assert.match(wf, /^\s{6}chain_scope_all:/m);
    assert.ok(!/^\s*DISPATCH_LEASE_TOKEN:/m.test(wf) && wf.includes('DISPATCH_LEASE_TOKEN="$(jq -r \'.inputs.dispatch_lease_token // ""\' "$GITHUB_EVENT_PATH"') && wf.includes('_mask "$DISPATCH_LEASE_TOKEN"'));
    assert.match(wf, /workspace-id:\s*\$\{\{\s*\(inputs\.chain_scope_all\s*==\s*true\s*\|\|\s*inputs\.chain_scope_all\s*==\s*'true'\)\s*&&\s*'all'\s*\|\|\s*inputs\.workspace_id\s*\|\|\s*'all'\s*\}\}/);

    const validTok = crypto.randomUUID();
    let fetches = 0;
    await withMockedGlobalFetch(async () => { fetches += 1; return new Response(null, { status: 204 }); }, async () => {
      const ok = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: {
          mode: 'seed_deep', seed_pin_id: '174000000001', max_pages: '20', workspace_id: '1',
          folder_id: '', force_recrawl: 'false', trigger_source: 'overnight_tail',
          dispatch_lease_token: validTok, chain_scope_all: 'true'
        }
      });
      assert.deepEqual([ok.ok, ok.status, fetches], [true, 204, 1]);

      const badBool = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: { mode: 'seed_deep', workspace_id: '1', chain_scope_all: 'maybe' }
      });
      const badCtrl = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: { mode: 'seed_deep', workspace_id: '1', dispatch_lease_token: `${validTok}\n::stop` }
      });
      assert.deepEqual([badBool.ok, badBool.status, badCtrl.ok, badCtrl.status, fetches], [false, 400, false, 400, 1]);
    });
  });
});
