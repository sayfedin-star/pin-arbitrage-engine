/**
 * tests/helpers/phase4-serp-gate-tests.mjs
 *
 * Behavioral test suite for PAE V6 Phase 4:
 * - Pillar 4-1.4: Zero-Cookie SERP Creator Gate-Before-Insert, 30d GL caching, CB/429 safety, 0 Watchlist writes
 * - Quick Peek metadata (1,1) dead-shell & CB parity + trackCompetitor live transient-error guard
 * - Pillar 4-4.1: Fresh-Workspace Cold-Start 5-Keyword Intake (Guest-only & Dual-SERP) + Transactional defaults
 * - Section 1.2: Legacy settings & creator-seed contract preservation
 */

import assert from 'node:assert/strict';
import {
  extractDiscoveredSerpCreatorHandles,
  classifySerpCreatorProfileHeader,
  createCircuitSafeZeroCookieCreatorFetcher,
  gateSerpDiscoveredCreatorsBeforeInsert,
  runPostSerpCreatorAutoDiscovery
} from '../../src/modules/keywords/serp-crawler-creator-gate.mjs';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import {
  getAppSettings,
  resolveEffectiveSerpQuota,
  updateKeywordSettings,
  clampSerpTopN
} from '../../src/modules/keywords/settings.mjs';
import { resolveQuickPeekCreatorMetadata } from '../../src/modules/creators/quick-peek-metadata.mjs';
import { trackCompetitor } from '../../src/modules/creators/competitors-profile-sync.mjs';
import {
  assertCompetitorInWorkspace,
  enrollCreatorWorkspaceLink,
  deleteCompetitor,
  pruneDeadZeroOneCreators,
  resolveLocalCompetitorId,
  markCompetitorRemoved404
} from '../../src/modules/creators/competitors-seeds-and-admin.mjs';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  createWorkspace,
  getWorkspaceSettings,
  getWorkspaceSettingsBundle,
  updateWorkspaceSettings
} from '../../src/modules/workspaces/context.mjs';
import { buildWorkspaceCookieAad, encryptSecret } from '../../src/lib/secret-crypto.mjs';
import { buildDefaultExtractionTargetsForDb } from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker
} from '../../src/http/security-and-response.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const parseJsonVal = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

function makeGuestSearchPin(id, creator, title) {
  return {
    type: 'pin',
    id: String(id),
    title,
    grid_title: title,
    domain: `${creator}.example.com`,
    link: `https://${creator}.example.com/post/${id}`,
    repin_count: 140,
    aggregated_pin_data: { aggregated_stats: { saves: 680, done: 0 } },
    pinner: { username: creator, full_name: `${creator} Studio` },
    images: { orig: { url: `https://i.pinimg.com/originals/ab/cd/ef/${String(id).slice(-12).padStart(32, 'a')}.jpg` } }
  };
}

