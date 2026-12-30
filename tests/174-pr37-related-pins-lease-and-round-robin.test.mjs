/**
 * tests/174-pr37-related-pins-lease-and-round-robin.test.mjs
 *
 * PR #37 / PR-12 Related Pins Lease & Dispatch Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  - 174.1 Atomic 90m `cluster_seeds` pre-lease (`dispatch_lease_token`), partial-claim filtering, `409 SEED_LEASE_ACTIVE` & `force_recrawl`
 *  - 174.2 `cluster-intel-runner.mjs` self-claim via `callerLeaseToken` vs foreign/malformed block, rotation & dedup/finalize cleanup
 *  - 174.3 Immediate lease + CPGS rollback on GitHub 502 / thrown fetch error (Node 24 ref-safe), missing-token preflight, fatal PG rethrow
 *  - 174.4 Manual `watchlist_all` scope (`<= 50` cap, `409 NO_ELIGIBLE_WATCHLIST_PINS`), `1..50` explicit cap & non-UUID lease guard
 *  - 174.5 `related-pins-crawler.yml` + `github-workflow.mjs` contract locks (8 inputs, `DISPATCH_LEASE_TOKEN`, retired `chain_scope_all`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { MAX_MANUAL_RELATED_EXTRACT_PINS, launchManualRelatedSeedDeep } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { DISPATCH_LEASE_TTL_MINUTES, claimClusterSeedDispatchLeasesTx } from '../src/modules/related-pins/seed-drain-lease.mjs';
import { dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { releaseSeedCrawlLeases } from '../scripts/lib/cluster-intel-seeds-queue.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { createMockSql, loadWorkflowText, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const RFC4122_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GH_ENV = { GITHUB_TOKEN: 'ghp_pr37_related_lease_tok', GITHUB_REPOSITORY: 'owner/pae' };
const EARLY_MORNING_MS = Date.parse('2026-12-22T03:00:00.000Z');

function createStatefulRelatedDb({ watchlistPins = [], preLeased = {}, cpgsInit = [], nowMs = EARLY_MORNING_MS } = {}) {
  const clusterSeeds = new Map();
  for (const [pid, state] of Object.entries(preLeased)) clusterSeeds.set(pid, { ...state });
  const cpgs = new Map();
  for (const r of cpgsInit) cpgs.set(`${r.folder_id}:${r.seed_pin_id}`, { ...r });

  const isActiveLease = (row) => Boolean(row && row.crawl_lease_until !== null && row.crawl_lease_until > nowMs);

  const sql = createMockSql((q, vals) => {
    if (/FROM\s+workspace_watchlist/i.test(q)) {
      const wid = Number(vals[0] || 0);
      const lim = Number(vals[1] || 50);
      return watchlistPins.filter((p) => p.workspace_id === wid && !p.is_paused).slice(0, lim).map((p) => ({ entity_key: p.pin_id }));
    }
    if (/FROM\s+campaign_pin_graph_seeds[\s\S]*FOR\s+UPDATE/i.test(q)) {
      const [fid, wid, ids] = [Number(vals[0]), Number(vals[1]), vals.find(Array.isArray) || []];
      return ids.map((pid) => cpgs.get(`${fid}:${pid}`)).filter((r) => r && r.workspace_id === wid);
    }
    if (/INSERT\s+INTO\s+campaign_pin_graph_seeds/i.test(q)) {
      const [fid, wid, src, ids] = [Number(vals[0]), Number(vals[1]), String(vals[2] || 'manual'), vals.find(Array.isArray) || []];
      for (const pid of ids) cpgs.set(`${fid}:${pid}`, { folder_id: fid, workspace_id: wid, seed_pin_id: pid, source_type: src, status: 'queued' });
      return [];
    }
    if (/DELETE\s+FROM\s+campaign_pin_graph_seeds/i.test(q)) {
      const [wid, fid, ids] = [Number(vals[0]), Number(vals[1]), vals.find(Array.isArray) || []];
      for (const pid of ids) {
        const cur = cpgs.get(`${fid}:${pid}`);
        if (cur && cur.workspace_id === wid && cur.status === 'queued') cpgs.delete(`${fid}:${pid}`);
      }
      return [];
    }
    if (/INSERT\s+INTO\s+cluster_seeds[\s\S]*crawl_lease_token/i.test(q)) {
      const [token, ttlMin, pinIds, overrideActive] = [String(vals[1] || ''), Number(vals[2] || 90), vals.find(Array.isArray) || [], Boolean(vals[4])];
      const claimed = [];
      for (const pid of pinIds) {
        const cur = clusterSeeds.get(pid);
        if (!cur || overrideActive || !isActiveLease(cur)) {
          clusterSeeds.set(pid, { crawl_lease_token: token, crawl_lease_until: nowMs + ttlMin * 60_000, ttl_min: ttlMin });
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

  return { sql, clusterSeeds, cpgs };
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

describe('174.1 Atomic 90m cluster_seeds Pre-Lease, Partial-Claim Filtering & 409 SEED_LEASE_ACTIVE', () => {
  it('claims only unleased/expired pins with 90m TTL, preserves foreign leases, blocks duplicate with 409, and honors force_recrawl', async () => {
    const foreignTok = crypto.randomUUID();
    const [p1, p2Foreign, p4Expired] = ['174000000001', '174000000002', '174000000004'];
    const dispatched = [];
    const db = createStatefulRelatedDb({
      preLeased: {
        [p2Foreign]: { crawl_lease_token: foreignTok, crawl_lease_until: EARLY_MORNING_MS + 600_000 },
        [p4Expired]: { crawl_lease_token: crypto.randomUUID(), crawl_lease_until: EARLY_MORNING_MS - 10_000 }
      }
    });

    await withMockedGlobalFetch(async (_url, init) => {
      dispatched.push(JSON.parse(String(init?.body || '{}')).inputs);
      return new Response(null, { status: 204 });
    }, async () => {
      assert.deepEqual([DISPATCH_LEASE_TTL_MINUTES, MAX_MANUAL_RELATED_EXTRACT_PINS], [90, 50]);
      const first = await launchManualRelatedSeedDeep(db.sql, {
        workspaceId: 2, pinIds: [p1, p2Foreign, p4Expired], maxPages: 12, verifiedPinOwnership: true, env: GH_ENV
      });
      assert.deepEqual([first.ok, first.seed_count, first.skipped_leased_count], [true, 2, 1]);
      assert.deepEqual(first.seed_pin_ids, [p1, p4Expired], 'Must claim ONLY unleased/expired pins');
      const tok = first.dispatch_lease_token;
      assert.match(tok, RFC4122_UUID_RE);
      assert.deepEqual([db.clusterSeeds.get(p1).crawl_lease_token, db.clusterSeeds.get(p1).ttl_min], [tok, 90]);
      assert.equal(db.clusterSeeds.get(p4Expired).crawl_lease_token, tok);
      assert.equal(db.clusterSeeds.get(p2Foreign).crawl_lease_token, foreignTok, 'Foreign lease must NEVER be overwritten');
      assert.deepEqual([dispatched[0].dispatch_lease_token, dispatched[0].seed_pin_id, dispatched[0].trigger_source, dispatched[0].mode], [tok, `${p1},${p4Expired}`, 'manual', 'seed_deep']);
      assert.equal(dispatched[0].chain_scope_all, undefined);

      // Concurrent duplicate dispatch while leases are active -> 409 SEED_LEASE_ACTIVE & 0 extra dispatches
      const dup = await launchManualRelatedSeedDeep(db.sql, {
        workspaceId: 2, pinIds: [p1, p2Foreign, p4Expired], verifiedPinOwnership: true, env: GH_ENV
      });
      assert.deepEqual([dup.ok, dup.status, dup.code, dispatched.length], [false, 409, 'SEED_LEASE_ACTIVE', 1]);

      // forceRecrawl: true overrides active leases cleanly
      const forced = await launchManualRelatedSeedDeep(db.sql, {
        workspaceId: 2, pinIds: [p1, p2Foreign], forceRecrawl: true, verifiedPinOwnership: true, env: GH_ENV
      });
      assert.deepEqual([forced.ok, forced.seed_count, dispatched.length, dispatched[1].force_recrawl], [true, 2, 2, 'true']);
      assert.equal(db.clusterSeeds.get(p2Foreign).crawl_lease_token, forced.dispatch_lease_token);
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

describe('174.3 Immediate Lease & CPGS Rollback on GitHub Dispatch Failure / Throw & Fatal PG Propagation', () => {
  it('clears pre-stamped lease and newly-inserted CPGS on 502 / aborted fetch, preflights missing token, and rethrows fatal PG', async () => {
    const [p1, pForeign] = ['174000000201', '174000000202'];
    const foreignTok = crypto.randomUUID();
    const db = createStatefulRelatedDb({
      preLeased: { [pForeign]: { crawl_lease_token: foreignTok, crawl_lease_until: EARLY_MORNING_MS + 600_000 } }
    });
    const verifiedFolder = { id: 10, workspace_id: 1, name: 'Camp 10' };

    // A. GitHub HTTP 502 -> immediate lease + newly-inserted CPGS rollback, foreign lease untouched
    const res502 = await withMockedGlobalFetch(
      async () => new Response('Bad Gateway', { status: 502 }),
      () => launchManualRelatedSeedDeep(db.sql, { workspaceId: 1, folderId: 10, verifiedFolder, pinIds: [p1], verifiedPinOwnership: true, env: GH_ENV })
    );
    assert.deepEqual([res502.ok, res502.status, res502.error], [false, 502, 'DISPATCH_FAILED']);
    assert.deepEqual([db.clusterSeeds.get(p1).crawl_lease_token, db.clusterSeeds.get(p1).crawl_lease_until], [null, null]);
    assert.equal(db.cpgs.has(`10:${p1}`), false, 'Newly inserted CPGS row must roll back on 502');
    assert.equal(db.clusterSeeds.get(pForeign).crawl_lease_token, foreignTok);

    // B. Node 24 Linux ref-safe abort-aware fetch error -> rolls back lease cleanly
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
    }), () => launchManualRelatedSeedDeep(db.sql, { workspaceId: 1, pinIds: [p1], verifiedPinOwnership: true, env: GH_ENV }));
    assert.equal(resAbort.ok, false);
    assert.equal(db.clusterSeeds.get(p1).crawl_lease_token, null);

    // C. Missing GITHUB_TOKEN -> preflights BEFORE pre-stamping cluster_seeds (0 INSERT cluster_seeds)
    const noTokDb = createStatefulRelatedDb();
    const noTokRes = await launchManualRelatedSeedDeep(noTokDb.sql, {
      workspaceId: 1, pinIds: [p1], verifiedPinOwnership: true,
      env: { GITHUB_TOKEN: '', GITHUB_PAT: '', GITHUB_REPOSITORY: 'owner/pae' }
    });
    assert.deepEqual([noTokRes.ok, noTokRes.status, noTokRes.error], [false, 503, 'GITHUB_TOKEN_MISSING']);
    assert.equal(noTokDb.sql.calls.some((c) => /INSERT\s+INTO\s+cluster_seeds/i.test(c.sql)), false);

    // D. Fatal PG SQLSTATE 42703 during lease rollback must propagate (never swallowed)
    const fatalRbSql = createMockSql((q, vals) => {
      if (/INSERT\s+INTO\s+cluster_seeds/i.test(q)) return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
      if (/UPDATE\s+cluster_seeds[\s\S]*SET\s+crawl_lease_token\s*=\s*NULL/i.test(q)) {
        throw Object.assign(new Error('column does not exist'), { code: '42703', sqlState: '42703' });
      }
      return [];
    });
    await assert.rejects(
      () => withMockedGlobalFetch(
        async () => new Response('Bad Gateway', { status: 502 }),
        () => launchManualRelatedSeedDeep(fatalRbSql, { workspaceId: 1, pinIds: [p1], verifiedPinOwnership: true, env: GH_ENV })
      ),
      (err) => err?.code === '42703'
    );
  });
});

describe('174.4 Manual watchlist_all Scope (<= 50 Cap), Strict 1..50 Explicit Cap & Non-UUID Guard', () => {
  it('enforces 1..50 explicit cap, watchlist_all <=50 & 409 NO_ELIGIBLE_WATCHLIST_PINS, and rejects non-UUID lease tokens', async () => {
    const emptyDb = createStatefulRelatedDb();
    const emptyWl = await launchManualRelatedSeedDeep(emptyDb.sql, { workspaceId: 1, scope: 'watchlist_all', env: GH_ENV });
    assert.deepEqual([emptyWl.ok, emptyWl.status, emptyWl.code], [false, 409, 'NO_ELIGIBLE_WATCHLIST_PINS']);

    const pins55 = Array.from({ length: 55 }, (_, i) => ({ workspace_id: 2, pin_id: String(220000000001 + i), is_paused: false }));
    const wlDb = createStatefulRelatedDb({ watchlistPins: pins55 });
    const dispatchedInputs = [];
    await withMockedGlobalFetch(async (_url, init) => {
      dispatchedInputs.push(JSON.parse(String(init?.body || '{}')).inputs);
      return new Response(null, { status: 204 });
    }, async () => {
      const wlRes = await launchManualRelatedSeedDeep(wlDb.sql, { workspaceId: 2, scope: 'watchlist_all', env: GH_ENV });
      assert.deepEqual([wlRes.ok, wlRes.scope, wlRes.seed_count, dispatchedInputs.length], [true, 'watchlist_all', 50, 1]);
      assert.deepEqual([dispatchedInputs[0].workspace_id, dispatchedInputs[0].trigger_source, dispatchedInputs[0].mode], ['2', 'manual', 'seed_deep']);
    });

    await assert.rejects(() => launchManualRelatedSeedDeep(emptyDb.sql, { workspaceId: 1, pinIds: [], verifiedPinOwnership: true, env: GH_ENV }), (e) => e?.status === 400);
    await assert.rejects(() => launchManualRelatedSeedDeep(emptyDb.sql, { workspaceId: 1, pinIds: pins55.slice(0, 51).map((p) => p.pin_id), verifiedPinOwnership: true, env: GH_ENV }), (e) => e?.status === 400);
    await assert.rejects(() => claimClusterSeedDispatchLeasesTx(emptyDb.sql, { pinIds: ['174000000001'], dispatchLeaseToken: 'bad-uuid' }), TypeError);
  });
});

describe('174.5 related-pins-crawler.yml & github-workflow.mjs Contract Locks', () => {
  it('wires 8 manual inputs + masked dispatch_lease_token cleanly, rejects retired chain_scope_all/overnight_tail, and passes repo workflow hygiene', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0], `Workflow hygiene failed: ${live.errors.join(' | ')}`);

    const wf = await loadWorkflowText('related-pins-crawler.yml');
    assert.match(wf, /^\s{6}dispatch_lease_token:/m);
    assert.equal(/^\s{6}chain_scope_all:/m.test(wf), false, 'Retired chain_scope_all input must be absent');
    assert.equal(/^\s*DISPATCH_LEASE_TOKEN:/m.test(wf), false, 'DISPATCH_LEASE_TOKEN must never appear in YAML env:');
    assert.equal((wf.match(/source \.\/\.github\/actions\/mask-inputs\/mask\.sh/g) || []).length, 5);
    assert.equal((wf.match(/pae_read_and_mask_event_input dispatch_lease_token DISPATCH_LEASE_TOKEN raw/g) || []).length, 3);

    const validTok = crypto.randomUUID();
    let fetches = 0;
    await withMockedGlobalFetch(async () => { fetches += 1; return new Response(null, { status: 204 }); }, async () => {
      const ok = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: {
          mode: 'seed_deep', seed_pin_id: '174000000001', max_pages: '20', workspace_id: '1',
          folder_id: '', force_recrawl: 'false', trigger_source: 'manual',
          dispatch_lease_token: validTok
        }
      });
      assert.deepEqual([ok.ok, ok.status, fetches], [true, 204, 1]);

      const retiredChain = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: { mode: 'seed_deep', workspace_id: '1', chain_scope_all: 'true' }
      });
      const retiredTrig = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: { mode: 'seed_deep', workspace_id: '1', trigger_source: 'overnight_tail' }
      });
      const badBool = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: { mode: 'seed_deep', workspace_id: '1', force_recrawl: 'maybe' }
      });
      const badCtrl = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'related-pins-crawler.yml',
        inputs: { mode: 'seed_deep', workspace_id: '1', dispatch_lease_token: `${validTok}\n::stop` }
      });
      assert.deepEqual(
        [retiredChain.status, retiredTrig.status, badBool.status, badCtrl.status, fetches],
        [400, 400, 400, 400, 1]
      );
    });
  });
});
