/**
 * tests/helpers/pulse-radar-behavioral-tests.mjs
 *
 * Extracted Global 24h Pulse service, normalizers, payload byte budget,
 * Pin Blueprint, and Pulse/Watchlist/Autocomplete URL sanitizer behavioral tests.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { getGlobal24hPulseService } from '../../src/modules/pulse/service.mjs';
import { invalidateGlobalPulseCache, pulseMemoryCache } from '../../src/lib/cache-registry.mjs';
import { synthesizePinBlueprint } from '../../src/modules/pulse/pulse-blueprint.mjs';
import {
  safeNullableNum,
  activePinSortComparator,
  fastParseIsoDateMs,
  makeActivePinSortComparator,
  mergePinIntoMap
} from '../../src/modules/pulse/pulse-normalizers.mjs';
import { queryActiveSerp, queryKPIs } from '../../src/modules/pulse/pulse-queries.mjs';
import {
  formatPinSummary,
  formatMatrixPinSummary,
  buildCreatorBreakouts,
  buildVacuumsAndBridges,
  assemblePulsePayload,
  stripVerbosePinFields,
  enforcePulsePayloadByteBudget
} from '../../src/modules/pulse/pulse-payload-builder.mjs';
import { listWatchlist } from '../../src/modules/workspaces/watchlist-service.mjs';
import { searchMultiEntityAutocomplete } from '../../src/modules/search/autocomplete-service.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export async function runPulseServiceAndNormalizerTests() {
  assert.equal(safeNullableNum('42'), 42);
  assert.equal(safeNullableNum(null), null);

  assert.ok(fastParseIsoDateMs('2026-04-15T12:34:57.123Z') > fastParseIsoDateMs('2026-04-15T12:34:56.789Z'));
  const sorted = [
    { pin_id: '1', daily_save_velocity: 5, save_count: 100 },
    { pin_id: '2', daily_save_velocity: 40, save_count: 500 }
  ].sort(activePinSortComparator);
  assert.equal(sorted[0].pin_id, '2');

  const sorted7d = [
    { pin_id: 'a', is_hydrated_int: 1, window_saves_gain: 50, effective_24h_gain: 200, daily_save_velocity: 200, save_count: 1000 },
    { pin_id: 'b', is_hydrated_int: 1, window_saves_gain: 500, effective_24h_gain: 10, daily_save_velocity: 10, save_count: 800 }
  ].sort(makeActivePinSortComparator('7d'));
  assert.equal(sorted7d[0].pin_id, 'b');

  assert.equal(formatPinSummary({ pin_id: '10000000001', domain: 'uploaded by user', destination_url: '', save_count: 100 }).is_domainless_viral, true);
  assert.equal(formatPinSummary({ pin_id: '10000000002', domain: 'Uploaded by user', destination_url: '', save_count: 100 }).is_domainless_viral, true);
  const extSummary = formatPinSummary({ pin_id: '10000000003', domain: 'youtube.com', destination_url: 'https://youtube.com/a', save_count: 100 });
  assert.equal(Boolean(extSummary.is_domainless_viral), false);
  assert.equal(extSummary.destination_url, 'https://youtube.com/a');

  const kpiSql = createMockSql(() => [{ active_pins_24h: 1, active_domains_24h: 1, active_creators_24h: 1, avg_velocity_24h: 1, max_velocity_24h: 1, total_delta_saves_24h: 1 }]);
  await queryKPIs(kpiSql, 13, 1);
  assert.ok(kpiSql.calls[0].sql.includes("THEN 'uploaded by user'"));
  assert.equal(kpiSql.calls[0].sql.includes("'Uploaded by user'"), false);

  const serpSql = createMockSql(() => []);
  await queryActiveSerp(serpSql, null, 1);
  assert.ok(serpSql.calls.some((c) => /ump\.is_hydrated/i.test(c.sql)));

  const pinMap = new Map();
  mergePinIntoMap(pinMap, { pin_id: '100000000002', save_count: 0, is_hydrated: true }, 'active_serp');
  mergePinIntoMap(pinMap, { pin_id: '100000000003', save_count: 0, db_is_hydrated: false }, 'active_serp');
  assert.equal(pinMap.get('100000000002').db_is_hydrated, true);
  assert.equal(pinMap.get('100000000003').db_is_hydrated, false);

  const verbosePins = [{ pin_id: '123456789012345', title: 'Boho Living Room', description: 'A'.repeat(400), raw_html: 'B'.repeat(400) }];
  stripVerbosePinFields(verbosePins);
  assert.equal(verbosePins[0].description, undefined);

  const hugePayload = {
    success: true,
    breakout_pins: Array.from({ length: 1200 }, (_, i) => ({
      pin_id: String(100000000000 + i),
      title: `Pin ${i} ` + 'x'.repeat(250),
      visual_annotations: Array.from({ length: 10 }, (__, j) => `annotation-${j}-${'y'.repeat(30)}`),
      save_count: 100 + i,
      daily_save_velocity: 10
    }))
  };
  const budgeted = enforcePulsePayloadByteBudget(hugePayload, 50_000);
  assert.ok(Buffer.byteLength(JSON.stringify(budgeted), 'utf8') <= 50_000);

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
    if (q.includes('FROM campaign_tracked_pins ctp') && q.includes('JOIN universal_master_pins')) return surgingTracked;
    return [];
  });

  await invalidateGlobalPulseCache(1, 13);
  const pulse = await getGlobal24hPulseService(pulseSql, {}, { workspaceId: 1, folderId: 13, timeframe: '24h', refresh: true });
  assert.equal(pulse.breakout_pins.length, 25);
  assert.equal(pulse.kpis.total_active_serp_pins, 25);
  assert.equal(pulse.kpis.pins_gaining_24h_count, 25);
  assert.equal(pulse.degraded, undefined);
  assert.equal(pulseSql.calls.some((c) => c.sql.includes('mv_pulse_24h_summary')), false);

  const failingTrackedSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 13, workspace_id: 1, name: 'cranberry sauce' }];
    if (q.includes('FROM campaign_tracked_pins ctp') && q.includes('ctp.seed_query')) throw new Error('SIMULATED_TRACKED_QUERY_FAILURE');
    return [];
  });
  await invalidateGlobalPulseCache(1, 13);
  const degradedPulse = await getGlobal24hPulseService(failingTrackedSql, {}, { workspaceId: 1, folderId: 13, timeframe: '24h', refresh: true });
  assert.equal(degradedPulse.degraded, true);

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

  const pulseApp = makeTestApp({ sql: pulseSql });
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

  const bp = synthesizePinBlueprint('123456789012345', {
    breakout_pins: [{
      pin_id: '123456789012345',
      title: 'Creamy Garlic Chicken Pasta',
      visual_annotations: ['chicken pasta', 'weeknight dinner'],
      domain: 'allrecipes.com'
    }]
  });
  assert.ok(bp && bp.pin_id === '123456789012345');
}

export async function runPulseWireSanitizerTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-pin.jpg';
  const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/creator.jpg';
  const rawJs = 'javascript:alert(1)';
  const entityJs = '&#106;avascript:alert(2)';

  assert.equal(formatPinSummary({ pin_id: '900000000001', image_url: rawJs, save_count: 10 }).image_url, '');
  assert.equal(formatPinSummary({ pin_id: '900000000002', image_url: entityJs, save_count: 10 }).image_url, '');
  assert.equal(formatPinSummary({ pin_id: '900000000003', image_url: validImg, save_count: 10 }).image_url, validImg);

  assert.equal(formatMatrixPinSummary({ pin_id: '900000000004', image_url: rawJs, save_count: 10 }).image_url, '');
  assert.equal(formatMatrixPinSummary({ pin_id: '900000000005', image_url: entityJs, save_count: 10 }).image_url, '');
  assert.equal(formatMatrixPinSummary({ pin_id: '900000000006', image_url: validImg, save_count: 10 }).image_url, validImg);

  const { creatorBreakouts } = buildCreatorBreakouts({
    creatorBreakoutRows: [
      {
        id: 1,
        username: 'poison_creator',
        display_name: 'Poison Creator',
        avatar_url: entityJs,
        website_url: rawJs,
        monthly_reach: 120000,
        profile_views: 50000,
        total_pins: 80,
        delta_reach_24h: 1500,
        driver_pins: [
          { pin_id: '900000000010', image_url: rawJs, destination_url: entityJs, save_count: 200, daily_save_velocity: 40 },
          { pin_id: '900000000011', image_url: validImg, destination_url: 'https://example.com/ok', save_count: 150, daily_save_velocity: 30 }
        ]
      },
      {
        id: 2,
        username: 'safe_creator',
        display_name: 'Safe Creator',
        avatar_url: validAvatar,
        website_url: 'https://example.com',
        monthly_reach: 100000,
        profile_views: 40000,
        total_pins: 50,
        delta_reach_24h: 1200,
        driver_pins: []
      }
    ],
    minAudience: 0,
    nowMs: Date.now()
  });
  const poisonCreator = creatorBreakouts.find((c) => c.username === 'poison_creator');
  const safeCreator = creatorBreakouts.find((c) => c.username === 'safe_creator');
  assert.equal(poisonCreator.avatar_url, '');
  assert.equal(poisonCreator.website_url, '');
  assert.equal(poisonCreator.driver_pins[0].image_url, '');
  assert.equal(poisonCreator.driver_pins[0].destination_url, '');
  assert.equal(poisonCreator.driver_pins[1].image_url, validImg);
  assert.equal(safeCreator.avatar_url, validAvatar);

  const assembled = assemblePulsePayload({
    folderId: 19,
    windowParam: '24h',
    minAudience: 0,
    totalActivePinsCount: 0,
    totalActiveSerpSlots: 0,
    pinsGainingCount: 0,
    totalSavesVelocity: 0,
    totalRepinsDelta: 0,
    freshRocketCount: 0,
    breakoutCreatorsCount: 0,
    bridgePinsCount: 0,
    sharedCapsulesCount: 0,
    totalVacuumTop10_24h: 0,
    domainlessViralTotalCount: 0,
    vaultSurgeTotalCount: 0,
    liveDomainCount: 0,
    matviewKpis: null,
    breakoutPinsTop250: [],
    freshRocketPinsTop100: [],
    vaultSurgePinsFormatted: [],
    paWinners: [
      { pin_id: '920000000001', account_username: 'pa_user', title: 'PA Poison', link: rawJs, image_url: entityJs, saves: 300, velocity: 50 },
      { pin_id: '920000000002', account_username: 'pa_user', title: 'PA Safe', link: 'https://example.com/pa', image_url: validImg, saves: 250, velocity: 40 }
    ],
    singleAnnotations: [],
    pairCrossovers: [],
    tripletCrossovers: [],
    guidedCapsuleCrossovers: [],
    creatorBreakouts: [],
    bridgePins: [],
    keywordVacuumOpportunities: [],
    winningBoards: [],
    vacuumHijackPins: [],
    domainlessViralPins: [],
    creationMethodBreakdown: [],
    dominantColorPalette: [],
    topArbitrageDomains: []
  });
  assert.equal(assembled.pinarchive_winners[0].image_url, '');
  assert.equal(assembled.pinarchive_winners[0].link, '');
  assert.equal(assembled.pinarchive_winners[1].image_url, validImg);

  const vacuumRes = buildVacuumsAndBridges({
    allActivePins: [],
    vacuumKwMap: new Map([
      [7, { keyword_id: 7, keyword_text: 'boho lamp', displaced_24h_count: 2, displaced_top10_24h_count: 2, displaced_top10_7d_count: 3 }],
      [8, { keyword_id: 8, keyword_text: 'rattan lamp', displaced_24h_count: 1, displaced_top10_24h_count: 1, displaced_top10_7d_count: 1 }]
    ]),
    keywordPinStats: new Map([
      [7, {
        active_pins_count: 5,
        total_velocity: 100,
        top_pin: { pin_id: '950000000001', title: 'Top &amp; Bad', image_url: entityJs, destination_url: rawJs, save_count: 200, daily_save_velocity: 40 }
      }],
      [8, {
        active_pins_count: 3,
        total_velocity: 60,
        top_pin: { pin_id: '950000000002', title: 'Top Safe', image_url: validImg, destination_url: 'https://example.com/ok', save_count: 150, daily_save_velocity: 30 }
      }]
    ])
  });
  const badVac = vacuumRes.keywordVacuumOpportunities.find((v) => v.keyword_id === 7);
  const okVac = vacuumRes.keywordVacuumOpportunities.find((v) => v.keyword_id === 8);
  assert.equal(badVac.top_pin.title, 'Top & Bad');
  assert.equal(badVac.top_pin.image_url, '');
  assert.equal(badVac.top_pin.destination_url, '');
  assert.equal(okVac.top_pin.image_url, validImg);
  assert.equal(okVac.top_pin.destination_url, 'https://example.com/ok');

  const xssPulseSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
      return [{ id: 19, workspace_id: 1, name: 'XSS Sanitize Campaign' }];
    }
    if (/FROM keyword_serp_positions ksp/i.test(q) && /COUNT\(\*\) OVER\(\)/i.test(q)) {
      return [
        {
          full_count: 2, keyword_id: 7, keyword_text: 'boho lamp', pin_id: '910000000001', rank_position: 1,
          title: 'Poison SERP Pin', domain: 'example.com', destination_url: entityJs, image_url: entityJs,
          save_count: 500, repin_count: 100, is_hydrated: true, daily_save_velocity: 80, delta_saves_24h: 80
        },
        {
          full_count: 2, keyword_id: 7, keyword_text: 'boho lamp', pin_id: '910000000002', rank_position: 2,
          title: 'Safe SERP Pin', domain: 'example.com', destination_url: 'https://example.com/safe', image_url: validImg,
          save_count: 450, repin_count: 90, is_hydrated: true, daily_save_velocity: 70, delta_saves_24h: 70
        }
      ];
    }
    if (/AS account_username/i.test(q)) {
      return [
        { pin_id: '910000000001', account_username: 'pa_user', title: 'PA Poison', link: rawJs, image_url: entityJs, saves: 300, velocity: 50 },
        { pin_id: '910000000002', account_username: 'pa_user', title: 'PA Safe', link: 'https://example.com/pa', image_url: validImg, saves: 250, velocity: 40 }
      ];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{
        id: 41, username: 'wire_creator', display_name: 'Wire Creator', avatar_url: rawJs, website_url: entityJs,
        monthly_reach: 90000, profile_views: 30000, total_pins: 40, effective_delta_reach_24h: 1200,
        driver_pins: [
          { pin_id: '930000000001', image_url: entityJs, save_count: 100, daily_save_velocity: 25 },
          { pin_id: '930000000002', image_url: validImg, save_count: 90, daily_save_velocity: 20 }
        ]
      }];
    }
    return [];
  });
  await invalidateGlobalPulseCache(1, 19);
  const xssApp = makeTestApp({ sql: xssPulseSql });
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
    assert.equal(safeSerp.image_url, validImg);
    assert.equal(body.pinarchive_winners[0].image_url, '');
    assert.equal(body.pinarchive_winners[0].link, '');
    assert.equal(body.pinarchive_winners[1].image_url, validImg);
    assert.equal(body.creator_breakouts[0].avatar_url, '');
    assert.equal(body.creator_breakouts[0].driver_pins.length, 1);
    assert.equal(body.creator_breakouts[0].driver_pins[0].image_url, validImg);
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