export async function runZeroCookieSerpCreatorGateTests() {
  resetPinterestCircuitBreaker();
  try {
    // 1. Handle extraction filters invalid/reserved/preview handles and deduplicates sorted
    const extracted = extractDiscoveredSerpCreatorHandles([
      { creator_username: '@Alpha_Biz', origin_creator_username: 'preview_brand_com', pinner_username: 'search' },
      { creator_username: 'alpha_biz', metadata: { pinner: { username: 'Beta_Creator' } } },
      { creator_username: '__system_internal', pinner_username: 'pinterest' },
      { creator_username: 'gamma.home' }
    ]);
    assert.deepEqual(extracted, ['alpha_biz', 'beta_creator', 'gamma.home']);

    // 2. Canonical classification covers business, aliases, personal, 0/0, 1/1, 404/410, and transient errors
    assert.equal(classifySerpCreatorProfileHeader({ ok: true, username: 'biz1', monthly_reach: 150000, profile_views: 200000, total_pins: 80, total_boards: 6 }).eligible, true);
    assert.equal(classifySerpCreatorProfileHeader({ ok: true, username: 'biz2', total_audience: 45000, monthly_views: 90000, pin_count: 40, board_count: 4 }).eligible, true);

    const personalCls = classifySerpCreatorProfileHeader({ ok: true, username: 'sarah_p', monthly_reach: 0, profile_views: 0, total_pins: 95, total_boards: 7, follower_count: 42, is_partner: false });
    assert.deepEqual({ c: personalCls.classification, e: personalCls.eligible, cache: personalCls.shouldCache30d }, { c: 'personal', e: false, cache: true });

    const dead00Cls = classifySerpCreatorProfileHeader({ ok: true, username: 'zero_shell', monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0, follower_count: 0 });
    assert.deepEqual({ c: dead00Cls.classification, e: dead00Cls.eligible, cache: dead00Cls.shouldCache30d }, { c: 'dead_shell', e: false, cache: true });

    const dead11Cls = classifySerpCreatorProfileHeader({ ok: true, username: 'one_shell', monthly_reach: 1, profile_views: 1, total_pins: 1, total_boards: 1, follower_count: 0 });
    assert.deepEqual({ c: dead11Cls.classification, e: dead11Cls.eligible, cache: dead11Cls.shouldCache30d }, { c: 'dead_shell', e: false, cache: true });

    const notFoundCls = classifySerpCreatorProfileHeader({ ok: false, status: 404, notFound: true }, 'missing_user');
    assert.deepEqual({ c: notFoundCls.classification, e: notFoundCls.eligible, cache: notFoundCls.shouldCache30d }, { c: 'not_found', e: false, cache: true });

    for (const transientRes of [
      { ok: false, status: 429, rate_limited: true },
      { ok: false, status: 403 },
      { ok: false, status: 503 },
      { ok: false, status: 429, circuit_breaker_open: true },
      { ok: false, status: 503, probe_cap_reached: true }
    ]) {
      const cls = classifySerpCreatorProfileHeader(transientRes, 'temp_err_user');
      assert.deepEqual({ c: cls.classification, e: cls.eligible, cache: cls.shouldCache30d }, { c: 'transient_error', e: false, cache: false });
    }

    // 3. gateSerpDiscoveredCreatorsBeforeInsert: skips existing & cached, enforces strict '' zero-cookie,
    //    rejects Personal / 0/0 / 1/1 / 404 (30d GL cache), admits Business, 0 profile/watchlist inserts
    const probeCalls = [];
    const cacheUpserts = [];
    const gateSql = createMockSql((q, vals) => {
      if (q.includes('FROM competitor_profiles')) return [{ username: 'already_biz' }];
      if (q.includes('FROM trends_cache')) {
        return [{ filter_key: 'cached_personal', payload: { classification: 'personal', is_personal_account: true }, expires_at: '2027-01-01T00:00:00Z' }];
      }
      if (q.includes('INSERT INTO trends_cache')) {
        cacheUpserts.push({ sql: q, vals });
        return [];
      }
      return [];
    });

    const mockProfiles = {
      live_biz: { ok: true, username: 'live_biz', display_name: 'Live Biz', monthly_reach: 240000, profile_views: 310000, total_pins: 180, total_boards: 14 },
      new_personal: { ok: true, username: 'new_personal', display_name: 'Mom Pins', monthly_reach: 0, profile_views: 0, total_pins: 75, total_boards: 9, follower_count: 18, is_partner: false },
      dead_zero: { ok: true, username: 'dead_zero', monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0, follower_count: 0 },
      dead_one: { ok: true, username: 'dead_one', monthly_reach: 1, profile_views: 1, total_pins: 1, total_boards: 1, follower_count: 0 },
      gone_404: { ok: false, status: 404, notFound: true },
      err_503: { ok: false, status: 503 }
    };

    const gateRes = await gateSerpDiscoveredCreatorsBeforeInsert(gateSql, {
      handles: ['already_biz', 'cached_personal', 'live_biz', 'new_personal', 'dead_zero', 'dead_one', 'gone_404', 'err_503', 'preview_skip_me'],
      fetchUserResourceFn: async (handle, cookieArg, opts) => {
        probeCalls.push({ handle, cookieArg, opts });
        return mockProfiles[handle];
      }
    });

    assert.deepEqual(gateRes.existing_handles, ['already_biz']);
    assert.deepEqual(gateRes.admitted_handles, ['live_biz']);
    assert.deepEqual(gateRes.rejected_personal, ['cached_personal', 'new_personal']);
    assert.deepEqual(gateRes.rejected_dead_shell, ['dead_one', 'dead_zero']);
    assert.deepEqual(gateRes.rejected_not_found, ['gone_404']);
    assert.deepEqual(gateRes.deferred_transient, ['err_503']);
    assert.equal(gateRes.cached_30d_count, 4);
    assert.equal(probeCalls.length, 6, 'Must skip already_biz and cached_personal without HTTP probes');
    assert.ok(probeCalls.every((p) => p.cookieArg === '' && p.opts?.timeoutMs === 4000), 'Every SERP gate probe must enforce strict empty zero-cookie and timeoutMs');
    assert.equal(cacheUpserts.length, 1);
    const cachedRows = parseJsonVal(cacheUpserts[0].vals[2]);
    const cachedKeys = cachedRows.map((r) => r.filter_key).sort();
    assert.deepEqual(cachedKeys, ['dead_one', 'dead_zero', 'gone_404', 'new_personal'], 'Must cache ONLY confirmed personal/dead/404 and NEVER err_503 or live_biz');
    assert.equal(gateSql.calls.some((c) => /INSERT INTO .*competitor_profiles/i.test(c.sql)), false);
    assert.equal(gateSql.calls.some((c) => /INSERT INTO .*workspace_watchlist/i.test(c.sql)), false);

    // 4. Circuit-breaker open -> 0 probes, 0 false-positive 30d negative cache writes, all handles blocked
    await tripPinterestCircuitBreaker({}, 'test_www_cooldown', 180, 'www');
    let cbProbes = 0;
    const cbSql = createMockSql(() => []);
    const cbRes = await gateSerpDiscoveredCreatorsBeforeInsert(cbSql, {
      handles: ['cb_biz_a', 'cb_biz_b'],
      fetchUserResourceFn: async () => { cbProbes += 1; return { ok: true, monthly_reach: 99000, profile_views: 99000 }; }
    });
    assert.equal(cbProbes, 0);
    assert.deepEqual(cbRes.admitted_handles, []);
    assert.deepEqual(cbRes.deferred_transient, ['cb_biz_a', 'cb_biz_b']);
    assert.equal(cbRes.cached_30d_count, 0);
    assert.equal(cbRes.stats.circuit_breaker_blocked, 2);
    assert.equal(cbSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)), false);
    resetPinterestCircuitBreaker('www');

    // 5. Mid-batch HTTP 429 immediately halts remaining probes, trips www CB, writes 0 30d cache
    let rlProbes = 0;
    const rlSql = createMockSql(() => []);
    const rlRes = await gateSerpDiscoveredCreatorsBeforeInsert(rlSql, {
      handles: ['rl_a', 'rl_b', 'rl_c', 'rl_d'],
      concurrency: 1,
      fetchUserResourceFn: async () => { rlProbes += 1; return { ok: false, status: 429, rate_limited: true }; }
    });
    assert.equal(rlProbes, 1, 'Mid-batch 429 must immediately short-circuit remaining handles');
    assert.equal(rlRes.stats.batch_halted_status, 429);
    assert.deepEqual(rlRes.admitted_handles, []);
    assert.deepEqual(rlRes.deferred_transient, ['rl_a', 'rl_b', 'rl_c', 'rl_d']);
    assert.equal(rlRes.cached_30d_count, 0);
    assert.equal(Boolean((await checkPinterestCircuitBreaker({}, 'www'))?.active), true);
    resetPinterestCircuitBreaker('www');

    // 6. Probe cap defers overflow handles without inserting or negative-caching
    let capProbes = 0;
    const { fetcher: cappedFetcher, getStats: getCapStats } = createCircuitSafeZeroCookieCreatorFetcher({
      maxProbes: 2,
      fetchUserResourceFn: async (h, cookieArg) => {
        capProbes += 1;
        assert.equal(cookieArg, '', 'Strict zero-cookie must strip any caller cookie');
        return { ok: true, username: h, monthly_reach: 50000, profile_views: 80000 };
      }
    });
    const capResults = [];
    for (const h of ['cap_1', 'cap_2', 'cap_3', 'cap_4']) {
      capResults.push(await cappedFetcher(h, '_pinterest_sess=SHOULD_NEVER_FORWARD'));
    }
    assert.equal(capProbes, 2);
    assert.equal(capResults[0].ok, true);
    assert.equal(capResults[1].ok, true);
    assert.equal(capResults[2].probe_cap_reached, true);
    assert.equal(capResults[3].probe_cap_reached, true);
    assert.equal(getCapStats().probe_cap_deferred, 2);

    // 7. runPostSerpCreatorAutoDiscovery wires strict zero-cookie fetcher into autoDiscoverFolderCreatorsForKeyword
    const autoCalls = [];
    const postRes = await runPostSerpCreatorAutoDiscovery(createMockSql(() => []), {
      keywordId: 77,
      workspaceId: 4,
      fetchUserResourceFn: async (h, c) => {
        autoCalls.push({ h, c });
        return h === 'biz_ok'
          ? { ok: true, username: h, monthly_reach: 80000, profile_views: 110000 }
          : { ok: true, username: h, monthly_reach: 0, profile_views: 0, total_pins: 40, follower_count: 15, is_partner: false };
      },
      autoDiscoverFn: async (_sql, kid, opts) => {
        assert.equal(kid, 77);
        assert.equal(opts.workspaceId, 4);
        assert.equal(opts.probeNewCreators, true);
        const r1 = await opts.fetchUserResourceFn('biz_ok', 'ignored_cookie');
        const r2 = await opts.fetchUserResourceFn('personal_skip', 'ignored_cookie');
        assert.equal(classifySerpCreatorProfileHeader(r1, 'biz_ok').eligible, true);
        assert.equal(classifySerpCreatorProfileHeader(r2, 'personal_skip').eligible, false);
        return { discovered: 1 };
      }
    });
    assert.equal(postRes.discovered, 1);
    assert.equal(postRes.gate.admitted, 1);
    assert.equal(postRes.gate.rejected_personal, 1);
    assert.ok(autoCalls.every((c) => c.c === ''));
  } finally {
    resetPinterestCircuitBreaker();
  }
}

