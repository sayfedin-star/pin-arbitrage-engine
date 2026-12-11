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
import { queryActiveSerp } from '../../src/modules/pulse/pulse-queries.mjs';
import {
  makeActivePinSortComparator
} from '../../src/modules/pulse/pulse-normalizers.mjs';
import { mergeAndScorePulsePins } from '../../src/modules/pulse/pulse-pin-merger.mjs';
import {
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

  // 3. SQL queries consume Wave-1 workspace-anchored velocity & enforce active kfi + active campaign folders
  const sqlSpy = createMockSql(() => []);
  await queryKPIs(sqlSpy, null, 2, '3d');
  await queryActiveSerp(sqlSpy, null, 2, '3d');
  assert.ok(sqlSpy.calls.length >= 2);
  for (const call of sqlSpy.calls) {
    assert.match(call.sql, /kfi\.is_active\s*=\s*TRUE/i, 'Pulse SQL must require active keyword_folder_items');
    assert.match(call.sql, /is_paused/i, 'Pulse SQL must filter out paused campaign folders');
    assert.match(call.sql, /ws_vel\.daily_save_velocity/i, 'Pulse SQL must consume Wave-1 ws_vel.daily_save_velocity');
  }

  // 4. SSR HTML & Alpine VM: single initial API call, zero duplicate tabs, Auth #N / Guest #N, zero Blueprint/Open
  const radarHtml = getRadarPageHtml('pulse', '');
  assert.equal(radarHtml.includes('Creator Hub'), false);
  assert.equal(radarHtml.includes('Domain Radar'), false);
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
      return okJson({ success: true, window: '24h', kpis: {}, breakout_pins: [], fresh_rocket_pins: [], vault_surge_pins: [], creator_breakouts: [] });
    }
  });
  await rig.appInstance.init();
  assert.equal(urls.length, 1, 'Dedicated Rising Pins Studio /radar must fire strictly 1 API call on init()');
  assert.match(urls[0], /^\/api\/pulse\/24h/);
}
