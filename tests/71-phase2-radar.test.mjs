/**
 * tests/71-phase2-radar.test.mjs
 *
 * Pillar 2B — Workspace Breakout Radar Comprehensive Behavioral & Forensic Suite:
 * 1. Pure 3-Tab Rising-Pin Architecture (Breakout Pins, Fresh Rockets <= 30d, Vault Surges) & Creator Breakouts Retirement
 * 2. Strict `24h` | `3d` Window Enforcement (HTTP 400 on `5d`/`7d`/`10d`/`14d`/`15d`/`30d`/invalid)
 * 3. Uncapped Single-Pass SQL (`SET LOCAL jit = off`, 0 `LIMIT 2500`, 0 24h pre-filter dropping 3d Vault Surges,
 *    100% Personal Watchlist / Promoted Ad / Creator Catalog isolation, active workspace/campaign keyword provenance, save-only gains)
 * 4. Deterministic Caching (`generated_at` stored inside cached payload) & 0-byte HTTP 304 Weak ETag Revalidation (CPU-scaled)
 * 5. Distinct Auth #N / Guest #N Rank Pills + Explicit Displaced Vault Indicator, @Creator Search Haystack & Shared `PAE.formatTrendDeltaPct`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { getGlobal24hPulseService } from '../src/modules/pulse/service.mjs';
import { querySinglePassBreakoutRadar } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { consolidateDomainPins } from '../src/modules/domains/dossier-blueprint-aggregators.mjs';
import { buildMoneyUrlsAndFinalizePins, buildKeywordMonopolyMatrix } from '../src/modules/domains/dossier-blueprint-matrices.mjs';
import { enforceDossierWireBudget } from '../src/modules/domains/dossier-blueprint-budget.mjs';
import { getDomainsStudioHubArticlesHtml } from '../src/ui/domains/domains-studio-hub-articles.mjs';
import { getDomainsStudioHubPinsKeywordsHtml } from '../src/ui/domains/domains-studio-hub-pins-keywords.mjs';
import { SERP_SUMMARY_COLS_SQL, buildPageSerpLateralSql } from '../src/modules/creators/creator-pins-list-narrow-sql.mjs';
import { getTopDestinationUrls, getTopDestinationUrlPins } from '../src/modules/creators/creator-top-urls.mjs';
import { renderCreatorsProfilePins } from '../src/ui/dashboard/creators-profile-pins.mjs';
import { renderCreatorsProfileUrls } from '../src/ui/dashboard/creators-profile-boards.mjs';
import { PULSE_24H_200_SCHEMA } from '../src/routes/schemas/domains-pulse-schema.mjs';
import { invalidateGlobalPulseCache, pulseMemoryCache } from '../src/lib/cache-registry.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const H = (wid = 2, extra = {}) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), ...extra });
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('71.1 — Strict 24h | 3d Windows, Schema Retirement & Pure 3-Lens Partitioning', () => {
  it('enforces strictly 24h and 3d windows (HTTP 400 on retired/invalid) and retires creator_breakouts schema fields', async () => {
    assert.equal(PULSE_24H_200_SCHEMA.properties.creator_breakouts, undefined);
    assert.equal(PULSE_24H_200_SCHEMA.properties.kpis.properties.breakout_creators_count, undefined);
    assert.ok(PULSE_24H_200_SCHEMA.properties.kpis.properties.fresh_rocket_pins_30d_count);

    const sql = createMockSql((q) => (/FROM workspaces w/i.test(q) ? WORKSPACES : []));
    const app = await createPooledTestApp({ sql });
    try {
      for (const retired of ['5d', '7d', '10d', '14d', '15d', '30d', '90d', 'bogus']) {
        sql.calls.length = 0;
        const pathRes = await app.inject({ method: 'GET', url: `/api/pulse/${retired}`, headers: H(2) });
        assert.equal(pathRes.statusCode, 400, `GET /api/pulse/${retired} must return 400`);
        assert.equal(pathRes.json().error, 'BAD_REQUEST');
        assert.equal(sql.calls.filter((c) => !/FROM workspaces/i.test(c.sql)).length, 0);

        const queryRes = await app.inject({ method: 'GET', url: `/api/pulse/24h?window=${retired}`, headers: H(2) });
        assert.equal(queryRes.statusCode, 400, `GET /api/pulse/24h?window=${retired} must return 400`);
        assert.equal(queryRes.json().error, 'BAD_REQUEST');
      }
    } finally {
      await app.close();
    }
  });

  it('partitions Breakout Pins, 30d Fresh Rockets (20d in, 35d out), and 3d Vault Surges with flat 24h velocity & save-only discipline', async () => {
    const isoDaysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
    const winningRows3d = [
      {
        pin_id: '710000000001', has_active_serp: true, is_vault_only: false, is_fresh_30d: true, is_fresh_14d: false,
        title: 'Fresh 20-Day Artisan Bread', clean_domain: 'artisan.example', domain: 'artisan.example',
        destination_url: 'https://artisan.example/bread', image_url: 'https://i.pinimg.com/736x/aa/bb/bread.jpg',
        creator_username: 'sourdough_chef', save_count: 180, repin_count: 20, is_hydrated: true, is_linkless: false,
        daily_save_velocity: 30, delta_saves_24h: 30, delta_repins_24h: 10, gains_3d: 120, ws_win_gain: 120,
        created_at_pinterest: isoDaysAgo(20),
        serp_keywords: [{ keyword_id: 11, keyword_text: 'artisan bread recipe', keyword_slug: 'artisan-bread-recipe', rank_position: 2, prev_rank_position: 5, guest_rank_position: 4, prev_guest_rank_position: 7, is_displaced: false, folders: [{ folder_id: 7, folder_name: 'Bakery Q4' }] }],
        tracked_folders: [], tracked_sources: []
      },
      {
        pin_id: '710000000002', has_active_serp: false, has_displaced_serp: true, is_vault_only: true, is_fresh_30d: false,
        title: '48-72h Vault Surge (Flat 24h)', clean_domain: 'vaultsurge.example', domain: 'vaultsurge.example',
        destination_url: 'https://vaultsurge.example/cake', image_url: 'https://i.pinimg.com/736x/aa/bb/cake.jpg',
        creator_username: 'vault_baker', save_count: 950, repin_count: 80, is_hydrated: true, is_linkless: false,
        daily_save_velocity: 0, delta_saves_24h: 0, delta_repins_24h: 0, gains_3d: 250, ws_win_gain: 250,
        created_at_pinterest: isoDaysAgo(35),
        serp_keywords: [{ keyword_id: 12, keyword_text: 'holiday cake ideas', keyword_slug: 'holiday-cake-ideas', rank_position: null, guest_rank_position: null, last_known_rank: 6, is_displaced: true, folders: [{ folder_id: 7, folder_name: 'Bakery Q4' }] }],
        tracked_folders: [], tracked_sources: []
      },
      {
        pin_id: '710000000003', has_active_serp: true, is_vault_only: false, is_fresh_30d: true,
        title: 'Repin-Only Zero-Save Spike', clean_domain: 'repinonly.example', domain: 'repinonly.example',
        save_count: 400, repin_count: 900, is_hydrated: true, daily_save_velocity: 0, delta_saves_24h: 0,
        delta_repins_24h: 500, gains_3d: 0, ws_win_gain: 0, created_at_pinterest: isoDaysAgo(5),
        serp_keywords: [{ keyword_id: 11, keyword_text: 'artisan bread recipe', keyword_slug: 'artisan-bread-recipe', rank_position: 1, is_displaced: false }],
        tracked_folders: [], tracked_sources: []
      }
    ];

    const sql = createMockSql((q) => {
      if (/SET LOCAL jit/i.test(q)) return [];
      if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
        return [{
          total_active_serp_pins: 4200, total_active_serp_slots: 6100, active_pins_24h: 4100,
          pins_gaining_in_window: 2, total_window_saves_gain: 370, total_24h_saves_velocity: 30,
          total_24h_repins_delta: 10, fresh_rocket_pins_30d_count: 1, fresh_rocket_pins_14d_count: 0,
          vault_surge_pins_count: 1, domainless_viral_pins_count: 0, active_domains_24h: 2,
          active_creators_24h: 2, avg_velocity_24h: 185, max_velocity_24h: 250, total_delta_saves_24h: 370,
          winning_pins: winningRows3d
        }];
      }
      return [];
    });

    await invalidateGlobalPulseCache(2);
    const out = await getGlobal24hPulseService(sql, {}, { workspaceId: 2, window: '3d', bypassCache: true });

    assert.equal(sql.calls.filter((c) => /SET LOCAL jit\s*=\s*off/i.test(c.sql)).length, 1);
    assert.equal(sql.calls.filter((c) => !/SET LOCAL jit/i.test(c.sql)).length, 1, 'Must execute ONE SQL pass');
    assert.equal(out.creator_breakouts, undefined);
    assert.equal(out.kpis.breakout_creators_count, undefined);
    assert.deepEqual(out.breakout_pins.map((p) => p.pin_id), ['710000000002', '710000000001']);
    assert.deepEqual(out.fresh_rocket_pins.map((p) => p.pin_id), ['710000000001']);
    assert.deepEqual([out.fresh_rocket_pins[0].is_fresh_30d, out.fresh_rocket_pins[0].rank_position, out.fresh_rocket_pins[0].guest_rank_position], [true, 2, 4]);
    assert.deepEqual(out.vault_surge_pins.map((p) => p.pin_id), ['710000000002']);
    assert.deepEqual(
      [out.vault_surge_pins[0].window_saves_gain, out.vault_surge_pins[0].daily_save_velocity, out.vault_surge_pins[0].is_displaced, out.vault_surge_pins[0].rank_position, out.vault_surge_pins[0].guest_rank_position ?? null, out.vault_surge_pins[0].last_known_rank, out.vault_surge_pins[0].last_known_guest_rank ?? null, out.vault_surge_pins[0].displaced_origin],
      [250, 0, true, null, null, 6, null, 'auth_only']
    );
    assert.deepEqual([out.kpis.total_active_serp_pins, out.kpis.total_active_serp_slots, out.kpis.fresh_rocket_pins_30d_count, out.kpis.vault_surge_pins_count], [4200, 6100, 1, 1]);
  });
});

describe('71.2 — Uncapped Single-Pass SQL Isolation, Active Keyword Provenance & 3d Vault Surge Hygiene', () => {
  it('verifies SQL invariants for 24h and 3d (0 LIMIT 2500, 0 Watchlist/Ads/Creator Catalog, live non-tombstoned, active keywords)', async () => {
    for (const win of ['24h', '3d']) {
      const txSpy = createMockSql(() => []);
      await querySinglePassBreakoutRadar(txSpy, { wid: 3, folderIdNum: null, windowParam: win });
      assert.equal(txSpy.calls.length, 2, `${win}: must run SET LOCAL jit = off + 1 single-pass query`);
      assert.match(txSpy.calls[0].sql, /SET LOCAL jit\s*=\s*off/i);
      const sqlText = txSpy.calls[1].sql;
      assert.equal(/LIMIT\s+2500\b/i.test(sqlText), false, `${win}: 0 2,500-row cap`);
      const surfaceSql = sqlText.slice(0, Math.max(0, sqlText.indexOf('winning_creator_attr')));
      assert.equal(/\bworkspace_watchlist\b/i.test(surfaceSql), false, `${win}: 100% Personal Watchlist isolation on pin surfaces`);
      assert.equal(/\bkeyword_serp_promoted_pins\b/i.test(sqlText), false, `${win}: 0 promoted ads`);
      assert.equal(/\bcompetitor_board_pins\b|\bworkspace_creator_tracked_pins\b/i.test(sqlText), false, `${win}: 0 creator catalog/breakout tables`);
      assert.match(sqlText, /has_creator_studio/i, `${win}: projects K2 has_creator_studio`);
      assert.match(sqlText, /profile_status/i, `${win}: projects K2 profile_status`);
      assert.match(sqlText, /campaign_dismissed_pins/i, `${win}: uses K1 campaign_dismissed_pins`);
      assert.match(sqlText, /workspace_newborn_pins/i, `${win}: covers K1 newborn surface`);
      assert.match(sqlText, /campaign_pin_graph_seeds/i, `${win}: covers K1 related surface`);
      assert.equal(/taxonomy_scope_include_related/i.test(sqlText), false, `${win}: Pulse must never gate on Taxonomy taxonomy_scope_include_related`);
      assert.match(sqlText, /winning_pins_base\s+wpb[\s\S]*winning_serp_agg/i, `${win}: Top-N gaining_pins sorted before winning_serp_agg`);
      assert.match(sqlText, /ump\.pin_status\s*=\s*'live'/i);
      assert.equal(/COALESCE\(ump\.is_repin,\s*FALSE\)\s*=\s*FALSE/i.test(sqlText), false, `${win}: Kernel 1 Global Repin Liberation omits is_repin filter`);
      assert.match(sqlText, /active_keywords AS MATERIALIZED/i);
      assert.match(sqlText, /kfi\.is_active\s*=\s*TRUE/i);
      assert.match(sqlText, /wk_off\.is_active\s*=\s*FALSE/i);
      assert.match(sqlText, /INTERVAL\s+'30 days'/i);
      assert.match(sqlText, /\(b\.has_displaced_serp AND NOT b\.has_active_serp\) AS is_vault_only/i);
      assert.match(sqlText, /'last_known_rank',\s*NULLIF\(ksp\.last_known_rank,\s*0\)/i, `${win}: last_known_rank must be strictly Auth-only`);
      assert.match(sqlText, /'last_known_guest_rank',\s*NULLIF\(ksp\.last_known_guest_rank,\s*0\)/i);
      assert.match(sqlText, /'auth_last_seen_at',\s*ksp\.auth_last_seen_at/i);
      assert.match(sqlText, /'guest_last_seen_at',\s*ksp\.guest_last_seen_at/i);
      assert.equal(/LEAST\(NULLIF\(ksp\.last_known_rank,\s*0\),\s*NULLIF\(ksp\.last_known_guest_rank,\s*0\)\)/i.test(sqlText), false, `${win}: must never bleed Guest rank into Auth last_known_rank`);
      assert.equal(/ump\.daily_save_velocity\s*>\s*0|ump\.gains_5d\s*>\s*0/i.test(sqlText), false);
      if (win === '3d') {
        assert.equal(/\bpa_recent_pdm_3d\b|\bpa_3d_map\b/i.test(sqlText), false, '3d: eliminates pa_recent_pdm_3d and pa_3d_map');
        assert.match(sqlText, /CROSS JOIN LATERAL[\s\S]*FROM pins_daily_metrics r3[\s\S]*r3\.pin_id = lu\.pin_id/i);
        assert.match(sqlText, /LAG\(r3\.save_count\)/i);
        assert.match(sqlText, /10000001/);
      }
    }

    const folderSpy = createMockSql(() => []);
    await querySinglePassBreakoutRadar(folderSpy, { wid: 3, folderIdNum: 9, windowParam: '24h' });
    assert.equal(folderSpy.calls.length, 2);
    assert.match(folderSpy.calls[0].sql, /SET LOCAL jit\s*=\s*off/i);
    assert.match(folderSpy.calls[1].sql, /WITH active_campaigns AS MATERIALIZED/i);
  });
});

describe('71.3 — Deterministic Snapshot Caching & 0-Byte HTTP 304 Weak ETag Revalidation', () => {
  it('stores generated_at inside cached payload so repeated GET + If-None-Match produce identical Weak ETags and 0-byte 304', async () => {
    let sqlSelectPasses = 0;
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/SET LOCAL jit/i.test(q)) return [];
      if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
        sqlSelectPasses += 1;
        return [{
          total_active_serp_pins: 10, total_active_serp_slots: 12, pins_gaining_in_window: 1,
          total_window_saves_gain: 45, total_24h_saves_velocity: 45, fresh_rocket_pins_30d_count: 1,
          vault_surge_pins_count: 0, active_domains_24h: 1,
          winning_pins: [{
            pin_id: '710000000099', has_active_serp: true, title: 'Deterministic Cache Pin',
            clean_domain: 'cache.example', domain: 'cache.example', save_count: 45, is_hydrated: true,
            daily_save_velocity: 45, delta_saves_24h: 45, gains_3d: 45, ws_win_gain: 45, is_fresh_30d: true,
            serp_keywords: [{ keyword_id: 21, keyword_text: 'cache test', keyword_slug: 'cache-test', rank_position: 1, guest_rank_position: 2, is_displaced: false }]
          }]
        }];
      }
      return [];
    });

    const JS_REF_MS = 3.0;
    const measureJsScale = () => {
      const work = () => {
        const m = new Map();
        let acc = 0;
        for (let i = 0; i < 25000; i++) { const k = `k_${i & 1023}`; const v = (m.get(k) || 0) + 1; m.set(k, v); acc = (acc + v) | 0; }
        return acc;
      };
      work();
      work();
      let best = Infinity;
      for (let r = 0; r < 5; r++) { const t0 = performance.now(); const ok = work(); const dt = performance.now() - t0; if (ok > 0 && dt < best) best = dt; }
      return { jsBaseMs: best, jsScale: Math.min(4.0, Math.max(1.0, best / JS_REF_MS)) };
    };
    const { jsBaseMs, jsScale } = measureJsScale();
    const ceiling304Ms = 25 * jsScale;

    await invalidateGlobalPulseCache(2);
    const app = await createPooledTestApp({ sql });
    try {
      for (const win of ['24h', '3d']) {
        const beforePasses = sqlSelectPasses;
        const r1 = await app.inject({ method: 'GET', url: `/api/pulse/${win}`, headers: H(2) });
        assert.equal(r1.statusCode, 200);
        const etag1 = r1.headers.etag;
        assert.match(String(etag1 || ''), /^W\/"[a-f0-9]{64}"$/);
        assert.equal(r1.headers['cache-control'], 'private, no-cache');
        const body1 = r1.json();
        assert.ok(typeof body1.generated_at === 'string' && body1.generated_at.length > 0);
        assert.equal(sqlSelectPasses, beforePasses + 1);

        await new Promise((r) => setTimeout(r, 25));
        const r2 = await app.inject({ method: 'GET', url: `/api/pulse/${win}`, headers: H(2) });
        assert.equal(r2.statusCode, 200);
        assert.equal(r2.headers.etag, etag1, `${win}: cached hit must emit identical Weak ETag`);
        assert.equal(r2.json().generated_at, body1.generated_at, `${win}: generated_at must stay fixed on cache hit`);
        assert.equal(sqlSelectPasses, beforePasses + 1);

        // Explicit warm-up 304 before measuring 5 revalidation hits (best-of-5 < 25*jsScale ms, 0 DB hits)
        const r304Warm = await app.inject({ method: 'GET', url: `/api/pulse/${win}`, headers: H(2, { 'if-none-match': etag1 }) });
        assert.equal(r304Warm.statusCode, 304);
        assert.equal(r304Warm.rawPayload.length, 0);
        assert.equal(r304Warm.headers.etag, etag1);

        const timings = [];
        for (let i = 0; i < 5; i++) {
          const t0 = performance.now();
          const r304 = await app.inject({ method: 'GET', url: `/api/pulse/${win}`, headers: H(2, { 'if-none-match': etag1 }) });
          timings.push(performance.now() - t0);
          assert.equal(r304.statusCode, 304);
          assert.equal(r304.rawPayload.length, 0);
          assert.equal(r304.headers.etag, etag1);
        }
        timings.sort((a, b) => a - b);
        assert.ok(timings[0] < ceiling304Ms, `${win}: warm 304 best-of-5 (${timings[0].toFixed(2)}ms) exceeded ceiling < ${ceiling304Ms.toFixed(1)}ms (jsBase=${jsBaseMs.toFixed(2)}ms, scale=${jsScale.toFixed(2)}x)`);
        assert.equal(sqlSelectPasses, beforePasses + 1);
      }

      const prev24h = pulseMemoryCache.get('ws:2:pulse:all:24h:0');
      assert.ok(prev24h && prev24h.generated_at);
      await invalidateGlobalPulseCache(2);
      await new Promise((r) => setTimeout(r, 15));
      const rFresh = await app.inject({ method: 'GET', url: '/api/pulse/24h', headers: H(2) });
      assert.equal(rFresh.statusCode, 200);
      assert.notEqual(rFresh.json().generated_at, prev24h.generated_at);

      const rRefresh = await app.inject({ method: 'GET', url: '/api/pulse/24h?refresh=true', headers: H(2) });
      assert.equal(rRefresh.statusCode, 200);
      assert.match(String(rRefresh.headers['cache-control'] || ''), /no-store/i);
    } finally {
      await invalidateGlobalPulseCache(2);
      await app.close();
    }
  });
});

describe('71.4 — Pure 3-Tab Radar UI, Auth/Guest Pills + Displaced Vault, @Creator Search & Shared Trend Formatter', () => {
  it('retires Creator Breakouts, renders distinct Auth/Guest & Displaced Vault pills, filters @handle, and delegates surge % to pae-formatters.js', async () => {
    const html = getRadarPageHtml('pulse', '');
    assert.ok(Buffer.byteLength(html, 'utf8') < 65 * 1024);
    assert.equal(html.includes('Creator Breakouts'), false);
    assert.equal(html.includes('creator_breakouts'), false);
    assert.equal(html.includes('breakout creators'), false);
    assert.ok(html.includes('Fresh Rockets (30d)'));
    assert.ok(html.includes("'Auth #' + pinAuthRank(p)"));
    assert.ok(html.includes("'Guest #' + pinGuestRank(p)"));
    assert.ok(html.includes('Displaced Vault'));
    assert.ok(html.includes('pinCreatorHref(p)'));
    assert.ok(html.includes("window.PAE?.nav?.isExternal?.(pinCreatorHref(p)) ? '_blank' : null"));
    assert.ok(html.includes("window.PAE?.nav?.isExternal?.(pinCreatorHref(p)) ? 'noopener noreferrer' : null"));
    assert.ok(html.includes('formatPinCreationMethod(p)') && !html.includes('formatCreationMethodLabel'));
    assert.ok(html.includes('pinSurgePctLabel(p)'));

    const radarJs = getClientJsAsset('radar').code;
    assert.equal(radarJs.includes('1000000000'), false);
    assert.equal(radarJs.includes('+10,000%+'), false);
    assert.equal(radarJs.includes('+999%'), false);

    const fetchedUrls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: radarJs,
      factoryExpr: 'window.radarApp()',
      pathname: '/radar',
      pageData: { initialTab: 'pulse', folderId: '' },
      fetchImpl: async (url) => {
        fetchedUrls.push(String(url));
        return okJson({
          success: true,
          generated_at: '2026-12-13T04:00:00.000Z',
          filters: { folder_id: 'all', window: '24h' },
          kpis: { total_active_serp_pins: 120, pins_gaining_24h_count: 3, total_24h_saves_velocity: 1495, fresh_rocket_pins_30d_count: 2, vault_surge_pins_count: 1, active_domains_24h: 2, domainless_viral_pins_count: 1 },
          breakout_pins: [
            { pin_id: '710100000001', title: 'Zero Baseline Rocket', clean_domain: 'uploaded by user', domain: 'uploaded by user', creator_username: '@Sourdough_Chef', save_count: 45, daily_save_velocity: 45, rank_position: 3, guest_rank_position: 7, keyword_id: 1, keyword_text: 'sourdough starter', keyword_slug: 'sourdough-starter', campaigns: [{ id: 5, name: 'Bakery Q4' }], visual_annotations: ['Artisan Bread'] },
            { pin_id: '710100000002', title: 'Unclamped 1400% Surge Pin', clean_domain: 'kitchen.example', domain: 'kitchen.example', creator_username: 'pasta_queen', save_count: 1500, daily_save_velocity: 1400, rank_position: null, guest_rank_position: 2, keyword_id: 2, keyword_text: 'creamy pasta', keyword_slug: 'creamy-pasta', campaigns: [{ id: 6, name: 'Dinner Ideas' }], visual_annotations: ['Weeknight Pasta'] },
            { pin_id: '710100000003', title: 'Displaced Vault Pin', clean_domain: 'vault.example', domain: 'vault.example', creator_username: 'retro_cook', save_count: 500, daily_save_velocity: 50, rank_position: null, guest_rank_position: null, last_known_rank: 9, is_displaced: true, is_vault_surge: true, surge_pct: 1000000000 }
          ],
          fresh_rocket_pins: [{ pin_id: '710100000001', title: 'Zero Baseline Rocket', save_count: 45, daily_save_velocity: 45, is_fresh_30d: true }],
          vault_surge_pins: [{ pin_id: '710100000003', title: 'Displaced Vault Pin', save_count: 500, daily_save_velocity: 50, last_known_rank: 9, is_displaced: true, is_vault_surge: true }]
        });
      }
    });

    const app = rig.appInstance;
    assertAlpineTemplateBindings({ html, appInstance: app, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'radar-ui (phase2b)' });

    await app.init();
    assert.deepEqual(fetchedUrls, ['/api/pulse/24h']);
    assert.deepEqual([app.pulseSummary.fresh_rockets, app.pulseSummary.domainless_viral, app.creatorBreakouts], [2, 1, undefined]);
    app.setPulseFeedView('creator_breakouts');
    assert.equal(app.pulseFeedView, 'breakouts');

    const [dualPin, guestOnlyPin, displacedPin] = app.pulsePins;
    assert.deepEqual([app.pinAuthRank(dualPin), app.pinGuestRank(dualPin), app.isPinDisplaced(dualPin)], [3, 7, false]);
    assert.deepEqual([app.pinAuthRank(guestOnlyPin), app.pinGuestRank(guestOnlyPin), app.isPinDisplaced(guestOnlyPin)], [null, 2, false]);
    assert.deepEqual([app.pinAuthRank(displacedPin), app.pinGuestRank(displacedPin), app.isPinDisplaced(displacedPin)], [null, null, true]);
    assert.equal(app.pinLastKnownRankLabel(displacedPin), 'Was Auth #9');
    assert.equal(app.pinLastKnownRankLabel({ is_displaced: true, last_known_rank: null, last_known_guest_rank: 7, displaced_origin: 'guest_only' }), 'Was Guest #7');
    assert.equal(app.pinLastKnownRankLabel({ is_displaced: true, last_known_rank: 4, last_known_guest_rank: 11, displaced_origin: 'dual' }), 'Was Auth #4 · Guest #11');
    assert.equal(app.pinLastKnownRankLabel({ is_displaced: true, last_known_rank: null, last_known_guest_rank: null, displaced_origin: 'guest_only' }), 'Vault · Guest');
    assert.equal(app.pinLastKnownRankLabel({ is_displaced: true, last_known_rank: null, last_known_guest_rank: null, displaced_origin: 'auth_only' }), 'Vault · Auth');
    assert.equal(app.pinLastKnownRankLabel({ is_displaced: true, last_known_rank: null, last_known_guest_rank: null, displaced_origin: 'dual' }), 'Vault · Dual');
    assert.equal(app.pinLastKnownRankLabel({ is_displaced: true, best_rank: 2 }), '', 'Must never fall back to ambiguous best_rank');
    assert.deepEqual([app.pinRankLabel, app.pinRankNum, app.pinVaultRankLabel, app.formatCreationMethodLabel], [undefined, undefined, undefined, undefined]);
    assert.equal(app.formatPinCreationMethod({ creation_method: 'tailwind' }), 'Tailwind');
    assert.equal(app.formatPinCreationMethod({ creation_method: 'pinterest_platform' }), 'Pinterest Platform');
    assert.deepEqual([app.isOrganicDomain('uploaded by user'), app.isOrganicDomain('kitchen.example')], [true, false]);
    const extCreatorHref = app.pinCreatorHref({ creator_username: 'personal_user', profile_status: 'personal' });
    const intCreatorHref = app.pinCreatorHref({ creator_username: 'tracked_biz', has_creator_studio: true });
    assert.deepEqual([extCreatorHref, rig.win.PAE.nav.isExternal(extCreatorHref)], ['https://www.pinterest.com/personal_user/', true]);
    assert.deepEqual([intCreatorHref, rig.win.PAE.nav.isExternal(intCreatorHref)], ['/creators/@tracked_biz', false]);

    for (const [q, expectedId] of [['@sourdough_chef', '710100000001'], ['sourdough_chef', '710100000001'], ['@@PASTA_QUEEN', '710100000002'], ['Weeknight Pasta', '710100000002'], ['710100000003', '710100000003']]) {
      app.searchQuery = q;
      assert.deepEqual(Array.from(app.filteredActivePulsePins, (p) => p.pin_id), [expectedId], `Search query "${q}" must match ${expectedId}`);
    }
    app.searchQuery = '';

    assert.equal(app.pinSurgePctLabel(dualPin), '+10,000%+');
    assert.equal(app.pinSurgePctLabel(guestOnlyPin), '+1,400%');
    assert.equal(app.pinSurgePctLabel(displacedPin), '+10,000%+');

    const origFmt = rig.win.PAE.formatTrendDeltaPct;
    let delegatedArg = null;
    rig.win.PAE.formatTrendDeltaPct = (val) => { delegatedArg = val; return `DELEGATED(${val})`; };
    try {
      assert.equal(app.pinSurgePctLabel(dualPin), 'DELEGATED(Infinity)');
      assert.equal(delegatedArg, Infinity);
    } finally {
      rig.win.PAE.formatTrendDeltaPct = origFmt;
    }

    await app.loadAll(true);
    assert.equal(fetchedUrls[fetchedUrls.length - 1], '/api/pulse/24h?refresh=true');
  });
});

describe('71.5 — Sibling Surfaces Zero Auth/Guest Bleed (Pulse, Domain Dossier slot_refs & Creator Pins/Top-URLs)', () => {
  it('enforces strict Auth-only last_known_rank, 8-key slot_refs, explicit origin badges, and < 65 KiB Domain Dossier budget', async () => {
    // 1. Pulse Guest-only & Dual displaced pins never bleed guest rank into last_known_rank
    const pulseSql = createMockSql((q) => {
      if (/SET LOCAL jit/i.test(q)) return [];
      if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
        return [{
          total_active_serp_pins: 2, total_active_serp_slots: 2, pins_gaining_in_window: 2,
          total_window_saves_gain: 100, total_24h_saves_velocity: 100, vault_surge_pins_count: 2,
          winning_pins: [
            { pin_id: '710200000001', has_active_serp: false, has_displaced_serp: true, is_vault_only: true, is_hydrated: true, save_count: 300, daily_save_velocity: 60, ws_win_gain: 60, serp_keywords: [{ keyword_id: 1, keyword_text: 'guest kw', keyword_slug: 'guest-kw', last_known_rank: null, last_known_guest_rank: 8, guest_last_seen_at: '2026-12-01T00:00:00Z', is_displaced: true }] },
            { pin_id: '710200000002', has_active_serp: false, has_displaced_serp: true, is_vault_only: true, is_hydrated: true, save_count: 200, daily_save_velocity: 40, ws_win_gain: 40, serp_keywords: [{ keyword_id: 2, keyword_text: 'dual kw', keyword_slug: 'dual-kw', last_known_rank: 3, last_known_guest_rank: 12, auth_last_seen_at: '2026-12-01T00:00:00Z', guest_last_seen_at: '2026-12-01T00:00:00Z', is_displaced: true }] }
          ]
        }];
      }
      return [];
    });
    await invalidateGlobalPulseCache(3);
    const pulseOut = await getGlobal24hPulseService(pulseSql, {}, { workspaceId: 3, window: '24h', bypassCache: true });
    const [pGuest, pDual] = pulseOut.vault_surge_pins;
    assert.deepEqual([pGuest.last_known_rank, pGuest.last_known_guest_rank, pGuest.displaced_origin], [undefined, 8, 'guest_only']);
    assert.deepEqual([pDual.last_known_rank, pDual.last_known_guest_rank, pDual.displaced_origin], [3, 12, 'dual']);

    // 2. Domain Dossier: strict Auth last_known_rank, 8-key slot_refs, < 65 KiB budget, 0 bare V#/Vault # in UI
    const cons = consolidateDomainPins({
      serpPins: [
        { pin_id: '801', keyword_id: 10, keyword_name: 'guest vault', is_displaced: true, last_known_rank: null, last_known_guest_rank: 7, guest_last_seen_at: '2026-12-01T00:00:00Z', saves: 200, destination_url: 'https://dom.example/a' },
        { pin_id: '802', keyword_id: 10, keyword_name: 'guest vault', is_displaced: true, last_known_rank: 4, last_known_guest_rank: 9, saves: 150, destination_url: 'https://dom.example/a' },
        { pin_id: '803', keyword_id: 11, keyword_name: 'active kw', is_displaced: false, rank_position: 2, saves: 100, destination_url: 'https://dom.example/b' }
      ]
    });
    const { allPins, moneyUrls } = buildMoneyUrlsAndFinalizePins({ pinsMap: cons.pinsMap, accountsMap: cons.accountsMap, cleanDomain: 'dom.example', isOrganicVault: false });
    const kwMatrix = buildKeywordMonopolyMatrix(cons.keywordMatrixMap, { pinsMap: cons.pinsMap });
    const pin801 = allPins.find((p) => p.pin_id === '801');
    assert.deepEqual([pin801.last_known_rank, pin801.last_known_guest_rank, pin801.displaced_origin, pin801.best_vault_rank, pin801.best_vault_guest_rank], [null, 7, 'guest_only', null, 7]);
    assert.deepEqual([pin801.serp_appearances[0].last_known_rank, pin801.serp_appearances[0].last_known_guest_rank, pin801.serp_appearances[0].displaced_origin], [null, 7, 'guest_only']);
    const activeKw = kwMatrix.find((k) => k.keyword_id === 11);
    assert.deepEqual(activeKw.slot_refs[0], { pin_id: '803', rank_position: 2, guest_rank_position: null, is_displaced: false, serp_presence: null, last_known_rank: null, last_known_guest_rank: null, displaced_origin: null });
    const vaultKw = kwMatrix.find((k) => k.keyword_id === 10);
    assert.deepEqual(vaultKw.slot_refs.find((r) => r.pin_id === '801'), { pin_id: '801', rank_position: null, guest_rank_position: null, is_displaced: true, serp_presence: null, last_known_rank: null, last_known_guest_rank: 7, displaced_origin: 'guest_only' });
    assert.deepEqual(vaultKw.slot_refs.find((r) => r.pin_id === '802'), { pin_id: '802', rank_position: null, guest_rank_position: null, is_displaced: true, serp_presence: null, last_known_rank: 4, last_known_guest_rank: 9, displaced_origin: 'dual' });
    assert.deepEqual([vaultKw.vault_ranks, vaultKw.vault_guest_ranks], [[4], [7, 9]]);
    const dossierPayload = enforceDossierWireBudget({ success: true, domain: 'dom.example', ranked_pins: allPins, money_urls: moneyUrls, keyword_monopoly: kwMatrix });
    assert.ok(Buffer.byteLength(JSON.stringify(dossierPayload), 'utf8') < 65 * 1024);
    const domHubHtml = getDomainsStudioHubArticlesHtml() + getDomainsStudioHubPinsKeywordsHtml();
    assert.equal(domHubHtml.includes("'V#'") || domHubHtml.includes("'Vault #'"), false, 'Domain Hub must never render bare V# or Vault #');
    assert.ok(domHubHtml.includes('Was Auth #') && domHubHtml.includes('Was Guest #') && domHubHtml.includes('Vault · Dual'));

    // 3. Creator Pins narrow SQL + Top-URLs + Top-URL-Pins zero bleed + UI labels
    assert.equal(/COALESCE\(ksp\.rank_position,\s*ksp\.guest_rank_position,\s*ksp\.last_known_rank/i.test(SERP_SUMMARY_COLS_SQL), false);
    assert.match(SERP_SUMMARY_COLS_SQL, /NULLIF\(ksp\.last_known_rank,\s*0\)\s+AS\s+last_known_rank/i);
    assert.match(SERP_SUMMARY_COLS_SQL, /NULLIF\(ksp\.last_known_guest_rank,\s*0\)\s+AS\s+last_known_guest_rank/i);
    assert.match(SERP_SUMMARY_COLS_SQL, /AS\s+displaced_origin/i);
    const latFrag = buildPageSerpLateralSql((s, ...v) => s.reduce((a, p, i) => a + p + (i < v.length ? String(v[i]) : ''), ''), 1);
    assert.ok(latFrag.includes('ksp_sub.auth_last_seen_at') && latFrag.includes('ksp_sub.guest_last_seen_at'));
    const creatorSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 5, username: 'chef', website_url: 'https://chef.example', metadata: {} }];
      if (/FROM paged_urls pu/i.test(q)) return [{ clean_slug: '/soup', sample_url: 'https://chef.example/soup', domain: 'chef.example', pin_count: 1, total_saves: 500, total_count: 1, ranked_keywords: [{ keyword: 'winter soup', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: 5, guest_last_seen_at: '2026-12-01T00:00:00Z', is_displaced: true }] }];
      if (/FROM gated_paged p/i.test(q)) return [{ pin_id: '9901', title: 'Soup', clean_domain: 'chef.example', save_count: 500, total_count: 1, active_keyword: 'winter soup', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: 5, guest_last_seen_at: '2026-12-01T00:00:00Z', is_displaced: true }];
      return [];
    });
    const topUrls = await getTopDestinationUrls(creatorSql, 5, { workspaceId: 1, hasFullSweep: true });
    assert.deepEqual([topUrls.urls[0].ranked_keywords[0].rank_position, topUrls.urls[0].ranked_keywords[0].last_known_rank, topUrls.urls[0].ranked_keywords[0].last_known_guest_rank, topUrls.urls[0].ranked_keywords[0].displaced_origin], [null, null, 5, 'guest_only']);
    const topUrlPins = await getTopDestinationUrlPins(creatorSql, 5, { workspaceId: 1, slug: '/soup', hasFullSweep: true });
    assert.deepEqual([topUrlPins.pins[0].rank_position, topUrlPins.pins[0].last_known_rank, topUrlPins.pins[0].last_known_guest_rank, topUrlPins.pins[0].displaced_origin], [null, null, 5, 'guest_only']);
    const creatorUiHtml = renderCreatorsProfilePins() + renderCreatorsProfileUrls();
    assert.ok(creatorUiHtml.includes('Was Auth #') && creatorUiHtml.includes('Was Guest #') && creatorUiHtml.includes('Vault · Guest'));
  });
});