export async function runQuickPeekAndTrackGateTests() {
  resetPinterestCircuitBreaker();
  try {
    // 1. Quick Peek classifies (1,1) dead shell -> dead_shell, can_track_creator=false, 30d GL cache
    const qpWrites = [];
    const qpSql = createMockSql((q, vals) => {
      if (q.includes('INSERT INTO trends_cache')) { qpWrites.push({ q, vals }); return []; }
      return [];
    });
    const dead11Meta = await resolveQuickPeekCreatorMetadata(qpSql, {
      admission: { username: 'one_one_ghost', is_tracked_in_workspace: false, is_enrolled_competitor: false },
      probePublicHeader: true,
      fetchUserResourceFn: async (_h, cookieArg, opts) => {
        assert.equal(cookieArg, '');
        assert.equal(opts?.timeoutMs, 4000);
        return { ok: true, username: 'one_one_ghost', monthly_reach: 1, profile_views: 1, total_pins: 1, total_boards: 1, follower_count: 0 };
      }
    });
    assert.equal(dead11Meta.account_classification, 'dead_shell');
    assert.equal(dead11Meta.can_track_creator, false);
    assert.equal(qpWrites.length, 1);

    // 2. Quick Peek honors total_audience/monthly_views aliases for business accounts
    const aliasMeta = await resolveQuickPeekCreatorMetadata(createMockSql(() => []), {
      admission: { username: 'alias_brand', is_tracked_in_workspace: false, is_enrolled_competitor: false },
      probePublicHeader: true,
      fetchUserResourceFn: async () => ({ ok: true, username: 'alias_brand', display_name: 'Alias Brand', total_audience: 75000, monthly_views: 140000, pin_count: 60, board_count: 8 })
    });
    assert.equal(aliasMeta.account_classification, 'business');
    assert.equal(aliasMeta.can_track_creator, true);
    assert.equal(aliasMeta.creator.monthly_reach, 75000);
    assert.equal(aliasMeta.creator.profile_views, 140000);

    // 3. Quick Peek skips probing when www circuit breaker is OPEN (0 probes, 0 negative cache)
    await tripPinterestCircuitBreaker({}, 'qp_cb_test', 180, 'www');
    let qpCbProbes = 0;
    const qpCbSql = createMockSql(() => []);
    await resolveQuickPeekCreatorMetadata(qpCbSql, {
      admission: { username: 'cb_qp_user', is_tracked_in_workspace: false, is_enrolled_competitor: false },
      probePublicHeader: true,
      fetchUserResourceFn: async () => { qpCbProbes += 1; return { ok: false, status: 429 }; }
    });
    assert.equal(qpCbProbes, 0);
    assert.equal(qpCbSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)), false);
    resetPinterestCircuitBreaker('www');

    // 4. trackCompetitor({ fetchLive: true }) NEVER inserts unverified (0,0) shell or writes 30d cache on 429/503
    for (const [status, expectedCode] of [[429, 'PINTEREST_RATE_LIMITED'], [503, 'CREATOR_VERIFICATION_UNAVAILABLE']]) {
      const trSql = createMockSql(() => []);
      await assert.rejects(
        () => trackCompetitor(trSql, {
          username: `transient_${status}`,
          fetchLive: true,
          fetchUserResource: async () => ({ ok: false, status, rate_limited: status === 429 })
        }),
        (err) => err?.status === status && err?.code === expectedCode
      );
      assert.equal(trSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);
      assert.equal(trSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)), false);
    }
  } finally {
    resetPinterestCircuitBreaker();
  }
}

