/**
 * tests/helpers/pulse-radar-w2c-tests.mjs
 *
 * Wave 2 Track 2C behavioral verification for Workspace Radar (`/radar` & `/api/pulse/*`):
 * - Strict `24h` / `3d` window enforcement (`5d`/`7d`/`10d`/`15d`/`30d` -> HTTP 400)
 * - Save-only gains invariant (zero repin delta mixing; Day-1 `null` -> nulls-last)
 * - Active `keyword_folder_items` + active campaign `keyword_folders` SQL filtering
 * - Wave-1 workspace-anchored velocity CTE + Dual-SERP `Auth #N` / `Guest #N` badges
 * - Real external `clean_domain` / `'uploaded by user'` & canonical `/keywords/:slug`
 * - Single-call Rising Pins Studio (`Creator Hub` & `Domain Radar` tabs deleted; zero `Blueprint`/`Open`)
 */

import assert from 'node:assert/strict';

import {
  parseStrictPulseWindow,
  queryKPIs
} from '../../src/modules/pulse/pulse-queries-kpis.mjs';
import {
  queryActiveSerp,
  queryCampaignTrackedPins,
  queryVaultAndVacuum
} from '../../src/modules/pulse/pulse-queries.mjs';
import { queryWinnersAndDomains } from '../../src/modules/pulse/pulse-queries-winners.mjs';
import { querySinglePassBreakoutRadar } from '../../src/modules/pulse/pulse-single-pass-sql.mjs';
import {
  makeActivePinSortComparator,
  mergePinIntoMap
} from '../../src/modules/pulse/pulse-normalizers.mjs';
import { mergeAndScorePulsePins } from '../../src/modules/pulse/pulse-pin-merger.mjs';
import {
  formatPinSummary,
  buildBreakoutAndSurgeFeeds
} from '../../src/modules/pulse/pulse-payload-sections.mjs';
import { getRadarPageHtml } from '../../src/ui/radar/index.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { invalidateWorkspaceCaches } from '../../src/lib/cache-registry.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export async function runWave2CRadarBehavioralTests() {
  // 1. Strict 24h / 3d window validation (unit + live HTTP 400 on retired windows)
  assert.deepEqual(parseStrictPulseWindow('24h'), { window: '24h', days: 1 });
  assert.deepEqual(parseStrictPulseWindow('3d'), { window: '3d', days: 3 });
  for (const retired of ['5d', '7d', '10d', '15d', '30d', '90d', 'bogus']) {
    assert.throws(() => parseStrictPulseWindow(retired), (err) => err?.status === 400 && err?.code === 'BAD_REQUEST');
  }

  const sql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES;
    return [];
  });
  const app = makeTestApp({ sql });
  try {
    const headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' };
    for (const win of ['24h', '3d']) {
      invalidateWorkspaceCaches(2);
      const okRes = await app.inject({ method: 'GET', url: `/api/pulse/${win}?refresh=true`, headers });
      assert.equal(okRes.statusCode, 200, `GET /api/pulse/${win} must return 200`);
      assert.equal(okRes.json().filters?.window, win);
    }
    for (const retired of ['5d', '7d', '10d', '15d', '30d']) {
      const pathRes = await app.inject({ method: 'GET', url: `/api/pulse/${retired}`, headers });
      assert.equal(pathRes.statusCode, 400, `GET /api/pulse/${retired} must return HTTP 400`);
      assert.equal(pathRes.json().error, 'BAD_REQUEST');
      const queryRes = await app.inject({ method: 'GET', url: `/api/pulse/24h?window=${retired}`, headers });
      assert.equal(queryRes.statusCode, 400, `GET /api/pulse/24h?window=${retired} must return HTTP 400`);
    }
  } finally {
    await app.close();
  }

  // 2. Save-only gains invariant + Day-1 nulls-last + Dual-SERP + canonical keyword_slug + clean_domain
  const merged = mergeAndScorePulsePins({
    activeSerpRows: [
      {
        pin_id: '101',
        title: 'Repin Only Spike Pin',
        clean_domain: 'repin-only.example',
        domain: 'repin-only.example',
        save_count: 800,
        repin_count: 1500,
        daily_save_velocity: 0,
        delta_saves_24h: 0,
        delta_repins_24h: 950,
        gains_3d: 0,
        is_hydrated: true,
        keyword_id: 1,
        keyword_text: 'Autumn Wreath Ideas',
        keyword_slug: 'autumn-wreath-ideas',
        rank_position: 2,
        guest_rank_position: 6
      },
      {
        pin_id: '102',
        title: 'Real Save Surge Pin',
        clean_domain: 'uploaded by user',
        domain: '',
        is_linkless: true,
        save_count: 420,
        repin_count: 40,
        daily_save_velocity: 38,
        delta_saves_24h: 38,
        delta_repins_24h: 0,
        gains_3d: 95,
        is_hydrated: true,
        keyword_id: 2,
        keyword_text: 'Boho Living Room',
        keyword_slug: 'boho-living-room',
        rank_position: 4,
        guest_rank_position: 9
      },
      {
        pin_id: '103',
        title: 'Day One New Admission',
        clean_domain: 'dayone.example',
        domain: 'dayone.example',
        save_count: 5000,
        repin_count: 900,
        daily_save_velocity: null,
        delta_saves_24h: null,
        delta_repins_24h: 800,
        gains_3d: null,
        is_day1_blocked: true,
        is_hydrated: true,
        keyword_id: 3,
        keyword_text: 'Minimal Desk Setup',
        keyword_slug: 'minimal-desk-setup',
        rank_position: 1,
        guest_rank_position: 3
      }
    ],
    campaignTrackedRows: [],
    vaultPins: [],
    creatorViralRows: [],
    paWinners: [],
    vacuumRows: [],
    folderIdNum: null,
    windowParam: '24h',
    nowMs: Date.now()
  });

  const { breakoutPinsTop250 } = buildBreakoutAndSurgeFeeds({
    allActivePins: merged.allActivePins,
    paPinsList: merged.paPinsList
  });
  assert.ok(breakoutPinsTop250.length >= 1, 'Positive save-only pin must enter breakout_pins');
  assert.equal(breakoutPinsTop250[0].pin_id, '102', 'Positive save-only pin must sort first (ahead of repin-only and Day-1 pins)');
  assert.equal(breakoutPinsTop250[0].clean_domain, 'uploaded by user');
  assert.equal(breakoutPinsTop250[0].domain, 'uploaded by user');
  assert.equal(breakoutPinsTop250[0].rank_position, 4);
  assert.equal(breakoutPinsTop250[0].guest_rank_position, 9);
  assert.equal(breakoutPinsTop250[0].keyword_slug, 'boho-living-room');
  assert.equal(breakoutPinsTop250[0].daily_save_velocity, 38);
  assert.equal(breakoutPinsTop250[0].effective_24h_gain ?? breakoutPinsTop250[0].daily_save_velocity, 38);
  const repinOnlySummary = merged.allActivePins.find((p) => p.pin_id === '101');
  assert.equal(repinOnlySummary.effective_24h_gain, 0, 'Repin delta must NEVER leak into effective_24h_gain');
  assert.equal(breakoutPinsTop250.some((p) => p.pin_id === '101'), false, 'Repin-only pin with 0 save gain must NOT enter breakout_pins');
  const day1Summary = merged.allActivePins.find((p) => p.pin_id === '103');
  assert.equal(day1Summary.daily_save_velocity, null);
  assert.equal(day1Summary.is_day1, true);
  assert.equal(merged.allActivePins[merged.allActivePins.length - 1].pin_id, '103', 'Day-1 null velocity pin must sort last');
  const cmp3d = makeActivePinSortComparator('3d');
  assert.ok(cmp3d({ gains_3d: 95, daily_save_velocity: 38 }, { gains_3d: null, daily_save_velocity: null }) < 0);

  // 2b. #34 Fix #1: Unhydrated NULL saves stay null (never fabricated 0) & never conflate repin_count
  const nullSaveMap = new Map();
  mergePinIntoMap(nullSaveMap, { pin_id: '109', title: 'Unhydrated Pin', save_count: null, repin_count: 55, is_hydrated: false }, 'active_serp');
  assert.equal(nullSaveMap.get('109').save_count, null, 'Unhydrated NULL save_count must stay null (not fabricated 0)');
  const nullSaveWire = formatPinSummary(nullSaveMap.get('109'));
  assert.equal(nullSaveWire.save_count, null, 'Wire summary must preserve null save_count on unhydrated pins');

  // 3. Uncapped single-pass Pulse SQL: SET LOCAL jit = off, Wave-1 velocity, 0 LIMIT 2500, 0 24h pre-filter on 3d vault surges, 100% Personal Watchlist isolation
  const sqlSpy = createMockSql(() => []);
  await querySinglePassBreakoutRadar(sqlSpy, { wid: 2, folderIdNum: null, windowParam: '3d' });
  await queryKPIs(sqlSpy, null, 2, '3d');
  await queryActiveSerp(sqlSpy, null, 2, '3d');
  await queryCampaignTrackedPins(sqlSpy, null, 2, '3d');
  await queryVaultAndVacuum(sqlSpy, null, {}, 2, '3d');
  await queryWinnersAndDomains(sqlSpy, 2, null, '3d');
  assert.ok(sqlSpy.calls.some((c) => /SET LOCAL jit\s*=\s*off/i.test(c.sql)), 'Single-pass Radar SQL must disable PG JIT');
  const selectCalls = sqlSpy.calls.filter((c) => !/SET LOCAL jit/i.test(c.sql));
  assert.ok(selectCalls.length >= 6);
  for (const call of selectCalls) {
    assert.match(call.sql, /ws_vel\.daily_save_velocity/i, 'Pulse SQL must consume Wave-1 ws_vel.daily_save_velocity');
    assert.equal(/LIMIT\s+2500\b/i.test(call.sql), false, 'Pulse SQL must eliminate the legacy 2,500-row candidate pre-truncation cap');
    assert.equal(/\bworkspace_watchlist\b/i.test(call.sql.split('pa AS (')[0]), false, 'Pulse candidate selection must isolate Personal Watchlist 100%');
    assert.equal(/\bcompetitor_board_pins\b/i.test(call.sql.split('pa AS (')[0]), false, 'Pulse candidate selection must exclude unattached creator catalog pins');
  }
  const singlePassSqlText = selectCalls[0].sql;
  assert.equal(/\bworkspace_watchlist\b/i.test(singlePassSqlText), false, 'Single-pass Radar SQL must have 0 workspace_watchlist references');
  assert.equal(/\bkeyword_serp_promoted_pins\b/i.test(singlePassSqlText), false, 'Single-pass Radar SQL must exclude promoted-only ads');
  assert.equal(/\bcompetitor_board_pins\b|\bworkspace_creator_tracked_pins\b|\bcompetitor_profiles\b/i.test(singlePassSqlText), false, 'Single-pass Radar SQL must exclude creator catalog & breakout tables');
  assert.equal(/\bvel_eligible\b/i.test(singlePassSqlText), false, 'Accelerated Radar SQL must collapse duplicate vel_eligible scan');
  assert.equal(/FROM serp_raw sr JOIN live_universe/i.test(singlePassSqlText), false, 'Accelerated Radar SQL must compute active_serp_slots without rescanning serp_raw + live_universe');
  assert.match(singlePassSqlText, /ROW_NUMBER\(\)\s+OVER\s+w_gain/i, 'Accelerated Radar SQL must rank all 3 lenses in a single window pass');
  assert.match(singlePassSqlText, /wpb\.clean_domain,\s*wpb\.domain[\s\S]*ump\.visual_annotations/i, 'Accelerated Radar SQL must preserve clean_domain, domain, and full visual_annotations');
  const vaultCall = selectCalls.find((c) => /top_vault\s+AS\s+MATERIALIZED/i.test(c.sql));
  assert.ok(vaultCall, 'queryVaultAndVacuum must emit top_vault CTE');
  assert.equal(/ump\.daily_save_velocity\s*>\s*0/i.test(vaultCall.sql), false, '3d top_vault must NOT apply global positive-24h-velocity pre-filter');

  // 4. SSR HTML & Alpine VM: single initial API call, pure 3 tabs (0 Creator Breakouts), Auth #N / Guest #N + Displaced Vault, @creator search, Saves never falls back to repin_count
  const radarHtml = getRadarPageHtml('pulse', '');
  assert.equal(radarHtml.includes('Creator Hub'), false);
  assert.equal(radarHtml.includes('Domain Radar'), false);
  assert.equal(radarHtml.includes('Creator Breakouts'), false, '4th Creator Breakouts tab must be retired');
  assert.ok(radarHtml.includes('Fresh Rockets (30d)'), 'Fresh Rockets KPI must reflect 30-day window');
  assert.ok(radarHtml.includes('Displaced Vault'), 'Radar must render explicit Displaced Vault indicator');
  assert.equal(radarHtml.includes('p.save_count ?? p.repin_count'), false, 'Radar Saves column must NEVER fall back to repin_count');
  assert.ok(radarHtml.includes('fmtNum(p.save_count ?? p.saves)'), 'Radar Saves column must render save_count ?? saves only');
  assert.ok(radarHtml.includes('Auth #'), 'Radar must render distinct Auth #N SERP rank badge');
  assert.ok(radarHtml.includes('Guest #'), 'Radar must render distinct Guest #N SERP rank badge');

  const urls = [];
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('radar').code,
    factoryExpr: 'window.radarApp()',
    pathname: '/radar',
    pageData: { initialTab: 'pulse', folderId: '' },
    fetchImpl: async (url) => {
      urls.push(String(url));
      return okJson({ success: true, window: '24h', kpis: {}, breakout_pins: [], fresh_rocket_pins: [], vault_surge_pins: [] });
    }
  });
  await rig.appInstance.init();
  assert.equal(urls.length, 1, 'Dedicated Rising Pins Studio /radar must fire strictly 1 API call on init()');
  assert.match(urls[0], /^\/api\/pulse\/24h/);
}
