/**
 * tests/196-pr43-creators-pagination-and-export.test.mjs
 *
 * PR #43 Wave 1 (`creators-pagination`) Behavioral & Adversarial Verification Suite (`<= 490 NL`, 0 `node:fs`):
 *  1. Campaign Creators SQL filter/sort/surface/role parity + `OR cc.is_linked` surface-filter leak fix
 *     + `< 65 KiB` room wire cap + `WS1 === WSN` isolation
 *  2. Global `/api/creators` SQL parity (`q`/`search` incl. `website_url`, all 7 sorts, `filter=surges|watchlisted`,
 *     `surface`, `role`, 10M+ ceiling suppression on `surges`, filtered out-of-range offset count)
 *  3. Full matching-set streaming server-side CSV export (`?format=csv`) across >200 rows (multi-chunk) on BOTH
 *     `/api/folders/:id/creators` & `/api/creators` with OWASP formula-injection neutralization & fatal-PG 500 guard
 *  4. Dashboard UI waterfall elimination (1-request `loadFolderCreators` & `fetchCompetitors`), synchronous SSR
 *     bootstrap hydration (0-badge flash fix + 0 mount `/api/folders`), backend SQL `totals_agg` SSOT,
 *     server CSV download wiring, Alpine bindings & AST hygiene.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import { createCreatorsCsvReadable } from '../src/modules/creators/competitors-crud-helpers.mjs';
import { listFolderCreatorsWithDiscovery } from '../src/modules/keywords/folders-creators-discovery.mjs';
import { filterRawDiscoveredCreatorRows } from '../src/modules/keywords/folders-creators-format.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { TWO_WORKSPACES_FIXTURE, createMockSql, makeTestApp, makeWsHeaders } from './helpers/mock-harness.mjs';

const EXPECTED_CSV_HEADER = '"Creator","Total audience","24h Gain","Impressions","24h Delta","Total Pins","Total Boards","Last Pin (UTC)","Domain"';
const makeJsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function readStreamText(readable) {
  let out = '';
  for await (const chunk of readable) out += String(chunk);
  return out;
}

function makeFolderCreatorRow(i, overrides = {}) {
  return {
    id: String(1000 + i), competitor_id: 1000 + i, username: `camp_creator_${String(i).padStart(3, '0')}`,
    display_name: `Campaign Creator ${i}`, avatar_url: null, website_url: `https://site-${i}.example.com`,
    monthly_reach: 100_000 + (i * 1000), delta_reach_24h: i % 2 === 0 ? (500 + i) : 0, reach_delta_7d: 1000,
    profile_views: 250_000 + (i * 500), delta_views_24h: i % 3 === 0 ? 1200 : -200, views_delta_7d: 2000,
    total_pins: 100 + i, total_boards: 5 + (i % 10), delta_pins_24h: 2, pins_delta_7d: 14, delta_boards_24h: 0,
    boards_delta_7d: 0, follower_count: 5000, profile_status: 'active', deleted_at: null,
    last_synced_at: '2026-12-20T00:00:00.000Z', last_pin_at: '2026-12-21T14:30:00.000Z',
    tracking_mode: 'metrics_only', custom_label: '', is_watchlisted: i % 5 === 0,
    watchlist_id: i % 5 === 0 ? (500 + i) : null, watchlist_sweep_mode: i % 5 === 0 ? 'metrics_only' : null,
    watchlist_is_paused: false, pin_count: 4, campaign_pins_count: 4, active_pin_count: 4, vault_pin_count: 0,
    has_active_pins: true, has_vault_pins: false, is_origin_creator: true, is_saved_by_pinner: false,
    top_pin_saves: 400, max_velocity: 12.5, discovery_source: 'serp_auto', is_linked: true, is_tracked: true,
    auto_discovered: false, ...overrides
  };
}

function makeGlobalCpRow(i, totalCount, overrides = {}) {
  return {
    id: 2000 + i, username: `global_creator_${String(i).padStart(3, '0')}`, display_name: `Global Creator ${i}`,
    avatar_url: null, website_url: `https://global-${i}.example.com`, metadata: {},
    is_watchlisted: i % 4 === 0, watchlist_id: i % 4 === 0 ? (800 + i) : null,
    watchlist_sweep_mode: i % 4 === 0 ? 'metrics_only' : null, watchlist_is_paused: false,
    discovery_source: i % 4 === 0 ? 'watchlist' : 'manual', is_active: true, tracking_mode: 'metrics_only',
    has_full_sweep: false, custom_label: '', campaigns: [], monthly_reach: 80_000 + (i * 500),
    delta_reach_24h: i % 2 === 0 ? (400 + i) : 0, reach_delta_7d: 1000, profile_views: 150_000 + (i * 400),
    delta_views_24h: 300, views_delta_7d: 1200, total_pins: 200 + i, delta_pins_24h: 1, pins_delta_7d: 7,
    total_boards: 8 + (i % 7), delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 2500,
    profile_status: 'active', deleted_at: null, last_pin_at: '2026-12-22T09:15:00.000Z',
    last_synced_at: '2026-12-22T10:00:00.000Z', updated_at: '2026-12-22T10:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z', _total_count: totalCount, ...overrides
  };
}

describe('196.1 — Campaign Creators SQL Filter Parity & OR cc.is_linked Surface-Filter Leak Fix', () => {
  it('removes OR cc.is_linked leak in SQL + fallback filter and pushes filter=surges|watchlisted into filtered_creators BEFORE totals_agg', async () => {
    const rawMixed = [
      { username: 'linked_zero_newborn', campaign_pins_count: 0, pin_count: 0, is_linked: true, is_origin_creator: true, is_saved_by_pinner: false, monthly_reach: 50000, delta_reach_24h: 1000, is_watchlisted: true },
      { username: 'linked_has_newborn', campaign_pins_count: 3, pin_count: 3, is_linked: true, is_origin_creator: true, is_saved_by_pinner: false, monthly_reach: 50000, delta_reach_24h: 1000, is_watchlisted: true },
      { username: 'clamped_10m_surge', campaign_pins_count: 2, pin_count: 2, is_linked: false, is_origin_creator: true, is_saved_by_pinner: false, monthly_reach: 10_000_001, delta_reach_24h: 500_000, is_watchlisted: false },
      { username: 'unwatched_zero_delta', campaign_pins_count: 2, pin_count: 2, is_linked: false, is_origin_creator: true, is_saved_by_pinner: false, monthly_reach: 50000, delta_reach_24h: 0, is_watchlisted: false }
    ];

    const onNewborn = filterRawDiscoveredCreatorRows(rawMixed, { dismissedHandles: new Set(), effSurface: 'newborn', effRole: 'all', effFilter: 'all' });
    assert.equal(onNewborn.some((r) => r.username === 'linked_zero_newborn'), false, 'Non-all surface MUST exclude linked creators with 0 pins on that surface');
    assert.equal(onNewborn.some((r) => r.username === 'linked_has_newborn'), true);

    const onAll = filterRawDiscoveredCreatorRows(rawMixed, { dismissedHandles: new Set(), effSurface: 'all', effRole: 'all', effFilter: 'all' });
    assert.equal(onAll.some((r) => r.username === 'linked_zero_newborn'), true, 'surface=all preserves linked creators with 0 pins');

    const surgesOnly = filterRawDiscoveredCreatorRows(rawMixed, { dismissedHandles: new Set(), effSurface: 'newborn', effRole: 'all', effFilter: 'surges' });
    assert.deepEqual(surgesOnly.map((r) => r.username), ['linked_has_newborn'], 'filter=surges must suppress 10M+ clamp sentinel and require delta_reach_24h > 0');

    const watchedOnly = filterRawDiscoveredCreatorRows(rawMixed, { dismissedHandles: new Set(), effSurface: 'newborn', effRole: 'all', effFilter: 'watchlisted' });
    assert.deepEqual(watchedOnly.map((r) => r.username), ['linked_has_newborn']);

    const sql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 10, workspace_id: 2, name: 'Camp 10', metadata: {} }] : []));
    await listFolderCreatorsWithDiscovery(sql, 10, { workspaceId: 2, surface: 'newborn', filter: 'surges', role: 'origin', q: 'baker', sort: 'boards_desc', page: 2, limit: 10 });
    const mainCall = sql.calls.find((c) => /filtered_creators AS MATERIALIZED/i.test(c.sql));
    assert.ok(mainCall, 'Expected main SQL query');
    assert.equal(/OR\s+cc\.is_linked/i.test(mainCall.sql), false, 'SQL filtered_creators MUST NOT contain OR cc.is_linked surface-filter leak');
    assert.match(mainCall.sql, /COALESCE\(cc\.campaign_pins_count,\s*cc\.pin_count,\s*0\)\s*>\s*0\)/i);
    assert.match(mainCall.sql, /WHEN\s+cc\.monthly_reach\s+IN\s*\(10000000,\s*10000001\)[\s\S]*>\s*0/i);
    assert.ok(mainCall.sql.indexOf('filtered_creators AS MATERIALIZED') < mainCall.sql.indexOf('totals_agg AS MATERIALIZED'));

    sql.calls.length = 0;
    await listFolderCreatorsWithDiscovery(sql, 10, { workspaceId: 2, filter: 'watchlisted', limit: 10, page: 1 });
    assert.match(sql.calls.find((c) => /filtered_creators AS MATERIALIZED/i.test(c.sql)).sql, /AND\s+cc\.is_watchlisted\s*=\s*TRUE/i);
  });

  it('enforces WS1 === WSN isolation and < 65 KiB JSON wire cap on GET /api/folders/:id/creators', async () => {
    const heavy50 = Array.from({ length: 50 }, (_, i) => makeFolderCreatorRow(i + 1, {
      display_name: `Heavy Name ${i} ${'x'.repeat(300)}`, custom_label: 'y'.repeat(200), _sql_paged: true,
      _sql_totals: { total_creators: 50, total_linked: 50, combined_audience: 5_000_000, combined_impressions: 9_000_000, combined_pins: 5000, avg_pinning_cadence: 2.0, delta_reach_24h: 25_000 }
    }));
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return Number(vals[1]) === 1 ? [{ id: 5, workspace_id: 1, name: 'WS1 Folder', metadata: {} }] : [];
      if (/filtered_creators AS MATERIALIZED/i.test(q)) return heavy50;
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const ws1Res = await app.inject({ method: 'GET', url: '/api/folders/5/creators?limit=50&page=1&filter=surges', headers: makeWsHeaders(1) });
      assert.equal(ws1Res.statusCode, 200);
      assert.ok(Buffer.byteLength(ws1Res.body, 'utf8') < 65 * 1024, 'Room JSON payload must stay strictly < 65 KiB');
      assert.equal(ws1Res.json().totals.total_creators, 50);

      assert.equal((await app.inject({ method: 'GET', url: '/api/folders/5/creators?limit=10&page=1', headers: makeWsHeaders(2) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'GET', url: '/api/folders/5/creators?format=csv', headers: makeWsHeaders(2) })).statusCode, 404);
    } finally {
      await app.close();
    }
  });
});

describe('196.2 — Global /api/creators SQL Parity (q, website_url, filter, surface, role, pagination)', () => {
  it('supports q/search (+ website_url), filter=surges|watchlisted, surface, role, and accurate out-of-range filtered counts', async () => {
    invalidateWorkspaceCaches(null);
    const capturedQueries = [];
    const sql = createMockSql((q, vals) => {
      capturedQueries.push({ sql: q, vals: [...vals] });
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/AS total_profiles/i.test(q)) {
        return [{ total_profiles: 500, active_count: 500, paused_count: 0, total_audience: 1_000_000, total_impressions: 2_000_000, combined_reach: 1_000_000, total_pins_tracked: 8000 }];
      }
      if (/COUNT\(\*\) OVER\(\)::int AS _total_count/i.test(q)) {
        return Number(vals[vals.length - 1] || 0) > 0 ? [] : [makeGlobalCpRow(1, 2), makeGlobalCpRow(2, 2)];
      }
      if (/SELECT COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 2 }];
      return [];
    });

    await listCompetitors(sql, { workspaceId: 2, q: 'baking.example', filter: 'surges', surface: 'newborn', role: 'origin', sort: 'boards_desc', limit: 10, offset: 0 });
    const mainQ = capturedQueries.find((c) => /COUNT\(\*\) OVER\(\)::int AS _total_count/i.test(c.sql));
    assert.ok(mainQ, 'Expected SQL query from listCompetitors');
    assert.match(mainQ.sql, /LOWER\(COALESCE\(cp\.website_url, ''\)\)\s+LIKE/i, 'Search must cover website_url domain');
    assert.match(mainQ.sql, /monthly_reach\s*=\s*10000001[\s\S]*>\s*0/i, 'filter=surges must enforce ceiling-safe delta_reach_24h > 0');
    assert.match(mainQ.sql, /surface_role_creators\s+AS\s+MATERIALIZED/i, 'surface/role must filter via 5-surface CTE');
    assert.match(mainQ.sql, /ORDER BY total_boards DESC NULLS LAST/i);

    const app = makeTestApp({ sql });
    try {
      const r1 = await app.inject({ method: 'GET', url: '/api/creators?q=baking&filter=watchlisted&sort=last_pin_desc&page=1&limit=10&refresh=true', headers: makeWsHeaders(2) });
      assert.equal(r1.statusCode, 200);
      const b1 = r1.json();
      assert.deepEqual([b1.total, b1.page, b1.limit, b1.total_pages, b1.has_more, b1.pagination.total_pages], [2, 1, 10, 1, false, 1]);
      assert.ok(capturedQueries.some((c) => /AND\s+ww\.id\s+IS\s+NOT\s+NULL/i.test(c.sql)));

      const rEmpty = await app.inject({ method: 'GET', url: '/api/creators?filter=surges&page=5&limit=10&refresh=true', headers: makeWsHeaders(2) });
      assert.equal(rEmpty.statusCode, 200);
      assert.deepEqual([rEmpty.json().total, rEmpty.json().competitors.length, rEmpty.json().has_more], [2, 0, false]);
    } finally {
      await app.close();
    }
  });
});

describe('196.3 — Full Matching-Set Streaming CSV Export (?format=csv) & OWASP Formula-Injection Defense', () => {
  it('neutralizes formula prefixes (=, +, -, @, tab, leading space + =) and streams >200 matching rows across chunks on BOTH endpoints', async () => {
    const evilCsv = await readStreamText(createCreatorsCsvReadable({
      firstRows: [{
        username: '=CMD|calc', monthly_reach: 12000, delta_reach_24h: -450, profile_views: 50000,
        delta_views_24h: '+999', total_pins: null, total_boards: 3, last_pin_at: '2026-12-21T14:05:00.000Z',
        website_url: 'https://shop.example.com'
      }, {
        username: 'tab_user', monthly_reach: 0, delta_reach_24h: '  =SUM(A1)', profile_views: 0,
        delta_views_24h: '\t@EVIL()', total_pins: 1, total_boards: 1, last_pin_at: null, website_url: null
      }],
      firstHasMore: true,
      fetchChunk: async () => { throw new Error('must not fetch next chunk when aborted'); },
      isAborted: () => true
    }));
    const [hdr, evilLine, tabLine] = evilCsv.trim().split('\n');
    assert.equal(hdr, EXPECTED_CSV_HEADER);
    assert.ok(evilLine.startsWith('"\'@=CMD|calc"'), `Leading @/= must be neutralized: ${evilLine}`);
    assert.ok(evilLine.includes('"\'-450"') && evilLine.includes('"\'+999"') && evilLine.includes('"\u2014"') && evilLine.includes('"2026-12-21 14:05 UTC"'));
    assert.ok(tabLine.includes('"\'  =SUM(A1)"') && tabLine.includes('"\'\t@EVIL()"'), 'Leading space+= and tab+@ must be neutralized');
    assert.equal(evilCsv.includes('\r'), false, 'CSV output must contain 0 CR bytes');

    const camp250 = Array.from({ length: 250 }, (_, i) => makeFolderCreatorRow(i + 1, { delta_reach_24h: 500 + i }));
    const glob240 = Array.from({ length: 240 }, (_, i) => makeGlobalCpRow(i + 1, 240));
    const campOffsets = [];
    const globOffsets = [];

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 5, workspace_id: 2, name: 'Q4', metadata: {} }];
      if (/filtered_creators AS MATERIALIZED/i.test(q)) {
        const m = q.match(/LIMIT\s+\$(\d+)\s+OFFSET\s+\$(\d+)/i);
        const lim = m ? Number(vals[Number(m[1]) - 1]) : 200;
        const off = m ? Number(vals[Number(m[2]) - 1]) : 0;
        campOffsets.push({ lim, off });
        return camp250.slice(off, off + lim).map((r) => ({
          ...r, _sql_paged: true,
          _sql_totals: { total_creators: 250, total_linked: 250, combined_audience: 0, combined_impressions: 0, combined_pins: 0, avg_pinning_cadence: 0, delta_reach_24h: 0 }
        }));
      }
      if (/COUNT\(\*\) OVER\(\)::int AS _total_count/i.test(q)) {
        const off = Number(vals[vals.length - 1] || 0);
        const lim = Number(vals[vals.length - 2] || 200);
        globOffsets.push({ lim, off });
        return glob240.slice(off, off + lim);
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const campCsv = await app.inject({
        method: 'GET',
        url: '/api/folders/5/creators?format=csv&discovery=true&filter=surges&surface=active_serp&role=origin&sort=boards_desc',
        headers: makeWsHeaders(2)
      });
      assert.equal(campCsv.statusCode, 200);
      assert.match(String(campCsv.headers['content-type'] || ''), /^text\/csv;\s*charset=utf-8/i);
      assert.match(String(campCsv.headers['content-disposition'] || ''), /attachment;\s*filename="campaign_5_creators_\d{4}-\d{2}-\d{2}\.csv"/i);
      assert.match(String(campCsv.headers['cache-control'] || ''), /no-store/i);
      assert.equal(campCsv.body.includes('\r'), false);
      assert.equal(campCsv.body.trim().split('\n').length, 251, 'Campaign CSV must export header + all 250 matching rows across chunks');
      assert.deepEqual(campOffsets, [{ lim: 200, off: 0 }, { lim: 200, off: 200 }]);

      const globCsv = await app.inject({
        method: 'GET',
        url: '/api/creators?format=csv&filter=watchlisted&q=global&sort=last_pin_desc',
        headers: makeWsHeaders(2)
      });
      assert.equal(globCsv.statusCode, 200);
      assert.match(String(globCsv.headers['content-disposition'] || ''), /attachment;\s*filename="creators_radar_\d{4}-\d{2}-\d{2}\.csv"/i);
      assert.equal(globCsv.body.trim().split('\n').length, 241, 'Global CSV must export header + all 240 matching rows across chunks');
      assert.deepEqual(globOffsets, [{ lim: 200, off: 0 }, { lim: 200, off: 200 }]);
    } finally {
      await app.close();
    }

    const errSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      throw Object.assign(new Error('column missing'), { code: '42703' });
    });
    const errApp = makeTestApp({ sql: errSql });
    try {
      const badCsv = await errApp.inject({ method: 'GET', url: '/api/creators?format=csv', headers: makeWsHeaders(2) });
      assert.equal(badCsv.statusCode, 500);
      assert.equal(badCsv.json().success, false);
    } finally {
      await errApp.close();
    }
  });
});

describe('196.4 — Dashboard UI: Zero Waterfalls, Sync SSR Hydration, Backend Totals SSOT & Server CSV Wiring', () => {
  it('synchronously hydrates activeFolder before first render, fires strictly 1 request per page/filter, uses backend totals SSOT, and downloads server CSV', async () => {
    const dashHtml = getDashboardHtml();
    const dashFolderHtml = getDashboardHtml('15');
    const dashCode = getClientJsAsset('dashboard').code;
    const astCheck = inspectBundleAstHygiene(dashCode, 'dashboard-pr43');
    assert.deepEqual(astCheck.duplicateKeys, []);
    assert.deepEqual(astCheck.eatenRegexes, []);

    const requests = [];
    const downloaded = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: dashCode,
      factoryExpr: "dashboardApp('15')",
      pathname: '/campaigns/15/creators',
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        requests.push({ url: u, headers: init?.headers || {} });
        if (u.includes('format=csv')) {
          return new Response(`${EXPECTED_CSV_HEADER}\n"'@c1","50000","1200","90000","300","40","4","2026-12-21 14:05 UTC","c1.example.com"\n`, {
            status: 200,
            headers: {
              'content-type': 'text/csv; charset=utf-8',
              'content-disposition': 'attachment; filename="campaign_15_creators_2026-12-24.csv"'
            }
          });
        }
        if (u.startsWith('/api/folders/15/creators')) {
          const parsed = new URL(u, 'http://localhost:3000');
          const p = Number(parsed.searchParams.get('page') || 1);
          const lim = Number(parsed.searchParams.get('limit') || 10);
          return makeJsonRes({
            success: true, folder_id: 15, total: 600, limit: lim, offset: (p - 1) * lim, has_more: true,
            pagination: { page: p, limit: lim, offset: (p - 1) * lim, total: 600, total_pages: Math.ceil(600 / lim), has_more: true },
            totals: { total_creators: 600, combined_audience: 88_000_000, combined_impressions: 120_000_000, combined_pins: 45_000, delta_24h: 125_000, avg_pinning_cadence: 3.4 },
            creators: Array.from({ length: lim }, (_, idx) => ({
              id: 100 + ((p - 1) * lim) + idx, competitor_id: 100 + ((p - 1) * lim) + idx,
              username: `p${p}_u${idx}`, monthly_reach: 1000, profile_views: 2000, total_pins: 10, is_linked: true, is_watchlisted: idx === 0
            }))
          });
        }
        if (u.startsWith('/api/creators?')) {
          const parsed = new URL(u, 'http://localhost:3000');
          const p = Number(parsed.searchParams.get('page') || 1);
          const lim = Number(parsed.searchParams.get('limit') || 10);
          return makeJsonRes({
            success: true, total: 1500, limit: lim, offset: (p - 1) * lim, page: p, total_pages: Math.ceil(1500 / lim), has_more: true,
            competitors: Array.from({ length: lim }, (_, idx) => ({ id: 500 + idx, username: `g_p${p}_${idx}`, is_watchlisted: true }))
          });
        }
        if (u === '/api/folders?lite=true') {
          return makeJsonRes({ success: true, folders: [{ id: 15, name: 'Hydrated Camp' }, { id: 16, name: 'Other Camp' }] });
        }
        return makeJsonRes({ success: true });
      }
    });

    // 1. Sync SSR bootstrap hydration BEFORE initDashboard() -> 0-badge flash fixed & 0 mount /api/folders fetch
    rig.win.__PAE_ACTIVE_WORKSPACE_ID__ = 1;
    rig.win.__PAE_SSR_BOOTSTRAP__ = {
      v: 1, workspace_id: 1,
      slices: {
        folders: {
          success: true, partial: true, total_folders: 2,
          folders: [{ id: 15, name: 'Hydrated Camp', header_counts: { unique_pins_count: 91, discovered_creator_count: 600, keyword_count: 8 } }]
        }
      }
    };
    const appBoot = rig.win.dashboardApp('15');
    assert.equal(appBoot.activeFolder?.id, 15, 'activeFolder MUST hydrate synchronously before first render');
    assert.equal(appBoot.activeFolder?.header_counts?.discovered_creator_count, 600);
    appBoot.$watch = () => {};
    appBoot.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
    await appBoot.initDashboard();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.some((r) => r.url === '/api/folders?lite=true'), false, 'Hydrated campaign creators page must NOT fire mount GET /api/folders?lite=true');

    await appBoot.ensureFoldersListLoaded();
    assert.equal(requests.filter((r) => r.url === '/api/folders?lite=true').length, 1);

    // 2. Campaign Creators fires strictly 1 request (no 20-page waterfall) & uses backend SQL totals SSOT
    const campReqs = requests.filter((r) => r.url.startsWith('/api/folders/15/creators'));
    assert.equal(campReqs.length, 1);
    assert.ok(campReqs[0].url.includes('page=1') && campReqs[0].url.includes('limit=10') && campReqs[0].url.includes('sort=gain_24h_desc'));
    assert.equal('filteredCompetitors' in appBoot, false);
    assert.equal('totalAudienceSum' in appBoot, false);
    assert.deepEqual([appBoot.competitors.length, appBoot.competitorTotalCount, appBoot.totalCompetitorPages], [10, 600, 60]);
    assert.equal(appBoot.folderCompetitorTotals.combined_audience, 88_000_000);

    // 3. Server pagination controls: page 2, pageSize 25, filter=surges, search
    requests.length = 0;
    await appBoot.setCompetitorPage(2);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.includes('page=2&limit=10'));

    requests.length = 0;
    await appBoot.setCompetitorPageSize(25);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.includes('page=1&limit=25'));
    assert.equal(appBoot.totalCompetitorPages, 24);

    requests.length = 0;
    appBoot.competitorSearch = 'keto';
    await appBoot.setCompetitorFilter('surges');
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.includes('filter=surges') && requests[0].url.includes('q=keto'));

    // 4. Server CSV export on Campaign Creators honors all active filters + triggers download
    const origCreateEl = rig.doc.createElement;
    rig.doc.createElement = (tag) => {
      if (String(tag).toLowerCase() === 'a') {
        return { style: {}, setAttribute(k, v) { this[k] = v; }, click() { downloaded.push({ download: this.download, href: this.href }); } };
      }
      return origCreateEl.call(rig.doc, tag);
    };
    rig.win.Blob = Blob;
    rig.win.URL = Object.assign(rig.win.URL || {}, { createObjectURL: () => 'blob:csv-mock', revokeObjectURL: () => {} });
    requests.length = 0;
    appBoot.creatorSurfaceFilter = 'active_serp';
    appBoot.creatorRoleFilter = 'origin';
    appBoot.competitorSort = 'boards_desc';
    assert.equal(await appBoot.exportCompetitorsCsv(), true);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.startsWith('/api/folders/15/creators?') && requests[0].url.includes('format=csv') && requests[0].url.includes('filter=surges') && requests[0].url.includes('surface=active_serp') && requests[0].url.includes('role=origin') && requests[0].url.includes('q=keto') && requests[0].url.includes('sort=boards_desc'));
    assert.equal(downloaded[0].download, 'campaign_15_creators_2026-12-24.csv');

    // 5. Global /creators fetchCompetitors fires strictly 1 request (no 25-page waterfall) + Global CSV URL + empty-page step-back
    const globalApp = rig.win.dashboardApp('');
    requests.length = 0;
    await globalApp.fetchCompetitors(false);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.startsWith('/api/creators?') && requests[0].url.includes('limit=10') && requests[0].url.includes('page=1'));
    assert.deepEqual([globalApp.competitors.length, globalApp.competitorTotalCount, globalApp.totalCompetitorPages], [10, 1500, 150]);
    globalApp.competitorFilter = 'watchlisted';
    globalApp.competitorSearch = 'pasta';
    globalApp.competitorSort = 'last_pin_desc';
    assert.equal(globalApp.buildCreatorsCsvExportUrl(), '/api/creators?format=csv&sort=last_pin_desc&filter=watchlisted&q=pasta');

    // Empty out-of-range page automatically steps back to total_pages once
    const stepUrls = [];
    const stepApp = rig.win.dashboardApp('');
    stepApp.paeApiJson = async (u) => {
      stepUrls.push(u);
      const pg = Number(new URL(u, 'http://localhost:3000').searchParams.get('page') || 1);
      return {
        ok: true,
        data: {
          competitors: pg > 2 ? [] : [{ id: 1, username: 'last_page_creator' }],
          total: 15, page: pg, limit: 10, total_pages: 2, has_more: false
        }
      };
    };
    await stepApp.fetchCompetitors(false, { page: 5 });
    assert.equal(stepUrls.length, 2);
    assert.ok(stepUrls[0].includes('page=5') && stepUrls[1].includes('page=2'));
    assert.equal(stepApp.competitorPage, 2);
    assert.equal(stepApp.competitors.length, 1);

    // 6. Alpine template bindings pass cleanly for both global & campaign folder HTML
    assertAlpineTemplateBindings({ html: dashHtml, appInstance: globalApp, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'dashboard-ui-global-pr43' });
    assertAlpineTemplateBindings({ html: dashFolderHtml, appInstance: appBoot, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'dashboard-ui-folder-pr43' });
  });
});
