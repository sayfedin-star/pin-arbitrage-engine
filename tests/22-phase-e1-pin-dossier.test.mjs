/**
 * tests/22-phase-e1-pin-dossier.test.mjs
 *
 * Phase E1 Behavioral & Contract Verification Suite (`< 460 LOC`, zero `node:fs` reads):
 * - Unified `GET /api/pins/:pin_id?keyword_id=&range=` exact `#19 §6` / `#20` contract & schema
 * - Zero-redundancy dedup, linkless nullification, owned vs unowned `creator_summary`, Dual-SERP focus
 * - `daily_repin_velocity` + `?range=` slicing, Related Pins outgoing + reverse edges + `ocr_text`
 * - Exact 2-RT / 6-stmt query collapse, fail-closed `503 DB_UNAVAILABLE`, & validation guards
 * - Real Alpine VM Proxy behavioral checks across Pin Dossier Bento UI, Keywords Drawer, and Newborn Slide-Over
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { sanitizeDossierTrajectory } from '../src/lib/math-trajectory.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const LOCKED_TOP_KEYS = [
  'campaigns', 'creative', 'creator_summary', 'domain_summary', 'dual_serp',
  'focused_keyword_id', 'newborn_context', 'pin_id', 'related_pins',
  'seo', 'success', 'trajectory', 'watchlist'
];
const RETIRED_TOP_KEYS = [
  'is_degraded', 'pillar_1_creator_context', 'pillar_2_keywords_context',
  'pillar_3_newborn_context', 'algorithmic_intelligence', 'tracked_campaigns',
  'snapshots', 'daily_trajectory', 'serp_positions', 'is_creator_tracked', 'creator_tracked_pins'
];

function buildDossierMockSql(opts = {}) {
  const {
    isLinkless = false,
    creatorOwned = true,
    watchlistStatus = 'full_sweep',
    trackedLink = 'https://bakingpro.com/sourdough?utm_source=pinterest',
    seoTitle = 'Sourdough Bread Recipe',
    seoDescription = 'Crispy homemade loaf',
    failBranch = null,
    foreignKeywordId = 999
  } = opts;

  return createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return Number(vals[0]) === foreignKeywordId
        ? [{ owned: false, other_workspace_count: 1 }]
        : [{ owned: true, other_workspace_count: 0 }];
    }
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/WITH pin_row AS/i.test(q)) {
      if (failBranch === 'master') throw new Error('DB_MASTER_DOWN');
      return [{
        pin_id: '900000001234',
        title: 'Sourdough Bread Recipe',
        description: 'Crispy homemade loaf',
        alt_text: 'Golden sourdough crust',
        destination_url: isLinkless ? '' : 'https://bakingpro.com/sourdough',
        clean_domain: isLinkless ? null : 'bakingpro.com',
        domain: isLinkless ? '' : 'bakingpro.com',
        is_linkless: isLinkless,
        image_url: 'https://i.pinimg.com/736x/aa/bb/sourdough.jpg',
        dominant_color: '#8c6239',
        creator_username: 'artisan_baker',
        pinner_username: 'artisan_baker',
        origin_creator_username: 'artisan_baker',
        board_id: '55001122',
        board_name: 'Bread & Baking',
        board_url: '/artisan_baker/bread-baking/',
        board_order_modified_at: '2026-12-03T10:00:00.000Z',
        save_count: 420, repin_count: 85, comment_count: 12, share_count: 33, reaction_count: 64,
        url_global_saves: isLinkless ? null : 1260,
        daily_save_velocity: 28, daily_repin_velocity: 7, delta_saves_24h: 28, delta_repins_24h: 7,
        is_hydrated: true, is_carousel: true, has_ai_disclosure: true,
        upload_provenance: 'PINNER_WEB', root_pin_id: '900000001234', root_age_verified: true,
        created_at_pinterest: '2026-11-25T00:00:00.000Z',
        first_discovered_pillar: 'keyword', first_discovered_at: '2026-12-01T00:00:00.000Z',
        visual_annotations: ['Sourdough Bread', 'Artisan Loaf'],
        pin_watchlist_item_id: 77, domain_is_watchlisted: !isLinkless,
        dir_total_pins: 42, dir_active_serp_pins: 18, dir_catalog_only_pins: 24,
        dir_daily_saves_velocity: 310.5, dir_avg_velocity: 7.4, dir_refreshed_at: '2026-12-06T00:00:00.000Z',
        df_domain: 'bakingpro.com', df_age_days: 1460, df_age_years: 4.0,
        df_age_status: 'established', df_ad_network: 'mediavine', df_ads_txt_status: 'verified',
        metadata: {
          tracked_link: isLinkless ? '' : trackedLink,
          seo_title: seoTitle, seo_description: seoDescription,
          reactions: { love: 40, good_idea: 24 },
          pinner: { username: 'artisan_baker', full_name: 'Artisan Baker', image_small_url: 'https://i.pinimg.com/75x75/ab.jpg' }
        }
      }];
    }
    if (/FROM competitor_profiles cp/i.test(q)) {
      if (failBranch === 'creator') throw new Error('DB_CREATOR_DOWN');
      if (!creatorOwned) return [];
      return [{
        id: 88, username: 'artisan_baker', display_name: 'Artisan Baker',
        avatar_url: 'https://i.pinimg.com/280x280_RS/ab.jpg', website_url: 'https://bakingpro.com/about',
        bio: 'Daily sourdough notes', is_watchlisted: watchlistStatus !== 'not_watched',
        is_paused: false, watchlist_status: watchlistStatus,
        monthly_reach: 850000, delta_reach_24h: 12000, profile_views: 420000, delta_views_24h: 8500,
        follower_count: 14200, following_count: 180, delta_followers_24h: 95,
        total_pins: 920, delta_pins_24h: 6,
        total_boards: watchlistStatus === 'full_sweep' ? 28 : null,
        delta_boards_24h: watchlistStatus === 'full_sweep' ? 1 : null,
        workspace_held_pins: 140, workspace_tracked_pins: 18, is_creator_tracked_pin: true,
        pin_saves_velocity_24h: 410.5, pin_saves_gained_24h: 390,
        last_synced_at: '2026-12-06T08:00:00.000Z', metadata: { is_verified_merchant: true }
      }];
    }
    if (/WITH ws_serp AS/i.test(q)) {
      if (failBranch === 'serp') throw new Error('DB_SERP_DOWN');
      return [{
        serp_json: [
          {
            keyword_id: 11, keyword_name: 'sourdough recipe', rank_position: 2, prev_rank_position: 4,
            guest_rank_position: 3, prev_guest_rank_position: 5, serp_presence: 'dual',
            guest_seen_count: 9, is_displaced: false, displaced_date: null,
            vacuum_opportunity_score: 76.5, first_seen_at: '2026-12-01T00:00:00.000Z',
            crawled_at: '2026-12-06T09:00:00.000Z'
          },
          {
            keyword_id: 12, keyword_name: 'crispy bread', rank_position: null, last_known_rank: 6,
            last_known_guest_rank: null, auth_last_seen_at: '2026-12-04T09:00:00.000Z', guest_last_seen_at: null,
            is_displaced: true, displaced_date: '2026-12-05', guest_seen_count: 0,
            vacuum_opportunity_score: 54.0, first_seen_at: '2026-12-01T00:00:00.000Z',
            crawled_at: '2026-12-05T09:00:00.000Z'
          },
          {
            keyword_id: 13, keyword_name: 'rustic boule', rank_position: null, guest_rank_position: null,
            last_known_rank: null, last_known_guest_rank: 9, best_auth_rank: null, best_guest_rank: 9,
            auth_last_seen_at: null, guest_last_seen_at: '2026-12-05T08:00:00.000Z',
            is_displaced: true, displaced_date: '2026-12-05', guest_seen_count: 4,
            vacuum_opportunity_score: 41.0, first_seen_at: '2026-12-02T00:00:00.000Z',
            crawled_at: '2026-12-05T08:00:00.000Z'
          }
        ],
        campaigns_json: [{
          folder_id: 42, folder_name: 'Artisan Baking', folder_color: '#6366f1',
          source_type: 'tracked', membership_type: 'tracked', can_remove: true,
          keyword_count: 2, best_rank: 2, seed_query: 'sourdough recipe', added_at: '2026-12-01T00:00:00.000Z'
        }],
        newborn_json: {
          pin_id: '900000001234', stage: 'promoted', qualified: true, seed_query: 'sourdough recipe',
          discovery_surface: 'pin_serp_capsules', discovered_surfaces: ['pin_serp_capsules', 'ideas_feeds'],
          golden_score: 88.4, is_golden_pin: true, outlier_ratio: 6.2
        }
      }];
    }
    if (/WITH ws_seeds AS/i.test(q)) {
      if (failBranch === 'related') throw new Error('DB_REL_DOWN');
      return [{
        seed_count: 1, has_crawled: true, ws_last_crawled_at: '2026-12-06T06:00:00.000Z',
        seed_status: 'crawled', total_related_pins: 1,
        nodes_json: [{
          candidate_pin_id: '900000009999', title: 'Rye Boule', image_url: 'https://i.pinimg.com/736x/rye.jpg',
          save_count: 300, repin_count: 60, daily_save_velocity: 18, domain: 'bakingpro.com', is_linkless: false,
          ocr_text: 'EASY RYE LOAF', provenance_engine: 'recgpt', extracted_at: '2026-12-06T06:00:00.000Z'
        }],
        reverse_edges_json: [{
          seed_pin_id: '900000008888', candidate_pin_id: '900000001234', seed_title: 'Starter Guide',
          seed_save_count: 520, seed_domain: 'bakingpro.com', ocr_text: 'STARTER 101',
          provenance_engine: 'navboost', extracted_at: '2026-12-05T12:00:00.000Z'
        }],
        arbitrage_json: { total_candidates: 12, recgpt_count: 7, navboost_count: 5, product_count: 2 }
      }];
    }
    if (/FROM pins_daily_metrics/i.test(q)) {
      if (failBranch === 'trajectory') throw new Error('DB_TRAJ_DOWN');
      return [
        { pin_id: '900000001234', snapshot_date: '2026-12-01', save_count: 310, repin_count: 55, daily_save_velocity: 20, daily_repin_velocity: 5, is_hydrated: true },
        { pin_id: '900000001234', snapshot_date: '2026-12-03', save_count: 365, repin_count: 71, daily_save_velocity: 27.5, daily_repin_velocity: 8, is_hydrated: true },
        { pin_id: '900000001234', snapshot_date: '2026-12-06', save_count: 420, repin_count: 85, daily_save_velocity: 28, daily_repin_velocity: 7, is_hydrated: true }
      ];
    }
    return [];
  });
}

describe('22. Phase E1 — Unified Pin Dossier Backend Contract, Query Collapse & Fail-Closed Guards', () => {
  it('emits exact locked 13-key #19 §6/#20 contract in 2 seq RTs / 6 DB stmts with zero legacy keys, dedup, Dual-SERP focus, repin velocity, range slice, and related reverse_edges', async () => {
    const sql = buildDossierMockSql();
    const app = await createPooledTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/900000001234?keyword_id=11&range=all', headers: WS_HEADERS(2) });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();

      assert.deepEqual(Object.keys(body).sort(), LOCKED_TOP_KEYS);
      for (const k of RETIRED_TOP_KEYS) assert.equal(k in body, false, `Retired key "${k}" must be omitted`);
      assert.equal('workspace_id' in body.watchlist, false);
      assert.equal('metadata' in body.creative, false);
      assert.equal('_trajectoryStale24h' in body.creative, false);
      assert.equal(body.focused_keyword_id, 11);
      assert.deepEqual(body.watchlist, { is_watchlisted: true, item_id: 77 });

      // Dedup + provenance fields
      assert.equal(body.creative.tracked_link, 'https://bakingpro.com/sourdough?utm_source=pinterest');
      assert.equal(body.seo.seo_title, null);
      assert.equal(body.seo.seo_description, null);
      assert.equal(body.creative.url_global_saves, 1260);
      assert.equal(body.creative.has_ai_disclosure, true);
      assert.equal(body.creative.is_carousel, true);
      assert.equal(body.creative.upload_provenance, 'PINNER_WEB');
      assert.equal(body.creative.root_age_verified, true);

      // Creator summary owned full_sweep
      assert.equal(body.creator_summary.is_owned, true);
      assert.equal(body.creator_summary.watchlist_status, 'full_sweep');
      assert.equal(body.creator_summary.website_domain, 'bakingpro.com');
      assert.equal(body.creator_summary.delta_followers_24h, 95);
      assert.equal(body.creator_summary.workspace_held_pins, 140);
      assert.equal(body.creator_summary.workspace_tracked_pins, 18);
      assert.equal(body.creator_summary.is_creator_tracked_pin, true);
      assert.equal(body.creator_summary.pin_saves_velocity_24h, 410.5);

      // Domain summary external rollup + facts
      assert.equal(body.domain_summary.is_linkless, false);
      assert.equal(body.domain_summary.display_label, 'bakingpro.com');
      assert.equal(body.domain_summary.is_watchlisted, true);
      assert.equal(body.domain_summary.total_pins, 42);
      assert.equal(body.domain_summary.facts.ad_network, 'mediavine');
      assert.equal(body.domain_summary.facts.age_days, 1460);

      // Dual-SERP focus + strict Auth/Guest isolation + server-derived displaced_origin + SQL dedupe
      assert.equal(body.dual_serp.highest_rank, 2);
      assert.equal(body.dual_serp.best_auth_rank, 2);
      assert.equal(body.dual_serp.best_guest_rank, 3);
      assert.equal(body.dual_serp.active_count, 1);
      assert.equal(body.dual_serp.displaced_count, 2);
      const focusedKw = body.dual_serp.ranking_keywords.find((k) => k.keyword_id === 11);
      const authVaultKw = body.dual_serp.ranking_keywords.find((k) => k.keyword_id === 12);
      const guestVaultKw = body.dual_serp.ranking_keywords.find((k) => k.keyword_id === 13);
      assert.deepEqual([focusedKw.is_focused, focusedKw.displaced_origin, focusedKw.guest_seen_count, focusedKw.vacuum_opportunity_score, focusedKw.first_seen_at], [true, null, 9, 76.5, '2026-12-01T00:00:00.000Z']);
      assert.deepEqual([authVaultKw.is_focused, authVaultKw.displaced_origin, authVaultKw.last_known_rank, authVaultKw.last_known_guest_rank, authVaultKw.displaced_date], [false, 'auth_only', 6, null, '2026-12-05T00:00:00.000Z']);
      assert.deepEqual([guestVaultKw.displaced_origin, guestVaultKw.last_known_rank, guestVaultKw.last_known_guest_rank, guestVaultKw.best_auth_rank, guestVaultKw.best_guest_rank], ['guest_only', null, 9, null, 9], 'Guest-only displaced row must NEVER bleed into Auth last_known_rank or best_auth_rank');
      const serpSqlCall = sql.calls.find((c) => /WITH ws_serp AS/i.test(c.sql))?.sql || '';
      assert.ok(serpSqlCall.includes('ksp.auth_last_seen_at') && serpSqlCall.includes('ksp.guest_last_seen_at'), 'ws_serp must select auth_last_seen_at & guest_last_seen_at');
      assert.match(serpSqlCall, /MIN\(dsh_u\.auth_rank\)[\s\S]*MIN\(dsh_u\.guest_rank\)[\s\S]*GROUP BY dsh_u\.keyword_id,\s*dsh_u\.recorded_date/i, 'daily_serp_hist must dedupe same-day pin:+sig: rows with MIN(auth_rank), MIN(guest_rank)');

      // Trajectory order DESC, daily_repin_velocity preserved + anchor day nulled
      assert.equal(body.trajectory.order, 'desc');
      assert.equal(body.trajectory.is_day1_baseline, false);
      assert.equal(body.trajectory.anchor_date, '2026-12-01');
      assert.equal(body.trajectory.daily_rows.length, 3);
      assert.equal(body.trajectory.daily_rows[0].snapshot_date, '2026-12-06');
      assert.notEqual(body.trajectory.daily_rows[0].daily_repin_velocity, null);
      const anchorRow = body.trajectory.daily_rows.find((r) => r.snapshot_date === '2026-12-01');
      assert.equal(anchorRow.daily_save_velocity, null);
      assert.equal(anchorRow.daily_repin_velocity, null);

      // Related pins outgoing nodes + reverse_edges + ocr_text
      assert.equal(body.related_pins.seed_status, 'crawled');
      assert.equal(body.related_pins.total_related_pins, 1);
      assert.equal(body.related_pins.nodes[0].ocr_text, 'EASY RYE LOAF');
      assert.equal(body.related_pins.reverse_edges.length, 1);
      assert.equal(body.related_pins.reverse_edges[0].seed_pin_id, '900000008888');
      assert.equal(body.related_pins.reverse_edges[0].ocr_text, 'STARTER 101');

      // Exact collapsed DB statement count without ?keyword_id= (excluding workspaces lookup): 6 stmts across 2 seq RTs
      sql.calls.length = 0;
      const resNoKw = await app.inject({ method: 'GET', url: '/api/pins/900000001234?range=2d', headers: WS_HEADERS(2) });
      assert.equal(resNoKw.statusCode, 200);
      assert.equal(resNoKw.json().trajectory.daily_rows.length, 2, '?range=2d must slice to 2 newest dates');
      const nonWsCalls = sql.calls.filter((c) => !/FROM workspaces w/i.test(c.sql));
      assert.equal(nonWsCalls.length, 6, `Expected exact 6 collapsed DB queries (1 RT1 + 5 RT2), got ${nonWsCalls.length}`);
    } finally {
      await app.close();
    }
  });

  it('authoritatively nullifies linkless domain_summary, hides all telemetry for unowned creators, deduplicates identical tracked_link, and enforces fail-closed 503/400/404', async () => {
    const linklessSql = buildDossierMockSql({
      isLinkless: true, creatorOwned: false,
      trackedLink: 'https://bakingpro.com/sourdough',
      seoTitle: 'Distinct SEO Title', seoDescription: 'Distinct SEO Desc'
    });
    const app1 = await createPooledTestApp({ sql: linklessSql });
    try {
      const res = await app1.inject({ method: 'GET', url: '/api/pins/900000001234', headers: WS_HEADERS(2) });
      assert.equal(res.statusCode, 200);
      const body = res.json();

      assert.deepEqual(body.domain_summary, {
        is_linkless: true, clean_domain: null, display_label: 'Uploaded by user',
        is_watchlisted: false, has_domain_dossier: false, total_pins: null, active_serp_pins: null, catalog_only_pins: null,
        daily_saves_velocity: null, avg_velocity: null, refreshed_at: null, facts: null
      });
      assert.equal(body.seo.seo_title, 'Distinct SEO Title');
      assert.equal(body.seo.seo_description, 'Distinct SEO Desc');

      assert.equal(body.creator_summary.is_owned, false);
      assert.equal(body.creator_summary.watchlist_status, 'not_watched');
      assert.equal(body.creator_summary.is_watchlisted, false);
      for (const field of [
        'competitor_id', 'website_url', 'website_domain', 'bio',
        'total_audience', 'impressions', 'follower_count', 'following_count',
        'total_pins', 'total_boards', 'workspace_held_pins', 'workspace_tracked_pins',
        'delta_reach_24h', 'delta_views_24h', 'delta_followers_24h', 'delta_pins_24h',
        'delta_boards_24h', 'pin_saves_velocity_24h', 'pin_saves_gained_24h', 'last_synced_at'
      ]) {
        assert.equal(body.creator_summary[field], null, `Unowned creator_summary.${field} must be null`);
      }

      const badKw = await app1.inject({ method: 'GET', url: '/api/pins/900000001234?keyword_id=abc', headers: WS_HEADERS(2) });
      assert.equal(badKw.statusCode, 400);
      assert.equal((await app1.inject({ method: 'GET', url: '/api/pins/900000001234?range=bogus', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app1.inject({ method: 'GET', url: '/api/pins/900000001234?range=0d', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app1.inject({ method: 'GET', url: '/api/pins/900000001234?keyword_id=999', headers: WS_HEADERS(2) })).statusCode, 404);
    } finally { await app1.close(); }

    const dedupApp = await createPooledTestApp({ sql: buildDossierMockSql({ trackedLink: 'https://bakingpro.com/sourdough' }) });
    try {
      const r = await dedupApp.inject({ method: 'GET', url: '/api/pins/900000001234', headers: WS_HEADERS(2) });
      assert.equal(r.statusCode, 200);
      assert.equal(r.json().creative.tracked_link, null, 'tracked_link identical to destination_url must be nulled');
    } finally { await dedupApp.close(); }

    for (const branch of ['master', 'creator', 'serp', 'trajectory', 'related']) {
      const failApp = await createPooledTestApp({ sql: buildDossierMockSql({ failBranch: branch }) });
      try {
        const failRes = await failApp.inject({ method: 'GET', url: '/api/pins/900000001234', headers: WS_HEADERS(2) });
        assert.equal(failRes.statusCode, 503, `Sub-loader "${branch}" DB error must fail closed with 503`);
        assert.equal(failRes.json().success, false);
        assert.equal(failRes.json().error, 'DB_UNAVAILABLE');
      } finally { await failApp.close(); }
    }
  });
});

describe('22. Phase E1 — Pin Dossier Bento UI, Keywords Drawer & Newborn Slide-Over Cutover', () => {
  it('renders Pin Dossier Bento UI (WAI-ARIA tabs, roving keyboard nav, zero Raw Telemetry JSON/affiliate_networks/Open in Discovery, Calm Slate dark tokens) and binds canonical payload with zero waterfalls', async () => {
    const pinHtml = getPinDetailPageHtml('900000001234');
    assert.ok(pinHtml.includes('role="tablist"') && pinHtml.includes('role="tab"') && pinHtml.includes('role="tabpanel"'));
    assert.ok(pinHtml.includes('data-testid="creator-db-metrics"'));
    assert.ok(pinHtml.includes('data-testid="pin-campaign-provenance"'));
    assert.ok(pinHtml.includes('tabindex="0"'), 'SVG chart hover points must be keyboard-focusable');
    assert.ok(pinHtml.includes('divide-x'), 'Overview telemetry strip must use integrated divide-x ribbon');
    assert.ok(pinHtml.includes('dark:bg-slate-900') && pinHtml.includes('dark:bg-slate-950'), 'Calm Slate dark tokens must be preserved');
    assert.equal(/Raw Telemetry JSON/i.test(pinHtml), false);
    assert.equal(/affiliate_networks/i.test(pinHtml), false);
    assert.equal(/Open in Discovery/i.test(pinHtml), false);

    const reqs = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('pin-details').code,
      factoryExpr: "window.pinDetailApp('900000001234')",
      pathname: '/pin/900000001234',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        reqs.push({ url: u, method, body: opts.body || null });
        if (u.startsWith('/api/related-pins/extract')) {
          return new Response(JSON.stringify({ success: true, dispatched: true }), { status: 202, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          success: true, pin_id: '900000001234', focused_keyword_id: null,
          watchlist: { is_watchlisted: true, item_id: 77 },
          creative: { title: 'Bread', is_linkless: true, domain_display: 'Uploaded by user', url_global_saves: null, save_count: 100, repin_count: 20 },
          seo: {},
          creator_summary: { username: 'artisan_baker', is_owned: true, is_watchlisted: true, watchlist_status: 'full_sweep' },
          domain_summary: { is_linkless: true, clean_domain: null, display_label: 'Uploaded by user', is_watchlisted: false, facts: null },
          dual_serp: { ranking_keywords: [] },
          trajectory: { order: 'desc', is_day1_baseline: true, anchor_date: '2026-12-06', daily_rows: [] },
          related_pins: { seed_status: 'not_seeded', nodes: [], reverse_edges: [] },
          campaigns: [], newborn_context: null
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });

    const app = rig.appInstance;
    assert.equal(app.activeTab, 'intelligence');
    let prevented = 0;
    const mkEvt = (key) => ({ key, preventDefault() { prevented++; } });
    app.onTabKeydown(mkEvt('ArrowRight'), 0);
    assert.equal(app.activeTab, 'ledger');
    app.onTabKeydown(mkEvt('End'), 1);
    assert.equal(app.activeTab, 'related');
    app.onTabKeydown(mkEvt('Home'), 3);
    assert.equal(app.activeTab, 'intelligence');
    assert.equal(prevented, 3);

    await app.loadDossier();
    assert.equal(reqs.filter((r) => r.url.startsWith('/api/pins/900000001234')).length, 1);
    assert.equal(reqs.some((r) => r.url.startsWith('/api/watchlist')), false);
    assert.equal(reqs.some((r) => r.url.startsWith('/api/urls/global-saves')), false, 'Linkless pin must never call /api/urls/global-saves');
    assert.equal(app.isWatchlisted, true);
    assert.equal(app.isCreatorWatchlisted, true);
    assert.equal(app.isDomainWatchlisted, false);

    await app.launchRelatedFleet();
    assert.ok(reqs.some((r) => r.url === '/api/related-pins/extract' && r.method === 'POST' && JSON.parse(r.body || '{}').pin_ids?.includes('900000001234')));
  });

  it('unifies Keywords Inspector Drawer and Newborn Slide-Over onto GET /api/pins/:pin_id with #20 key parity and zero banned grid-cols-3 gap-2', async () => {
    const kwHtml = getKeywordsPageHtml();
    assert.ok(kwHtml.includes('creative?.alt_text'));
    assert.ok(kwHtml.includes('creative?.share_count'));
    assert.ok(kwHtml.includes('creator_summary?.follower_count'));
    assert.ok(kwHtml.includes('domain_summary?.display_label'));
    assert.ok(kwHtml.includes('stroke-slate-500 dark:stroke-slate-400'));
    assert.equal(/title_alt_text|pillar_1_creator_context|\/api\/keywords\/pins\//i.test(kwHtml), false);

    const nbHtml = getNewbornPageHtml();
    assert.ok(nbHtml.includes('Full Dossier'));
    assert.ok(nbHtml.includes('domain_summary?.display_label'));
    assert.equal(/dossierData\.candidate\b|\/api\/newborn\/candidates\/\$\{/.test(nbHtml), false);
    assert.equal(/grid-cols-3\s+gap-2/.test(nbHtml), false, 'Newborn slide-over/modals must replace banned grid-cols-3 gap-2 with integrated divide-x ribbons');

    const nbReqs = [];
    const nbRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('newborn').code,
      factoryExpr: "newbornStudioApp('', 'candidates')",
      pathname: '/discover',
      fetchImpl: async (url) => {
        nbReqs.push(String(url));
        return new Response(JSON.stringify({
          success: true, pin_id: '900000001234', focused_keyword_id: null,
          watchlist: { is_watchlisted: false, item_id: null },
          creative: { title: 'Fresh Pin', created_at_pinterest: new Date(Date.now() - (5 * 86400000)).toISOString(), save_count: 150, repin_count: 40 },
          seo: {},
          creator_summary: { username: 'artisan_baker', is_owned: false },
          domain_summary: { is_linkless: true, display_label: 'Uploaded by user', clean_domain: null, is_watchlisted: false, facts: null },
          dual_serp: { ranking_keywords: [] },
          trajectory: { order: 'desc', is_day1_baseline: true, anchor_date: '2026-12-06', daily_rows: [] },
          related_pins: { seed_status: 'not_seeded', nodes: [], reverse_edges: [] },
          campaigns: [],
          newborn_context: { pin_id: '900000001234', stage: 'discovered', golden_score: 79.5, discovered_surfaces: ['pin_serp_capsules'] }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });

    const nbApp = nbRig.appInstance;
    await nbApp.openDossier('900000001234');
    assert.deepEqual(nbReqs, ['/api/pins/900000001234'], 'Newborn slide-over must fetch strictly unified GET /api/pins/:pin_id');
    assert.equal(nbApp.dossierData.domain_summary.display_label, 'Uploaded by user');
    assert.equal(nbApp.computePinAgeDays(nbApp.dossierData.creative.created_at_pinterest), 5);

    // Zero Auth/Guest bleed & zero fabricated #1/#100 ranks across dossier-builder, dossier-trajectory & math-trajectory
    const guestOnlyDossier = buildUnifiedDossier({
      cleanPinId: '900000001299',
      pin: { pin_id: '900000001299', title: 'Guest Pin', save_count: 50, is_hydrated: true, last_scraped_at: '2026-12-06T08:00:00.000Z' },
      serpRows: [
        { keyword_id: 21, keyword_name: 'guest displaced', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: 9, guest_last_seen_at: '2026-12-05T08:00:00.000Z', is_displaced: true, crawled_at: '2026-12-06T08:00:00.000Z' },
        { keyword_id: 22, keyword_name: 'dual displaced', rank_position: null, guest_rank_position: null, last_known_rank: 4, last_known_guest_rank: 8, is_displaced: true, crawled_at: '2026-12-06T08:00:00.000Z' },
        { keyword_id: 23, keyword_name: 'rankless displaced', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null, guest_last_seen_at: '2026-12-05T07:00:00.000Z', is_displaced: true, crawled_at: '2026-12-06T08:00:00.000Z' }
      ],
      trajectoryRows: [{ pin_id: '900000001299', snapshot_date: '2026-12-06', save_count: 50, is_hydrated: true }]
    });
    assert.equal(guestOnlyDossier.dual_serp.best_auth_rank, 4, 'best_auth_rank must reflect only Auth ranks (4), never Guest (9)');
    assert.equal(guestOnlyDossier.dual_serp.best_guest_rank, 8);
    const byId = new Map(guestOnlyDossier.dual_serp.ranking_keywords.map((k) => [k.keyword_id, k]));
    assert.deepEqual([byId.get(21).last_known_rank, byId.get(21).last_known_guest_rank, byId.get(21).displaced_origin], [null, 9, 'guest_only']);
    assert.deepEqual([byId.get(22).last_known_rank, byId.get(22).last_known_guest_rank, byId.get(22).displaced_origin], [4, 8, 'dual']);
    assert.deepEqual([byId.get(23).last_known_rank, byId.get(23).last_known_guest_rank, byId.get(23).displaced_origin], [null, null, 'guest_only']);
    const trajKws = new Map((guestOnlyDossier.trajectory.daily_rows[0]?.ranking_keywords || []).map((k) => [k.keyword_id, k]));
    assert.deepEqual([trajKws.get(21).last_known_rank, trajKws.get(21).last_known_guest_rank, trajKws.get(21).displaced_origin], [null, 9, 'guest_only']);
    assert.deepEqual([trajKws.get(23).last_known_rank, trajKws.get(23).last_known_guest_rank, trajKws.get(23).displaced_origin], [null, null, 'guest_only']);
    const pureGuestDossier = buildUnifiedDossier({
      cleanPinId: '900000001300',
      pin: { pin_id: '900000001300', title: 'Pure Guest', save_count: 10 },
      serpRows: [{ keyword_id: 24, keyword_name: 'pure guest', guest_rank_position: null, last_known_guest_rank: 7, is_displaced: true, crawled_at: '2026-12-06T08:00:00.000Z' }]
    });
    assert.equal(pureGuestDossier.dual_serp.best_auth_rank, null, 'Pure Guest pin best_auth_rank must be strictly null');
    const [r0, r1] = sanitizeDossierTrajectory({
      trajectory: { daily_rows: [{ snapshot_date: '2026-12-06', save_count: 10, ranking_keywords: [{ keyword_id: 30, keyword: 'no rank', is_displaced: true, last_known_rank: null, last_known_guest_rank: null }, { keyword_id: 31, keyword: 'guest only', is_displaced: true, last_known_rank: null, last_known_guest_rank: 11 }] }] }
    }).trajectory.daily_rows[0].ranking_keywords;
    assert.deepEqual([r0.last_known_rank, r0.last_known_guest_rank, r0.displaced_origin], [null, null, null], 'math-trajectory must NEVER fabricate ?? 1');
    assert.deepEqual([r1.last_known_rank, r1.last_known_guest_rank, r1.displaced_origin], [null, 11, 'guest_only'], 'math-trajectory must NEVER bleed guest into last_known_rank');
  });
});
