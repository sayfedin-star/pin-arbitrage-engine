/**
 * tests/56-w4-live-hotfix-regressions.test.mjs
 *
 * Wave 4 Live Staging Hotfix Behavioral Regressions (< 380 LOC, 0 node:fs):
 * - 56A [P0]: 2,000-term realistic fat-breadcrumb Campaign & Keyword Taxonomy payloads strictly < 125 KiB (< 150 KiB cap)
 * - 56B [P1]: 10M+ (10,000,001) ceiling delta suppression & SQL sort guard across Creators Radar, Account Studio, Watchlist, Pin Dossier & Pulse
 * - 56C [P2]: Pin Dossier 5-cell KPI ribbon anti-collision classes, SSR < 175 KiB budget & Alpine binding audit
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { PINTEREST_CEILING_VALUE, sanitizeCeilingDelta, sanitizeStoredCeilingDelta } from '../src/core/pinterest/index.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { getCampaignTaxonomyIntelligence } from '../src/modules/keywords/campaign-taxonomy-service.mjs';
import { getKeywordTaxonomyIntelligence } from '../src/modules/keywords/keyword-taxonomy-service.mjs';
import { listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import { getCompetitorDetail } from '../src/modules/creators/creator-detail-service.mjs';
import { formatWatchlistListItem } from '../src/modules/workspaces/watchlist-formatter.mjs';
import { buildCreatorSummaryPayload } from '../src/modules/pins/dossier-creator-context.mjs';
import { buildCreatorBreakouts } from '../src/modules/pulse/pulse-payload-sections.mjs';
import { evaluateTaxonomyPayload } from '../scripts/verify-live-readonly.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const L1_CATEGORIES = [
  'Food and Drink', 'Home Decor', 'Holidays and Events', 'Womens Fashion', 'DIY and Crafts',
  'Gardening', 'Beauty', 'Design', 'Art', 'Travel',
  'Health and Fitness', 'Weddings', 'Parenting', 'Photography', 'Architecture',
  'Animals', 'Technology', 'Quotes', 'Education', 'Finance',
  'Hair and Beauty', 'Mens Fashion', 'Sports', 'Entertainment', 'Tattoos'
];

function buildFatBreadcrumbTaxonomyFixtures(termCount = 2000) {
  const nowIso = '2026-12-11T08:00:00.000Z';
  const annotationRows = [];
  const pinMetrics = Array.from({ length: 600 }, (_, i) => ({
    pin_idx: i + 1,
    save_count: 250 + ((i * 37) % 12000),
    ws_vel: Number(((i % 65) * 1.3).toFixed(1)),
    title_slug: `holiday-baking-recipes-batch-${i}`,
    tag_slugs: [`fat-interest-term-${i % termCount}`, `fat-interest-term-${(i + 7) % termCount}`]
  }));

  for (let i = 0; i < termCount; i++) {
    const slug = `fat-interest-term-${i}`;
    const label = `Holiday Gourmet Interest Term ${i}`;
    const isMapped = i < Math.floor(termCount * 0.86);
    const isStandalone = isMapped && i % 23 === 0;
    const l1 = L1_CATEGORIES[i % L1_CATEGORIES.length];
    const l2 = `${l1} Subcategory Group ${i % 14}`;
    const l3 = `${l1} Deep Niche Cluster ${i % 9}`;
    const l4 = `${l1} Micro Style Branch ${i % 6}`;
    const seoBreadcrumbLinks = isMapped && !isStandalone
      ? [
          { name: l1, url: `https://www.pinterest.com/ideas/${l1.toLowerCase().replace(/\s+/g, '-')}/${900000 + (i % 25)}/`, id: String(900000 + (i % 25)) },
          { name: l2, url: `https://www.pinterest.com/ideas/${l2.toLowerCase().replace(/\s+/g, '-')}/${910000 + (i % 350)}/`, id: String(910000 + (i % 350)) },
          { name: l3, url: `https://www.pinterest.com/ideas/${l3.toLowerCase().replace(/\s+/g, '-')}/${920000 + (i % 600)}/`, id: String(920000 + (i % 600)) },
          { name: l4, url: `https://www.pinterest.com/ideas/${l4.toLowerCase().replace(/\s+/g, '-')}/${930000 + (i % 900)}/`, id: String(930000 + (i % 900)) },
          { name: label, url: `https://www.pinterest.com/ideas/${slug}/${940000 + i}/`, id: String(940000 + i) }
        ]
      : (isStandalone ? [{ name: label, url: `https://www.pinterest.com/ideas/${slug}/${940000 + i}/`, id: String(940000 + i) }] : []);

    annotationRows.push({
      slug,
      sample_tag: label,
      pin_count: 2 + (i % 45),
      pin_idxs: [(i % 600) + 1, ((i + 17) % 600) + 1, ((i + 53) % 600) + 1],
      kw_count: 1 + (i % 5),
      organic_serp_pins: 1 + (i % 12),
      newborn_pins: i % 4,
      related_pins: i % 6,
      creators_pins: i % 3 === 0 ? 2 : 0,
      promoted_ads_pins: i % 9 === 0 ? 1 : 0,
      total_saves: 1500 + (i * 19),
      avg_saves: 450 + (i % 900),
      velocity_sum: Number((((termCount - i) % 180) * 1.4).toFixed(1)),
      velocity_avg: Number(((i % 25) * 0.8).toFixed(1)),
      taxonomy_payload: isMapped
        ? {
            mapped: true,
            interest_id: String(940000 + i),
            name: label,
            canonical_url: `https://www.pinterest.com/ideas/${slug}/${940000 + i}/`,
            search_volume: 10000 + ((i * 7919) % 950000),
            seo_breadcrumb_links: seoBreadcrumbLinks
          }
        : (i % 2 === 0 ? { mapped: false, reason: 'http_404' } : null),
      taxonomy_updated_at: isMapped || i % 2 === 0 ? nowIso : null
    });
  }

  const pairRows = Array.from({ length: 40 }, (_, i) => ({
    slug_a: `fat-interest-term-${i}`,
    slug_b: `fat-interest-term-${i + 50}`,
    tag_a: `Holiday Gourmet Interest Term ${i}`,
    tag_b: `Holiday Gourmet Interest Term ${i + 50}`,
    fa: 14, fb: 12, total_n: 600, pin_count: 6 + (i % 9), kw_count: 2,
    total_saves: 4200, avg_saves: 700, velocity_sum: 85.4 - i, velocity_avg: 12.1
  }));

  const expansions = Array.from({ length: 30 }, (_, i) => ({
    id: 500 + i,
    seed_keyword_id: 23,
    seed_term: 'christmas cookies',
    term: `christmas cookies gourmet idea ${i}`,
    expanded_term: `christmas cookies gourmet idea ${i}`,
    display_label: `Christmas Cookies Gourmet Idea ${i}`,
    source_type: 'ideas_pivot',
    slug: `christmas-cookies-gourmet-idea-${i}`,
    search_volume: 45000 + (i * 3000),
    interest_id: String(980000 + i),
    idea_url: `https://www.pinterest.com/ideas/christmas-cookies-gourmet-idea-${i}/${980000 + i}/`,
    taxonomy_payload: {
      mapped: true,
      interest_id: String(980000 + i),
      search_volume: 45000 + (i * 3000),
      seo_breadcrumb_links: [
        { name: 'Food and Drink', url: 'https://www.pinterest.com/ideas/food-and-drink/900000/', id: '900000' },
        { name: 'Dessert', url: 'https://www.pinterest.com/ideas/dessert/910001/', id: '910001' },
        { name: 'Cookies', url: 'https://www.pinterest.com/ideas/cookies/920002/', id: '920002' }
      ]
    },
    taxonomy_updated_at: nowIso
  }));

  return { annotationRows, pinMetrics, pairRows, expansions };
}

function countHierarchyNodes(roots) {
  let count = 0;
  const walk = (nodes) => {
    for (const n of (Array.isArray(nodes) ? nodes : [])) {
      count += 1;
      if (Array.isArray(n.children)) walk(n.children);
    }
  };
  walk(roots);
  return count;
}

describe('56A. P0 Fat-Breadcrumb 2,000-Term Campaign & Keyword Taxonomy Wire Budget (< 125 KiB)', () => {
  it('keeps BOTH Campaign and Keyword Taxonomy responses strictly < 125 KiB with lean category_trees & explorer.rows', async () => {
    invalidateWorkspaceCaches(1);
    const { annotationRows, pinMetrics, pairRows, expansions } = buildFatBreadcrumbTaxonomyFixtures(2000);
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', icon: 'briefcase', is_default: true }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 2, workspace_id: 1, name: 'Christmas Baking', metadata: { taxonomy_last_synced_at: '2026-12-11T08:00:00.000Z' } }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7, taxonomy_scope_include_related: true } }];
      if (/AS organic_serp_count/i.test(q)) return [{ all_count: 600, organic_serp_count: 340, newborn_count: 90, related_count: 110, creators_count: 45, promoted_ads_count: 15, zero_annotation_pins_count: 18, total_unique_slugs: 2000 }];
      if (/SELECT ep\.pin_idx, ep\.save_count, ep\.ws_vel/i.test(q)) return pinMetrics;
      if (/FROM agg_tags ag/i.test(q)) return annotationRows;
      if (/JOIN capped_pt b/i.test(q)) return pairRows;
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) return [{ keyword_id: 23, term: 'christmas cookies', slug: 'christmas-cookies', search_volume: 500000, interest_id: '999001' }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 23, term: 'christmas cookies', canonical_keyword: 'christmas cookies', slug: 'christmas-cookies', search_volume: 500000, interest_id: '999001' }];
      if (/FROM keyword_expansions ke/i.test(q)) return expansions;
      return [];
    });

    const campPayload = await getCampaignTaxonomyIntelligence(sql, 2, { workspaceId: 1, surface: 'all', refresh: true });
    const kwPayload = await getKeywordTaxonomyIntelligence(sql, 23, { workspaceId: 1, surface: 'all', refresh: true });

    for (const [label, payload] of [['campaign', campPayload], ['keyword', kwPayload]]) {
      const json = JSON.stringify(payload);
      const bytes = Buffer.byteLength(json, 'utf8');
      assert.ok(bytes < 125 * 1024, `${label} 2,000-term fat-breadcrumb taxonomy (${(bytes / 1024).toFixed(2)} KiB) must stay strictly < 125 KiB`);
      assert.equal(evaluateTaxonomyPayload(payload, bytes).pass, true, `${label} must pass live < 150 KiB evaluator`);

      assert.ok(payload.category_trees.length > 0 && payload.category_trees.length <= 60);
      for (const ct of payload.category_trees) {
        assert.deepEqual(Object.keys(ct).sort(), ['annotation_count', 'category_tree', 'max_search_volume', 'pin_count', 'velocity_sum']);
        assert.equal('category_tree_links' in ct, false);
        assert.equal('sample_tags' in ct, false);
      }

      assert.equal(payload.explorer.rows.length, 25);
      for (const row of payload.explorer.rows) {
        assert.deepEqual(
          Object.keys(row).sort(),
          ['category_tree', 'daily_save_velocity', 'is_tracked_keyword', 'key', 'label', 'pin_count', 'search_volume', 'slug', 'source_type']
        );
        assert.equal('category_tree_links' in row, false);
        assert.equal('display_links' in row, false);
        assert.equal('surface_breakdown' in row, false);
        assert.equal('tags' in row, false);
      }

      const treeNodes = countHierarchyNodes(payload.tabs.hierarchy_tree.roots);
      assert.ok(treeNodes > 0 && treeNodes <= 120, `${label} hierarchy_tree nodes (${treeNodes}) must stay bounded <= 120`);
      assert.ok(payload.category_capsules.length >= L1_CATEGORIES.length, `${label} category_capsules must remain untruncated`);
    }

    // End-to-end HTTP route verification for BOTH endpoints
    const app = makeTestApp({ sql });
    try {
      const headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };
      const rCamp = await app.inject({ method: 'GET', url: '/api/folders/2/taxonomy?surface=all', headers });
      const rKw = await app.inject({ method: 'GET', url: '/api/keywords/23/taxonomy?surface=all', headers });
      assert.equal(rCamp.statusCode, 200);
      assert.equal(rKw.statusCode, 200);
      assert.ok(Buffer.byteLength(rCamp.body, 'utf8') < 125 * 1024);
      assert.ok(Buffer.byteLength(rKw.body, 'utf8') < 125 * 1024);
    } finally {
      invalidateWorkspaceCaches(1);
      await app.close();
    }
  });
});

describe('56B. P1 10M+ (10,000,001) Ceiling Spike Delta Suppression & SQL Sort Guard', () => {
  it('suppresses stored 10,000,001 ceiling deltas across pin-metrics, Creators Radar SQL/UI, Account Studio, Watchlist, Pin Dossier & Pulse', async () => {
    // 1. Core pure helpers
    assert.equal(sanitizeStoredCeilingDelta(PINTEREST_CEILING_VALUE, 1_899_719), 0);
    assert.equal(sanitizeStoredCeilingDelta(PINTEREST_CEILING_VALUE, -500_000), 0);
    assert.equal(sanitizeStoredCeilingDelta(PINTEREST_CEILING_VALUE + 500_000, 500_000), 0);
    assert.equal(sanitizeStoredCeilingDelta(9_500_000, -500_001), 0);
    assert.equal(sanitizeStoredCeilingDelta(12_500_000, 500_000), 500_000);
    assert.equal(sanitizeStoredCeilingDelta(850_000, 12_000), 12_000);
    assert.equal(sanitizeCeilingDelta(PINTEREST_CEILING_VALUE, 8_100_282), 0);
    assert.equal(sanitizeCeilingDelta(9_500_000, PINTEREST_CEILING_VALUE), 0);
    assert.equal(sanitizeCeilingDelta(12_500_000, 12_000_000), 500_000);

    // 2. listCompetitors formatting + SQL ORDER BY ceiling CASE guard (workspace-scoped, folder-scoped, unscoped)
    const ceilingCreatorRow = {
      id: 101,
      username: 'flower21214',
      display_name: 'Lisa Peters',
      monthly_reach: PINTEREST_CEILING_VALUE,
      delta_reach_24h: 1_899_719,
      reach_delta_7d: 2_400_000,
      profile_views: PINTEREST_CEILING_VALUE,
      delta_views_24h: 1_200_000,
      views_delta_7d: 1_800_000,
      total_pins: 1850,
      total_boards: 24,
      follower_count: 92000
    };
    const realGainerRow = {
      id: 102,
      username: 'genuine_gainer',
      display_name: 'Genuine Gainer',
      monthly_reach: 420_000,
      delta_reach_24h: 45_000,
      reach_delta_7d: 110_000,
      profile_views: 950_000,
      delta_views_24h: 62_000,
      views_delta_7d: 185_000,
      total_pins: 640,
      total_boards: 14,
      follower_count: 28000
    };

    const compSql = createMockSql((q) => {
      if (/FROM competitor_profiles|FROM folder_competitor_items/i.test(q)) {
        return [ceilingCreatorRow, realGainerRow];
      }
      return [];
    });

    for (const opts of [{ workspaceId: 1, folderId: 3 }, { workspaceId: 1 }, {}]) {
      compSql.calls.length = 0;
      const rows = await listCompetitors(compSql, opts);
      const qCall = compSql.calls.find((c) => /ORDER BY/i.test(c.sql));
      assert.ok(qCall, 'listCompetitors must emit ORDER BY query');
      assert.match(qCall.sql, /ORDER BY[\s\S]*CASE[\s\S]*monthly_reach\s*=\s*10000001/i, 'SQL ORDER BY must guard monthly_reach ceiling sentinel');
      assert.match(qCall.sql, /profile_views\s*=\s*10000001/i, 'SQL ORDER BY must guard profile_views ceiling sentinel');

      const flower = rows.find((r) => r.username === 'flower21214');
      const gainer = rows.find((r) => r.username === 'genuine_gainer');
      assert.deepEqual(
        [flower.delta_reach_24h, flower.reach_delta_7d, flower.delta_views_24h, flower.views_delta_7d],
        [0, 0, 0, 0],
        '10M+ ceiling creator must emit strictly 0 reach/views deltas'
      );
      assert.deepEqual(
        [gainer.delta_reach_24h, gainer.reach_delta_7d, gainer.delta_views_24h, gainer.views_delta_7d],
        [45_000, 110_000, 62_000, 185_000],
        'Genuine gainer deltas must remain intact'
      );
    }

    // 3. Creators Radar UI VM default 24h sort ranks genuine gainer #1 above 10M+ ceiling profile
    const dashRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('dashboard').code,
      factoryExpr: 'dashboardApp()',
      pathname: '/creators'
    });
    const dvm = dashRig.appInstance;
    const formattedList = await listCompetitors(compSql, { workspaceId: 1 });
    dvm.competitors = formattedList;
    assert.equal(dvm.filteredCompetitors[0].username, 'genuine_gainer', 'Genuine 24h gainer must sort #1 above 10M+ ceiling account');
    dvm.competitorFilter = 'surges';
    assert.deepEqual(Array.from(dvm.filteredCompetitors, (c) => c.username), ['genuine_gainer'], '10M+ ceiling account must not appear under 24h Surges');

    // 4. Account Studio detail service + monotonic snapshot deltas
    const detailSql = createMockSql((q) => {
      if (/FROM target cp/i.test(q)) return [{ ...ceilingCreatorRow, _ws_has_full_sweep: false, _ws_is_paused: false, _ws_watchlist_mode: 'not_watched' }];
      if (/FROM competitor_history_snapshots/i.test(q)) {
        return [
          { id: 1, competitor_id: 101, monthly_reach: 8_100_282, profile_views: 8_500_000, follower_count: 91000, total_pins: 1840, total_boards: 24, recorded_date: '2026-12-10' },
          { id: 2, competitor_id: 101, monthly_reach: PINTEREST_CEILING_VALUE, profile_views: PINTEREST_CEILING_VALUE, follower_count: 92000, total_pins: 1850, total_boards: 24, recorded_date: '2026-12-11' }
        ];
      }
      return [];
    });
    const detail = await getCompetitorDetail(detailSql, 'flower21214', { workspaceId: 1 });
    assert.deepEqual(
      [detail.profile.delta_reach_24h, detail.profile.reach_delta_7d, detail.profile.delta_views_24h, detail.profile.views_delta_7d, detail.deltas.reach.change, detail.deltas.views.change],
      [0, 0, 0, 0, 0, 0],
      'Account Studio detail must zero both stored profile deltas and snapshot-to-snapshot 10M+ ceiling jumps'
    );

    // 5. Watchlist formatter, Pin Dossier creator_summary & Pulse creatorBreakouts
    const wlItem = formatWatchlistListItem(
      {
        id: 5, workspace_id: 1, entity_type: 'creator', entity_key: 'flower21214', sweep_mode: 'metrics_only', is_paused: false,
        creator_monthly_reach: PINTEREST_CEILING_VALUE, creator_profile_views: PINTEREST_CEILING_VALUE,
        creator_delta_reach_24h: 1_899_719, creator_delta_views_24h: 1_200_000
      },
      1,
      { campaignsByPin: new Map(), campaignsByCreator: new Map(), campaignsByDomain: new Map() }
    );
    assert.deepEqual([wlItem.creator_delta_reach_24h, wlItem.creator_delta_views_24h], [0, 0]);

    const pinCreator = buildCreatorSummaryPayload({ creatorProfile: ceilingCreatorRow });
    assert.deepEqual([pinCreator.delta_reach_24h, pinCreator.delta_views_24h], [0, 0]);

    const { creatorBreakouts } = buildCreatorBreakouts({
      creatorBreakoutRows: [
        { ...ceilingCreatorRow, effective_delta_reach_24h: 1_899_719, effective_delta_views_24h: 1_200_000, driver_pins: [] },
        { ...realGainerRow, effective_delta_reach_24h: 45_000, effective_delta_views_24h: 62_000, driver_pins: [] }
      ],
      minAudience: 0
    });
    assert.deepEqual(creatorBreakouts.map((c) => c.username), ['genuine_gainer'], 'Pulse creatorBreakouts must suppress 10M+ ceiling spikes');
  });
});

describe('56C. P2 Pin Dossier 5-Cell KPI Ribbon Non-Collision & SSR Budget', () => {
  it('enforces min-w-0 overflow-hidden on all 5 cells, flex-wrap + non-conflicting responsive velocity scale, < 175 KiB SSR, and Alpine bindings', () => {
    const html = getPinDetailPageHtml('55450639164695590');
    const bytes = Buffer.byteLength(html, 'utf8');
    assert.ok(bytes < 175 * 1024, `/pin/:id SSR HTML (${(bytes / 1024).toFixed(2)} KiB) must stay strictly < 175 KiB (< 195 KiB hard cap)`);

    const ribbonMatch = html.match(/<div class="grid grid-cols-2 lg:grid-cols-5[\s\S]*?Total Engagement[\s\S]*?<\/div><\/div><\/div><\/div><\/div>/);
    assert.ok(ribbonMatch, 'Expected 5-cell telemetry ribbon block in Pin Dossier HTML');
    const ribbon = ribbonMatch[0];
    const guardedCells = ribbon.match(/flex flex-col justify-between min-w-0 overflow-hidden/g) || [];
    assert.equal(guardedCells.length, 5, 'All 5 KPI ribbon grid cells must carry min-w-0 overflow-hidden');
    assert.ok(ribbon.includes('flex flex-wrap items-baseline gap-1.5 min-w-0'), 'Velocity value + pill row must allow flex-wrap');
    assert.equal(ribbon.includes('class="text-2xl font-bold font-mono tabular-nums" :class='), false, 'Static text-2xl must not shadow conditional velocity pill size');
    assert.ok(ribbon.includes("text-lg xl:text-xl' : 'text-2xl text-slate-900 dark:text-slate-100'"), 'Velocity pill must use text-lg xl:text-xl while non-pill branch keeps text-2xl');

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('pin-details').code,
      factoryExpr: "pinDetailApp('55450639164695590')",
      pathname: '/pin/55450639164695590'
    });
    const vm = rig.appInstance;
    vm.dossier = {
      pin_id: '55450639164695590',
      creative: { title: 'High Velocity Pin', save_count: 142000, repin_count: 47082, daily_save_velocity: 1488.5, delta_saves_24h: 1489 },
      trajectory: {
        daily_rows: [
          { snapshot_date: '2026-12-11', save_count: 142000, repin_count: 47082, window_24h_velocity: 1488.5, window_24h_delta: 1489 },
          { snapshot_date: '2026-12-10', save_count: 140511, repin_count: 46500, daily_save_velocity: 1200 }
        ]
      },
      dual_serp: { ranking_keywords: [] },
      seo: { dominant_category_trees: [] },
      related_pins: []
    };
    assert.equal(vm.formatLive24hVelocity(), '+1488.5/d');
    assertAlpineTemplateBindings({
      html,
      appInstance: vm,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'pin-details-kpi-ribbon'
    });
  });
});
