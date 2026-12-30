/**
 * tests/185-pr40-netguard-and-stage234-thresholds.test.mjs
 *
 * PR #40 Pillar 1 (NetGuard TLSSocket Async Lookup & IPv4-First Ordering) &
 * Pillar 3a (Stages 2, 3, 4 Worker Fail-Closed Thresholds) Behavioral Suite
 * (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4 dials).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { resolveAndValidateHost } from '../src/lib/net-guard-policy.mjs';
import { SsrfBlockedError, safeExternalFetch, closeSafeExternalFetch, connectSafeTcpSocket } from '../src/lib/net-guard.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { runCreatorVelocityWorker } from '../scripts/creator-velocity-crawler.mjs';
import { runModeACreatorSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { runFromManifestForTest } from '../scripts/taxonomy-harvester.mjs';
import { harvestTermsFromManifest } from '../src/modules/keywords/taxonomy-harvester-core.mjs';
import { runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const PUBLIC_V4_A = '1.1.1.1';
const PUBLIC_V4_B = '8.8.8.8';
const PUBLIC_V6_A = '2606:4700:4700::1111';
const PUBLIC_V6_B = '2606:4700:4700::1001';
const UNREACHABLE_DOC_V6 = '3fff::1';

async function withMutedConsole(fn) {
  const [origLog, origWarn] = [console.log, console.warn];
  const logs = [];
  const warns = [];
  console.log = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => warns.push(args.join(' '));
  try { return await fn({ logs, warns }); } finally { console.log = origLog; console.warn = origWarn; }
}

describe('185.1 Pillar 1A — NetGuard Async pinnedLookup Contract & IPv6-Only Unreachable Rejection', () => {
  it('invokes pinnedLookup callback asynchronously on process.nextTick (never synchronously) for single and { all: true } lookups', async () => {
    await closeSafeExternalFetch();
    try {
      await safeExternalFetch('https://async-lock.example.org/check', {
        timeoutMs: 2000,
        lookupFn: async () => [{ address: PUBLIC_V6_A, family: 6 }, { address: PUBLIC_V4_A, family: 4 }],
        fetchFn: async (_url, init) => {
          const optsSym = Object.getOwnPropertySymbols(init.dispatcher).find((s) => s.description === 'options');
          assert.ok(optsSym, 'undici Agent options symbol must be inspectable');
          const pinnedLookup = init.dispatcher[optsSym].connect.lookup;
          assert.equal(typeof pinnedLookup, 'function');

          for (const opts of [{}, { all: true }]) {
            const events = [];
            let calledSync = false;
            const delivered = await new Promise((resolve, reject) => {
              let immediateSeen = false;
              setImmediate(() => { immediateSeen = true; events.push('immediate'); });
              pinnedLookup('async-lock.example.org', opts, (err, ...args) => {
                calledSync = true;
                events.push('cb');
                if (err) reject(err);
                else resolve({ args, immediateSeen });
              });
              assert.equal(calledSync, false, `pinnedLookup(${JSON.stringify(opts)}) must NOT invoke callback synchronously`);
              events.push('after-sync');
            });
            assert.equal(delivered.immediateSeen, false, 'pinnedLookup must deliver on process.nextTick before setImmediate');
            assert.deepEqual(events.slice(0, 2), ['after-sync', 'cb']);
            if (opts.all) {
              assert.deepEqual(delivered.args[0], [{ address: PUBLIC_V4_A, family: 4 }, { address: PUBLIC_V6_A, family: 6 }]);
            } else {
              assert.deepEqual(delivered.args, [PUBLIC_V4_A, 4]);
            }
          }
          return new Response('ok', { status: 200 });
        }
      });
    } finally {
      await closeSafeExternalFetch();
    }
  });

  it('rejects end-to-end HTTPS safeExternalFetch to an unreachable IPv6-only target cleanly with 0 uncaught TLSSocket errors', async () => {
    await closeSafeExternalFetch();
    const uncaught = [];
    const onUncaught = (err) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      await assert.rejects(
        () => safeExternalFetch('https://ipv6-only-unreachable.example.org/', {
          timeoutMs: 400,
          lookupFn: async () => [{ address: UNREACHABLE_DOC_V6, family: 6 }]
        }),
        (err) => Boolean(err) && !(err instanceof SsrfBlockedError)
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(uncaught.length, 0, `Expected 0 uncaughtException crashes, saw: ${uncaught.map((e) => e?.message).join('; ')}`);
    } finally {
      process.off('uncaughtException', onUncaught);
      await closeSafeExternalFetch();
    }
  });
});

describe('185.2 Pillar 1B — Dual-Stack IPv4-First Ordering & Strict SSRF Fail-Closed Preservation', () => {
  it('stably orders IPv4 before IPv6 in resolveAndValidateHost, safeExternalFetch, and connectSafeTcpSocket while keeping IP-literal fast-path', async () => {
    const ordered = await resolveAndValidateHost('dual-stack.example.org', {
      lookupFn: async () => [
        { address: PUBLIC_V6_A, family: 6 },
        { address: PUBLIC_V4_B, family: 4 },
        { address: PUBLIC_V6_B, family: 6 },
        { address: PUBLIC_V4_A, family: 4 }
      ]
    });
    assert.deepEqual(ordered, [
      { address: PUBLIC_V4_B, family: 4 },
      { address: PUBLIC_V4_A, family: 4 },
      { address: PUBLIC_V6_A, family: 6 },
      { address: PUBLIC_V6_B, family: 6 }
    ]);

    assert.deepEqual(await resolveAndValidateHost(PUBLIC_V6_A), [{ address: PUBLIC_V6_A, family: 6 }]);
    assert.deepEqual(await resolveAndValidateHost(PUBLIC_V4_A), [{ address: PUBLIC_V4_A, family: 4 }]);
    await closeSafeExternalFetch();
    try {
      await safeExternalFetch('https://dual-fetch.example.org/', {
        timeoutMs: 2000,
        lookupFn: async () => [{ address: PUBLIC_V6_A, family: 6 }, { address: PUBLIC_V4_A, family: 4 }],
        fetchFn: async (_url, init) => {
          const optsSym = Object.getOwnPropertySymbols(init.dispatcher).find((s) => s.description === 'options');
          const pinnedLookup = init.dispatcher[optsSym].connect.lookup;
          const runLookup = (opts) => new Promise((resolve, reject) => {
            pinnedLookup('dual-fetch.example.org', opts, (err, ...args) => (err ? reject(err) : resolve(args)));
          });
          assert.deepEqual(await runLookup({}), [PUBLIC_V4_A, 4]);
          assert.deepEqual(await runLookup({ family: 6 }), [PUBLIC_V6_A, 6]);
          assert.deepEqual((await runLookup({ all: true }))[0], [{ address: PUBLIC_V4_A, family: 4 }, { address: PUBLIC_V6_A, family: 6 }]);
          return new Response('ok', { status: 200 });
        }
      });
    } finally { await closeSafeExternalFetch(); }

    const dialed = [];
    const sock = await connectSafeTcpSocket({
      host: 'whois-dual.example.org', port: 43, timeoutMs: 2000,
      lookupFn: async () => [{ address: PUBLIC_V6_A, family: 6 }, { address: PUBLIC_V4_A, family: 4 }],
      createConnectionFn: (opts) => {
        dialed.push(opts);
        const fakeSock = new EventEmitter();
        fakeSock.destroy = () => {};
        process.nextTick(() => fakeSock.emit('connect'));
        return fakeSock;
      }
    });
    assert.ok(sock);
    assert.deepEqual(dialed, [{ host: PUBLIC_V4_A, port: 43, family: 4 }]);
  });

  it('still rejects mixed [public_v4, private_v6] and [private_v4, public_v6] records with SsrfBlockedError and 0 TCP dials', async () => {
    const blockedMixes = [
      [{ address: PUBLIC_V4_A, family: 4 }, { address: '::1', family: 6 }],
      [{ address: PUBLIC_V4_A, family: 4 }, { address: 'fc00::1', family: 6 }],
      [{ address: '127.0.0.1', family: 4 }, { address: PUBLIC_V6_A, family: 6 }],
      [{ address: PUBLIC_V6_A, family: 6 }, { address: '10.0.0.1', family: 4 }],
      [{ address: PUBLIC_V6_A, family: 6 }, { address: '169.254.169.254', family: 4 }]
    ];
    let tcpCalls = 0;
    for (const recs of blockedMixes) {
      await assert.rejects(
        () => resolveAndValidateHost('mixed-ssrf.example.org', { lookupFn: async () => recs }),
        (err) => err instanceof SsrfBlockedError && err.reason === 'RESOLVED_TO_BLOCKED_IP'
      );
      await assert.rejects(
        () => connectSafeTcpSocket({
          host: 'mixed-ssrf.example.org', port: 43, lookupFn: async () => recs,
          createConnectionFn: () => { tcpCalls += 1; return new EventEmitter(); }
        }),
        (err) => err instanceof SsrfBlockedError && err.reason === 'RESOLVED_TO_BLOCKED_IP'
      );
    }
    assert.equal(tcpCalls, 0);
  });
});

describe('185.3 Pillar 3a — Stage 2 Worker Failure Threshold (Phase 1A & Creator Velocity Crawler)', () => {
  it('tracks httpErrorCount on non-404/410 failures and thrown errors while failing closed on 100% transport failure', async () => {
    await withMutedConsole(async () => {
      const emptyRes = await runPhase1ABatchPulse(createMockSql(() => []), [], { skipJitter: true });
      assert.equal(emptyRes.httpErrorCount, 0);

      const accounts = [
        { id: 1, username: 'err_http_500', monthly_reach: 1000, profile_views: 2000 },
        { id: 2, username: 'err_net_throw', monthly_reach: 1000, profile_views: 2000 }
      ];
      const failP1a = await runPhase1ABatchPulse(createMockSql(() => []), accounts, {
        skipJitter: true, syncBoardsMetadata: false,
        fetchUserResourceFn: async (u) => {
          if (u === 'err_http_500') return { ok: false, status: 503 };
          throw new Error('ENETUNREACH simulated');
        }
      });
      assert.deepEqual([failP1a.httpErrorCount, failP1a.flushedCount, failP1a.tombstonedIds.size, failP1a.personalIds.size, failP1a.deadIds.size], [2, 0, 0, 0, 0]);
      await assert.rejects(
        () => runCreatorVelocityWorker({
          sql: createMockSql(() => []), env: { MODE: 'creator_sweep', ACCOUNT_IDS: '' },
          runModeACreatorSweepFn: async () => ({
            aborted: false, phase1aRes: failP1a,
            phase1bRes: { eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, errors: [] }
          })
        }),
        /Phase 1A failed 100% of creator pulses/i
      );
      await assert.rejects(
        () => runPhase1ABatchPulse(createMockSql(() => []), accounts, {
          skipJitter: true, syncBoardsMetadata: false,
          fetchUserResourceFn: async () => { throw Object.assign(new Error('undefined table'), { code: '42P01' }); }
        }),
        (err) => err?.code === '42P01'
      );
    });
  });

  it('does NOT falsely fail on partial progress (flushed, already-tombstoned, already-personal, deadIds, or aborted signal)', async () => {
    await withMutedConsole(async () => {
      const workerEnv = { MODE: 'creator_sweep', ACCOUNT_IDS: '' };
      const emptyP1b = { eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, errors: [] };
      const runWithP1a = (phase1aRes) => runCreatorVelocityWorker({
        sql: createMockSql(() => []),
        env: workerEnv,
        runModeACreatorSweepFn: async () => ({ aborted: false, phase1aRes, phase1bRes: emptyP1b })
      });

      // 1. Flushed partial progress (1 flushed + 1 HTTP 500)
      const flushedP1a = await runPhase1ABatchPulse(
        createMockSql(() => []),
        [{ id: 9, username: 'healthy_biz', monthly_reach: 1000, profile_views: 2000 }, { id: 11, username: 'transient_500' }],
        {
          skipJitter: true, syncBoardsMetadata: false, flushProfilesFn: async () => {},
          fetchUserResourceFn: async (u) => (u === 'healthy_biz'
            ? { ok: true, account_type: 'business', is_partner: true, monthly_reach: 50000, profile_views: 90000, total_pins: 120, total_boards: 6 }
            : { ok: false, status: 500 })
        }
      );
      assert.deepEqual([flushedP1a.httpErrorCount, flushedP1a.flushedCount], [1, 1]);
      await assert.doesNotReject(() => runWithP1a(flushedP1a));

      // 2. Strike-3/already-404 creator populates post-gate tombstonedIds (1+1 HTTP 500 -> does not reject); Strike-1 404 leaves tombstonedIds empty
      const strike3TombSql = createMockSql((q) => {
        if (/FOR NO KEY UPDATE/i.test(q)) return [{ id: 10, username: 'already_404', profile_status: 'removed_404', dead_strike_count: 3, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true }];
        if (/UPDATE competitor_profiles AS cp/i.test(q) && /removed_404/i.test(q)) return [{ id: 10, username: 'already_404', removed_at: '2026-01-01T00:00:00.000Z' }];
        return [];
      });
      const alreadyTombP1a = await runPhase1ABatchPulse(
        strike3TombSql,
        [{ id: 10, username: 'already_404' }, { id: 11, username: 'transient_500' }],
        {
          skipJitter: true, syncBoardsMetadata: false,
          fetchUserResourceFn: async (u) => (u === 'already_404' ? { ok: false, notFound: true, status: 404, httpStatus: 404 } : { ok: false, status: 500 })
        }
      );
      assert.deepEqual([alreadyTombP1a.httpErrorCount, alreadyTombP1a.tombstonedCount, alreadyTombP1a.tombstonedIds.size], [1, 1, 1]);
      await assert.doesNotReject(() => runWithP1a(alreadyTombP1a));

      // 3. Already-personal creator (personalChurnedCount === 0, personalIds.size === 1) + 1 HTTP 502
      const alreadyPersSql = createMockSql((q) => (/DELETE FROM folder_competitor_items/i.test(q) ? [{ churned_count: 0, unlinked_count: 0 }] : []));
      const alreadyPersP1a = await runPhase1ABatchPulse(
        alreadyPersSql,
        [{ id: 12, username: 'already_personal' }, { id: 13, username: 'transient_502' }],
        {
          skipJitter: true, syncBoardsMetadata: false,
          fetchUserResourceFn: async (u) => (u === 'already_personal'
            ? { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 40, total_boards: 3 }
            : { ok: false, status: 502 })
        }
      );
      assert.deepEqual([alreadyPersP1a.httpErrorCount, alreadyPersP1a.personalChurnedCount, alreadyPersP1a.personalIds.size], [1, 0, 1]);
      await assert.doesNotReject(() => runWithP1a(alreadyPersP1a));

      // 4. Dead 0/0 creator (deadIds.size === 1, prunedCount === 0) + 1 HTTP 503
      const deadMixedP1a = await runPhase1ABatchPulse(
        createMockSql(() => []),
        [{ id: 14, username: 'dead_zero' }, { id: 15, username: 'transient_503' }],
        {
          skipJitter: true, syncBoardsMetadata: false,
          pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0, deleted_ids: [], protected_ids: [14] }),
          fetchUserResourceFn: async (u) => (u === 'dead_zero' ? { ok: true, monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0 } : { ok: false, status: 503 })
        }
      );
      assert.deepEqual([deadMixedP1a.httpErrorCount, deadMixedP1a.deadIds.size, deadMixedP1a.prunedCount], [1, 1, 0]);
      await assert.doesNotReject(() => runWithP1a(deadMixedP1a));

      // 5. Aborted signal via real runModeACreatorSweep returns cleanly without throwing
      const ac = new AbortController();
      ac.abort(new Error('SIGTERM'));
      const abortedRes = await runCreatorVelocityWorker({
        sql: createMockSql(() => []), signal: ac.signal, env: workerEnv,
        runModeACreatorSweepFn: (dbSql, accs, cfg, opts) => runModeACreatorSweep(dbSql, accs, cfg, {
          ...opts,
          loadWatchlistCreatorContextFn: async () => ({}),
          runPhase1ABatchPulseFn: async () => ({ accountsProcessed: 0, flushedCount: 0, httpErrorCount: 2, failedBatches: 0, droppedCreators: 0, deadIds: new Set(), tombstonedIds: new Set(), tombstonedCount: 0, personalIds: new Set(), personalChurnedCount: 0, prunedCount: 0 })
        })
      });
      assert.equal(abortedRes, undefined);
    });
  });
});

describe('185.4 Pillar 3a — Stage 3 Taxonomy Harvester Shard Failure Threshold', () => {
  it('throws on 100% transient failure AFTER recordHarvestManifestShardSignal and appendMetricSummary execute', async () => {
    await withMutedConsole(async () => {
      const items = [
        { slug: 'autumn-decor', term: 'autumn decor' },
        { slug: 'linen-drapes', term: 'linen drapes' },
        { slug: 'oak-benches', term: 'oak benches' }
      ];
      const order = [];
      let recordedSignal = null;
      const baseArgs = {
        manifestKey: 'harvest_manifest:scheduled_due:US',
        concurrency: 2, partition: { workerIndex: 0, workerTotal: 1 },
        mode: 'scheduled_due', workspaceId: null, folderId: null, clusterId: null, country: 'US',
        withShortManagedSqlFn: async (_app, cb) => cb(createMockSql(() => [])),
        loadManifestFn: async () => items,
        recordSignalFn: async (_sql, payload) => { order.push('record_signal'); recordedSignal = payload; },
        appendSummaryFn: () => { order.push('append_summary'); }
      };

      await assert.rejects(
        () => runFromManifestForTest({
          ...baseArgs,
          harvestFn: (manifestItems, opts) => harvestTermsFromManifest(manifestItems, {
            ...opts, jitterMinMs: 0, jitterMaxMs: 0,
            fetchOutcomeFn: async () => ({ outcome: 'transient_error', transient_error: true, http_status: 503, reason: 'upstream_503' })
          })
        }),
        /Taxonomy harvester shard 1\/1 failed 100% of due terms/i
      );
      assert.deepEqual(order, ['record_signal', 'append_summary'], 'Signal persistence and step summary must run BEFORE throwing');
      assert.equal(recordedSignal?.transientErrors, 3);

      // Partial progress: mapped > 0 and unmapped > 0 do NOT throw
      const mappedRes = await runFromManifestForTest({
        ...baseArgs,
        harvestFn: (manifestItems, opts) => harvestTermsFromManifest(manifestItems, {
          ...opts, jitterMinMs: 0, jitterMaxMs: 0,
          fetchOutcomeFn: async (term) => (term === 'autumn decor'
            ? { outcome: 'mapped', data: { interest_id: '900123', name: 'Autumn Decor', search_volume: 4200 } }
            : { outcome: 'transient_error', transient_error: true, http_status: 503 })
        })
      });
      assert.deepEqual([mappedRes.mapped, mappedRes.unmapped, mappedRes.transient_errors], [1, 0, 2]);

      const unmappedRes = await runFromManifestForTest({
        ...baseArgs,
        harvestFn: (manifestItems, opts) => harvestTermsFromManifest(manifestItems, {
          ...opts, jitterMinMs: 0, jitterMaxMs: 0,
          fetchOutcomeFn: async (term) => (term === 'autumn decor'
            ? { outcome: 'unmapped', reason: 'not_found' }
            : { outcome: 'transient_error', transient_error: true, http_status: 503 })
        })
      });
      assert.deepEqual([unmappedRes.mapped, unmappedRes.unmapped, unmappedRes.transient_errors], [0, 1, 2]);

      // Aborted shard & empty shard (shard_due_count === 0) do NOT throw
      const ac = new AbortController();
      const abortedRes = await runFromManifestForTest({
        ...baseArgs, concurrency: 1,
        harvestFn: (manifestItems, opts) => harvestTermsFromManifest(manifestItems, {
          ...opts, signal: ac.signal, jitterMinMs: 0, jitterMaxMs: 0,
          fetchOutcomeFn: async () => { ac.abort(new Error('SIGTERM')); return { outcome: 'transient_error', transient_error: true, http_status: 503 }; }
        })
      });
      assert.deepEqual([abortedRes.aborted, abortedRes.mapped, abortedRes.unmapped, abortedRes.transient_errors >= 1], [true, 0, 0, true]);
      const emptyShardRes = await runFromManifestForTest({
        ...baseArgs, partition: { workerIndex: 1, workerTotal: 2 }, loadManifestFn: async () => [items[0]],
        harvestFn: (manifestItems, opts) => harvestTermsFromManifest(manifestItems, { ...opts, jitterMinMs: 0, jitterMaxMs: 0 })
      });
      assert.equal(emptyShardRes.shard_due_count, 0);
    });
  });
});

describe('185.5 Pillar 3a — Stage 4 Creator Profile Metrics Worker Failure Threshold', () => {
  const baseCfg = {
    mode: 'due_only', workspaceId: 1, folderId: null, forceRefresh: false,
    manifestKey: '', softWallClockMs: 60_000, workerIndex: 0, workerTotal: 1, concurrency: 2
  };

  function makeStage4Sql(targets, { watchlistedIds = new Set() } = {}) {
    return createMockSql((q, vals) => {
      if (/WITH\s+raw_handles/i.test(q)) return targets;
      if (/FROM competitor_history_snapshots/i.test(q)) return [];
      if (/INSERT INTO competitor_profiles/i.test(q)) {
        const raw = vals[0]?.value ?? vals[0];
        const rows = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []);
        return rows.map((r, i) => ({ id: i + 100, username: r.username, monthly_reach: r.monthly_reach, profile_views: r.profile_views, follower_count: r.follower_count, total_pins: r.total_pins, total_boards: r.total_boards }));
      }
      if (/AS is_watchlisted/i.test(q)) {
        const ids = Array.isArray(vals[0]) ? vals[0] : [];
        return ids.map((id) => ({ id, username: `creator_${id}`, is_watchlisted: watchlistedIds.has(id) }));
      }
      if (/AS is_new_utc_day/i.test(q) && /FOR NO KEY UPDATE/i.test(q)) {
        const ids = vals.find((v) => Array.isArray(v)) || [];
        return ids.map((id) => ({ id, username: `creator_${id}`, profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true }));
      }
      if (/UPDATE competitor_profiles AS cp/i.test(q) && /removed_404/i.test(q)) {
        return (vals.find((v) => Array.isArray(v)) || []).map((id) => ({ id, username: `creator_${id}`, removed_at: '2026-12-23T00:00:00.000Z' }));
      }
      if (/DELETE FROM folder_competitor_items/i.test(q)) return [{ churned_count: 1, churned_ids: [10], unlinked_count: 1 }];
      return [];
    });
  }

  it('throws on 100% transport failure after logging summary and exposes errors + watchlistProtected on partial progress & abort', async () => {
    await withMutedConsole(async ({ logs }) => {
      const twoTargets = [
        { id: 10, username: 'alpha_brand', monthly_reach: 10000, profile_views: 20000, profile_status: 'active', metadata: {} },
        { id: 11, username: 'beta_brand', monthly_reach: 10000, profile_views: 20000, profile_status: 'active', metadata: {} }
      ];

      // 1. 100% transport failure -> logs shard summary first, then throws
      await assert.rejects(
        () => runWorkerForTest(makeStage4Sql(twoTargets), baseCfg, {
          skipJitter: true,
          fetchUserResourceFn: async (u) => {
            if (u === 'alpha_brand') return { ok: false, status: 503 };
            throw new Error('ENETUNREACH simulated');
          }
        }),
        /Creator profile metrics shard 1\/1 failed 100% of targets/i
      );
      assert.ok(logs.some((l) => l.includes('[CreatorProfileMetrics] Done shard 1/1:') && l.includes('errors=2')), 'Shard summary log must print before throwing');

      // 2. Partial progress: hydrated > 0 and watchlistProtected > 0 do NOT falsely fail
      const hydRes = await runWorkerForTest(makeStage4Sql(twoTargets), baseCfg, {
        skipJitter: true,
        fetchUserResourceFn: async (u) => (u === 'alpha_brand'
          ? { ok: true, account_type: 'business', is_partner: true, monthly_reach: 50000, profile_views: 120000, total_pins: 200, total_boards: 8 }
          : { ok: false, status: 500 })
      });
      assert.deepEqual([hydRes.hydrated, hydRes.errors, hydRes.watchlistProtected], [1, 1, 0]);

      const wlRes = await runWorkerForTest(makeStage4Sql(twoTargets, { watchlistedIds: new Set([10]) }), baseCfg, {
        skipJitter: true,
        fetchUserResourceFn: async (u) => (u === 'alpha_brand' ? { ok: true, monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0 } : { ok: false, status: 502 })
      });
      assert.deepEqual([wlRes.hydrated, wlRes.deadPruned, wlRes.watchlistProtected, wlRes.errors], [0, 0, 1, 1]);

      // 3. Partial progress: tombstoned404 > 0, personalChurned > 0, and deadNewSkipped/nonBizCached > 0 do NOT fail
      const tombRes = await runWorkerForTest(makeStage4Sql(twoTargets), baseCfg, {
        skipJitter: true,
        fetchUserResourceFn: async (u) => (u === 'alpha_brand' ? { ok: false, notFound: true, status: 404 } : { ok: false, status: 500 })
      });
      assert.deepEqual([tombRes.tombstoned404, tombRes.errors], [1, 1]);

      const persRes = await runWorkerForTest(makeStage4Sql(twoTargets), baseCfg, {
        skipJitter: true,
        fetchUserResourceFn: async (u) => (u === 'alpha_brand'
          ? { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 50, total_boards: 4 }
          : { ok: false, status: 500 })
      });
      assert.deepEqual([persRes.personalChurned, persRes.errors], [1, 1]);

      const newDeadRes = await runWorkerForTest(makeStage4Sql([
        { id: null, username: 'new_missing_404' },
        { id: 11, username: 'beta_brand', monthly_reach: 10000, profile_views: 20000 }
      ]), baseCfg, {
        skipJitter: true,
        fetchUserResourceFn: async (u) => (u === 'new_missing_404' ? { ok: false, notFound: true, status: 404 } : { ok: false, status: 500 })
      });
      assert.deepEqual([newDeadRes.deadNewSkipped, newDeadRes.nonBizCached, newDeadRes.errors], [1, 1, 1]);

      // 4. Aborted signal with errors > 0 and 0 progress does NOT falsely fail
      const ac = new AbortController();
      const abortRes = await runWorkerForTest(makeStage4Sql(twoTargets), { ...baseCfg, concurrency: 1 }, {
        skipJitter: true, signal: ac.signal,
        fetchUserResourceFn: async () => { ac.abort(new Error('SIGTERM')); return { ok: false, status: 503 }; }
      });
      assert.deepEqual([abortRes.hydrated, abortRes.watchlistProtected, abortRes.errors], [0, 0, 1]);
    });
  });
});
