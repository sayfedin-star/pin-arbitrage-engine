/**
 * tests/stage2-cookie-metadata-and-pulse-resume.test.mjs
 *
 * Track W4 Offline Behavioral Regression Suite (<= 490 NL, 0 node:fs, 0 public IPv4):
 *  1. Bug #4: Newborn Stage-2 zero-secret cookie metadata (`includeCookieEnc: false`) vs API misconfiguration check
 *  2. Bug #5 Layer 1: Daily Pulse soft-wall-clock latch + clean-completion & monotonic-progress self-resume gates
 *  3. Bug #5 Layer 2: Same-day attempt guard (`hydration_attempted_utc`) for non-transient unhydratable pins
 *  4. Finding #8: `taxonomy-harvester.yml` Stage-2 taxonomy label hygiene + workflow verifier
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { getNewbornOverview } from '../src/modules/newborn/queries.mjs';
import { getNewbornCookieStatus } from '../src/modules/newborn/settings.mjs';
import { runNewbornFleetConsolidate } from '../scripts/lib/newborn-fleet-worker.mjs';
import {
  saveDailyPulseManifestSnapshot,
  loadDailyPulseManifestSnapshot,
  recordDailyPulseSoftWallClockHit,
  evaluateAndDispatchDailyPulseResume
} from '../scripts/lib/keyword-fleet-manifest.mjs';
import { inspectAndFlushVelocitySlice } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { buildUnifiedSyncList } from '../scripts/lib/keyword-velocity-guard.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql,
  loadWorkflowText,
  okJson
} from './helpers/mock-harness.mjs';

function unwrapJsonb(val) {
  const inner = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
}

function makeNewbornOverviewSql(poolRows, { guestOnly = false } = {}) {
  return createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) {
      return [{
        workspace_id: 1,
        max_pin_age_days: 30,
        min_repin_count: 1500,
        min_save_count: 0,
        guest_only_discovery: guestOnly,
        default_newborn_cadence_days: 10,
        auth_max_concurrent_shards_per_cookie: 4,
        extraction_targets: {},
        pin_graph_rules: {}
      }];
    }
    if (/FROM workspace_cookie_pool/i.test(q)) {
      const wantsEnc = /\bcookie_enc\b/i.test(q);
      return poolRows.map((r) => (wantsEnc ? { ...r } : (({ cookie_enc: _c, ...rest }) => rest)(r)));
    }
    if (/AS total_candidates/i.test(q)) {
      return [{ total_candidates: 5, golden_pins_count: 2, linkless_vacuum_count: 1, active_daily_anchors_count: 3 }];
    }
    if (/SELECT id FROM workspaces/i.test(q)) return [{ id: 1 }];
    return [];
  });
}

describe('W4.1 Bug #4 — Newborn Stage-2 Zero-Secret Cookie Metadata Read', () => {
  it('derives authentic pool health/zone without decryption when includeCookieEnc=false across all pool states', async () => {
    const encCookie = encryptSecret('_pinterest_sess=stage2ValidCookie_999999; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    const futureCoolIso = new Date(Date.now() + 90_000).toISOString();
    const scenarios = [
      {
        label: 'healthy',
        rows: [{ id: 1, workspace_id: 1, label: 'Primary', cookie_enc: encCookie, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }],
        want: { has_cookie: true, status: 'healthy', cookie_health: 'valid', zone: 'two_zone_auth_plus_zero_cookie', authUnlocked: true }
      },
      {
        label: 'cooling_down',
        rows: [{ id: 2, workspace_id: 1, label: 'Primary', cookie_enc: encCookie, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: futureCoolIso }],
        want: { has_cookie: true, status: 'cooling_down', cookie_health: 'valid', zone: 'two_zone_auth_plus_zero_cookie', authUnlocked: true, cooling: 1 }
      },
      {
        label: 'expired',
        rows: [{ id: 3, workspace_id: 1, label: 'Primary', cookie_enc: encCookie, is_enabled: true, cookie_health: 'expired', auth_cooldown_until: null }],
        want: { has_cookie: true, status: 'expired', cookie_health: 'expired', zone: 'guest_zero_cookie_fallback', authUnlocked: false }
      },
      {
        label: 'disabled',
        rows: [{ id: 4, workspace_id: 1, label: 'Primary', cookie_enc: encCookie, is_enabled: false, cookie_health: 'valid', auth_cooldown_until: null }],
        want: { has_cookie: false, status: 'disabled', cookie_health: 'missing', zone: 'guest_zero_cookie_fallback', authUnlocked: false }
      },
      {
        label: 'unconfigured',
        rows: [],
        want: { has_cookie: false, status: 'unconfigured', cookie_health: 'missing', zone: 'guest_zero_cookie_fallback', authUnlocked: false }
      }
    ];

    const origErr = console.error;
    const errLogs = [];
    console.error = (...args) => errLogs.push(args.join(' '));
    try {
      for (const sc of scenarios) {
        const sql = makeNewbornOverviewSql(sc.rows);
        const ov = await getNewbornOverview(sql, {}, { workspaceId: 1, includeCookieEnc: false });
        const cs = ov.cookie_status;
        assert.equal(sql.calls.some((c) => /\bcookie_enc\b/i.test(c.sql)), false, `${sc.label}: must not SELECT cookie_enc`);
        assert.equal(cs.misconfigured, undefined, `${sc.label}: must never report misconfigured`);
        assert.equal(cs.has_cookie, sc.want.has_cookie, `${sc.label}: has_cookie`);
        assert.equal(cs.status, sc.want.status, `${sc.label}: status`);
        assert.equal(cs.cookie_health, sc.want.cookie_health, `${sc.label}: cookie_health`);
        assert.equal(cs.zone_routing_mode, sc.want.zone, `${sc.label}: zone_routing_mode`);
        assert.equal(cs.auth_surfaces_unlocked.length > 0, sc.want.authUnlocked, `${sc.label}: auth_surfaces_unlocked`);
        if (sc.want.cooling) {
          assert.equal(cs.cooling_count, 1);
          assert.equal(cs.cooldown_until, futureCoolIso);
        }
      }

      // Guest-only override honored in metadata-only mode
      const guestSql = makeNewbornOverviewSql(scenarios[0].rows, { guestOnly: true });
      const guestOv = await getNewbornOverview(guestSql, {}, { workspaceId: 1, includeCookieEnc: false });
      assert.deepEqual(
        [guestOv.cookie_status.zone_routing_mode, guestOv.cookie_status.auth_surfaces_unlocked.length],
        ['pure_guest_discovery_override', 0]
      );

      // Direct metadataOnly getNewbornCookieStatus without preloaded bundle still avoids decryption
      const directSql = makeNewbornOverviewSql(scenarios[0].rows);
      const directStatus = await getNewbornCookieStatus(directSql, {}, { workspaceId: 1, metadataOnly: true });
      assert.equal(directSql.calls.some((c) => /\bcookie_enc\b/i.test(c.sql)), false);
      assert.deepEqual([directStatus.status, directStatus.zone_routing_mode], ['healthy', 'two_zone_auth_plus_zero_cookie']);

      // Stage-2 runNewbornFleetConsolidate passes includeCookieEnc=false with 0 COOKIE_ENCRYPTION_KEY
      const stage2Sql = makeNewbornOverviewSql(scenarios[0].rows);
      const stage2Out = await runNewbornFleetConsolidate({ sql: stage2Sql, parsedArgs: { workspaceId: 1 }, env: {} });
      assert.equal(stage2Sql.calls.some((c) => /\bcookie_enc\b/i.test(c.sql)), false);
      assert.equal(stage2Out.cookie_status.zone_routing_mode, 'two_zone_auth_plus_zero_cookie');
      assert.equal(errLogs.some((l) => /COOKIE_ENCRYPTION_KEY_MISSING|Failed to decrypt/i.test(l)), false);
    } finally {
      console.error = origErr;
    }

    // Default includeCookieEnc=true with missing key MUST still detect misconfigured API vault
    const apiSql = makeNewbornOverviewSql(scenarios[0].rows);
    const prevErr = console.error;
    console.error = () => {};
    try {
      const apiOv = await getNewbornOverview(apiSql, {}, { workspaceId: 1 });
      assert.deepEqual(
        [apiOv.cookie_status.misconfigured, apiOv.cookie_status.status, apiOv.cookie_status.error_code, apiOv.cookie_status.zone_routing_mode],
        [true, 'misconfigured', 'COOKIE_ENCRYPTION_KEY_MISSING', 'misconfigured_cookie_vault']
      );
    } finally {
      console.error = prevErr;
    }
  });
});

describe('W4.2 Bug #5 Layer 1 — Daily Pulse Soft-Wall-Clock & Monotonic Progress Self-Resume Gate', () => {
  it('skips self-resume on clean Phase-1B completion, latches wall-clock hits, and halts on no_progress', async () => {
    const cache = new Map();
    let remainingInDb = 14;
    const mkKey = (kind, fk) => `${kind}:${fk}`;
    const sql = createMockSql((q, vals) => {
      if (/AS remaining/i.test(q)) return [{ remaining: remainingInDb }];
      if (/INSERT INTO trends_cache/i.test(q)) {
        const [kind, fk, rawPayload] = vals;
        const incoming = unwrapJsonb(rawPayload);
        const k = mkKey(kind, fk);
        const existing = cache.get(k);
        const merged = (/EXCLUDED\.payload/i.test(q) && /trends_cache\.payload/i.test(q) && existing)
          ? { ...existing, ...incoming }
          : incoming;
        cache.set(k, merged);
        return [];
      }
      if (/SELECT payload[\s\S]*FROM trends_cache/i.test(q)) {
        const [kind, fk] = vals;
        const hit = cache.get(mkKey(kind, fk));
        return hit ? [{ payload: hit }] : [];
      }
      return [];
    });

    const fixedNow = Date.parse('2026-12-21T04:00:00.000Z');
    const manifestKey = 'daily-pulse:keyword_sweep:f9:1700000000:abc123';
    await saveDailyPulseManifestSnapshot(sql, {
      key: manifestKey, mode: 'keyword_sweep', workspaceId: 2, folderId: 9, velocityKeywordIds: [11, 12]
    });

    const dispatches = [];
    const fetchStub = async (url, init) => {
      dispatches.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return okJson({ ok: true }, 202);
    };
    const baseEnv = { APP_PUBLIC_URL: 'https://app.example.test', API_SECRET_KEY: 'sk_test_w4', STAGE1B_RESULT: 'success', MANIFEST_KEY: manifestKey };

    // 1. Clean Phase-1B completion (0 wall-clock hits) with 14 unhydratable pins -> NO self-resume!
    const cleanRes = await evaluateAndDispatchDailyPulseResume(sql, {
      env: baseEnv, manifestKey, workspaceId: 2, folderId: 9, nowMs: fixedNow, fetchImpl: fetchStub, sleepImpl: async () => {}
    });
    assert.deepEqual(
      [cleanRes.resume_dispatched, cleanRes.needs_resume, cleanRes.remaining_due, cleanRes.reason, dispatches.length],
      [false, false, 14, 'phase1b_clean_no_wall_clock_hit', 0]
    );

    // 2. Latch soft_wall_clock_hit=true in manifest -> snapshot reports softWallClockHit=true & preserves keyword IDs
    const latched = await recordDailyPulseSoftWallClockHit(sql, { manifestKey, workerIndex: 3, remainingCount: 500, nowMs: fixedNow });
    assert.equal(latched, true);
    const snap = await loadDailyPulseManifestSnapshot(sql, manifestKey);
    assert.deepEqual([snap.softWallClockHit, snap.velocityKeywordIds], [true, [11, 12]]);

    // 3. Soft-wall-clock hit with remaining=500 -> dispatches resume #1
    remainingInDb = 500;
    const r1 = await evaluateAndDispatchDailyPulseResume(sql, {
      env: baseEnv, manifestKey, workspaceId: 2, folderId: 9, nowMs: fixedNow + 10_000, fetchImpl: fetchStub, sleepImpl: async () => {}
    });
    assert.deepEqual([r1.resume_dispatched, r1.resume_count, r1.remaining_due, dispatches.length], [true, 1, 500, 1]);

    // 4. Same remaining=500 (or worse 520) -> monotonic progress gate stops with no_progress!
    remainingInDb = 500;
    const stalled = await evaluateAndDispatchDailyPulseResume(sql, {
      env: baseEnv, manifestKey, softWallClockHit: true, workspaceId: 2, folderId: 9, nowMs: fixedNow + 20_000, fetchImpl: fetchStub, sleepImpl: async () => {}
    });
    assert.deepEqual([stalled.resume_dispatched, stalled.reason, stalled.prev_remaining_due, dispatches.length], [false, 'no_progress', 500, 1]);

    // 5. Strict progress (remaining drops 500 -> 200) -> dispatches resume #2
    remainingInDb = 200;
    const r2 = await evaluateAndDispatchDailyPulseResume(sql, {
      env: baseEnv, manifestKey, softWallClockHit: true, workspaceId: 2, folderId: 9, nowMs: fixedNow + 30_000, fetchImpl: fetchStub, sleepImpl: async () => {}
    });
    assert.deepEqual([r2.resume_dispatched, r2.resume_count, r2.remaining_due, dispatches.length], [true, 2, 200, 2]);

    // 6. Phase-1B inspectAndFlushVelocitySlice writes soft_wall_clock_hit ONLY when deadline is reached (0 writes when clean)
    const wallSql = createMockSql(() => []);
    const cleanSlice = await inspectAndFlushVelocitySlice({
      sql: wallSql, pins: [], context: { id: 11 }, sliceLabel: 'Clean', manifestKey, workerIndex: 0
    });
    assert.equal(cleanSlice.softWallClockHit, false);
    assert.equal(wallSql.calls.some((c) => /trends_cache/i.test(c.sql)), false);

    const hitSlice = await inspectAndFlushVelocitySlice({
      sql: wallSql,
      pins: [{ pin_id: '900000000001', keyword_id: 11, metadata: {} }],
      context: { id: 11 },
      sliceLabel: 'WallHit',
      deadlineMs: Date.now() - 1000,
      manifestKey,
      workerIndex: 4
    });
    assert.deepEqual([hitSlice.softWallClockHit, hitSlice.remainingCount], [true, 1]);
    const latchCall = wallSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql));
    assert.ok(latchCall, 'Soft wall-clock hit must latch manifest in trends_cache');
    assert.equal(unwrapJsonb(latchCall.values[2]).soft_wall_clock_hit, true);
  });
});

describe('W4.3 Bug #5 Layer 2 — Same-Day Attempt Guard for Non-Transient Unhydratable Pins', () => {
  it('stamps hydration_attempted_utc on non-transient null-saves (both empty detail & null-save detail), never on transient errors, skips same-day retries, and filters remaining SQL', async () => {
    const todayMs = Date.parse('2026-12-21T08:00:00.000Z');
    const todayUtc = '2026-12-21';
    const mkPin = (pinId, extra = {}) => ({
      pin_id: pinId, keyword_id: 7, rank_position: 3, save_count: null, repin_count: null,
      is_hydrated: false, last_scraped_at: null, metadata: {}, ...extra
    });

    // 1. Non-transient Path 1 (HTTP 200 pin with null saves) & Path 2 (HTTP 200 parse_failed -> detail=null)
    const pNullSaves = mkPin('940000000001');
    const pParseFail = mkPin('940000000002');
    const nonTransientOut = await inspectPinsConcurrently([pNullSaves, pParseFail], { id: 7 }, 'NonTransient', {
      nowMs: todayMs,
      skipJitter: true,
      batchPidgetsFn: async () => new Map(),
      fetchPinHybridFn: async (pid) => (pid === '940000000001'
        ? { ok: true, status: 200, pinResourceChecked: true, pin: { pin_id: pid, title: 'Ad Pin Without Saves' } }
        : { ok: false, status: 200, pin: null, error: 'parse_failed' }),
      fetchPinFromPinterestFn: async () => ({ ok: false, status: 200, pin: null, error: 'parse_failed' })
    });

    assert.equal(nonTransientOut.length, 2, 'Must NOT silently drop non-transient unhydratable pins');
    for (const rec of nonTransientOut) {
      assert.equal(rec.is_hydrated, false, 'Must NEVER falsely mark is_hydrated=true');
      assert.equal(rec.save_count, null, 'Must NEVER forge save_count=0');
      assert.equal(rec.has_explicit_saves, false);
      assert.equal(rec.was_live_scraped, false);
      assert.equal(rec.scrape_failed, true);
      assert.equal(rec.extra_meta?.hydration_attempted_utc, todayUtc);
    }

    // Flush persists hydration_attempted_utc atomically without bumping crawled_at or last_polled_at
    const flushSql = createMockSql(() => []);
    const syncList = buildUnifiedSyncList([pNullSaves, pParseFail], nonTransientOut, 7);
    await flushToUnifiedPostgres(syncList, { id: 7, workspace_id: 2 }, null, { sql: flushSql, workspaceId: 2 });
    const stampCall = flushSql.calls.find((c) => /UPDATE universal_master_pins ump[\s\S]*hydration_attempted_utc/i.test(c.sql));
    assert.ok(stampCall, 'flushToUnifiedPostgres must atomically stamp hydration_attempted_utc on UMP');
    const stampedRows = unwrapJsonb(stampCall.values[0]);
    assert.deepEqual(stampedRows, [
      { pin_id: '940000000001', attempted_utc: todayUtc },
      { pin_id: '940000000002', attempted_utc: todayUtc }
    ]);
    assert.equal(flushSql.calls.some((c) => /UPDATE keyword_serp_positions/i.test(c.sql)), false, 'Unhydratable attempt must not bump SERP crawled_at');
    assert.equal(flushSql.calls.some((c) => /UPDATE workspace_newborn_pins/i.test(c.sql)), false, 'Unhydratable attempt must not bump newborn last_polled_at');

    // 2. Transient errors (429, 403, 503, timeout isTransient, breaker open) MUST NEVER stamp hydration_attempted_utc
    const transientCases = [
      { label: '429', res: { ok: false, status: 429, rate_limited: true, error: 'HTTP 429' } },
      { label: '403', res: { ok: false, status: 403, error: 'HTTP 403' } },
      { label: '503', res: { ok: false, status: 503, is_transient_error: true, error: 'HTTP 503' } },
      { label: 'timeout', res: { ok: false, status: 0, isTransient: true, error: 'ETIMEDOUT' } },
      { label: 'breaker', res: { ok: false, status: 429, circuit_open: true, error: 'CIRCUIT_BREAKER_OPEN' } }
    ];
    for (const tc of transientCases) {
      const out = await inspectPinsConcurrently([mkPin('940000000010')], { id: 7 }, `Tr-${tc.label}`, {
        nowMs: todayMs,
        skipJitter: true,
        batchPidgetsFn: async () => new Map(),
        fetchPinHybridFn: async () => tc.res,
        fetchPinFromPinterestFn: async () => tc.res
      });
      assert.equal(out.length, 0, `Transient ${tc.label} must NOT emit hydration_attempted_utc record`);
    }

    // 3. Same-day attempted pin is skipped with 0 HTTP fetches today, then retried tomorrow UTC or on force=true
    let liveCalls = 0;
    const attemptedPin = mkPin('940000000020', { metadata: { hydration_attempted_utc: todayUtc } });
    const skippedSameDay = await inspectPinsConcurrently([attemptedPin], { id: 7 }, 'SameDaySkip', {
      nowMs: todayMs + 3_600_000,
      skipJitter: true,
      batchPidgetsFn: async () => new Map(),
      fetchPinHybridFn: async () => { liveCalls += 1; return { ok: true, status: 200, pin: { pin_id: '940000000020', save_count: 55, has_explicit_saves: true } }; }
    });
    assert.deepEqual([liveCalls, skippedSameDay.length, skippedSameDay[0].same_day_attempt_skipped, skippedSameDay[0].skip_db_flush, skippedSameDay[0].is_hydrated], [0, 1, true, true, false]);

    const nextDayOut = await inspectPinsConcurrently([attemptedPin], { id: 7 }, 'NextDayRetry', {
      nowMs: Date.parse('2026-12-22T01:00:00.000Z'),
      skipJitter: true,
      batchPidgetsFn: async () => new Map(),
      fetchPinHybridFn: async () => { liveCalls += 1; return { ok: true, status: 200, pin: { pin_id: '940000000020', save_count: 55, has_explicit_saves: true } }; }
    });
    assert.deepEqual([liveCalls, nextDayOut[0].save_count, nextDayOut[0].is_hydrated, nextDayOut[0].extra_meta?.hydration_attempted_utc], [1, 55, true, undefined]);

    // 4. countRemainingUnhydratedTodayPins excludes same-day hydration_attempted_utc in both folder & keyword-id SQL branches
    for (const scope of [{ folderId: 9 }, { velocityKeywordIds: [7, 8] }]) {
      const remSql = createMockSql((q) => (/AS remaining/i.test(q) ? [{ remaining: 0 }] : []));
      const res = await evaluateAndDispatchDailyPulseResume(remSql, {
        env: { STAGE1B_RESULT: 'success' }, workspaceId: 2, ...scope, nowMs: todayMs
      });
      assert.equal(res.reason, 'complete');
      const remCall = remSql.calls.find((c) => /AS remaining/i.test(c.sql));
      assert.match(remCall.sql, /COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\)\s*<>\s*\$\d+/i);
      assert.ok(remCall.values.includes(todayUtc));
    }
  });
});

describe('W4.4 Finding #8 — Taxonomy Stage-2 Label & Workflow Hygiene', () => {
  it('uses Taxonomy labels on Stage 2 finalize-and-notify and passes verifyWorkflowVaultAndDualModeHygiene', async () => {
    const yaml = await loadWorkflowText('taxonomy-harvester.yml');
    assert.match(yaml, /# STAGE 2: Consolidated Taxonomy Back-Sync, True Folder Summary & Cache Notify/);
    assert.match(yaml, /name:\s*Stage 2 - Finalize Taxonomy Sync & Notify VPS/);
    assert.match(yaml, /name:\s*4\. Consolidate Taxonomy Sync, Stamp True Folder Totals & Invalidate VPS Cache/);
    assert.equal(/Finalize Domain Sync|Consolidate Domain Sync|Domain Back-Sync/.test(yaml), false);

    const hygiene = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(hygiene.ok, true, `Workflow hygiene failed: ${hygiene.errors.join(' | ')}`);
  });
});
