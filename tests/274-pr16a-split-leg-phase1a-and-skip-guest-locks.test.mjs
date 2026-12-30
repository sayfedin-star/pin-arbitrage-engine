/**
 * tests/274-pr16a-split-leg-phase1a-and-skip-guest-locks.test.mjs
 *
 * PR-16A Offline Behavioral Suite 2 (`<= 480 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  (1) `phase1a-due-sql.mjs` `claimMode` (`all | dual | guest_only | guest_fallback | auth_only`),
 *      `resolveWorkspacePhase1AClaimMode`, `todayUtcIso` alias & `TypeError` on invalid modes.
 *  (2) Strict `1.00x` Guest-only ceiling under `'guest_fallback'`: crawls Guest-due rows once
 *      (`last_crawl_status = 'partial'`, never `'ok'`), stamps `phase1a_auth_deferred_count` on
 *      `daily_pulse_manifest`, triggers `evaluatePhase1AResumeCore` (`needs_phase1a_resume = true`),
 *      and exits cleanly in `0` extra iterations when `0` Guest-due rows remain.
 *  (3) Wave-2 `skipGuestPass = true` post-cooldown `'auth_only'` recovery locks:
 *      (a) preserves prior `last_crawl_summary.{guest_organic_pins,guest_resolved_pins,guest_unresolved_e1_pins,guest_incomplete}`
 *          and `last_guest_crawled_at`, and
 *      (b) preserves Guest organic ranks, `keyword_serp_guest_unresolved`, and Guest-seen promoted ads
 *          (`seen_in_guest: true`) while deactivating stale Auth-only unseen ads and upgrading `last_crawl_status = 'ok'`.
 *  (4) Bulk fleet Phase 1A (`skipTier3Pidgets: true`) makes `0` `widgets.pinterest.com` HTTP requests
 *      even when unresolved Guest `e1_*` pins have `creator_username` & board metadata.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isPhase1aCompletedFreshSql, isPhase1aDueSql, resolveWorkspacePhase1AClaimMode } from '../src/modules/keywords/phase1a-due-sql.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { buildDualSerpMetadataAndStatus, executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { createCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { runPhase1ASerpHarvestForKeyword } from '../scripts/lib/keyword-velocity-db.mjs';
import { persistSerpPromotedPinsTx } from '../src/modules/keywords/serp-promoted-store.mjs';
import { resolveGuestCandidatesWithMultiSignal } from '../src/modules/keywords/serp-guest-resolver.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { evaluatePhase1AResumeCore } from '../scripts/lib/keyword-fleet-phase1a-resume.mjs';
import { loadDailyPulseManifestSnapshot } from '../scripts/lib/keyword-fleet-manifest.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { createMockSql, withMockedGlobalFetch, okJson, TEST_ENCRYPTION_KEY_HEX } from './helpers/mock-harness.mjs';

const RAW_COOKIE = '_pinterest_sess=pr16aSplitLegCookie_11223344; _auth=1';
const TODAY_UTC = new Date().toISOString().slice(0, 10);

function makePinItem(idx, { prefix = '910000000', promoted = false, e1 = false, creator = 'maker_one' } = {}) {
  const hex = idx.toString(16).padStart(4, '0');
  const sig = `aabbccdd00112233445566778899${hex}`;
  return {
    type: 'pin', id: e1 ? `e1_guest_token_${hex}` : `${prefix}${String(idx).padStart(3, '0')}`,
    title: `Ceramic Lamp ${idx}`, domain: 'studio.example.com', link: `https://studio.example.com/item/${idx}`,
    images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${sig}.jpg` } },
    aggregated_pin_data: { aggregated_stats: { saves: 120 + idx } }, repin_count: 10 + idx,
    pinner: { username: creator }, board: { owner: { username: creator }, slug: 'lighting-ideas', name: 'Lighting Ideas' },
    ...(promoted ? { is_promoted: true, ad_match_reason: 'promoted', advertiser_name: `Brand ${idx}` } : {})
  };
}

const makeSerpPayload = (results) => ({ resource_response: { data: { results }, bookmark: '-end-' } });

function makeCrawlMockSql({ kwRow, priorUnresolvedCount = 0 } = {}) {
  return createMockSql((q) => {
    if (/FROM\s+tracked_keywords\s+tk/i.test(q)) return [kwRow];
    if (/INSERT\s+INTO\s+workspace_keywords/i.test(q)) return [{ id: kwRow.id }];
    if (/FROM\s+keyword_ignored_pins/i.test(q)) return [];
    if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5, capture_promoted_ads: true }];
    if (/FROM\s+workspace_cookie_pool/i.test(q)) return [];
    if (/COUNT\(\*\)::int\s+AS\s+cnt\s+FROM\s+keyword_serp_guest_unresolved/i.test(q)) return [{ cnt: priorUnresolvedCount }];
    if (/FROM\s+keyword_serp_positions/i.test(q)) return [];
    if (/FROM\s+pins_daily_metrics/i.test(q)) return [];
    if (/FROM\s+universal_master_pins/i.test(q)) return [];
    return [];
  });
}

describe('274.1 phase1a-due-sql.mjs claimMode Matrix & resolveWorkspacePhase1AClaimMode', () => {
  it('resolves claimMode from live pool counts, emits exact SQL complements, and rejects invalid claimModes with TypeError', () => {
    assert.deepEqual([
      resolveWorkspacePhase1AClaimMode({ enabledCookieCount: 1, healthyCookieCount: 1 }),
      resolveWorkspacePhase1AClaimMode({ enabledCookieCount: 2, healthyCookieCount: 1 }),
      resolveWorkspacePhase1AClaimMode({ enabledCookieCount: 1, healthyCookieCount: 0 }),
      resolveWorkspacePhase1AClaimMode({ enabledCookieCount: 3, healthyCookieCount: 0 }),
      resolveWorkspacePhase1AClaimMode({ enabledCookieCount: 0, healthyCookieCount: 0 }),
      resolveWorkspacePhase1AClaimMode({ enabledCookieCount: true, healthyCookieCount: true }),
      resolveWorkspacePhase1AClaimMode()
    ], ['dual', 'dual', 'guest_fallback', 'guest_fallback', 'guest_only', 'guest_only', 'guest_only']);

    const sql = createMockSql();
    const modes = ['all', 'dual', 'guest_only', 'guest_fallback', 'auth_only'];
    const fragments = Object.fromEntries(modes.map((m) => [
      m,
      {
        fresh: isPhase1aCompletedFreshSql(sql, { wkAlias: 'wk', utcDate: '2026-12-30', claimMode: m }).text,
        due: isPhase1aDueSql(sql, { wkAlias: 'wk', todayUtcIso: '2026-12-30', claimMode: m }).text
      }
    ]));

    for (const m of modes) {
      assert.equal(fragments[m].due, `NOT (${fragments[m].fresh})`, `${m}: isPhase1aDueSql must be exact NOT(...) complement`);
    }
    assert.equal(fragments.all.fresh, fragments.dual.fresh);
    assert.match(fragments.dual.fresh, /wk\.last_crawled_at[\s\S]*last_crawl_status, 'pending'\) = 'ok'/i);
    assert.equal(fragments.guest_only.fresh, fragments.guest_fallback.fresh);
    assert.match(fragments.guest_fallback.fresh, /wk\.last_guest_crawled_at[\s\S]*OR[\s\S]*wk\.last_crawled_at/i);
    assert.match(fragments.auth_only.fresh, /wk\.last_auth_crawled_at[\s\S]*last_crawl_status, 'pending'\) = 'ok'/i);

    const staleFrag = isPhase1aCompletedFreshSql(sql, { wkAlias: 'wk', staleBeforeIso: '2026-12-30T00:00:00.000Z', claimMode: 'guest_fallback' }).text;
    assert.match(staleFrag, /wk\.last_guest_crawled_at >= '2026-12-30T00:00:00\.000Z'::timestamptz/i);

    for (const bad of ['invalid', '', 'AUTH_ONLY', null, 123]) {
      assert.throws(() => isPhase1aDueSql(sql, { utcDate: '2026-12-30', claimMode: bad }), TypeError);
    }
    assert.throws(() => isPhase1aCompletedFreshSql(sql, { claimMode: 'dual' }), TypeError);
  });
});

describe('274.2 1.00x Guest-Only Ceiling Under guest_fallback, Manifest Deferral Stamp & Phase 1A Resume Trigger', () => {
  it('crawls Guest-due rows once (status=partial), stamps phase1a_auth_deferred_count, triggers resume, and exits in 0 extra iterations', async () => {
    const kwIds = [101, 102];
    const kwState = new Map(kwIds.map((id) => [id, {
      id, keyword: `decor ${id}`, last_crawled_at: null, last_auth_crawled_at: null, last_guest_crawled_at: null, last_crawl_status: 'pending'
    }]));
    const manifestKey = 'daily-pulse:keyword_sweep:w1:test:pr16a';
    const manifestStore = new Map([[manifestKey, {
      version: 1, mode: 'keyword_sweep', workspace_id: 1, target_utc_date: TODAY_UTC,
      trigger_source: 'overnight', scope_key: 'w1:global', serp_keyword_ids: kwIds,
      transient_deferred_count: 0, phase1a_auth_deferred_count: 0
    }]]);
    let claimCalls = 0, guestHttpCalls = 0, authHttpCalls = 0;
    const encCookie = encryptSecret(RAW_COOKIE, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const futureCooldown = new Date(Date.now() + 300_000).toISOString();

    const makeSweepSql = () => createMockSql((q, vals) => {
      if (/COUNT\(DISTINCT\s+wk\.keyword_id\)::int\s+AS\s+queue_depth/i.test(q)) {
        const dueCnt = Array.from(kwState.values()).filter((r) => r.last_crawl_status !== 'ok').length;
        return dueCnt > 0 ? [{ workspace_id: 1, queue_depth: dueCnt, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 0, min_target_rps: 1.15 }] : [];
      }
      if (/FOR\s+UPDATE\s+OF\s+wk\s+SKIP\s+LOCKED/i.test(q)) {
        claimCalls += 1;
        assert.match(q, /wk\.last_guest_crawled_at/i, 'Cooling K_enabled=1 workspace must claim in guest_fallback mode');
        return Array.from(kwState.values())
          .filter((r) => !r.last_guest_crawled_at && r.last_crawl_status !== 'ok')
          .map((r) => ({ workspace_id: 1, keyword_id: r.id, last_crawled_at: r.last_crawled_at, crawl_lease_token: vals.find((v) => typeof v === 'string' && v.includes('-')) || '11111111-1111-4111-8111-111111111111' }));
      }
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5, capture_promoted_ads: false }];
      if (/FROM\s+workspace_cookie_pool/i.test(q)) return [{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: encCookie, auth_cooldown_until: futureCooldown, aimd_target_rps: 1.15 }];
      if (/FROM\s+tracked_keywords\s+tk/i.test(q) && /ANY\(/i.test(q)) {
        return Array.from(kwState.values()).map((r) => ({
          id: r.id, keyword: r.keyword, category: 'Home', target_pin_count: 5, capture_promoted_ads: false,
          newborn_enabled_folder_id: null, has_any_campaign_folder: false, metadata: {},
          last_crawled_at: r.last_crawled_at, last_auth_crawled_at: r.last_auth_crawled_at, last_guest_crawled_at: r.last_guest_crawled_at
        }));
      }
      if (/FROM\s+tracked_keywords\s+tk/i.test(q)) {
        const row = kwState.get(Number(vals[vals.length - 1])) || kwState.get(101);
        return [{ id: row.id, keyword: row.keyword, category: 'Home', target_pin_count: 5, capture_promoted_ads: false, metadata: {} }];
      }
      if (/INSERT\s+INTO\s+workspace_keywords/i.test(q)) return [{ id: Number(vals[1]) }];
      if (/UPDATE\s+workspace_keywords\s+SET[\s\S]*last_crawl_status\s*=/i.test(q)) {
        const row = kwState.get(Number(vals[vals.length - 2]));
        if (row) {
          row.last_crawled_at = vals[3] || row.last_crawled_at;
          row.last_auth_crawled_at = vals[4] || row.last_auth_crawled_at;
          row.last_guest_crawled_at = vals[5] || row.last_guest_crawled_at;
          row.last_crawl_status = vals[6];
        }
        return [];
      }
      if (/INSERT\s+INTO\s+trends_cache/i.test(q) && vals[0] === 'daily_pulse_manifest') {
        const fk = String(vals[1]), patch = typeof vals[2] === 'string' ? JSON.parse(vals[2]) : vals[2], prev = manifestStore.get(fk) || {};
        manifestStore.set(fk, { ...prev, ...patch, phase1a_auth_deferred_count: Number(prev.phase1a_auth_deferred_count || 0) + Number(patch?.phase1a_auth_deferred_count || 0) });
        return [];
      }
      if (/SELECT\s+payload\s+FROM\s+trends_cache/i.test(q)) {
        const fk = vals.find((v) => typeof v === 'string' && manifestStore.has(v));
        return fk ? [{ payload: manifestStore.get(fk) }] : [];
      }
      if (/AS\s+phase1a_due_count/i.test(q)) return [{ phase1a_due_count: Array.from(kwState.values()).filter((r) => r.last_crawl_status !== 'ok').length }];
      return [];
    });

    const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
    process.env.COOKIE_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY_HEX;
    try {
      const mockGuestFetch = async (url, init) => {
        const hdrs = init?.headers || {};
        const cookieHdr = hdrs.Cookie || hdrs.cookie || '';
        if (cookieHdr) authHttpCalls += 1;
        else if (String(url).includes('BaseSearchResource')) guestHttpCalls += 1;
        return okJson(makeSerpPayload([1, 2, 3, 4, 5, 6].map((i) => makePinItem(i))));
      };

      const sql1 = makeSweepSql();
      await withMockedGlobalFetch(mockGuestFetch, () => runGlobalKeywordSweepMode({
        sql: sql1,
        cfg: {
          fleetPhase: 'phase1a', workerIndex: 0, workerTotal: 2,
          workspaceIdInput: 1, enableSerpHarvest: true, rawTargetKeyword: 'all',
          manifestKey, targetUtcDate: TODAY_UTC, useWorkStealingQueue: true
        }
      }));

      // Both keywords crawled once under Guest-only ('partial', never 'ok'), 0 auth wire calls, claim loop stops on 2nd check (0 extra crawls)
      assert.deepEqual([authHttpCalls, guestHttpCalls, claimCalls], [0, 2, 2]);
      for (const r of kwState.values()) {
        assert.equal(r.last_crawl_status, 'partial', 'guest_fallback must mark partial, never ok');
        assert.ok(r.last_guest_crawled_at, 'last_guest_crawled_at must be stamped');
        assert.equal(r.last_auth_crawled_at, null, 'last_auth_crawled_at must remain null');
      }
      const snap1 = await loadDailyPulseManifestSnapshot(sql1, manifestKey);
      assert.equal(snap1.phase1aAuthDeferredCount, 2, 'daily_pulse_manifest must record phase1a_auth_deferred_count=2');

      // evaluatePhase1AResumeCore triggers needs_phase1a_resume=true purely from phase1a_auth_deferred_count > 0
      const resumeEval = await evaluatePhase1AResumeCore(sql1, { env: { STAGE1A_RESULT: 'success', TRIGGER_SOURCE: 'overnight' }, manifestKey, workspaceId: 1, todayUtcIso: TODAY_UTC, inDagResume: true });
      assert.deepEqual([resumeEval.needs_phase1a_resume, resumeEval.remaining_phase1a_due, resumeEval.reason], [true, 2, 'in_dag_phase1a_resume_requested']);

      // Pass 2 while STILL cooling: 0 Guest-due rows remain -> exits cleanly in 0 extra crawl iterations (1 claim -> []) and still stamps deferral!
      const manifestKey2 = 'daily-pulse:keyword_sweep:w1:test:pr16a:p2';
      manifestStore.set(manifestKey2, { version: 1, mode: 'keyword_sweep', workspace_id: 1, target_utc_date: TODAY_UTC, trigger_source: 'overnight', scope_key: 'w1:global', phase1a_auth_deferred_count: 0 });
      claimCalls = 0;
      const guestCallsBeforeP2 = guestHttpCalls;
      const sql2 = makeSweepSql();
      await withMockedGlobalFetch(mockGuestFetch, () => runGlobalKeywordSweepMode({
        sql: sql2,
        cfg: { fleetPhase: 'phase1a', workerIndex: 0, workerTotal: 2, workspaceIdInput: 1, enableSerpHarvest: true, rawTargetKeyword: 'all', manifestKey: manifestKey2, targetUtcDate: TODAY_UTC, useWorkStealingQueue: true }
      }));
      assert.deepEqual([claimCalls, guestHttpCalls - guestCallsBeforeP2, authHttpCalls], [1, 0, 0]);
      const snap2 = await loadDailyPulseManifestSnapshot(sql2, manifestKey2);
      assert.equal(snap2.phase1aAuthDeferredCount, 2, 'Zero-claim cooling pass must still stamp phase1a_auth_deferred_count');
    } finally {
      if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
      else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    }
  });
});

describe('274.3 Wave-2 skipGuestPass=true Post-Cooldown auth_only Recovery Locks (Landmines #1 & #2)', () => {
  it('preserves Guest summary fields, last_guest_crawled_at, Guest organic/unresolved, and seen_in_guest ads while deactivating stale Auth-only ads & upgrading to ok', async () => {
    const priorGuestTs = `${TODAY_UTC}T01:30:00.000Z`;
    const priorSummary = {
      total: 0, auth_count: 0,
      guest_resolved_count: 14, guest_unresolved_count: 4,
      guest_organic_pins: 18, guest_resolved_pins: 14, guest_unresolved_e1_pins: 4, guest_incomplete: false,
      promoted_count: 2
    };
    const kwRow = {
      id: 205, keyword: 'oak nightstand', category: 'Home', target_pin_count: 5, capture_promoted_ads: true,
      newborn_enabled_folder_id: null, has_any_campaign_folder: false,
      metadata: { last_crawl_summary: priorSummary },
      top_pin_id: null, top_pin_title: null, top_pin_image: null,
      last_crawled_at: priorGuestTs, last_auth_crawled_at: null, last_guest_crawled_at: priorGuestTs, first_tracked_at: '2026-12-01T00:00:00Z'
    };

    // Unit check of buildDualSerpMetadataAndStatus with runGuestPass=false
    const metaOut = buildDualSerpMetadataAndStatus({
      keywordRow: kwRow, authPassAttempted: true, authPassSucceeded: true, guestPassSucceeded: false, runGuestPass: false,
      authFetchRes: { authExpired: false }, crawledCount: 6,
      guestResolution: { resolvedGuestPins: [], unresolvedGuestPins: [] }, totalGuestObserved: 0, totalPromotedObserved: 1,
      capturePromotedAds: true, isSuspectedIncompleteCrawl: false, guestIncomplete: true,
      climbedCount: 1, droppedCount: 0, stableCount: 2, newEntryCount: 3, droppedOutList: []
    });
    assert.deepEqual(
      [metaOut.crawlStatus, metaOut.lastGuestCrawledAtVal, Boolean(metaOut.lastAuthCrawledAtVal)],
      ['ok', null, true]
    );
    assert.deepEqual({
      guest_organic_pins: metaOut.updatedMetadata.last_crawl_summary.guest_organic_pins,
      guest_resolved_pins: metaOut.updatedMetadata.last_crawl_summary.guest_resolved_pins,
      guest_unresolved_e1_pins: metaOut.updatedMetadata.last_crawl_summary.guest_unresolved_e1_pins,
      guest_incomplete: metaOut.updatedMetadata.last_crawl_summary.guest_incomplete
    }, { guest_organic_pins: 18, guest_resolved_pins: 14, guest_unresolved_e1_pins: 4, guest_incomplete: false });

    // Full crawlKeywordSERP recovery pass under claimMode='auth_only' AND fleet claimMode='dual' with same-day last_guest_crawled_at
    for (const modeUnderTest of ['auth_only', 'dual']) {
      const recSql = makeCrawlMockSql({ kwRow, priorUnresolvedCount: 4 });
      let guestFetches = 0, authFetches = 0;
      const authItems = [
        ...[1, 2, 3, 4, 5, 6].map((i) => makePinItem(i, { prefix: '920000000' })),
        makePinItem(99, { prefix: '988000000', promoted: true })
      ];
      const res = await withMockedGlobalFetch(
        async (_url, init) => {
          const cookieHdr = init?.headers?.Cookie || init?.headers?.cookie || '';
          if (cookieHdr) authFetches += 1;
          else guestFetches += 1;
          return okJson(makeSerpPayload(authItems));
        },
        () => crawlKeywordSERP(recSql, 205, {
          workspaceId: 1, cookie: RAW_COOKIE, claimMode: modeUnderTest, authLeaseMode: 'fleet',
          skip_top_enrich: true, max_serp_pins: 5, force: true
        })
      );

      assert.deepEqual([res.success, res.mode, guestFetches, authFetches], [true, 'auth_only', 0, 1], `${modeUnderTest}: must skip Guest HTTP pass`);

      // Lock (a): workspace_keywords UPDATE upgrades to 'ok', passes NULL for last_guest_crawled_at (COALESCE preserves prior), preserves last_crawl_summary.guest_*
      const wkUpdate = recSql.calls.find((c) => /UPDATE\s+workspace_keywords\s+SET[\s\S]*last_crawl_status\s*=/i.test(c.sql));
      assert.ok(wkUpdate);
      assert.equal(wkUpdate.values[5], null, `${modeUnderTest}: last_guest_crawled_at bind must be null so COALESCE preserves prior`);
      assert.equal(wkUpdate.values[6], 'ok', `${modeUnderTest}: must upgrade last_crawl_status to ok`);
      const persistedMeta = typeof wkUpdate.values[9] === 'string' ? JSON.parse(wkUpdate.values[9]) : wkUpdate.values[9];
      assert.deepEqual({
        guest_organic_pins: persistedMeta.last_crawl_summary.guest_organic_pins,
        guest_resolved_pins: persistedMeta.last_crawl_summary.guest_resolved_pins,
        guest_unresolved_e1_pins: persistedMeta.last_crawl_summary.guest_unresolved_e1_pins,
        guest_incomplete: persistedMeta.last_crawl_summary.guest_incomplete
      }, { guest_organic_pins: 18, guest_resolved_pins: 14, guest_unresolved_e1_pins: 4, guest_incomplete: false });

      // Lock (b): 0 Guest-side organic eviction, 0 keyword_serp_guest_unresolved upserts/evictions, and leg-scoped promoted deactivation preserving seen_in_guest=true
      assert.equal(recSql.calls.some((c) => /WITH\s+active_top10_stats[\s\S]*missed_guest_days\s*=/i.test(c.sql)), false, `${modeUnderTest}: must NOT run Guest-side organic eviction`);
      assert.equal(recSql.calls.some((c) => /(?:INSERT\s+INTO|UPDATE)\s+keyword_serp_guest_unresolved/i.test(c.sql)), false, `${modeUnderTest}: must NOT upsert or evict keyword_serp_guest_unresolved`);
      const promoDeact = recSql.calls.find((c) => /UPDATE\s+keyword_serp_promoted_pins/i.test(c.sql));
      assert.ok(promoDeact, `${modeUnderTest}: must run leg-scoped promoted deactivation`);
      assert.match(promoDeact.sql, /is_active_latest\s*=\s*\(COALESCE\(metadata->>'seen_in_guest',\s*'false'\)\s*=\s*'true'\)/i);
      assert.match(promoDeact.sql, /jsonb_set\(COALESCE\(metadata,\s*'\{\}'::jsonb\),\s*'\{seen_in_auth\}',\s*'false'::jsonb,\s*true\)/i);
    }

    // Direct verification of guest-only leg in persistSerpPromotedPinsTx preserves seen_in_auth=true
    const gSql = createMockSql();
    await persistSerpPromotedPinsTx(gSql, {
      workspaceId: 1, keywordId: 205, authPromoted: [], guestPromoted: [{ ad_identity_key: '988000000001', pin_id: '988000000001', slot: 2, mode: 'guest' }],
      deactivateUnseen: true, authLegCommitted: false, guestLegCommitted: true
    });
    const gDeact = gSql.calls.find((c) => /UPDATE\s+keyword_serp_promoted_pins/i.test(c.sql));
    assert.match(gDeact.sql, /is_active_latest\s*=\s*\(COALESCE\(metadata->>'seen_in_auth',\s*'false'\)\s*=\s*'true'\)/i);
    assert.match(gDeact.sql, /jsonb_set\(COALESCE\(metadata,\s*'\{\}'::jsonb\),\s*'\{seen_in_guest\}',\s*'false'::jsonb,\s*true\)/i);
  });
});

describe('274.4 Bulk Fleet Phase 1A (skipTier3Pidgets=true) Makes 0 widgets.pinterest.com Calls', () => {
  it('makes 0 widgets.pinterest.com HTTP requests for unresolved e1_* pins with creator_username while interactive mode still queries Pidgets', async () => {
    const e1Item = makePinItem(7, { e1: true, creator: 'artisan_creator' });
    const e1Sig = 'aabbccdd001122334455667788990007';
    const kwRow = {
      id: 309, keyword: 'linen curtain', category: 'Home', target_pin_count: 5, capture_promoted_ads: false,
      newborn_enabled_folder_id: null, has_any_campaign_folder: false, metadata: {},
      last_crawled_at: null, last_auth_crawled_at: null, last_guest_crawled_at: null, first_tracked_at: '2026-12-01T00:00:00Z'
    };

    const pidgetsUrls = [];
    const fleetSql = makeCrawlMockSql({ kwRow });
    const guestResults = [
      ...[1, 2, 3, 4, 5].map((i) => makePinItem(i, { prefix: '930000000' })),
      e1Item
    ];

    const fleetRes = await withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('widgets.pinterest.com')) {
          pidgetsUrls.push(String(url));
          return okJson({ data: { pins: [{ id: '930000000999', images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${e1Sig}.jpg` } } }] } });
        }
        return okJson(makeSerpPayload(guestResults));
      },
      () => crawlKeywordSERP(fleetSql, 309, {
        workspaceId: 1, cookie: '', claimMode: 'guest_only', authLeaseMode: 'fleet',
        skip_top_enrich: true, max_serp_pins: 6, force: true
      })
    );
    assert.deepEqual([fleetRes.success, fleetRes.unresolved_guest_count, pidgetsUrls.length], [true, 1, 0], 'Fleet authLeaseMode=fleet must default skipTier3Pidgets=true -> 0 widgets.pinterest.com requests');

    // Direct resolveGuestCandidatesWithMultiSignal(skipTier3Pidgets: true) vs (skipTier3Pidgets: false)
    const cand = [{
      guest_rank_position: 1, numeric_pin_id: null, raw_id: e1Item.id, is_e1_token: true,
      image_signature: e1Sig, creator_username: 'artisan_creator', raw_item: e1Item
    }];
    const directUrls = [];
    const rSkip = await withMockedGlobalFetch(
      async (url) => { directUrls.push(String(url)); return okJson({ data: { pins: [] } }); },
      () => resolveGuestCandidatesWithMultiSignal(createMockSql(), { workspaceId: 1, keywordId: 309, guestCandidates: cand, skipTier3Pidgets: true })
    );
    assert.deepEqual([directUrls.length, rSkip.unresolvedGuestPins.length, rSkip.stats.tier3_pidgets_resolved], [0, 1, 0]);

    const rAllow = await withMockedGlobalFetch(
      async (url) => {
        directUrls.push(String(url));
        return okJson({ data: { pins: [{ id: '930000000999', images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${e1Sig}.jpg` } } }] } });
      },
      () => resolveGuestCandidatesWithMultiSignal(createMockSql(), { workspaceId: 1, keywordId: 309, guestCandidates: cand, skipTier3Pidgets: false })
    );
    assert.equal(directUrls.some((u) => u.includes('widgets.pinterest.com')), true, 'Interactive skipTier3Pidgets=false must still query widgets.pinterest.com');
    assert.deepEqual([rAllow.resolvedGuestPins.length, rAllow.resolvedGuestPins[0]?.pin_id, rAllow.stats.tier3_pidgets_resolved], [1, '930000000999', 1]);
  });
});

describe('274.5 [P1-1 & P1-2] Cooldown Deferral Status/Lease Preservation & skipGuestPass sharedGuestFetchResult Isolation', () => {
  it('writes partial (never soft_blocked) on Wave-2 >20s cooldown deferral, ignores sharedGuestFetchResult under skipGuestPass, and skips fresh multi-WS Guest prefetch', async () => {
    const todayTs = `${TODAY_UTC}T01:30:00.000Z`;
    const kwRow = {
      id: 410, keyword: 'brass sconce', category: 'Home', target_pin_count: 5, capture_promoted_ads: true,
      newborn_enabled_folder_id: null, has_any_campaign_folder: false,
      metadata: { last_crawl_summary: { guest_organic_pins: 10, guest_resolved_pins: 8, guest_unresolved_e1_pins: 2, guest_incomplete: false } },
      last_crawled_at: todayTs, last_auth_crawled_at: null, last_guest_crawled_at: todayTs, first_tracked_at: '2026-12-01T00:00:00Z'
    };

    // [P1-1] auth_only & fleet dual (same-day last_guest_crawled_at) with >20s cooling cookie -> partial (NEVER soft_blocked), lease released, 0 HTTP
    const nowMs = Date.now();
    const coolingSess = createCookiePoolSession({
      workspaceId: 1,
      cookies: [{ id: 9, rawCookie: RAW_COOKIE, formattedCookie: RAW_COOKIE, cookieHealth: 'valid', isEnabled: true, authCooldownUntilMs: nowMs + 45_000 }],
      nowFn: () => nowMs, checkSharedGuard: false
    });
    for (const mode of ['auth_only', 'dual']) {
      let httpCalls = 0;
      const p11Sql = makeCrawlMockSql({ kwRow });
      const out = await withMockedGlobalFetch(
        async () => { httpCalls += 1; return okJson(makeSerpPayload([])); },
        () => crawlKeywordSERP(p11Sql, 410, {
          workspaceId: 1, claimMode: mode, authLeaseMode: 'fleet', poolSession: coolingSess,
          skip_top_enrich: true, max_serp_pins: 5, force: true
        })
      );
      assert.deepEqual(
        [httpCalls, out.success, out.deferred, out.soft_blocked, out.reason, out.auth_lease_reason, out.lease_released],
        [0, true, true, false, 'auth_cooldown_deferred', 'cooldown_active', true],
        `${mode}: >20s cooldown deferral must return deferred partial outcome`
      );
      assert.equal(p11Sql.calls.some((c) => /last_crawl_status\s*=\s*'soft_blocked'/i.test(c.sql)), false);
      assert.equal(p11Sql.calls.some((c) => /last_crawl_status\s*=\s*'partial'/i.test(c.sql)), true);
    }

    // [P1-2a] skipGuestPass=true with non-null sharedGuestFetchResult ignores sharedGuestFetchResult completely
    const sharedGuest = { rawResults: [makePinItem(1), makePinItem(2), makePinItem(3), makePinItem(4), makePinItem(5)], promotedPins: [], preparedGuides: [] };
    const dualOut = await executeDualSerpPasses(createMockSql(), {
      workspaceId: 1, keywordId: 410, keywordText: 'brass sconce', query: 'brass%20sconce', rawCookie: '',
      targetCount: 5, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true,
      ignoredPinSet: new Set(), skipGuestPass: true, skipAuthPass: true, sharedGuestFetchResult: sharedGuest
    });
    assert.deepEqual([dualOut.guestFetchRes, dualOut.guestPassSucceeded, dualOut.guestResolution.resolvedGuestPins.length], [null, false, 0]);

    const p12Sql = makeCrawlMockSql({ kwRow });
    const authOnlyWithShared = await withMockedGlobalFetch(
      async () => okJson(makeSerpPayload([...[1, 2, 3, 4, 5, 6].map((i) => makePinItem(i, { prefix: '950000000' })), makePinItem(99, { prefix: '988000000', promoted: true })])),
      () => crawlKeywordSERP(p12Sql, 410, {
        workspaceId: 1, cookie: RAW_COOKIE, claimMode: 'auth_only', authLeaseMode: 'fleet',
        sharedGuestFetchResult: sharedGuest, skip_top_enrich: true, max_serp_pins: 5, force: true
      })
    );
    assert.deepEqual([authOnlyWithShared.mode, authOnlyWithShared.guest_pins_count], ['auth_only', 0]);
    assert.equal(p12Sql.calls.some((c) => /WITH\s+active_top10_stats[\s\S]*missed_guest_days\s*=/i.test(c.sql)), false);
    assert.equal(p12Sql.calls.some((c) => /(?:INSERT\s+INTO|UPDATE)\s+keyword_serp_guest_unresolved/i.test(c.sql)), false);
    assert.match(p12Sql.calls.find((c) => /UPDATE\s+keyword_serp_promoted_pins/i.test(c.sql))?.sql || '', /seen_in_guest/i);

    // [P1-2b] Multi-WS runPhase1ASerpHarvestForKeyword (fleet dual): 0 Guest HTTP calls when all owners fresh today, 1 when any owner stale
    const runMultiWsHarvest = async (ws2GuestTs) => {
      let guestCalls = 0;
      const preloaded = {
        ownerWorkspacesReliable: true, ownerWorkspacesByKw: new Map([[410, [1, 2]]]),
        maxTopNReliable: true, maxSerpTopNByWsKw: new Map([['1:410', 5], ['2:410', 5]]),
        ignoredPinsReliable: true, ignoredPinsByWsKw: new Map(),
        crawlContextByWsKw: new Map([['1:410', { ...kwRow, last_guest_crawled_at: todayTs }], ['2:410', { ...kwRow, last_guest_crawled_at: ws2GuestTs }]])
      };
      await withMockedGlobalFetch(
        async (_url, init) => {
          if (!(init?.headers?.Cookie || init?.headers?.cookie)) guestCalls += 1;
          return okJson(makeSerpPayload([1, 2, 3, 4, 5, 6].map((i) => makePinItem(i, { prefix: '960000000' }))));
        },
        () => runPhase1ASerpHarvestForKeyword(makeCrawlMockSql({ kwRow }), 410, {
          cookie: RAW_COOKIE, claimMode: 'dual', authLeaseMode: 'fleet', preloadedShardData: preloaded
        })
      );
      return guestCalls;
    };
    assert.deepEqual([await runMultiWsHarvest(todayTs), await runMultiWsHarvest('2026-01-01T00:00:00.000Z')], [0, 1]);
  });
});
