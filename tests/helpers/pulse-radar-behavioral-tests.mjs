/**
 * tests/helpers/pulse-radar-behavioral-tests.mjs
 *
 * Extracted Global 24h Pulse service, normalizers, payload byte budget,
 * and Pulse/Watchlist/Autocomplete URL sanitizer behavioral tests.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { getGlobal24hPulseService } from '../../src/modules/pulse/service.mjs';
import { invalidateGlobalPulseCache, pulseMemoryCache } from '../../src/lib/cache-registry.mjs';
import {
  safeNullableNum,
  fastParseIsoDateMs,
  makeActivePinSortComparator
} from '../../src/modules/pulse/pulse-normalizers.mjs';
import { sanitizeWinningPinRow } from '../../src/modules/pulse/pulse-single-pass-helpers.mjs';
import { querySinglePassBreakoutRadar } from '../../src/modules/pulse/pulse-single-pass-sql.mjs';
import {
  buildBreakoutAndSurgeFeeds,
  assemblePulsePayload
} from '../../src/modules/pulse/pulse-payload-builder.mjs';
import { listWatchlist } from '../../src/modules/workspaces/watchlist-service.mjs';
import { searchMultiEntityAutocomplete } from '../../src/modules/search/autocomplete-service.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runPulseServiceAndNormalizerTests() {
  assert.equal(safeNullableNum('42'), 42);
  assert.equal(safeNullableNum(null), null);

  assert.ok(fastParseIsoDateMs('2026-04-15T12:34:57.123Z') > fastParseIsoDateMs('2026-04-15T12:34:56.789Z'));
  const sorted = [
    { pin_id: '1', daily_save_velocity: 5, save_count: 100 },
    { pin_id: '2', daily_save_velocity: 40, save_count: 500 }
  ].sort(makeActivePinSortComparator('24h'));
  assert.equal(sorted[0].pin_id, '2');

  const sorted7d = [
    { pin_id: 'a', is_hydrated_int: 1, window_saves_gain: 50, effective_24h_gain: 200, daily_save_velocity: 200, save_count: 1000 },
    { pin_id: 'b', is_hydrated_int: 1, window_saves_gain: 500, effective_24h_gain: 10, daily_save_velocity: 10, save_count: 800 }
  ].sort(makeActivePinSortComparator('7d'));
  assert.equal(sorted7d[0].pin_id, 'b');

  const domainFeeds = buildBreakoutAndSurgeFeeds({
    allActivePins: [
      { pin_id: '10000000001', is_hydrated_int: 1, effective_24h_gain: 10, domain: 'uploaded by user', destination_url: '', save_count: 100 },
      { pin_id: '10000000002', is_hydrated_int: 1, effective_24h_gain: 10, domain: 'Uploaded by user', destination_url: '', save_count: 100 },
      { pin_id: '10000000003', is_hydrated_int: 1, effective_24h_gain: 10, domain: 'youtube.com', destination_url: 'https://youtube.com/a', save_count: 100 }
    ]
  });
  assert.equal(domainFeeds.breakoutPinsTop250[0].is_domainless_viral, true);
  assert.equal(domainFeeds.breakoutPinsTop250[1].is_domainless_viral, true);
  const extSummary = domainFeeds.breakoutPinsTop250[2];
  assert.equal(Boolean(extSummary.is_domainless_viral), false);
  assert.equal(extSummary.destination_url, 'https://youtube.com/a');

  const radarSql = createMockSql(() => []);
  await querySinglePassBreakoutRadar(radarSql, { wid: 1, folderIdNum: 13, windowParam: '24h' });
  const radarCall = radarSql.calls.find((c) => !/SET LOCAL jit/i.test(c.sql));
  assert.equal(radarCall.sql.includes('uploaded by user') || radarCall.values.includes('uploaded by user'), false);
  assert.equal(radarCall.sql.includes("'Uploaded by user'"), false);
  assert.ok(/\bis_linkless\b/i.test(radarCall.sql));
  assert.ok(/ump\.is_hydrated/i.test(radarCall.sql));

  const hydratedRow = sanitizeWinningPinRow({ pin_id: '100000000002', save_count: 0, is_hydrated: true });
  const unhydratedFeeds = buildBreakoutAndSurgeFeeds({
    allActivePins: [{ pin_id: '100000000003', is_hydrated_int: 1, effective_24h_gain: 5, save_count: null, repin_count: 15, is_hydrated: false }]
  });
  const unhydratedSummary = unhydratedFeeds.breakoutPinsTop250[0];
  assert.equal(hydratedRow.is_hydrated, true);
  assert.equal(unhydratedSummary.save_count, null);

  const hugePins = Array.from({ length: 1200 }, (_, i) => ({
    pin_id: String(100000000000 + i),
    title: `Pin ${i} ` + 'x'.repeat(250),
    description: 'A'.repeat(400),
    visual_annotations: Array.from({ length: 10 }, (__, j) => `annotation-${j}-${'y'.repeat(60)}`),
    save_count: 100 + i,
    daily_save_velocity: 10
  }));
  const budgeted = assemblePulsePayload({
    folderId: null,
    windowParam: '24h',
    totalActivePinsCount: 1200,
    totalActiveSerpSlots: 1200,
    pinsGainingCount: 1200,
    totalSavesVelocity: 12000,
    totalRepinsDelta: 0,
    freshRocketCount: 0,
    domainlessViralTotalCount: 0,
    vaultSurgeTotalCount: 0,
    liveDomainCount: 1,
    matviewKpis: null,
    breakoutPinsTop250: hugePins,
    freshRocketPinsTop100: [],
    vaultSurgePinsFormatted: []
  });
  assert.equal(budgeted.breakout_pins[0].description, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(budgeted), 'utf8') < 900 * 1024);

  const surgingTracked = Array.from({ length: 25 }, (_, i) => ({
    pin_id: String(820000000000 + i),
    title: `Surging Tracked Pin #${i + 1}`,
    image_url: `https://i.pinimg.com/236x/pin-${i}.jpg`,
    destination_url: 'https://cranberryblog.com/recipe',
    domain: 'cranberryblog.com',
    creator_username: 'cranberry_chef',
    save_count: 1500 + i * 20,
    repin_count: 900 + i * 10,
    delta_saves_24h: 120 + i,
    delta_repins_24h: 80 + i,
    daily_save_velocity: 120 + i,
    daily_repin_velocity: 80 + i,
    age_days: 6,
    is_displaced: false,
    folder_id: 13,
    folder_name: 'cranberry sauce',
    source_type: 'newborn',
    seed_query: 'cranberry sauce',
    recorded_date: '2026-11-28',
    metric_updated_at: '2026-11-28T12:00:00Z'
  }));

  const pulseSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 13, workspace_id: 1, name: 'cranberry sauce' }];
    if (/SET LOCAL jit/i.test(q)) return [];
    if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
      return [{
        total_active_serp_pins: 25,
        total_active_serp_slots: 25,
        active_pins_24h: 25,
        pins_gaining_in_window: 25,
        fresh_rocket_pins_30d_count: 25,
        fresh_rocket_pins_14d_count: 25,
        vault_surge_pins_count: 0,
        active_domains_24h: 1,
        winning_pins: surgingTracked
      }];
    }
    return [];
  });

  await invalidateGlobalPulseCache(1, 13);
  const pulse = await getGlobal24hPulseService(pulseSql, {}, { workspaceId: 1, folderId: 13, timeframe: '24h', refresh: true });
  assert.equal(pulse.breakout_pins.length, 25);
  assert.equal(pulse.fresh_rocket_pins.length, 25);
  assert.equal(pulse.creator_breakouts, undefined);
  assert.equal(pulse.kpis.total_active_serp_pins, 25);
  assert.equal(pulse.kpis.pins_gaining_24h_count, 25);
  assert.equal(pulse.kpis.breakout_creators_count, undefined);
  assert.equal(pulse.degraded, undefined);
  assert.equal(pulseSql.calls.some((c) => c.sql.includes('mv_pulse_24h_summary')), false);

  const failingSql = createMockSql((q) => {
    if (/SET LOCAL jit/i.test(q)) return [];
    if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) throw new Error('SIMULATED_SINGLE_PASS_FAILURE');
    return [];
  });
  await invalidateGlobalPulseCache(1, 13);
  await assert.rejects(
    () => getGlobal24hPulseService(failingSql, {}, { workspaceId: 1, folderId: 13, timeframe: '24h', refresh: true }),
    /SIMULATED_SINGLE_PASS_FAILURE/
  );

  pulseMemoryCache.set('ws:1:pulse:13:24h:0', { ok: true });
  pulseMemoryCache.set('ws:2:pulse:13:24h:0', { ok: true });
  pulseMemoryCache.set('ws:2:pulse:all:24h:0', { ok: true });
  pulseMemoryCache.set('ws:2:pulse:99:24h:0', { ok: true });
  await invalidateGlobalPulseCache(2, 13);
  assert.ok(pulseMemoryCache.get('ws:1:pulse:13:24h:0'));
  assert.equal(pulseMemoryCache.get('ws:2:pulse:13:24h:0'), undefined);
  assert.equal(pulseMemoryCache.get('ws:2:pulse:all:24h:0'), undefined);
  assert.ok(pulseMemoryCache.get('ws:2:pulse:99:24h:0'));
  await invalidateGlobalPulseCache(1, 13);
  await invalidateGlobalPulseCache(2);

  const pulseApp = await createPooledTestApp({ sql: pulseSql });
  try {
    const badPulseRes = await pulseApp.inject({
      method: 'GET',
      url: '/api/pulse/24h?folder_id=abc',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(badPulseRes.statusCode, 400);
  } finally {
    await pulseApp.close();
  }
}

export async function runPulseWireSanitizerTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-pin.jpg';
  const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/creator.jpg';
  const rawJs = 'javascript:alert(1)';
  const entityJs = '&#106;avascript:alert(2)';

  const wireFeeds = buildBreakoutAndSurgeFeeds({
    allActivePins: [
      { pin_id: '900000000001', is_hydrated_int: 1, effective_24h_gain: 5, image_url: rawJs, save_count: 10 },
      { pin_id: '900000000002', is_hydrated_int: 1, effective_24h_gain: 5, image_url: entityJs, save_count: 10 },
      { pin_id: '900000000003', is_hydrated_int: 1, effective_24h_gain: 5, image_url: validImg, save_count: 10 }
    ]
  });
  assert.equal(wireFeeds.breakoutPinsTop250[0].image_url, '');
  assert.equal(wireFeeds.breakoutPinsTop250[1].image_url, '');
  assert.equal(wireFeeds.breakoutPinsTop250[2].image_url, validImg);

  const assembled = assemblePulsePayload({
    folderId: 19,
    windowParam: '24h',
    totalActivePinsCount: 2,
    totalActiveSerpSlots: 2,
    pinsGainingCount: 1,
    totalSavesVelocity: 40,
    totalRepinsDelta: 5,
    freshRocketCount: 0,
    domainlessViralTotalCount: 0,
    vaultSurgeTotalCount: 0,
    liveDomainCount: 1,
    matviewKpis: null,
    breakoutPinsTop250: [],
    freshRocketPinsTop100: [],
    vaultSurgePinsFormatted: []
  });
  assert.equal(assembled.kpis.total_active_serp_pins, 2);
  assert.equal(assembled.kpis.active_domains_24h, 1);
  assert.equal(assembled.kpis.from_matview, undefined);
  assert.equal(assembled.kpis.matview_refreshed_at, undefined);
  assert.equal(assembled.kpis.breakout_creators_count, undefined);
  assert.equal(assembled.creator_breakouts, undefined);
  assert.equal(assembled.pinarchive_winners, undefined);
  assert.equal(assembled.annotation_crossovers, undefined);
  assert.equal(assembled.guided_capsule_crossovers, undefined);
  assert.equal(assembled.keyword_vacuums_and_bridges, undefined);
  assert.equal(assembled.hidden_gems_telemetry, undefined);

  const xssPulseSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
      return [{ id: 19, workspace_id: 1, name: 'XSS Sanitize Campaign' }];
    }
    if (/SET LOCAL jit/i.test(q)) return [];
    if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
      return [{
        total_active_serp_pins: 2,
        total_active_serp_slots: 2,
        pins_gaining_in_window: 2,
        active_domains_24h: 1,
        winning_pins: [
          {
            pin_id: '910000000001',
            has_active_serp: true,
            title: 'Poison SERP Pin',
            domain: 'example.com',
            clean_domain: 'example.com',
            destination_url: entityJs,
            image_url: entityJs,
            save_count: 500,
            repin_count: 100,
            is_hydrated: true,
            daily_save_velocity: 80,
            delta_saves_24h: 80,
            ws_win_gain: 80,
            serp_keywords: [{ keyword_id: 7, keyword_text: 'boho lamp', keyword_slug: 'boho-lamp', rank_position: 1, is_displaced: false }]
          },
          {
            pin_id: '910000000002',
            has_active_serp: true,
            title: 'Safe SERP Pin',
            domain: 'example.com',
            clean_domain: 'example.com',
            destination_url: 'https://example.com/safe',
            image_url: validImg,
            save_count: 450,
            repin_count: 90,
            is_hydrated: true,
            daily_save_velocity: 70,
            delta_saves_24h: 70,
            ws_win_gain: 70,
            serp_keywords: [{ keyword_id: 7, keyword_text: 'boho lamp', keyword_slug: 'boho-lamp', rank_position: 2, is_displaced: false }]
          }
        ]
      }];
    }
    return [];
  });
  await invalidateGlobalPulseCache(1, 19);
  const xssApp = await createPooledTestApp({ sql: xssPulseSql });
  try {
    const res = await xssApp.inject({
      method: 'GET',
      url: '/api/pulse/24h?folder_id=19&refresh=true',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    const poisonSerp = body.breakout_pins.find((p) => p.pin_id === '910000000001');
    const safeSerp = body.breakout_pins.find((p) => p.pin_id === '910000000002');
    assert.equal(poisonSerp.image_url, '');
    assert.equal(poisonSerp.destination_url, undefined);
    assert.equal(safeSerp.image_url, validImg);
    assert.equal(body.pinarchive_winners, undefined);
    assert.equal(body.creator_breakouts, undefined);
    assert.equal(/javascript:/i.test(JSON.stringify(body)), false, 'Pulse wire payload must contain 0 javascript: URLs');
  } finally {
    await invalidateGlobalPulseCache(1, 19);
    await xssApp.close();
  }

  const watchlistSql = createMockSql((q) => {
    if (/FROM workspace_watchlist w/i.test(q)) {
      return [
        { id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'bad_creator', sweep_mode: 'metrics_only', is_paused: false, creator_display_name: 'Bad Creator', creator_avatar_url: entityJs, pin_image_url: null },
        { id: 2, workspace_id: 1, entity_type: 'creator', entity_key: 'good_creator', sweep_mode: 'metrics_only', is_paused: false, creator_display_name: 'Good Creator', creator_avatar_url: validAvatar, pin_image_url: null },
        { id: 3, workspace_id: 1, entity_type: 'pin', entity_key: '940000000001', sweep_mode: 'metrics_only', is_paused: false, pin_title: 'Bad Pin', creator_avatar_url: null, pin_image_url: rawJs },
        { id: 4, workspace_id: 1, entity_type: 'pin', entity_key: '940000000002', sweep_mode: 'metrics_only', is_paused: false, pin_title: 'Good Pin', creator_avatar_url: null, pin_image_url: validImg }
      ];
    }
    if (/GROUP BY entity_type/i.test(q)) {
      return [{ entity_type: 'creator', cnt: 2 }, { entity_type: 'pin', cnt: 2 }];
    }
    return [];
  });
  const wl = await listWatchlist(watchlistSql, { workspaceId: 1 });
  assert.equal(wl.items[0].creator_avatar_url, null);
  assert.equal(wl.items[1].creator_avatar_url, validAvatar);
  assert.equal(wl.items[2].pin_image_url, null);
  assert.equal(wl.items[3].pin_image_url, validImg);

  const autoSql = createMockSql((q) => {
    if (/FROM competitor_profiles cp/i.test(q)) {
      return [
        { id: 10, username: 'xss_ac', display_name: 'XSS AC', avatar_url: entityJs, monthly_reach: 5000, follower_count: 100, total_pins: 20 },
        { id: 11, username: 'ok_ac', display_name: 'OK AC', avatar_url: validAvatar, monthly_reach: 4000, follower_count: 90, total_pins: 15 }
      ];
    }
    return [];
  });
  const ac = await searchMultiEntityAutocomplete(autoSql, { query: 'ac', types: 'creators', workspaceId: 1 });
  assert.equal(ac.entities.creators[0].avatar_url, '');
  assert.equal(ac.entities.creators[1].avatar_url, validAvatar);
}