export async function runFreshWorkspaceColdStartAndLegacyContractTests() {
  resetPinterestCircuitBreaker();
  // 1. Transactional createWorkspace initializes full canonical defaults (incl. extraction_targets + pin_graph_rules)
  //    and collision-resistant slugs across rapid consecutive creations
  const createdSettingsInserts = [];
  const createdSlugs = [];
  let nextWsId = 4;
  const wsSql = createMockSql((q, vals) => {
    if (q.includes('INSERT INTO workspaces')) {
      createdSlugs.push(vals[1]);
      return [{ id: nextWsId++, name: vals[0], slug: vals[1], icon: vals[2], is_default: false, owner_user_id: null }];
    }
    if (q.includes('INSERT INTO workspace_settings')) {
      createdSettingsInserts.push({ q, vals });
      return [];
    }
    return [];
  });
  wsSql.begin = async (cb) => {
    const tx = async (strings, ...vals) => wsSql(strings, ...vals);
    tx.json = wsSql.json;
    return await cb(tx);
  };
  const ws4 = await createWorkspace(wsSql, { name: 'Workspace 4 Cold Start', icon: 'rocket' });
  const ws5 = await createWorkspace(wsSql, { name: 'Workspace 4 Cold Start', icon: 'rocket' });
  assert.equal(ws4.id, 4);
  assert.equal(ws5.id, 5);
  assert.notEqual(createdSlugs[0], createdSlugs[1], 'Same-millisecond workspace creations must generate distinct slugs');
  assert.equal(createdSettingsInserts.length, 2);
  const ws4SettingsVals = createdSettingsInserts[0].vals;
  assert.equal(ws4SettingsVals[0], 4);
  assert.equal(ws4SettingsVals[2], 1500, 'Fresh workspace min_repin_count must default to 1500');
  assert.equal(ws4SettingsVals[4], 25, 'Fresh workspace default_serp_top_n must default to 25');
  assert.equal(ws4SettingsVals[5], true, 'Fresh workspace auto_track_serp_creators must default to true');
  assert.equal(ws4SettingsVals[13], 'fleet', 'Fresh workspace execution_mode must default to fleet');
  assert.equal(ws4SettingsVals[14], 'missing', 'Fresh workspace cookie_health must default to missing');
  assert.deepEqual(parseJsonVal(ws4SettingsVals[15]), buildDefaultExtractionTargetsForDb());
  assert.equal(parseJsonVal(ws4SettingsVals[16])?.engine_mode, 'seo_pure');

  // 2. Fresh-Workspace 5-Keyword Cold-Start Intake in BOTH Zero-Cookie Guest-Only AND Authenticated Dual-SERP modes
  const fiveKeywords = ['sourdough starter', 'ceramic mug', 'linen curtains', 'matcha whisk', 'cedar planter'];
  const secretCookie = '_pinterest_sess=TWc9PSZ2ZXJ5X3NlY3JldF93czRfY29va2llX3ZhbHVlXzEyMzQ1Njc4OTA=';
  const encCookie = encryptSecret(secretCookie, {
    aad: buildWorkspaceCookieAad(4),
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY }
  });

  for (const mode of ['guest_only', 'dual']) {
    const isDual = mode === 'dual';
    const kwIdByTerm = new Map(fiveKeywords.map((k, idx) => [k, 400 + idx]));
    const observedWorkspaceIds = new Set();
    const probeCookies = [];
    const seenCookieHeaders = [];

    const intakeSql = createMockSql((q, vals) => {
      if (q.includes('FROM keyword_folders') && q.includes('workspace_id')) {
        observedWorkspaceIds.add(Number(vals[1] || vals[0]));
        return [{ id: 44, workspace_id: 4, name: 'WS4 Cold Start', serp_top_n: 25, serp_crawl_enabled: true, newborn_crawl_enabled: false, metadata: {}, pin_graph_rules: DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules }];
      }
      if (q.includes('UPDATE workspace_settings') && q.includes('auth_lease_owner') && q.includes('RETURNING')) {
        return isDual ? [{ cookie_health: 'valid', auth_lease_owner: vals[0], auth_lease_until: new Date(Date.now() + 15000).toISOString(), auth_cooldown_until: null, auth_daily_date: new Date().toISOString().slice(0, 10), auth_daily_requests: 0 }] : [];
      }
      if (q.includes('FROM workspace_settings')) {
        return [{
          ...DEFAULT_WORKSPACE_SETTINGS,
          workspace_id: 4,
          execution_mode: 'direct',
          extraction_targets: buildDefaultExtractionTargetsForDb(),
          has_cookie: isDual,
          pinterest_cookie_enc: isDual ? encCookie : null,
          cookie_health: isDual ? 'valid' : 'missing'
        }];
      }
      if (q.includes('FROM tracked_keywords') && q.includes('FOR KEY SHARE')) return [];
      if (q.includes('INSERT INTO tracked_keywords')) {
        return (parseJsonVal(vals[0]) || []).map((row) => ({ id: kwIdByTerm.get(row.keyword), keyword: row.keyword, canonical_keyword: null, category: row.category, metadata: {}, was_inserted: true }));
      }
      if (q.includes('INSERT INTO workspace_keywords')) {
        if (q.includes('crawl_lease_token')) return [{ id: Number(vals[1]) }];
        return (vals[1] || []).map((kid) => ({ keyword_id: kid, was_inserted: true }));
      }
      if (q.includes('INSERT INTO keyword_folder_items')) {
        return (vals.find(Array.isArray) || []).map((kid) => ({ keyword_id: kid, was_inserted: true }));
      }
      if (q.includes('FROM tracked_keywords tk') && q.includes('WHERE tk.id =')) {
        const kid = Number(vals[vals.length - 1]);
        const kwTerm = fiveKeywords[kid - 400] || 'sourdough starter';
        return [{ id: kid, keyword: kwTerm, category: 'General', interest_id: null, taxonomy_checked_at: null, target_pin_count: 25, newborn_enabled_folder_id: null, has_any_campaign_folder: true, metadata: {}, first_tracked_at: null }];
      }
      if (q.includes('FROM keyword_folder_items kfi') && q.includes('auto_track_serp_creators')) {
        return [{ id: 44, name: 'WS4 Cold Start', metadata: {}, workspace_id: 4, auto_track_serp_creators: true }];
      }
      if (q.includes('SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE')) {
        return [{ username: 'ws4_biz_creator' }, { username: 'ws4_personal_user' }, { username: 'ws4_dead_zero' }];
      }
      if (q.includes('INSERT INTO folder_competitor_items')) return [{ id: 901 }];
      return [];
    });

    const intakeRes = await withMockedGlobalFetch(
      async (url, init) => {
        const u = String(url);
        const cookieHdr = init?.headers?.Cookie || init?.headers?.cookie || '';
        seenCookieHeaders.push({ url: u, cookie: cookieHdr });
        if (u.includes('BaseSearchResource')) {
          const pins = [
            makeGuestSearchPin('940000000000000001', 'ws4_biz_creator', 'Fresh Artisan Idea'),
            makeGuestSearchPin('940000000000000002', 'ws4_personal_user', 'Personal Pin Idea'),
            makeGuestSearchPin('940000000000000003', 'ws4_dead_zero', 'Dead Shell Pin')
          ];
          return new Response(JSON.stringify({ resource_response: { data: { results: pins, guides: [{ term: 'artisan craft', display: 'Artisan Craft' }] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ data: { pins: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => runModularKeywordIntake(intakeSql, {
        workspaceId: 4,
        folderId: 44,
        keywords: fiveKeywords,
        execution_mode: 'direct',
        run_expansion: false,
        run_serp: true,
        run_newborn: false,
        skip_top_enrich: true,
        awaitCreatorDiscovery: true,
        env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY },
        fetchUserResourceFn: async (handle, cookieArg) => {
          probeCookies.push({ handle, cookieArg });
          if (handle === 'ws4_biz_creator') return { ok: true, username: handle, monthly_reach: 120000, profile_views: 180000, total_pins: 90, total_boards: 6 };
          if (handle === 'ws4_personal_user') return { ok: true, username: handle, monthly_reach: 0, profile_views: 0, total_pins: 45, total_boards: 5, follower_count: 20, is_partner: false };
          return { ok: true, username: handle, monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0, follower_count: 0 };
        }
      })
    );

    assert.equal(intakeRes.success, true);
    assert.equal(intakeRes.workspace_id, 4);
    assert.ok(observedWorkspaceIds.has(4) && !observedWorkspaceIds.has(1), 'All folder ownership checks must remain scoped to fresh WS 4');
    assert.equal(intakeRes.keywords.length, 5);
    assert.equal(intakeRes.serp_results.length, 5);
    for (const sr of intakeRes.serp_results) {
      assert.equal(sr.success, true, `Keyword ${sr.keyword} must succeed in ${mode} mode`);
      assert.equal(sr.mode, mode, `Keyword ${sr.keyword} must execute in ${mode} mode`);
      assert.equal(sr.creator_discovery?.gate?.admitted, 1);
      assert.equal(sr.creator_discovery?.gate?.rejected_personal, 1);
      assert.equal(sr.creator_discovery?.gate?.rejected_dead_shell, 1);
    }
    assert.ok(probeCookies.length >= 15 && probeCookies.every((p) => p.cookieArg === ''), 'SERP creator gate must enforce strict empty zero-cookie even in Dual-SERP mode');
    assert.equal(JSON.stringify(intakeRes).includes(secretCookie), false, 'Zero secret cookie leakage in intake output');
    assert.equal(intakeSql.calls.some((c) => /INSERT INTO .*workspace_watchlist/i.test(c.sql)), false, 'Zero automatic Watchlist inserts during SERP intake');
    if (!isDual) {
      assert.equal(seenCookieHeaders.some((h) => h.cookie.includes('_pinterest_sess=')), false, 'Guest-only mode must send 0 auth cookies');
    } else {
      assert.equal(seenCookieHeaders.some((h) => h.cookie.includes('_pinterest_sess=')), true, 'Dual-SERP mode must send decrypted auth cookie on Auth pass');
    }
  }

  // 3. Section 1.2 legacy settings & creator-seed contract preservation
  assert.equal(clampSerpTopN(150, 25), 100);
  assert.equal(resolveEffectiveSerpQuota({ folderMaxPins: 40, keywordTargetPins: 25, appSettings: { default_serp_top_n: 20 } }), 40);
  const appSettings = await getAppSettings(createMockSql(() => []), { workspaceId: 4 });
  assert.deepEqual(
    { wid: appSettings.workspace_id, topN: appSettings.default_serp_top_n, auto: appSettings.auto_track_serp_creators, minR: appSettings.min_repin_count, hasC: appSettings.has_pinterest_cookie, hasRaw: Object.prototype.hasOwnProperty.call(appSettings, 'rawCookie') },
    { wid: 4, topN: 25, auto: true, minR: 1500, hasC: false, hasRaw: false }
  );
  const bundle = await getWorkspaceSettingsBundle(createMockSql(() => []), 4, { includeCookieEnc: true });
  assert.deepEqual(
    { wid: bundle.wsSettings.workspace_id, leakedEnc: Object.prototype.hasOwnProperty.call(bundle.wsSettings, 'pinterest_cookie_enc'), hasC: bundle.resolvedCookie.hasCookie },
    { wid: 4, leakedEnc: false, hasC: false }
  );

  const enrollSql = createMockSql((q) => (q.includes('FROM keyword_folders') ? [{ id: 44, workspace_id: 4 }] : []));
  const enrollRes = await enrollCreatorWorkspaceLink(enrollSql, { workspaceId: 4, folderId: 44, username: 'legacy_biz', competitorId: 88 });
  assert.equal(enrollRes.linkedWatchlist, false, 'Section 1.2 contract: enrollCreatorWorkspaceLink must default addToWatchlist=false');
  assert.equal(enrollSql.calls.some((c) => /INSERT INTO .*workspace_watchlist/i.test(c.sql)), false);

  for (const fn of [updateKeywordSettings, assertCompetitorInWorkspace, deleteCompetitor, pruneDeadZeroOneCreators, resolveLocalCompetitorId, markCompetitorRemoved404, getWorkspaceSettings, updateWorkspaceSettings]) {
    assert.equal(typeof fn, 'function');
  }
}
