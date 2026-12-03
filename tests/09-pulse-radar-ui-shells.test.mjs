/**
 * tests/09-pulse-radar-ui-shells.test.mjs
 *
 * Pure behavioral suite for:
 * - Global 24h Pulse service (25-pin surging tracked parity, degraded flag on error,
 *   scoped cache invalidation, 400 non-numeric folder_id, fastParseIsoDateMs,
 *   makeActivePinSortComparator('7d'), queryActiveSerp is_hydrated, mergePinIntoMap,
 *   lowercase 'uploaded by user' KPI parity, < 900 KiB payload byte budget, Pin Blueprint)
 * - Fastify SSR & Asset routing (retired 404s, 302 /radar redirects, /domains/example.com,
 *   unknown deep path 404, weak W/"<sha256>" ETag + 304, 405 Allow header)
 * - Real `node:vm` instantiation & Alpine DOM-binding audits across `PAE_SHELL_TEXT`
 *   and ALL 10 extracted pure-JS client studio bundles
 * - Static syntax/template checks (`runSyntaxAndTemplateChecks`) and 0-SCC AST DAG gate
 *   (`verifyAcyclicModuleDag`) including negative synthetic fail-closed unit tests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { getGlobal24hPulseService } from '../src/modules/pulse/service.mjs';
import { invalidateGlobalPulseCache, pulseMemoryCache } from '../src/lib/cache-registry.mjs';
import { synthesizePinBlueprint } from '../src/modules/pulse/pulse-blueprint.mjs';
import {
  safeNullableNum,
  activePinSortComparator,
  fastParseIsoDateMs,
  makeActivePinSortComparator,
  mergePinIntoMap
} from '../src/modules/pulse/pulse-normalizers.mjs';
import { queryActiveSerp, queryKPIs } from '../src/modules/pulse/pulse-queries.mjs';
import {
  formatPinSummary,
  formatMatrixPinSummary,
  buildCreatorBreakouts,
  buildVacuumsAndBridges,
  assemblePulsePayload,
  stripVerbosePinFields,
  enforcePulsePayloadByteBudget
} from '../src/modules/pulse/pulse-payload-builder.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-service.mjs';
import { searchMultiEntityAutocomplete } from '../src/modules/search/autocomplete-service.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import {
  CLIENT_JS_ASSET_NAMES,
  getClientJsAsset,
  listClientJsAssets,
  renderClientJsScriptTag,
  renderPageBootstrapScript,
  serializeSafeJsonForInlineScript
} from '../src/ui/client-assets.mjs';
import {
  PAE_SHELL_TEXT,
  PAE_SHELL_HASH,
  PAE_SHELL_VERSION
} from '../src/ui/shell-asset.mjs';
import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getWatchlistPageHtml } from '../src/ui/watchlist/index.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getLoginPageHtml } from '../src/ui/login/index.mjs';
import { runSyntaxAndTemplateChecks } from '../scripts/check-syntax-and-templates.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

describe('09. Global 24h Pulse Service, Normalizers, Byte Budget & Pin Blueprint', () => {
  it('surfaces all 25 surging campaign_tracked_pins, marks degraded on tracked error, scopes cache eviction, rejects bad folder_id, and preserves is_hydrated + lowercase organic KPIs', async () => {
    assert.equal(safeNullableNum('42'), 42);
    assert.equal(safeNullableNum(null), null);

    // Millisecond precision & 7d comparator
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

    // Organic domainless summary & KPI lowercase parity
    assert.equal(formatPinSummary({ pin_id: '10000000001', domain: 'uploaded by user', destination_url: '', save_count: 100 }).is_domainless_viral, true);
    assert.equal(formatPinSummary({ pin_id: '10000000002', domain: 'Uploaded by user', destination_url: '', save_count: 100 }).is_domainless_viral, true);
    const extSummary = formatPinSummary({ pin_id: '10000000003', domain: 'youtube.com', destination_url: 'https://youtube.com/a', save_count: 100 });
    assert.equal(Boolean(extSummary.is_domainless_viral), false);
    assert.equal(extSummary.destination_url, 'https://youtube.com/a');

    const kpiSql = createMockSql(() => [{ active_pins_24h: 1, active_domains_24h: 1, active_creators_24h: 1, avg_velocity_24h: 1, max_velocity_24h: 1, total_delta_saves_24h: 1 }]);
    await queryKPIs(kpiSql, 13, 1);
    assert.ok(kpiSql.calls[0].sql.includes("THEN 'uploaded by user'"));
    assert.equal(kpiSql.calls[0].sql.includes("'Uploaded by user'"), false);

    // queryActiveSerp selects ump.is_hydrated & mergePinIntoMap preserves db_is_hydrated
    const serpSql = createMockSql(() => []);
    await queryActiveSerp(serpSql, null, 1);
    assert.ok(serpSql.calls.some((c) => /ump\.is_hydrated/i.test(c.sql)));

    const pinMap = new Map();
    mergePinIntoMap(pinMap, { pin_id: '100000000002', save_count: 0, is_hydrated: true }, 'active_serp');
    mergePinIntoMap(pinMap, { pin_id: '100000000003', save_count: 0, db_is_hydrated: false }, 'active_serp');
    assert.equal(pinMap.get('100000000002').db_is_hydrated, true);
    assert.equal(pinMap.get('100000000003').db_is_hydrated, false);

    // Verbose field stripping & payload byte budget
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

    // Wave 3.4: 25 surging campaign_tracked_pins parity, 0 mv_pulse_24h_summary queries, degraded flag on failure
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

    // Scoped cache eviction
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

    // Non-numeric folder_id rejected with 400 via native Fastify pulse route plugin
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
  });

  it('sanitizes javascript: and entity-encoded &#106;avascript: URLs across Pulse, Watchlist, and Autocomplete while preserving valid https://i.pinimg.com URLs', async () => {
    const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-pin.jpg';
    const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/creator.jpg';
    const rawJs = 'javascript:alert(1)';
    const entityJs = '&#106;avascript:alert(2)';

    // 1. Direct Pulse formatters & creator breakouts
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

    // Direct assemblePulsePayload sanitizer check on raw pinarchive_winners rows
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

    // Direct buildVacuumsAndBridges top_pin image_url & destination_url sanitization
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

    // 2. End-to-end GET /api/pulse/24h route (queryActiveSerp + pinarchive_winners + creator_breakouts)
    const xssPulseSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
        return [{ id: 19, workspace_id: 1, name: 'XSS Sanitize Campaign' }];
      }
      if (/FROM keyword_serp_positions ksp/i.test(q) && /COUNT\(\*\) OVER\(\)/i.test(q)) {
        return [
          {
            full_count: 2,
            keyword_id: 7,
            keyword_text: 'boho lamp',
            pin_id: '910000000001',
            rank_position: 1,
            title: 'Poison SERP Pin',
            domain: 'example.com',
            destination_url: entityJs,
            image_url: entityJs,
            save_count: 500,
            repin_count: 100,
            is_hydrated: true,
            daily_save_velocity: 80,
            delta_saves_24h: 80
          },
          {
            full_count: 2,
            keyword_id: 7,
            keyword_text: 'boho lamp',
            pin_id: '910000000002',
            rank_position: 2,
            title: 'Safe SERP Pin',
            domain: 'example.com',
            destination_url: 'https://example.com/safe',
            image_url: validImg,
            save_count: 450,
            repin_count: 90,
            is_hydrated: true,
            daily_save_velocity: 70,
            delta_saves_24h: 70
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
        return [
          {
            id: 41,
            username: 'wire_creator',
            display_name: 'Wire Creator',
            avatar_url: rawJs,
            website_url: entityJs,
            monthly_reach: 90000,
            profile_views: 30000,
            total_pins: 40,
            effective_delta_reach_24h: 1200,
            driver_pins: [
              { pin_id: '930000000001', image_url: entityJs, save_count: 100, daily_save_velocity: 25 },
              { pin_id: '930000000002', image_url: validImg, save_count: 90, daily_save_velocity: 20 }
            ]
          }
        ];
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

    // 3. Watchlist sanitizer (creator_avatar_url & pin_image_url)
    const watchlistSql = createMockSql((q) => {
      if (/FROM workspace_watchlist w/i.test(q)) {
        return [
          {
            id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'bad_creator',
            sweep_mode: 'metrics_only', is_paused: false,
            creator_display_name: 'Bad Creator', creator_avatar_url: entityJs, pin_image_url: null
          },
          {
            id: 2, workspace_id: 1, entity_type: 'creator', entity_key: 'good_creator',
            sweep_mode: 'metrics_only', is_paused: false,
            creator_display_name: 'Good Creator', creator_avatar_url: validAvatar, pin_image_url: null
          },
          {
            id: 3, workspace_id: 1, entity_type: 'pin', entity_key: '940000000001',
            sweep_mode: 'metrics_only', is_paused: false,
            pin_title: 'Bad Pin', creator_avatar_url: null, pin_image_url: rawJs
          },
          {
            id: 4, workspace_id: 1, entity_type: 'pin', entity_key: '940000000002',
            sweep_mode: 'metrics_only', is_paused: false,
            pin_title: 'Good Pin', creator_avatar_url: null, pin_image_url: validImg
          }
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

    // 4. Autocomplete sanitizer (creators avatar_url)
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
  });
});

describe('09. Real Alpine VM Runtime & DOM-Binding Audits Across PAE Shell and All 10 Studios', () => {
  it('verifies pae-shell.js helpers and instantiates all 10 extracted client studio Alpine controllers with behavioral assertions', async () => {
    const safeJson = serializeSafeJsonForInlineScript({ x: '</script><img onerror=1>' });
    assert.ok(!safeJson.includes('</script>'));
    assert.match(renderPageBootstrapScript({ workspaceId: 1 }), /window\.__PAE_PAGE_DATA__/);

    assert.equal(CLIENT_JS_ASSET_NAMES.length, 10);
    const assets = listClientJsAssets();
    assert.equal(assets.length, 10);
    for (const asset of assets) {
      assert.ok(asset.code.length > 50);
      assert.ok(!/<\/?script\b/i.test(asset.code), `${asset.name} must NOT contain <script> HTML wrappers`);
      assert.match(renderClientJsScriptTag(asset.name), new RegExp(`/assets/js/${asset.name}\\.js\\?v=[0-9a-f]{12}`));
    }

    // 1. pae-shell.js runtime (CSRF auto-attach, 401 -> /login?next=... redirect, dead symbol removal)
    assert.ok(PAE_SHELL_TEXT.length > 100);
    assert.match(PAE_SHELL_HASH, /^[0-9a-f]{64}$/);
    assert.equal(PAE_SHELL_VERSION.length, 12);
    const recordedFetchCalls = [];
    let shellNextFetchStatus = 200;
    let redirectedLoginUrl = null;
    const shellMetaEl = {
      content: 'vm-csrf-token-abc123',
      getAttribute: (name) => (name === 'content' ? 'vm-csrf-token-abc123' : null)
    };
    const shellDocument = {
      addEventListener: () => {},
      querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? shellMetaEl : null)
    };
    const shellWin = {
      URL,
      Headers,
      document: shellDocument,
      location: {
        origin: 'http://localhost:3000',
        pathname: '/campaigns/42/keywords',
        search: '?sort=vel',
        href: 'http://localhost:3000/campaigns/42/keywords?sort=vel',
        assign: (nextUrl) => { redirectedLoginUrl = String(nextUrl); }
      },
      addEventListener: () => {},
      localStorage: { getItem: () => 'leaked-token-should-never-be-read', setItem: () => {} },
      fetch: async (url, opts = {}) => {
        const hdrs = {};
        if (opts?.headers instanceof Headers) {
          opts.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
        } else if (opts?.headers && typeof opts.headers === 'object') {
          for (const [k, v] of Object.entries(opts.headers)) {
            hdrs[k.toLowerCase()] = String(v);
          }
        }
        recordedFetchCalls.push({ url: String(url), method: String(opts?.method || 'GET').toUpperCase(), headers: hdrs });
        if (shellNextFetchStatus === 401) {
          return new Response(JSON.stringify({ success: false, error: 'UNAUTHORIZED' }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ ok: true, value: 42 }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    };
    shellWin.window = shellWin;
    shellWin.globalThis = shellWin;
    const shellCtx = {
      window: shellWin,
      globalThis: shellWin,
      document: shellDocument,
      localStorage: shellWin.localStorage,
      URL,
      Headers,
      setTimeout,
      clearTimeout,
      AbortController,
      AbortSignal
    };
    vm.createContext(shellCtx);
    vm.runInContext(PAE_SHELL_TEXT, shellCtx);

    assert.equal(shellWin.PAEFormatters.decodeHtmlEntities('Tom &amp; Jerry &#x2605;'), 'Tom & Jerry ★');
    assert.equal(shellWin.PAEFormatters.formatUniversalAge(730.5), '2.0y');
    assert.equal(shellWin.PAE.safeUrl('javascript:alert(1)'), '#');
    assert.equal(shellWin.PAE.safeUrl('//evil.com'), '#');
    assert.equal(shellWin.PAE.safeUrl('/\\evil.com'), '#');
    assert.equal(shellWin.PAE.safeUrl('https://ok.example/"onclick="x'), '#');
    assert.equal(shellWin.PAE.safeUrl("https://example.com/chef's-pasta"), 'https://example.com/chef%27s-pasta');
    assert.equal(shellWin.PAE.safeUrl('https://example.com/bad<tag>'), '#');
    assert.equal(shellWin.PAE.safeColor('#f0a'), '#ff00aa');
    assert.equal(shellWin.PAE.safeColor('rgb(1,2,3)', '#6366f1'), '#6366f1');
    assert.equal(shellWin.PAE.safeColor('#12345678', '#6366f1'), '#6366f1');

    // Dead symbols removed from pae-shell.js
    assert.equal(shellWin.PAE.createModalStack, undefined, 'Dead createModalStack must be deleted');
    assert.equal(shellWin.PAEFormatters.formatPercent, undefined, 'Dead formatPercent must be deleted');
    assert.equal(shellWin.PAEFormatters.formatTimeframe, undefined, 'Dead formatTimeframe must be deleted');
    assert.equal(shellWin.__edgeShieldInstalled, undefined, 'Dead __edgeShieldInstalled must be deleted');

    const gate = shellWin.PAE.createRequestGate();
    const r1 = gate.next();
    assert.equal(r1.isCurrent(), true);
    const r2 = gate.next();
    assert.equal(r1.isCurrent(), false);
    assert.equal(r2.isCurrent(), true);

    const img = { src: 'https://i.pinimg.com/1200x/aa/bb/cc.jpg', dataset: {} };
    const visited = new Set([img.src]);
    for (let i = 0; i < 6; i++) {
      shellWin.handlePinImgError(img);
      if (img.src.startsWith('data:image/svg+xml')) break;
      assert.equal(visited.has(img.src), false);
      visited.add(img.src);
    }
    assert.ok(img.src.startsWith('data:image/svg+xml'));

    // safeApiFetch GET does not require CSRF, while POST/PATCH/DELETE auto-attach x-csrf-token from <meta name="csrf-token">
    const safeRes = await shellWin.safeApiFetch('/api/test');
    assert.deepEqual(await safeRes.clone().json(), { ok: true, value: 42 });
    assert.equal(recordedFetchCalls.at(-1).headers['x-csrf-token'], undefined);

    for (const mutMethod of ['POST', 'PATCH', 'DELETE']) {
      await shellWin.safeApiFetch('/api/workspaces/settings', {
        method: mutMethod,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ test: true })
      });
      assert.equal(
        recordedFetchCalls.at(-1).headers['x-csrf-token'],
        'vm-csrf-token-abc123',
        `safeApiFetch ${mutMethod} must auto-attach x-csrf-token from <meta name="csrf-token">`
      );
    }

    // Explicit caller x-csrf-token is preserved (also supports Headers instances)
    const explicitHdrs = new Headers({ 'x-csrf-token': 'caller-explicit-csrf' });
    await shellWin.safeApiFetch('/api/workspaces/switch', { method: 'POST', headers: explicitHdrs });
    assert.equal(recordedFetchCalls.at(-1).headers['x-csrf-token'], 'caller-explicit-csrf');

    // 401 response redirects browser to /login?next=<encoded pathname + search>
    shellNextFetchStatus = 401;
    const unauthRes = await shellWin.safeApiFetch('/api/keywords');
    assert.equal(unauthRes.status, 401);
    assert.equal(
      redirectedLoginUrl,
      `/login?next=${encodeURIComponent('/campaigns/42/keywords?sort=vel')}`,
      'safeApiFetch must redirect to /login?next=... on 401'
    );
    shellNextFetchStatus = 200;

    // SSR head workspace ID & CSRF meta tag injection
    const headWs2 = await requestContextStorage.run(
      { workspaceId: 2, csrfToken: 'head-csrf-token-99' },
      () => renderSharedDocumentHead({ title: 'Test' })
    );
    assert.ok(headWs2.includes('<script>window.__PAE_ACTIVE_WORKSPACE_ID__=2;</script>'));
    assert.ok(headWs2.includes('<meta name="csrf-token" content="head-csrf-token-99">'));
    assert.ok(renderSharedDocumentHead({ title: 'Test' }).includes('<script>window.__PAE_ACTIVE_WORKSPACE_ID__=1;</script>'));

    // 2. command-palette (paeWorkspaceSwitcher allowlist + paeCommandPalette workspace-keyed _cmdCache)
    const cmdCode = getClientJsAsset('command-palette').code;
    const runSwitchAt = async (pathname, search = '') => {
      const storageMap = new Map([
        ['pae_pin_breadcrumb_ctx', JSON.stringify({ workspaceId: 1, label: 'Folder 13' })],
        ['pae_ws_1_recent', 'abc'],
        ['unrelated_key', 'keep']
      ]);
      const makeStorage = () => ({
        get length() { return storageMap.size; },
        key: (i) => Array.from(storageMap.keys())[i] ?? null,
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k)
      });
      let assignedUrl = null;
      let reloaded = false;
      const mockFetch = async () => ({ ok: true, json: async () => ({ success: true }) });
      const ctx = vm.createContext({
        window: {
          __PAE_ACTIVE_WORKSPACE_ID__: 1,
          location: {
            pathname,
            search,
            href: `https://app.hymum.com${pathname}${search}`,
            assign: (u) => { assignedUrl = u; },
            reload: () => { reloaded = true; }
          },
          apiFetch: mockFetch,
          safeApiFetch: mockFetch,
          addEventListener: () => {}
        },
        fetch: mockFetch,
        AbortController,
        document: { addEventListener: () => {}, querySelector: () => null },
        sessionStorage: makeStorage(),
        localStorage: makeStorage(),
        URLSearchParams,
        setTimeout,
        clearTimeout,
        console
      });
      ctx.window.window = ctx.window;
      new vm.Script(cmdCode).runInContext(ctx);
      const sw = ctx.window.paeWorkspaceSwitcher();
      sw.activeWorkspaceId = 1;
      await sw.switchWorkspace(2);
      return { assignedUrl, reloaded, storageMap };
    };

    for (const barePath of ['/', '/radar', '/discover', '/watchlist', '/settings', '/campaigns', '/keywords', '/domains', '/creators']) {
      const r = await runSwitchAt(barePath, '');
      assert.equal(r.reloaded, true, `Allowlisted bare path ${barePath} must reload in place`);
      assert.equal(r.assignedUrl, null);
      assert.equal(r.storageMap.has('pae_pin_breadcrumb_ctx'), false);
      assert.equal(r.storageMap.get('unrelated_key'), 'keep');
    }
    for (const [p, qs] of [['/campaigns/13', ''], ['/folders/13', ''], ['/pin/123456789012', ''], ['/keywords', '?q=soup'], ['/domains', '?domain=example.com'], ['/discover', '?folder_id=13']]) {
      const r = await runSwitchAt(p, qs);
      assert.equal(r.assignedUrl, '/radar', `Entity URL ${p}${qs} must redirect to /radar`);
      assert.equal(r.reloaded, false);
    }

    let autocompleteCalls = 0;
    const mockPaletteFetch = async () => {
      autocompleteCalls += 1;
      return { ok: true, json: async () => ({ entities: { keywords: [{ id: autocompleteCalls, label: `hit-${autocompleteCalls}` }], creators: [], folders: [], domains: [] } }) };
    };
    const paletteCtx = vm.createContext({
      window: { __PAE_ACTIVE_WORKSPACE_ID__: 1, location: { pathname: '/radar', search: '', reload: () => {} }, apiFetch: mockPaletteFetch, safeApiFetch: mockPaletteFetch, addEventListener: () => {} },
      fetch: mockPaletteFetch,
      AbortController,
      document: { addEventListener: () => {}, querySelector: () => null },
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console
    });
    paletteCtx.window.window = paletteCtx.window;
    new vm.Script(cmdCode).runInContext(paletteCtx);
    const palette = paletteCtx.window.paeCommandPalette();
    palette.cmdQuery = 'cranberry';
    palette._cmdSeq = 1;
    await palette.fetchCmdSuggestions('cranberry', 1);
    assert.equal(palette._cmdCache.has('1:cranberry'), true);
    paletteCtx.window.__PAE_ACTIVE_WORKSPACE_ID__ = 2;
    palette.onCmdInput();
    assert.equal(palette._cmdCache.has('1:cranberry'), false);
    if (palette._cmdTimer) clearTimeout(palette._cmdTimer);
    await palette.fetchCmdSuggestions('cranberry', palette._cmdSeq);
    assert.equal(autocompleteCalls, 2);
    assert.equal(palette._cmdCache.has('2:cranberry'), true);

    // 3. radar
    const radarHtml = getRadarPageHtml('pulse', '42');
    assert.ok(radarHtml.includes('scopedFolderId') && radarHtml.includes("'30d'"));
    const radarUrls = [];
    let resolveSlowCreators = null;
    let creatorsCalls = 0;
    const radarWin = {
      __PAE_PAGE_DATA__: { initialTab: 'pulse', folderId: '42' },
      PAE: shellWin.PAE,
      addEventListener: () => {},
      apiFetch: async (url) => {
        const u = String(url);
        radarUrls.push(u);
        if (u.startsWith('/api/creators')) {
          creatorsCalls += 1;
          if (creatorsCalls === 1) {
            return await new Promise((resolve) => {
              resolveSlowCreators = () => resolve(new Response(JSON.stringify({ creators: [{ id: 1, username: 'stale_creator' }], overview: { total_scoped_creators: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }));
            });
          }
          return new Response(JSON.stringify({ creators: [{ id: 2, username: 'fresh_creator' }], overview: { total_scoped_creators: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ breakout_pins: [], kpis: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    };
    const radarCtx = { window: radarWin, globalThis: radarWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, setTimeout, clearTimeout };
    vm.createContext(radarCtx);
    vm.runInContext(getClientJsAsset('radar').code, radarCtx);
    const radarApp = radarWin.radarApp();
    radarApp.$nextTick = () => {};
    radarApp.timeframe = '30d';
    await radarApp.loadPulse();
    assert.ok(radarUrls.some((u) => u.includes('window=30d') && u.includes('folder_id=42')));
    const firstCreators = radarApp.loadCreators();
    await radarApp.loadCreators();
    resolveSlowCreators();
    await firstCreators;
    assert.equal(radarApp.creators[0]?.username, 'fresh_creator');
    assert.ok(radarUrls.some((u) => u.includes('/api/creators') && u.includes('folder_id=42')));

    // 4. dashboard (Creator Hub HTML zero dead symbols + Alpine mount/Escape ReferenceError audit + MoM diff)
    const dashHtml = getDashboardHtml();
    for (const deadSym of ['currentLightboxCapsule', 'closeLightbox', 'closeHubDrawer', 'getPixieResonance', 'openSeedDossier', 'inspectCandidate']) {
      assert.equal(dashHtml.includes(deadSym), false);
    }
    const dashWin = {
      location: { origin: 'http://localhost:3000', pathname: '/creators', search: '' },
      addEventListener: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
      navigator: { clipboard: { writeText: async () => {} } }
    };
    const dashCtx = {
      window: dashWin,
      globalThis: dashWin,
      document: { addEventListener: () => {}, documentElement: { classList: { contains: () => false } } },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout,
      clearTimeout,
      AbortController,
      AbortSignal,
      URLSearchParams
    };
    vm.createContext(dashCtx);
    vm.runInContext(PAE_SHELL_TEXT, dashCtx);
    vm.runInContext(cmdCode, dashCtx);
    vm.runInContext(getClientJsAsset('dashboard').code, dashCtx);
    const dashApp = vm.runInContext('dashboardApp()', dashCtx);
    const wsSwitcherApp = vm.runInContext('window.paeWorkspaceSwitcher()', dashCtx);
    const cmdPaletteApp = vm.runInContext('window.paeCommandPalette()', dashCtx);
    dashApp.$nextTick = () => {};
    dashApp.activeCreatorSnapshots = [
      { recorded_date: '2026-03-10', monthly_reach: 1000, profile_views: 500, follower_count: 100, total_pins: 10 },
      { recorded_date: '2026-04-10', monthly_reach: 1500, profile_views: 800, follower_count: 120, total_pins: 15 }
    ];
    assert.equal(dashApp.creatorMoMStats.reach.diff, 500);

    const inlineLocalVars = new Set(['openFolderMenu', 'isRulesOpen', 'isMasterColumnsOpen']);
    const loopVars = new Set();
    for (const fm of dashHtml.matchAll(/\bx-for="([^"]+)"/gi)) {
      const lhs = fm[1].split(/\s+in\s+/)[0].replace(/[()]/g, '');
      for (const v of lhs.split(',')) {
        const clean = v.trim();
        if (clean) loopVars.add(clean);
      }
    }
    const decodeAttr = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    const evalScope = new Proxy(dashApp, {
      has(target, prop) {
        if (prop in target || prop in wsSwitcherApp || prop in cmdPaletteApp || prop in dashWin || prop in globalThis) return true;
        if (inlineLocalVars.has(String(prop)) || loopVars.has(String(prop))) return true;
        return ['window', 'document', 'localStorage', 'navigator', '$event', '$el', '$refs', '$nextTick', '$watch', '$dispatch'].includes(String(prop));
      },
      get(target, prop) {
        if (prop in target) return target[prop];
        if (prop in wsSwitcherApp) {
          const val = wsSwitcherApp[prop];
          return typeof val === 'function' ? val.bind(wsSwitcherApp) : val;
        }
        if (prop in cmdPaletteApp) {
          const val = cmdPaletteApp[prop];
          return typeof val === 'function' ? val.bind(cmdPaletteApp) : val;
        }
        if (prop in dashWin) return dashWin[prop];
        if (inlineLocalVars.has(String(prop))) return false;
        if (loopVars.has(String(prop))) return {};
        if (prop === 'window') return dashWin;
        if (prop === 'document') return dashCtx.document;
        if (prop === 'localStorage') return dashCtx.localStorage;
        if (prop === 'navigator') return dashWin.navigator;
        if (prop === '$event') return { preventDefault: () => {}, stopPropagation: () => {}, target: { value: '' } };
        if (prop === '$el') return {};
        return globalThis[prop];
      }
    });
    const mountRefErrors = [];
    for (const m of dashHtml.matchAll(/(?<![a-z0-9-])(x-if|x-show|x-text|x-html|:[a-z0-9_-]+)="([^"]+)"/gi)) {
      const attr = m[1];
      const expr = decodeAttr(m[2]).trim();
      if (!expr || expr.includes('=>') || expr.includes('function') || /^:(?:enter|leave)/i.test(attr)) continue;
      try {
        new Function('scope', `with (scope) { return (${expr}); }`)(evalScope);
      } catch (err) {
        if (err instanceof ReferenceError) mountRefErrors.push(`${attr}="${expr}" -> ${err.message}`);
      }
    }
    assert.deepEqual(mountRefErrors, []);
    const escapeRefErrors = [];
    for (const m of dashHtml.matchAll(/@keydown\.escape(?:\.[a-z]+)*="([^"]+)"/gi)) {
      const expr = decodeAttr(m[1]).trim();
      if (!expr) continue;
      try {
        new Function('scope', `with (scope) { ${expr}; }`)(evalScope);
      } catch (err) {
        if (err instanceof ReferenceError) escapeRefErrors.push(`@keydown.escape="${expr}" -> ${err.message}`);
      }
    }
    assert.deepEqual(escapeRefErrors, []);

    // 5. keywords
    const kwHtml = getKeywordsPageHtml('', '', '42"><script>alert(1)</script>');
    assert.equal(kwHtml.includes('<script>alert(1)</script>'), false);
    const createdAnchors = [];
    const mockKwFetch = async (url) => {
      if (String(url).includes('/api/folders')) return { ok: true, json: async () => ({ folders: [{ id: 13, name: 'Folder 13' }] }) };
      return { ok: true, json: async () => ({ keywords: [], settings: { max_serp_pins: 50 } }) };
    };
    const kwCtx = vm.createContext({
      URL,
      localStorage: { getItem: () => null },
      window: {
        location: { pathname: '/keywords', search: '?folder_id=999', href: 'https://app.hymum.com/keywords?folder_id=999' },
        history: { replaceState: () => {}, pushState: () => {} },
        apiFetch: mockKwFetch,
        safeApiFetch: mockKwFetch,
        PAE: shellWin.PAE,
        PAEFormatters: shellWin.PAEFormatters,
        addEventListener: () => {}
      },
      document: {
        addEventListener: () => {},
        querySelector: () => null,
        createElement: () => {
          const el = { href: '', rel: '', target: '', download: '', click: () => {} };
          createdAnchors.push(el);
          return el;
        },
        body: { appendChild: () => {}, removeChild: () => {} }
      },
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console
    });
    kwCtx.window.window = kwCtx.window;
    new vm.Script(getClientJsAsset('keywords').code).runInContext(kwCtx);
    const kwApp = kwCtx.keywordStudio();
    assert.equal(kwApp.settingsApplyGlobal, false);
    kwApp.activeFolderId = 999;
    await kwApp.fetchFolders();
    assert.equal(kwApp.activeFolder, null);
    await kwApp.downloadHdAsset('javascript:alert(1)', '12345');
    assert.equal(createdAnchors.length, 0);
    await kwApp.downloadHdAsset('https://i.pinimg.com/736x/aa/bb/cc.jpg', '12345');
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].href, 'https://i.pinimg.com/originals/aa/bb/cc.jpg');
    assert.equal(createdAnchors[0].rel, 'noopener noreferrer');

    // 6. folders
    const fldCtx = vm.createContext({
      window: { location: { pathname: '/folders/13', search: '', href: 'https://app.hymum.com/folders/13' }, history: { replaceState: () => {}, pushState: () => {} }, addEventListener: () => {} },
      document: { addEventListener: () => {}, querySelector: () => null },
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console
    });
    fldCtx.window.window = fldCtx.window;
    new vm.Script(getClientJsAsset('folders').code).runInContext(fldCtx);
    const fldApp = fldCtx.foldersApp('13', 'overview');
    fldApp.crossoverData = {
      all_pins: [
        { pin_id: '1001', has_active_rank: true, has_vault_rank: false, is_tracked_pin: true, save_count: 500, repin_count: 100 },
        { pin_id: '1002', has_active_rank: false, has_vault_rank: true, is_tracked_pin: false, save_count: 300, repin_count: 50 },
        { pin_id: '1003', has_active_rank: false, has_vault_rank: false, is_tracked_pin: true, save_count: 800, repin_count: 240 }
      ]
    };
    fldApp.scopeFilter = 'tracked_only';
    assert.deepEqual(fldApp.filteredPinsList().map((p) => p.pin_id), ['1003']);

    // 7. newborn
    const nbSandbox = {
      URL,
      window: { localStorage: { getItem: () => 'secret-admin-key-from-storage' }, PAEFormatters: shellWin.PAEFormatters }
    };
    nbSandbox.globalThis = nbSandbox;
    new vm.Script(getClientJsAsset('newborn').code).runInNewContext(nbSandbox);
    const nbApp = nbSandbox.newbornStudioApp();
    assert.equal(nbApp.getAuthHeaders()['x-api-key'], undefined);
    assert.equal(nbApp.formatBoardUrl('javascript:alert(1)'), '');
    assert.equal(nbApp.formatBoardUrl('//evil.com/board'), '');
    assert.equal(nbApp.formatBoardUrl("/chef's-kitchen/dinner's-ready/"), 'https://www.pinterest.com/chef%27s-kitchen/dinner%27s-ready/');
    assert.equal(nbApp.safeColor('red;url(x)', '#6366f1'), '#6366f1');

    // 8. domains
    assert.ok(getDomainsPageHtml('Uploaded by user').includes("domainsApp('uploaded by user')"));
    const domWin = { location: { origin: 'http://localhost:3000', pathname: '/domains', search: '' }, addEventListener: () => {}, PAE: shellWin.PAE, PAEFormatters: shellWin.PAEFormatters };
    const domCtx = { window: domWin, globalThis: domWin, document: { addEventListener: () => {} }, localStorage: { getItem: () => null, setItem: () => {} }, AbortController, URLSearchParams };
    vm.createContext(domCtx);
    vm.runInContext(getClientJsAsset('domains').code, domCtx);
    const domApp = vm.runInContext('domainsApp()', domCtx);
    domApp.dossierData = {
      accounts: [
        { username: 'a1', role: 'primary_publisher', role_label: 'Official', sister_domains: [] },
        { username: 'a2', role: 'curator', role_label: 'Community', sister_domains: [] }
      ]
    };
    domApp.dossierSearch = 'primary_publisher';
    assert.deepEqual(Array.from(domApp.filteredDossierAccounts(), (a) => a.username), ['a1']);

    // 9. pin-details
    const pinDetStorage = new Map();
    const pinDetCtx = vm.createContext({
      window: { location: { pathname: '/pin/123456789012345', search: '' }, PAE: shellWin.PAE, PAEFormatters: shellWin.PAEFormatters },
      localStorage: { getItem: (k) => pinDetStorage.get(k) ?? null, setItem: (k, v) => pinDetStorage.set(k, String(v)) },
      URLSearchParams
    });
    pinDetCtx.window.window = pinDetCtx.window;
    new vm.Script(getClientJsAsset('pin-details').code).runInContext(pinDetCtx);
    const pinDetApp = pinDetCtx.pinDetailApp('123456789012345');
    assert.equal(pinDetApp.pinId, '123456789012345');
    assert.equal(pinDetApp.isSidebarCollapsed, false);
    pinDetApp.toggleSidebar();
    assert.equal(pinDetApp.isSidebarCollapsed, true);
    assert.equal(pinDetStorage.get('pae_sidebar_collapsed'), 'true');

    // 10. watchlist
    const wlWin = { location: { origin: 'http://localhost:3000', pathname: '/watchlist', search: '' }, PAE: shellWin.PAE, PAEFormatters: shellWin.PAEFormatters };
    const wlCtx = { window: wlWin, globalThis: wlWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, URLSearchParams };
    vm.createContext(wlCtx);
    vm.runInContext(getClientJsAsset('watchlist').code, wlCtx);
    const wlApp = wlWin.watchlistApp();
    assert.equal(wlApp.formatCatalogAge(null), '—');
    wlApp.catalogPins = [
      { pin_id: 'p_null_age', saves: 100, delta_saves_24h: 5, age_days: null },
      { pin_id: 'p_young', saves: 100, delta_saves_24h: 50, age_days: 3 },
      { pin_id: 'p_old', saves: 100, delta_saves_24h: 20, age_days: 40 }
    ];
    wlApp.pinSortBy = 'newest';
    assert.deepEqual(Array.from(wlApp.filteredCatalogPins, (p) => p.pin_id), ['p_young', 'p_old', 'p_null_age']);
    wlApp.pinSortBy = 'velocity_desc';
    assert.deepEqual(Array.from(wlApp.filteredCatalogPins, (p) => p.pin_id), ['p_young', 'p_old', 'p_null_age']);

    // 11. settings (rule profile preservation + honest 5-state cookieHealth + POST /api/workspaces/cookie/test)
    const sentRuleBodies = [];
    const cookieTestCalls = [];
    let mockCookieGetPayload = {
      success: true,
      has_cookie: false,
      misconfigured: true,
      cookie_health: 'decrypt_failed',
      cookie_checked_at: '2026-12-01T09:00:00Z',
      cookie_last_error: 'SECRET_DECRYPT_FAILED'
    };
    let mockCookieTestPayload = {
      success: true,
      workspace_id: 1,
      has_cookie: true,
      cookie_health: 'valid',
      cookie_checked_at: '2026-12-01T12:00:00Z',
      cookie_last_error: null
    };
    const setWin = {
      PAE: shellWin.PAE,
      apiFetch: async (url, opts) => {
        const u = String(url);
        const m = String(opts?.method || 'GET').toUpperCase();
        if (u.startsWith('/api/newborn/rules/') && m === 'PUT') {
          sentRuleBodies.push(JSON.parse(opts.body));
          return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u === '/api/workspaces/settings' && m === 'GET') {
          // Deliberately return has_cookie: true from workspace_settings to prove loadAll() NEVER masks decrypt_failed or expired as green!
          return new Response(JSON.stringify({
            success: true,
            workspace_id: 1,
            settings: { has_cookie: true, max_pin_age_days: 30, min_repin_count: 20 }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u === '/api/workspaces/cookie' && m === 'GET') {
          return new Response(JSON.stringify(mockCookieGetPayload), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u === '/api/workspaces/cookie/test' && m === 'POST') {
          cookieTestCalls.push({ url: u, method: m });
          return new Response(JSON.stringify(mockCookieTestPayload), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ success: true, settings: {}, profiles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    };
    const setCtx = { window: setWin, globalThis: setWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, setTimeout, clearTimeout };
    vm.createContext(setCtx);
    vm.runInContext(getClientJsAsset('settings').code, setCtx);
    const setApp = setWin.settingsApp();
    setApp.$nextTick = () => {};

    // Honest 5-state cookieHealth: decrypt_failed never masked as valid/green
    await setApp.loadAll();
    assert.equal(setApp.cookieHealth, 'decrypt_failed');
    assert.equal(setApp.hasCookie, false, 'decrypt_failed must never report hasCookie=true');
    assert.equal(setApp.cookieLastError, 'SECRET_DECRYPT_FAILED');

    // Honest 5-state cookieHealth: expired never masked as valid/green
    mockCookieGetPayload = {
      success: true,
      has_cookie: false,
      misconfigured: false,
      cookie_health: 'expired',
      cookie_checked_at: '2026-12-01T10:00:00Z',
      cookie_last_error: 'SESSION_EXPIRED'
    };
    await setApp.loadAll();
    assert.equal(setApp.cookieHealth, 'expired');
    assert.equal(setApp.hasCookie, false, 'expired must never report hasCookie=true');
    assert.equal(setApp.cookieLastError, 'SESSION_EXPIRED');

    // testZoneACookie() calls POST /api/workspaces/cookie/test and updates cookieHealth -> valid & expired
    await setApp.testZoneACookie();
    assert.equal(cookieTestCalls.length, 1);
    assert.equal(cookieTestCalls[0].url, '/api/workspaces/cookie/test');
    assert.equal(cookieTestCalls[0].method, 'POST');
    assert.equal(setApp.cookieHealth, 'valid');
    assert.equal(setApp.hasCookie, true);
    assert.equal(setApp.cookieCheckedAt, '2026-12-01T12:00:00Z');
    assert.equal(setApp.cookieLastError, null);
    assert.equal(setApp.isTestingCookie, false);

    mockCookieTestPayload = {
      success: true,
      workspace_id: 1,
      has_cookie: false,
      cookie_health: 'expired',
      cookie_checked_at: '2026-12-01T12:05:00Z',
      cookie_last_error: 'SESSION_EXPIRED'
    };
    await setApp.testZoneACookie();
    assert.equal(cookieTestCalls.length, 2);
    assert.equal(setApp.cookieHealth, 'expired');
    assert.equal(setApp.hasCookie, false);
    assert.equal(setApp.cookieLastError, 'SESSION_EXPIRED');

    setApp.editRuleProfile({
      id: 9,
      name: 'Fast Winners',
      description: 'desc',
      is_default: false,
      qualification_config: { max_age_days: 14, min_repin_count: 25, resolve_root_pin: true, custom_flag: 'preserve_me' }
    });
    setApp.ruleForm.max_age_days = 21;
    await setApp.submitRuleProfile();
    assert.equal(sentRuleBodies.length, 1);
    assert.equal(sentRuleBodies[0].qualification_config.max_age_days, 21);
    assert.equal(sentRuleBodies[0].qualification_config.max_pin_age_days, 21);
    assert.equal(sentRuleBodies[0].qualification_config.resolve_root_pin, true);
    assert.equal(sentRuleBodies[0].qualification_config.custom_flag, 'preserve_me');
  });

  it('serves authenticated SSR studios with strict CSP, returns 404 for retired SSR/API routes, weak W/"<sha256>" ETags, 304 conditional GETs, and 405 Allow headers over Fastify', async () => {
    const app = makeTestApp();
    const authHeaders = { 'x-api-key': TEST_API_KEY };
    try {
      for (const [method, url] of [
        ['GET', '/api/crawl-status'],
        ['GET', '/api/settings/cookie'],
        ['POST', '/api/settings/cookie'],
        ['GET', '/api/newborn/cookie'],
        ['POST', '/api/newborn/cookie'],
        ['GET', '/api/newborn/profiles'],
        ['GET', '/api/creators/pinarchive-overview'],
        ['GET', '/assets/js/pulse.js'],
        // Retired legacy SSR routes return 404 when authenticated
        ['GET', '/pulse'],
        ['GET', '/keywords/discovery'],
        ['GET', '/folders/42/pulse'],
        ['GET', '/campaigns/42/pulse'],
        ['GET', '/accounts'],
        ['GET', '/newborn'],
        ['GET', '/admin']
      ]) {
        const res = await app.inject({
          method,
          url,
          headers: authHeaders
        });
        assert.equal(res.statusCode, 404, `${method} ${url} must return 404`);
      }

      for (const ssrUrl of ['/domains/example.com', '/radar', '/creators']) {
        const res = await app.inject({ method: 'GET', url: ssrUrl, headers: authHeaders });
        assert.equal(res.statusCode, 200, `Authenticated GET ${ssrUrl} must return 200`);
        assert.match(String(res.headers['content-type'] || ''), /text\/html/i);
        const csp = String(res.headers['content-security-policy'] || '');
        assert.ok(csp.length > 0, `GET ${ssrUrl} must emit Content-Security-Policy header`);
        assert.equal(csp.includes('unpkg.com'), false, `CSP on ${ssrUrl} must omit unpkg.com`);
        assert.match(csp, /connect-src\s+'self'(?:\s*;|$)/, `CSP on ${ssrUrl} must enforce connect-src 'self'`);
        if (ssrUrl === '/radar') {
          assert.match(res.body, /\/assets\/js\/radar\.js\?v=/);
        }
      }

      assert.equal((await app.inject({ method: 'GET', url: '/no/such/nested/page/here', headers: authHeaders })).statusCode, 404);

      const postRadar = await app.inject({ method: 'POST', url: '/radar', headers: authHeaders });
      assert.equal(postRadar.statusCode, 405);
      assert.equal(postRadar.headers.allow, 'GET, HEAD, OPTIONS');

      // P1-1: rewriteUrl preserves percent-encoding (%25, %20, %3F) without double-decoding
      const pctEncodedKw = await app.inject({ method: 'GET', url: '/keywords/50%25%20off', headers: authHeaders });
      assert.equal(pctEncodedKw.statusCode, 200);
      assert.ok(
        pctEncodedKw.body.includes('window.__INITIAL_KEYWORD_SLUG__ = "50% off";'),
        'GET /keywords/50%25%20off must preserve "50% off" in window.__INITIAL_KEYWORD_SLUG__'
      );

      const qMarkEncodedKw = await app.inject({ method: 'GET', url: '/keywords/a%3Fb', headers: authHeaders });
      assert.equal(qMarkEncodedKw.statusCode, 200);
      assert.ok(
        qMarkEncodedKw.body.includes('window.__INITIAL_KEYWORD_SLUG__ = "a?b";'),
        'GET /keywords/a%3Fb must preserve "a?b" in window.__INITIAL_KEYWORD_SLUG__'
      );

      const shellRes = await app.inject({ method: 'GET', url: '/pae-shell.js' });
      assert.equal(shellRes.statusCode, 200);
      assert.match(String(shellRes.headers.etag || ''), /^W\/"[a-f0-9]{64}"$/);

      const jsAsset = getClientJsAsset('radar');
      const assetRes = await app.inject({ method: 'GET', url: jsAsset.url });
      assert.equal(assetRes.statusCode, 200);
      assert.match(String(assetRes.headers['cache-control'] || ''), /immutable/i);
      assert.match(String(assetRes.headers.etag || ''), /^W\/"[a-f0-9]{64}"$/);
      assert.equal(assetRes.headers.etag, jsAsset.etag);

      const notModified = await app.inject({
        method: 'GET',
        url: jsAsset.url,
        headers: { 'if-none-match': jsAsset.etag }
      });
      assert.equal(notModified.statusCode, 304);
    } finally {
      await app.close();
    }
  });

  it('passes live static/DAG gates, renders 15 SSR views with 0 occurrences of x-html, and fails closed on synthetic non-literal dynamic imports, async fs reads, and public IPv4 URLs', async () => {
    const staticRes = await runSyntaxAndTemplateChecks(process.cwd());
    assert.ok(staticRes && staticRes.mjsCount >= 160);
    assert.equal(staticRes.clientAssetCount, 10);
    assert.equal(staticRes.ssrViews, 15, 'Expected strictly 15 SSR views including login page');

    // Assert 0 occurrences of x-html across ALL 15 directly rendered SSR views (zero fs reads)
    const allSsrViews = [
      ['dashboard-ui', getDashboardHtml('test_folder_123')],
      ['keywords-ui', getKeywordsPageHtml()],
      ['keywords-ui (folder-scoped)', getKeywordsPageHtml('', '', 'test_folder_123')],
      ['pin-details-ui', getPinDetailPageHtml('1098245059167667976')],
      ['campaign-folders-ui', getCampaignFoldersPageHtml()],
      ['campaign-folders-ui (settings)', getCampaignFoldersPageHtml('test_folder_123', 'settings')],
      ['domains-ui', getDomainsPageHtml('example.com')],
      ['newborn-ui', getNewbornPageHtml()],
      ['newborn-ui (folder-scoped)', getNewbornPageHtml('test_folder_123')],
      ['newborn-ui (settings)', getNewbornPageHtml('', 'settings')],
      ['radar-ui', getRadarPageHtml()],
      ['radar-ui (folder-scoped)', getRadarPageHtml('pulse', 'test_folder_123')],
      ['watchlist-ui', getWatchlistPageHtml()],
      ['settings-ui', getSettingsPageHtml()],
      ['login-ui', getLoginPageHtml()]
    ];
    assert.equal(allSsrViews.length, 15);
    for (const [label, html] of allSsrViews) {
      assert.equal(typeof html, 'string');
      assert.ok(html.length > 100, `Rendered SSR view ${label} must be non-empty`);
      assert.equal(/\bx-html\b/i.test(html), false, `SSR view ${label} must contain 0 occurrences of x-html`);
    }

    const dagRes = verifyAcyclicModuleDag(process.cwd());
    assert.equal(dagRes.ok, true);
    assert.equal(dagRes.totalDeadExportCount, 0);
    assert.equal(dagRes.missingImports.length, 0);
    assert.equal(dagRes.nonLiteralDynamicImports.length, 0);
    assert.equal(dagRes.sccs.length, 0);
    assert.equal(dagRes.testReadFileSyncViolations.length, 0);
    assert.equal(dagRes.testPublicIpViolations.length, 0);
    assert.equal(dagRes.anchorTableViolations.length, 0);

    // Negative synthetic verification for all 3 closed AST blind spots in check-module-dag.mjs
    await withTempSyntheticRepo('pae-dag-neg-', {
      'src/dynamic-bad.mjs': 'export async function loadMod(p) { return await import(p); }\n',
      'tests/use-dynamic.test.mjs': "import { loadMod } from '../src/dynamic-bad.mjs';\nvoid loadMod;\n",
      'tests/bad-fs.test.mjs': `import { ${'read' + 'File'} } from '${'node:' + 'fs/promises'}';\nvoid ${'read' + 'File'};\n`,
      'tests/bad-ip.test.mjs': `const target = '${'http://' + '8.8.' + '8.8/api'}';\nvoid target;\n`
    }, (tmpRoot) => {
      const negRes = verifyAcyclicModuleDag(tmpRoot);
      assert.equal(negRes.ok, false, 'Synthetic bad repo must fail closed');
      assert.equal(negRes.nonLiteralDynamicImports.length, 1, 'Non-literal dynamic import(p) must be caught');
      assert.ok(negRes.testReadFileSyncViolations.some((f) => f.includes('bad-fs.test.mjs')), 'Async fs read import in test must be caught');
      assert.ok(negRes.testPublicIpViolations.some((f) => f.includes('bad-ip.test.mjs')), 'Public IPv4 URL literal in test must be caught');
    });
  });
});
