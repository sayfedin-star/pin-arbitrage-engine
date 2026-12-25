/**
 * tests/216-pr-a-p0-freshness-and-phase1b-resilience.test.mjs
 *
 * PR-A Behavioral Regression Suite (`<= 490 NL`, zero `node:fs`, zero public IPv4):
 * - 216.1 Pin Dossier Option A (strict pins_daily_metrics purity, dual_serp.last_crawled_at, UI notice, 13-key wire lock)
 * - 216.2 Unified 24h Freshness Policy (MAX_24H_VELOCITY_STALENESS_DAYS = 2 across Dossier, Rolling Gains & all SQL surfaces)
 * - 216.3 Full 20-Shard Safe-Zone Phase 1B Sizing & Orthogonal Retry-Pass Anti-Pinning Fan-Out
 * - 216.4 Fleet Pidgets C=1 Cooldown-Probe Recovery, Strict Pidgets Purity & Unified hydration_attempted_utc / Pass-3 Resume
 * - 216.5 Stage 8 Fail-Closed Observability (recovered Pass-3 green vs unresolved telemetry loss critical + safe cleanup)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import {
  MAX_24H_VELOCITY_STALENESS_DAYS,
  buildFastUmpVelocityExprSql
} from '../src/lib/hydration-sql.mjs';
import { calculateRollingGainsFromSnapshots } from '../src/lib/math-rolling-gains.mjs';
import { buildWorkspaceDailyVelocityLateralSql } from '../src/modules/workspaces/workspace-velocity-lateral-sql.mjs';
import { buildPulse3dGainsLateralFrag } from '../src/modules/pulse/pulse-single-pass-helpers.mjs';
import { buildPulseGainingPinsCtesSql } from '../src/modules/pulse/pulse-radar-window-sql.mjs';
import { queryAnchoredPinWindowMetrics } from '../src/modules/keywords/folders-crossover-window-sql.mjs';
import { shardModSql } from '../src/lib/sql-guards.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { globalPidgetsCircuitBreaker } from '../src/lib/circuit-breaker.mjs';
import { computePhase1BWorkloadPlan } from '../scripts/lib/keyword-fleet-dispatch-config.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { buildInspectedPinRecord } from '../scripts/lib/keyword-velocity-inspect-record.mjs';
import {
  countDueVelocityPins,
  evaluateAndDispatchDailyPulseResume
} from '../scripts/lib/keyword-fleet-resume.mjs';
import {
  runOvernightDigest,
  shouldFailClosedOvernightDigest
} from '../scripts/overnight-digest.mjs';
import { runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  readOvernightStageHeartbeat
} from '../src/modules/overnight/overnight-state-store.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }
];
const WS_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const LOCKED_DOSSIER_KEYS = [
  'campaigns', 'creative', 'creator_summary', 'domain_summary', 'dual_serp',
  'focused_keyword_id', 'newborn_context', 'pin_id', 'related_pins',
  'seo', 'success', 'trajectory', 'watchlist'
];

function makeJsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function createStage8StoreSql({ manifests = [], resumeCounter = null } = {}) {
  const store = new Map();
  const makeKey = (kind, country, fk) => `${kind}|${country}|${fk}`;
  const unwrapJsonb = (val) => {
    const raw = (val && typeof val === 'object' && Object.prototype.hasOwnProperty.call(val, 'value')) ? val.value : val;
    if (typeof raw === 'string') { try { return JSON.parse(raw); } catch (_) { return raw; } }
    return raw;
  };
  const sql = createMockSql((q, vals) => {
    if (/INSERT INTO public\.trends_cache/i.test(q)) {
      const [kind, country, fk, payload] = [vals[0], vals[1], vals[2], unwrapJsonb(vals[3])];
      store.set(makeKey(kind, country, fk), { payload });
      return [{ filter_key: fk, payload }];
    }
    if (/UPDATE public\.trends_cache/i.test(q)) {
      const k = makeKey(vals[2], vals[3], vals[4]);
      const entry = store.get(k);
      if (!entry) return [];
      const patch = unwrapJsonb(vals[0]);
      entry.payload = { ...(entry.payload || {}), ...(patch || {}) };
      return [{ filter_key: vals[4], payload: entry.payload }];
    }
    if (/DELETE FROM public\.trends_cache/i.test(q)) {
      const k = makeKey(vals[0], vals[1], vals[2]);
      const existed = store.delete(k);
      return existed ? [{ filter_key: vals[2] }] : [];
    }
    if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) {
      const out = manifests.map((m, idx) => ({ cache_kind: 'daily_pulse_manifest', filter_key: `m_${idx}`, payload: m }));
      if (resumeCounter) out.push({ cache_kind: 'daily_pulse_resume_count', filter_key: 'daily_pulse_resume_count:2026-12-25', payload: resumeCounter });
      return out;
    }
    if (/FROM public\.trends_cache/i.test(q) && /cache_kind\s*=/i.test(q)) {
      const k = makeKey(vals[0], vals[1], vals[2]);
      const entry = store.get(k);
      return entry ? [{ filter_key: vals[2], payload: entry.payload }] : [];
    }
    if (/FROM public\.workspace_cookie_pool/i.test(q)) {
      return [{ total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 100, max_cookie_daily_requests: 60 }];
    }
    if (/pg_database_size/i.test(q)) return [{ db_size_bytes: 100 * 1024 * 1024 }];
    return [];
  });
  return { sql, store };
}

describe('216.1 Pin Dossier Option A — Strict pins_daily_metrics Purity & SERP Freshness Surface', () => {
  it('never synthesizes a 2026-12-25 0/d row from fresher SERP crawl or updated_at and surfaces dual_serp.last_crawled_at cleanly', async () => {
    const incidentPin = {
      pin_id: '110127153387659188',
      title: 'Sausage Egg Hashbrown Casserole',
      save_count: 14895,
      repin_count: 9752,
      daily_save_velocity: 886,
      daily_repin_velocity: 876,
      delta_saves_24h: 886,
      delta_repins_24h: 876,
      is_hydrated: true,
      first_discovered_at: '2026-12-23T10:29:00.000Z',
      last_scraped_at: '2026-12-24T10:40:00.000Z',
      updated_at: '2026-12-25T10:46:00.000Z',
      db_today_utc: '2026-12-25'
    };
    const trajectoryRows = [
      { pin_id: '110127153387659188', snapshot_date: '2026-12-23', updated_at: '2026-12-23T10:29:00.000Z', save_count: 14009, repin_count: 8876, is_hydrated: true },
      { pin_id: '110127153387659188', snapshot_date: '2026-12-24', updated_at: '2026-12-24T10:40:00.000Z', save_count: 14895, repin_count: 9752, is_hydrated: true }
    ];
    const serpRows = [
      {
        keyword_id: 11, keyword_name: 'protein brunch ideas', rank_position: 13, is_displaced: false,
        crawled_at: '2026-12-25T10:46:00.000Z', auth_last_seen_at: '2026-12-25T10:46:00.000Z', updated_at: '2026-12-25T10:46:00.000Z'
      },
      {
        keyword_id: 12, keyword_name: 'high protein breakfast', rank_position: 8, is_displaced: false,
        crawled_at: '2026-12-24T19:05:00.000Z', auth_last_seen_at: '2026-12-24T19:05:00.000Z', updated_at: '2026-12-24T19:05:00.000Z'
      }
    ];

    const dossier = buildUnifiedDossier({
      cleanPinId: '110127153387659188',
      pin: incidentPin,
      trajectoryRows,
      serpRows,
      wsAnchorDate: '2026-12-23'
    });

    assert.deepEqual(dossier.trajectory.daily_rows.map((r) => r.snapshot_date), ['2026-12-24', '2026-12-23']);
    assert.deepEqual(
      [dossier.creative.daily_save_velocity, dossier.creative.delta_saves_24h, dossier.creative.daily_repin_velocity, dossier.creative.delta_repins_24h],
      [886, 886, 876, 876]
    );
    assert.equal(dossier.dual_serp.last_crawled_at, '2026-12-25T10:46:00.000Z');
    // Matching-date SERP row attaches ranking_keywords without altering 2026-12-24 metric timestamp or counts
    const dec24Row = dossier.trajectory.daily_rows[0];
    assert.equal(dec24Row.recorded_at, '2026-12-24T10:40:00.000Z');
    assert.equal(dec24Row.ranking_keywords.some((k) => k.keyword === 'high protein breakfast' && k.rank_position === 8), true);
    assert.equal(dec24Row.ranking_keywords.some((k) => k.keyword === 'protein brunch ideas'), false);

    // Alpine Pin Dossier client surfaces SERP freshness pill cleanly without corrupting snapshot rows
    const { appInstance } = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('pin-details').code,
      factoryExpr: "window.pinDetailApp('110127153387659188')",
      pathname: '/pin/110127153387659188'
    });
    appInstance.dossier = dossier;
    assert.equal(appInstance.latestSerpCrawledDate(), '2026-12-25');
    assert.equal(appInstance.serpAheadOfMetricsNotice(), 'SERP crawled 2026-12-25 · Metrics as of 2026-12-24');

    // Fastify HTTP route preserves locked 13 top-level keys and serializes dual_serp.last_crawled_at
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/serp_json/i.test(q)) return [{ serp_json: serpRows, campaigns_json: [], newborn_json: null, daily_serp_history_json: [], popular_pins_history_json: [] }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-23T00:00:00.000Z' }];
      if (/WITH pin_row AS/i.test(q)) return [incidentPin];
      if (/FROM pins_daily_metrics/i.test(q)) return trajectoryRows;
      return [];
    });
    const app = await createPooledTestApp({ sql: routeSql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/110127153387659188', headers: WS_HDR });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.deepEqual(Object.keys(body).sort(), LOCKED_DOSSIER_KEYS);
      assert.equal(body.dual_serp.last_crawled_at, '2026-12-25T10:46:00.000Z');
      assert.deepEqual(body.trajectory.daily_rows.map((r) => r.snapshot_date), ['2026-12-24', '2026-12-23']);
      assert.equal(body.creative.daily_save_velocity, 886);
    } finally {
      await app.close();
    }
  });
});

describe('216.2 Unified 24h Freshness Policy Across Dossier, Rolling Gains, Radar, Campaigns, Domains & Watchlist', () => {
  it('enforces MAX_24H_VELOCITY_STALENESS_DAYS = 2 symmetrically for saves and repins across JS and SQL SSOTs', async () => {
    assert.equal(MAX_24H_VELOCITY_STALENESS_DAYS, 2);
    const basePin = {
      pin_id: '468374430024181036', title: 'High Protein Bowl', save_count: 1459, repin_count: 1443,
      daily_save_velocity: 46, daily_repin_velocity: 46, delta_saves_24h: 46, delta_repins_24h: 46,
      is_hydrated: true, last_scraped_at: '2026-12-24T10:40:00.000Z'
    };
    const rows = [
      { pin_id: '468374430024181036', snapshot_date: '2026-12-23', save_count: 1413, repin_count: 1397, is_hydrated: true },
      { pin_id: '468374430024181036', snapshot_date: '2026-12-24', save_count: 1459, repin_count: 1443, is_hydrated: true }
    ];

    // Within <= 2 UTC days (2026-12-25 and 2026-12-26): fresh across both Dossier and Rolling Gains
    for (const freshRef of ['2026-12-25', '2026-12-26']) {
      const d = buildUnifiedDossier({ cleanPinId: basePin.pin_id, pin: basePin, trajectoryRows: rows, referenceNow: freshRef });
      assert.deepEqual([d.creative.daily_save_velocity, d.creative.delta_saves_24h, d.creative.daily_repin_velocity, d.creative.delta_repins_24h], [46, 46, 46, 46]);
      const rg = calculateRollingGainsFromSnapshots(rows, freshRef);
      assert.deepEqual([rg.daily_save_velocity, rg.delta_saves_24h, rg.daily_repin_velocity, rg.delta_repins_24h], [46, 46, 46, 46]);
    }

    // Older than 2 UTC days (2026-12-27 -> staleness = 3 > 2): stale -> NULL (unmeasured, never fake 0/d)
    // for BOTH saves and repins even when ump vel > 0; historical Snapshot Log row retains authentic 46/d for 2026-12-24!
    const staleDossier = buildUnifiedDossier({ cleanPinId: basePin.pin_id, pin: basePin, trajectoryRows: rows, referenceNow: '2026-12-27' });
    assert.deepEqual(
      [staleDossier.creative.daily_save_velocity, staleDossier.creative.delta_saves_24h, staleDossier.creative.daily_repin_velocity, staleDossier.creative.delta_repins_24h],
      [null, null, null, null]
    );
    assert.deepEqual([staleDossier.trajectory.daily_rows[0].daily_save_velocity, staleDossier.trajectory.daily_rows[0].daily_repin_velocity], [46, 46]);
    const staleRg = calculateRollingGainsFromSnapshots(rows, '2026-12-27');
    assert.deepEqual([staleRg.daily_save_velocity, staleRg.delta_saves_24h, staleRg.daily_repin_velocity, staleRg.delta_repins_24h], [null, null, null, null]);

    // Verify all SQL velocity SSOTs share the exact - 2 UTC day NULL staleness rule & zero updated_at spoofing
    const fastExpr = buildFastUmpVelocityExprSql({ countExpr: 'ump.save_count', velExpr: 'ump.daily_save_velocity', lastScrapedAtExpr: 'ump.last_scraped_at' });
    assert.match(fastExpr, /\(ump\.last_scraped_at AT TIME ZONE 'UTC'\)::date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\) THEN NULL::double precision/i);

    const wsLat = buildWorkspaceDailyVelocityLateralSql(null, { pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel' }).text;
    assert.match(wsLat, /ws_save_lat\.cur_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\)\s+THEN NULL::double precision/i);
    assert.match(wsLat, /ws_repin_lat\.cur_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\)\s+THEN NULL::double precision/i);

    const pulse3dFrag = buildPulse3dGainsLateralFrag().strings.join('');
    assert.match(pulse3dFrag, /s3\.s24_cur_date < \(dt\.d_today - 2\) THEN NULL::double precision/i);
    assert.match(pulse3dFrag, /s3\.r24_cur_date < \(dt\.d_today - 2\) THEN NULL::double precision/i);
    const pulse3dCte = buildPulseGainingPinsCtesSql({ is3d: true }).strings.join('');
    assert.equal(/GREATEST\(lu\.last_scraped_at,\s*COALESCE\(lu\.updated_at/i.test(pulse3dCte), false, 'Pulse 3d prefilter must not let updated_at spoof last_scraped_at');

    const crossSql = createMockSql(() => []);
    await queryAnchoredPinWindowMetrics(crossSql, 7, 1);
    const crossQ = crossSql.calls[0]?.sql || '';
    assert.match(crossQ, /OR \(\([^)]*pb\.latest_saves_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\)\)\) THEN NULL::bigint/i);
    assert.match(crossQ, /OR \(\([^)]*pb\.latest_repins_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\)\)\) THEN NULL::double precision/i);
  });
});

describe('216.3 Full 20-Shard Safe-Zone Phase 1B Sizing & Orthogonal Retry Fan-Out', () => {
  it('utilizes all 20 shards for 6,609-pin sweeps and 2,733 catch-ups, fans out 330-pin retries to 4 IPs, and emits salted mod-20 SQL', async () => {
    const plan = (due, maxShards = 20) => computePhase1BWorkloadPlan({ existingDuePinsToday: due, enableSerpHarvest: false, maxShards }).shardCount;
    assert.deepEqual([plan(0), plan(25), plan(50), plan(51), plan(330), plan(700), plan(1200), plan(2733), plan(6609)], [0, 1, 1, 2, 4, 5, 10, 20, 20]);
    assert.deepEqual([plan(6609, 20), plan(6609, 16), plan(6609, 12), plan(6609, 6)], [20, 10, 10, 5]);

    const saltedFrag = shardModSql(null, 'ksp.pin_id', 2, 4, { shardSalt: 'retry_pass2', activeBuckets: [7] }).toString();
    assert.match(saltedFrag, /ABS\(hashtext\(ksp\.pin_id::text\)::bigint\) % 20\) = ANY\(\[7\]::bigint\[\]\)/i);
    assert.match(saltedFrag, /ABS\(hashtext\(\(ksp\.pin_id::text \|\| ':' \|\| 'retry_pass2'\)\)::bigint\) % 4\) = 2/i);

    // End-to-end Stage 0 retry dispatch stores shard_salt + due_mod20_buckets in daily_pulse_manifest
    let savedManifest = null;
    const retrySql = createMockSql((q, vals) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 1, keyword: 'protein bowls', category: 'Food' }];
      if (/AS remaining/i.test(q)) return [{ remaining: 330 }];
      if (/AS mod20_bucket/i.test(q)) return [{ mod20_bucket: 7 }];
      if (/INSERT INTO trends_cache/i.test(q)) {
        const raw = vals[2]?.value ?? vals[2];
        savedManifest = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return [];
      }
      return [];
    });
    const out = await runKeywordFleetDispatch({
      sql: retrySql,
      env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' }
    });
    assert.deepEqual([out.phase1aTaskCount, out.phase1bTaskCount], [0, 4]);
    assert.ok(savedManifest?.shard_salt && savedManifest.shard_salt.startsWith('retry_'));
    assert.deepEqual(savedManifest?.due_mod20_buckets, [7]);
  });
});

describe('216.4 Fleet Pidgets C=1 Cooldown-Probe Recovery, Strict Purity & Unified Predicate/Pass-3 Resume', () => {
  it('recovers from 429 via cooldown-wait + C=1 probe, defers hard Retry-After: 600 cleanly, and never falls back to PinResource', async () => {
    globalPidgetsCircuitBreaker.reset();
    const ids150 = Array.from({ length: 150 }, (_, i) => String(900000000100 + i));
    const cooldownWaits = [];
    let callIdx = 0;
    const recovered = await fetchPinsBatchFromPidgets(ids150, {
      cooldownRecovery: true,
      paceMinMs: 0,
      paceMaxMs: 0,
      randomFn: () => 0,
      cooldownSleepFn: async (ms) => { cooldownWaits.push(ms); },
      circuitBreaker: globalPidgetsCircuitBreaker,
      fetchImpl: async (url) => {
        callIdx += 1;
        const pinIdsParam = new URL(url).searchParams.get('pin_ids') || '';
        const slice = pinIdsParam.split(',').filter(Boolean);
        if (callIdx === 2) return makeJsonResponse({ status: 'rate_limited' }, 429, { 'retry-after': '18' });
        return makeJsonResponse({ data: { pins: slice.map((id) => ({ id, repin_count: 10, aggregated_pin_data: { aggregated_stats: { saves: 25 } } })) } }, 200);
      }
    });
    assert.deepEqual([recovered.ok, recovered.failedChunks, recovered.size, callIdx, cooldownWaits], [true, 0, 150, 4, [18000]]);
    assert.equal(globalPidgetsCircuitBreaker.isOpen(), false, 'Successful C=1 probe must close pidgets circuit breaker');

    // Hard Retry-After: 600 (> 180s shard cooldown budget) defers remaining chunks immediately with 0 cooldown waits
    globalPidgetsCircuitBreaker.reset();
    const hardWaits = [];
    let hardCalls = 0;
    const hardRes = await fetchPinsBatchFromPidgets(ids150, {
      cooldownRecovery: true,
      paceMinMs: 0,
      paceMaxMs: 0,
      maxCooldownBudgetMs: 180_000,
      cooldownSleepFn: async (ms) => { hardWaits.push(ms); },
      circuitBreaker: globalPidgetsCircuitBreaker,
      fetchImpl: async () => { hardCalls += 1; return makeJsonResponse({}, 429, { 'retry-after': '600' }); }
    });
    assert.deepEqual([hardRes.ok, hardRes.rateLimited, hardRes.failedChunks, hardCalls, hardWaits.length], [false, true, 3, 1, 0]);
    globalPidgetsCircuitBreaker.reset();

    // Strict Pidgets purity: thrown Pidgets batch failure must NEVER fall back to PinResource (0 hybrid calls)
    let hybridCalls = 0;
    const statsOut = {};
    const completePin = {
      pin_id: '910000000999', keyword_id: 1, title: 'Complete Pin', save_count: 120, repin_count: 50,
      is_hydrated: true, is_deep_hydrated: true, created_at_pinterest: '2026-10-01T00:00:00Z',
      creation_method: 'pin_resource', visual_annotations: ['Oak Table'], last_scraped_at: '2026-12-23T01:00:00Z',
      metadata: { deep_dna_checked_at: '2026-12-20T01:00:00Z' }
    };
    const inspectOut = await inspectPinsConcurrently([completePin], { id: 1 }, 'PurityTest', {
      nowMs: Date.parse('2026-12-25T10:00:00Z'),
      skipJitter: true,
      statsOut,
      batchPidgetsFn: async () => { throw Object.assign(new Error('HTTP 429'), { status: 429 }); },
      fetchPinHybridFn: async () => { hybridCalls += 1; return { ok: true, status: 200, pin: { save_count: 999 } }; }
    });
    assert.deepEqual([hybridCalls, inspectOut.length, statsOut.pidgetsTransientSkipCount], [0, 0, 1]);

    // Unified hydration_attempted_utc: never stamped on already-hydrated pins; countDueVelocityPins scopes it to unhydrated stubs
    const hydratedRec = buildInspectedPinRecord(
      { pin_id: '910000000888', save_count: 14895, is_hydrated: true, metadata: {} },
      { title: 'Recheck', annotations: ['Brunch'] },
      { fetchRes: { ok: true, status: 200 }, fetchError: null, isDead: false, pinResourceChecked: true, nonTransientDeepAttempt: true, nowMs: Date.parse('2026-12-25T10:00:00Z') },
      { id: 1 }
    );
    assert.equal(hydratedRec.extra_meta.hydration_attempted_utc, undefined);

    const dueSql = createMockSql(() => [{ remaining: 5 }]);
    await countDueVelocityPins(dueSql, { todayUtcIso: '2026-12-25', velocityKeywordIds: [1] });
    assert.match(dueSql.calls[0].sql, /\(ump\.is_hydrated = TRUE AND ump\.save_count IS NOT NULL\)\s+OR\s+COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\)\s*<>\s*\$\d+/i);

    // Pass 1 -> Pass 2 -> Pass 3 resume persistence (persists terminal remaining_due on max_resumes_reached and 0 on complete)
    let counterPayload = null;
    const remQueue = [500, 180, 45, 0];
    const resumeSql = createMockSql((q, vals) => {
      if (/AS remaining/i.test(q)) return [{ remaining: remQueue.shift() ?? 0 }];
      if (/FROM trends_cache/i.test(q)) return counterPayload ? [{ payload: counterPayload }] : [];
      if (/INSERT INTO trends_cache/i.test(q)) {
        const raw = vals[2]?.value ?? vals[2];
        counterPayload = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return [];
      }
      if (/UPDATE trends_cache/i.test(q)) {
        const raw = vals[0]?.value ?? vals[0];
        counterPayload = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return [];
      }
      return [];
    });
    const baseOpts = { env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight' }, transientDeferredCount: 50, nowMs: Date.parse('2026-12-25T02:00:00Z') };
    const p1 = await evaluateAndDispatchDailyPulseResume(resumeSql, baseOpts);
    const p2 = await evaluateAndDispatchDailyPulseResume(resumeSql, baseOpts);
    const p3 = await evaluateAndDispatchDailyPulseResume(resumeSql, baseOpts);
    assert.deepEqual([p1.needs_resume, p1.resume_count, p2.needs_resume, p2.resume_count, p3.needs_resume, p3.capped, p3.remaining_due, counterPayload.remaining_due], [true, 1, true, 2, false, true, 45, 45]);
    const pClean = await evaluateAndDispatchDailyPulseResume(resumeSql, baseOpts);
    assert.deepEqual([pClean.reason, counterPayload.remaining_due], ['complete', 0]);
  });
});

describe('216.5 Stage 8 Fail-Closed Observability & Pass-3 Recovery Semantics', () => {
  it('finishes green when Pass 3 recovers prior deferrals and fails closed (critical + safe cleanup) when telemetry loss persists', async () => {
    const nowMs = Date.parse('2026-12-25T05:00:00.000Z');
    const recoveredDb = createStage8StoreSql({
      manifests: [
        { transient_deferred_count: 0, soft_wall_clock_hit: false },
        { transient_deferred_count: 2733, soft_wall_clock_hit: false }
      ],
      resumeCounter: { remaining_due: 0, last_remaining_due: 0 }
    });
    const recoveredDigest = await runOvernightDigest({
      sql: recoveredDb.sql, nowMs, logger: { log() {}, error() {} },
      env: {
        GITHUB_RUN_ID: 'run_rec_1', PREFLIGHT_UTC_DATE: '2026-12-25',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1_NEEDS_RESUME: 'true', STAGE1_REMAINING_DUE: '2733',
        STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'true', STAGE1P2_REMAINING_DUE: '330',
        STAGE1P3_RESULT: 'success', STAGE1P3_NEEDS_RESUME: 'false', STAGE1P3_REMAINING_DUE: '0',
        STAGE2_RESULT: 'success', STAGE3_RESULT: 'success', STAGE3P2_RESULT: 'skipped',
        STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
      }
    });
    assert.deepEqual(
      [recoveredDigest.severity, recoveredDigest.anomalies.length, recoveredDigest.phase1b.pidgets_deferred, recoveredDigest.phase1b.recovered_transient_deferred, shouldFailClosedOvernightDigest(recoveredDigest)],
      ['ok', 0, 0, 2733, false]
    );

    const failDb = createStage8StoreSql({
      manifests: [{ transient_deferred_count: 45, soft_wall_clock_hit: false }],
      resumeCounter: { remaining_due: 45, last_remaining_due: 45 }
    });
    await runOvernightPreflight({
      sql: failDb.sql, nowMs: Date.parse('2026-12-25T01:17:00.000Z'),
      env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'run_fail_closed_1' }
    });
    const failedDigest = await runOvernightDigest({
      sql: failDb.sql, nowMs, logger: { log() {}, error() {} },
      env: {
        GITHUB_RUN_ID: 'run_fail_closed_1', PREFLIGHT_UTC_DATE: '2026-12-25',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1_NEEDS_RESUME: 'true', STAGE1_REMAINING_DUE: '500',
        STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'true', STAGE1P2_REMAINING_DUE: '180',
        STAGE1P3_RESULT: 'success', STAGE1P3_NEEDS_RESUME: 'false', STAGE1P3_REMAINING_DUE: '45',
        STAGE2_RESULT: 'success', STAGE3_RESULT: 'success', STAGE3P2_RESULT: 'skipped',
        STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
      }
    });
    const deferredAnom = failedDigest.anomalies.find((a) => a.code === 'pidgets_deferred');
    assert.deepEqual(
      [failedDigest.severity, deferredAnom?.severity, failedDigest.fail_closed, shouldFailClosedOvernightDigest(failedDigest)],
      ['critical', 'critical', true, true]
    );
    assert.equal(await readOvernightStageHeartbeat(failDb.sql, { nowMs }), null, 'Heartbeat must be cleared before fail-closed exit');
    assert.equal(failDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-25`)?.payload?.status, 'completed_with_errors', 'Run guard must mark completed_with_errors so 03:17 backup cron does not double-run');
  });
});
