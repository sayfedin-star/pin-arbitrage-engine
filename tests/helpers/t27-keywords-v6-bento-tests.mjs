/**
 * tests/helpers/t27-keywords-v6-bento-tests.mjs
 *
 * V6 Behavioral & SSR Regression Helper for Keyword SERP Studio (`/keywords`).
 * Zero filesystem reads (`node:fs` strictly absent), < 400 LOC.
 */

import assert from 'node:assert/strict';

import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getKeywordsPageHtml } from '../../src/ui/keywords/index.mjs';

function okJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

export function runKeywordsV6ShrinkageAndOverlayAssertions() {
  const rootHtml = getKeywordsPageHtml();
  const folderHtml = getKeywordsPageHtml('boho-lamp', '', '42');
  const rootBytes = Buffer.byteLength(rootHtml, 'utf8');
  const folderBytes = Buffer.byteLength(folderHtml, 'utf8');

  assert.ok(rootBytes < 245 * 1024, `root SSR HTML (${(rootBytes / 1024).toFixed(2)} KiB) must be < 245 KiB`);
  assert.ok(folderBytes < 245 * 1024, `folder SSR HTML (${(folderBytes / 1024).toFixed(2)} KiB) must be < 245 KiB`);

  for (const [label, html] of [['root', rootHtml], ['folder', folderHtml]]) {
    assert.equal(html.includes('keywords-dashboard-grid'), false, `[${label}] dead dashboard grid must be removed`);
    assert.equal(html.includes('dashboardViewMode'), false, `[${label}] unused dashboardViewMode toggle must be removed`);
    assert.ok(html.includes('<template x-if="annotationPopover.open && annotationPopover.tags.length > 0">'), `[${label}] annotationPopover must use template x-if`);
    assert.ok(html.includes(':style="{ left: annotationPopover.x + \'px\', top: annotationPopover.y + \'px\' }"'), `[${label}] annotationPopover must use object :style`);
    assert.ok(html.includes(':style="{ left: hoverPreview.x + \'px\', top: hoverPreview.y + \'px\' }"'), `[${label}] hoverPreview must use object :style`);
    assert.ok(html.includes('inline-flex items-center justify-center w-7 h-7'), `[${label}] action icons must use w-7 h-7 inline-flex`);
    assert.ok(html.includes('inline-flex items-center justify-center w-8 h-8'), `[${label}] header icons must use w-8 h-8 inline-flex`);
    assert.ok(html.includes('cachedTrajectorySvg.savesLine'), `[${label}] Pin Dossier drawer must read memoized cachedTrajectorySvg`);
    assert.ok(html.includes("setStudioTab('serp')") && html.includes("setStudioTab('promoted')") && html.includes("setStudioTab('intelligence')"), `[${label}] must render 3 consolidated studio tabs`);
    assert.ok(html.includes('SERP &amp; Newborn Matrix') && html.includes('Promoted Ads') && html.includes('Taxonomy &amp; Trend Intelligence'), `[${label}] must render 3-tab titles`);
    assert.equal(html.includes('Semantic Visual Signals'), false, `[${label}] retired Signals Bento must be removed`);
    assert.equal(html.includes('Co-Occurring Visual Power Pairs'), false, `[${label}] retired standalone Power Pairs wall must be removed`);
    assert.equal(html.includes('Guided Keywords:'), false, `[${label}] duplicated header Guided Keywords strip must be removed`);
    assert.equal(html.includes('growthPaceFilter'), false, `[${label}] redundant PACE (24h / All) toggle must be removed`);
    assert.equal(html.includes('copyPinBlueprint'), false, `[${label}] retired Blueprint action must be removed`);
    assert.ok(html.includes('Switch Keyword'), `[${label}] must render searchable Switch Keyword selector`);
    assert.ok(html.includes('extractSelectedPinsRelated()'), `[${label}] must render top bulk Extract Related Pins toolbar`);
    assert.ok(html.includes('triggerKeywordNewbornExtract()'), `[${label}] must render Extract Newborn Pins CTA inside Newborn scope`);
    assert.ok(html.includes('id="keyword-taxonomy-studio"'), `[${label}] must render unified Master-Detail Taxonomy Studio`);
    assert.ok(html.includes('Include Related Pins in Scope'), `[${label}] must render Include Related Pins in Scope toggle`);
    assert.ok(html.includes('Page-1 Freshness &amp; Saves Benchmarks'), `[${label}] must render Order A Row 5 Freshness & Benchmarks card`);
    assert.ok(html.includes('Domain &amp; Creator Dominance'), `[${label}] must render Order A Row 5 Dominance card`);
    // Popular Pins [B1..B4]: outer non-anchor <div> cards (0 nested <a>), times_seen Nx badge & #PinID vs Visual search link
    const popStart = html.indexOf('aria-label="Popular Pins"');
    const popEnd = html.indexOf('</section>', popStart);
    const popHtml = popStart !== -1 && popEnd !== -1 ? html.slice(popStart, popEnd) : '';
    assert.ok(popHtml.includes("p.times_seen + 'x'") && popHtml.includes('Visual &#8599;') && popHtml.includes("'#' + p.pin_id") && popHtml.includes('p.has_dossier === true'), `[${label}] Popular Pins must render Nx badge, Visual search & workspace-gated #PinID links`);
    assert.equal(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*<a\b/.test(popHtml), false, `[${label}] Popular Pins must have zero nested <a> tags`);
    assert.equal(html.includes('Top 100 Pins'), false, `[${label}] Keywords intake/fleet Top-N ceiling must not expose 100`);
  }

  const kwCode = getClientJsAsset('keywords').code;
  assert.equal(kwCode.includes('lucide.createIcons'), false, 'keywords bundle must not spam manual lucide.createIcons()');
  assert.equal(kwCode.includes('sidebarOpen'), false, 'keywords bundle must remove dead sidebarOpen state');
}

export async function runKeywordsV6RatioAndPopularPinsTests(createRig) {
  const reqs = [];
  const rig = createRig({
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const body = opts.body ? JSON.parse(opts.body) : null;
      reqs.push({ url: u, method: String(opts.method || 'GET').toUpperCase(), body });
      if (u === '/api/keywords/trends/refresh') {
        return okJson({
          success: true,
          data: {
            term: 'boho lamp',
            collage_images: [],
            popular_pins: [
              { pin_id: '900111222333', has_dossier: true, title: 'Rattan &amp; Lamp', image_url: 'https://i.pinimg.com/236x/11/22/33.jpg', domain: 'decor.example', saves: 840 },
              { id: '900444555666', title: 'Warm Pendant', image_url: 'https://i.pinimg.com/474x/44/55/66.jpg', pinner: { full_name: 'Studio Lamp' }, save_count: 510 },
              { pin_id: '900777888999', has_dossier: false, title: 'Cross WS Lamp', image_url: 'https://i.pinimg.com/474x/77/88/99.jpg', domain: 'other.example', saves: 220 }
            ]
          }
        });
      }
      if (u.startsWith('/api/pins/900111222333')) {
        return okJson({ success: true, pin_id: '900111222333', creative: { title: 'Rattan & Lamp', save_count: 840 } });
      }
      return okJson({ success: true });
    }
  });
  const kw = rig.appInstance;
  kw.activeFolderId = 42;
  kw.selectedKeyword = { id: 7, keyword: 'boho lamp', target_pin_count: 25 };

  // 1. serpMovementRatioLabel excludes guest_only pins (25 Auth + 1 guest_only => 25/25, never 26/25)
  const pins25AuthPlus1Guest = [
    ...Array.from({ length: 15 }, (_, i) => ({ pin_id: String(1000 + i), rank_position: i + 1, guest_rank_position: i + 1, serp_presence: 'dual' })),
    ...Array.from({ length: 10 }, (_, i) => ({ pin_id: String(2000 + i), rank_position: 16 + i, guest_rank_position: null, serp_presence: 'auth_only' })),
    { pin_id: '3001', rank_position: null, guest_rank_position: 4, serp_presence: 'guest_only' }
  ];
  kw.selectedKeywordDetails = { current_pins: pins25AuthPlus1Guest, unresolved_guest_pins: [{ image_signature: 'sig1' }] };
  assert.equal(kw.serpMovementRatioLabel, '25/25');
  assert.equal(kw.dualSerpSummary.guestGemsTotal, 2);

  kw.selectedKeywordDetails.dual_serp_stats = { dual_count: 15, auth_only_count: 10, guest_only_count: 1, guest_unresolved_total: 1 };
  assert.equal(kw.serpMovementRatioLabel, '25/25');

  // 2. Unified effectivePopularPins across popular_pins (empty collage_images), effective_popular_pins, and collage_images fallback
  await kw.fetchTrends('boho lamp', true);
  const trReq = reqs.find((r) => r.url === '/api/keywords/trends/refresh' && r.method === 'POST');
  assert.ok(trReq, 'fetchTrends(true) must POST /api/keywords/trends/refresh');
  assert.equal(trReq.body.keyword_id, 7);
  assert.equal(trReq.body.folder_id, 42);

  const pop = kw.effectivePopularPins;
  assert.equal(pop.length, 3);
  assert.equal(pop[0].pin_id, '900111222333', 'Popular Pins with workspace has_dossier=true opens internal /pin/:id dossier');
  assert.equal(pop[0].has_dossier, true);
  assert.equal(pop[0].hd_url, 'https://i.pinimg.com/736x/11/22/33.jpg');
  assert.equal(pop[1].hd_url, 'https://i.pinimg.com/736x/44/55/66.jpg');
  assert.equal(pop[0].pinterest_url, '/pin/900111222333');
  assert.deepEqual([pop[2].pin_id, pop[2].has_dossier, pop[2].pinterest_url], ['900777888999', false, 'https://www.pinterest.com/pin/900777888999/'], 'Cross-workspace Popular Pin must route externally (zero 404)');

  assert.equal(kw.popularPinsView, 'collage', 'Popular Pins default view must be collage');
  for (const mode of ['full', 'collage']) {
    kw.setPopularPinsView(mode);
    assert.equal(kw.popularPinsView, mode);
    assert.equal(kw.effectivePopularPins.length, 3);
  }

  assert.equal(kw.inspectPopularPin, undefined, 'Dead inspectPopularPin must be purged');
  assert.deepEqual([pop[0].key, pop[0].times_seen, pop[0].pinterest_url], ['url:https://i.pinimg.com/736x/11/22/33.jpg', null, '/pin/900111222333']);

  kw.trendsData = { term: 'boho lamp', popular_pins: [], collage_images: ['https://i.pinimg.com/236x/aa/bb/cc.jpg'] };
  assert.equal(kw.effectivePopularPins.length, 1);
  assert.equal(kw.effectivePopularPins[0].hd_url, 'https://i.pinimg.com/736x/aa/bb/cc.jpg');
  assert.equal(kw.effectivePopularPins[0].pin_id, '');
  assert.equal(kw.effectivePopularPins[0].pinterest_url, 'https://www.pinterest.com/search/pins/?q=boho%20lamp');

  // 3. Memoized cachedTrajectorySvg returns stable object reference across repeated reads
  kw.dossierData = {
    trajectory: {
      daily_rows: [
        { snapshot_date: '2026-12-01', save_count: 100, repin_count: 20 },
        { snapshot_date: '2026-12-02', save_count: 180, repin_count: 45 }
      ]
    }
  };
  const svg1 = kw.cachedTrajectorySvg;
  const svg2 = kw.cachedTrajectorySvg;
  assert.equal(svg1, svg2, 'cachedTrajectorySvg must memoize across repeated template evaluations');
  assert.equal(svg1.savesMax, 180);
  assert.equal(svg1.repinsMax, 45);
}

export async function runKeywordsV6NewbornTabTests(createRig) {
  const reqs = [];
  let extractStatus = 202;
  const deferredNewborn = [];
  let deferNextNewborn = false;

  const rig = createRig({
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      reqs.push({ url: u, method, body, signal: opts.signal });

      if (/^\/api\/keywords\/\d+\/newborn\?/.test(u) && method === 'GET') {
        if (deferNextNewborn) {
          const d = createDeferred();
          deferredNewborn.push(d);
          return d.promise;
        }
        return okJson({
          success: true,
          total: 2,
          window_counts: { today: 1, yesterday: 1, '7d': 2, all: 4 },
          stage_counts: { discovered: 3, watchlist: 1, promoted: 0, discarded: 0 },
          summary: { total_pins: 2, median_saves: 150, median_repins: null, median_age_days: 6, avg_daily_save_velocity: 12.5, watchlisted_count: 1, promoted_count: 0 },
          pins: [
            { pin_id: '777001', title: 'Fresh Lamp Idea', save_count: 150, repin_count: null, pin_age_days: 6, daily_save_velocity: 12.5, stage: 'discovered', first_surface: 'ideas_feeds', is_watchlisted: false }
          ]
        });
      }
      if (/^\/api\/keywords\/\d+\/newborn\/extract$/.test(u) && method === 'POST') {
        if (extractStatus === 503) return okJson({ success: false, error: 'GITHUB_TOKEN_MISSING', message: 'Automation credentials missing' }, 503);
        return okJson({ success: true, queued: true, execution_mode: 'fleet', run_id: 88 }, 202);
      }
      if (u.startsWith('/api/watchlist')) return okJson({ success: true });
      if (u.startsWith('/api/keywords/serp-compare')) return okJson({ success: true, keyword: { id: 22, keyword: 'other term' }, current_pins: [] });
      return okJson({ success: true, folders: [] });
    }
  });

  const kw = rig.appInstance;
  kw.activeFolderId = null; // Standalone mode!
  kw.selectedKeyword = { id: 15, keyword: 'boho lamp' };

  assert.equal(kw.openNewbornTab, undefined);
  assert.equal(kw.newbornTabCount, undefined);
  assert.equal(kw.setNewbornWindow, undefined);
  assert.equal(kw.toggleNewbornWatchlist, undefined);

  kw.setStudioTab('newborn');
  await kw.fetchKeywordNewborn({ resetOffset: true });
  assert.equal(kw.activeTab, 'serp', 'Newborn scope must live inside SERP & Newborn Matrix tab');
  assert.equal(kw.serpScope, 'newborn', 'setStudioTab(newborn) must activate integrated newborn scope');
  assert.ok(reqs.some((r) => r.url === '/api/keywords/15/newborn?window=all&stage=all&sort=recent&limit=150'));
  assert.equal(kw.newbornPins.length, 1);
  assert.equal(kw.newbornSummary.median_repins, null);
  assert.equal(kw.newbornScopedCount, 2);
  assert.equal(kw.formatNewbornSurface(kw.newbornPins[0]), 'Idea Page');

  kw.setNewbornAgeWindow('7d');
  assert.equal(kw.newbornAgeWindow, '7d');
  kw.setNewbornStageFilter('discovered');
  assert.equal(kw.newbornStageFilter, 'discovered');

  // Standalone Extract CTA (activeFolderId === null) -> 202 + 503 handling
  await kw.extractKeywordNewborn();
  const extReq = reqs.find((r) => r.url === '/api/keywords/15/newborn/extract' && r.method === 'POST');
  assert.ok(extReq);
  assert.equal(extReq.body.folder_id, null);
  assert.equal(kw.isExtractingNewborn, false);

  extractStatus = 503;
  await kw.extractKeywordNewborn();
  assert.equal(kw.isExtractingNewborn, false);

  assert.equal(Object.isFrozen(kw.newbornPins), true);
  assert.equal(Object.isFrozen(kw.newbornPins[0]), true);

  // Stale Newborn fetch aborted & discarded on keyword switch
  deferNextNewborn = true;
  const stalePromise = kw.fetchKeywordNewborn(true);
  await kw.selectKeyword({ id: 22, keyword: 'other term' }, false);
  assert.equal(kw.newbornPins.length, 0);
  deferredNewborn[0].resolve(okJson({ success: true, total: 9, pins: [{ pin_id: 'stale-99' }] }));
  await stalePromise;
  assert.equal(kw.newbornPins.length, 0, 'stale Newborn response after keyword switch must be discarded');
}

export function runKeywordsV6IntelBentoTests(createRig) {
  const kw = createRig().appInstance;
  assert.ok(['page1', 'active', 'top10'].includes(kw.intelScope));

  const now = Date.now();
  const daysAgo = (d) => new Date(now - (d * 86400000)).toISOString();
  kw.selectedKeywordDetails = {
    current_pins: [
      {
        pin_id: '1', rank_position: 1, save_count: 100, repin_count: null,
        created_at_pinterest: daysAgo(4), domain: 'craft.example', destination_url: 'https://craft.example/p1',
        creator_username: 'chef_anna', format: 'IDEA PIN', story_pin_data_id: '555',
        visual_annotations: ['Boho Decor', 'Rattan Lamp', 'Warm Glow']
      },
      {
        pin_id: '2', rank_position: 2, save_count: 300, repin_count: null,
        created_at_pinterest: daysAgo(20), domain: 'craft.example', destination_url: 'https://craft.example/p2',
        creator_username: 'chef_anna', format: 'VIDEO PIN',
        visual_annotations: ['Boho Decor', 'Rattan Lamp', 'Beef Brisket Recipes']
      },
      {
        pin_id: '3', rank_position: 3, save_count: 600, repin_count: null,
        created_at_pinterest: daysAgo(60), domain: 'uploaded by user', is_linkless: true,
        creator_username: 'maker_bob', story_pin_data: { pages: [{ blocks: [{}] }, { blocks: [{}] }] },
        visual_annotations: ['Boho Decor', 'Bedroom Lighting']
      },
      {
        pin_id: '4', rank_position: 4, save_count: 1000, repin_count: null,
        created_at_pinterest: daysAgo(420), domain: 'shop.example', destination_url: 'https://shop.example/item',
        creator_username: 'shop_co', format: 'PRODUCT CARD',
        visual_annotations: ['Bedroom Lighting']
      }
    ]
  };
  kw.displacedPins = [
    { pin_id: '9', is_displaced: true, save_count: 5000, repin_count: 2000, created_at_pinterest: daysAgo(500), domain: 'vault.example', visual_annotations: ['Vault Only'] }
  ];
  kw._recomputePinScopes();

  const intel1 = kw.serpIntelV6;
  assert.equal(intel1, kw.serpIntelV6, 'serpIntelV6 must be memoized across repeated getter accesses');

  // Module 1: Freshness buckets & <=30d penetration (pins 1 & 2 out of 4 => 50%)
  assert.equal(intel1.freshness.fresh30Count, 2);
  assert.equal(intel1.freshness.fresh30Pct, 50);
  assert.deepEqual(Array.from(intel1.freshness.buckets, (b) => b.count), [1, 1, 1, 0, 1]);

  // Module 2: Benchmarks (null-honest repins when all active repin_count are null)
  assert.equal(intel1.benchmarks.p1Floor, 100);
  assert.equal(intel1.benchmarks.medianSaves, 450);
  assert.equal(intel1.benchmarks.medianRepins, null);
  assert.equal(intel1.benchmarks.repinRatio, null);

  // Module 3: Direct-outbound pin #1 with bare story_pin_data_id & format='IDEA PIN' is NEVER misclassified as Idea Pin
  const fmtByKey = Object.fromEntries(intel1.formats.items.map((x) => [x.key, x.count]));
  assert.deepEqual(fmtByKey, { standard: 1, video: 1, product: 1, idea: 1 });
  assert.equal(intel1.formats.directOutboundPct, 75);
  assert.equal(intel1.formats.linklessPct, 25);

  // Module 4: Dominance + filterByCreator jumps to SERP Matrix & filters cleanly
  assert.equal(intel1.dominance.topDomains[0].domain, 'craft.example');
  assert.equal(intel1.dominance.topCreators[0].key, 'chef_anna');
  kw.activeTab = 'intelligence';
  kw.filterByCreator('chef_anna');
  assert.equal(kw.activeTab, 'serp');
  assert.equal(kw.activeCreatorFilter, 'chef_anna');
  assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id), ['1', '2']);
  kw.activeCreatorFilter = '';

  // Module 5: Unified Taxonomy Studio tabs (0 Colors tab) + visual tag Matrix filter (purged filterByVisualTagPair)
  assert.equal(kw.filterByVisualTagPair, undefined);
  kw.activeTab = 'intelligence';
  kw.filterByVisualTag('Rattan Lamp');
  assert.equal(kw.activeTab, 'serp');
  assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id), ['1', '2']);
  kw.activeVisualTagFilter = '';

  assert.deepEqual(Array.from(kw.taxStudioTabs, (t) => t.key), ['pairs', 'top', 'tree']);
  assert.equal(kw.taxStudioTabs.some((t) => /color/i.test(t.key) || /color/i.test(t.label)), false);
  assert.ok(intel1.signals.some((s) => s.tag === 'Boho Decor' && s.count === 3));

  // Scope switch to Full Catalog recomputes memoized bento including hydrated displaced repins
  kw.setIntelScope('all');
  assert.equal(kw.serpIntelV6.total, 5);
  assert.equal(kw.serpIntelV6.benchmarks.medianRepins, 2000);
  assert.equal(kw.serpIntelV6.benchmarks.p1Floor, 100);

  // P2 & Nit 1 regressions: www./clean_domain domain filter, HTML-entity creator full_name filter, and strict Page-1 Floor
  kw.selectedKeywordDetails = {
    current_pins: [
      { pin_id: '10', rank_position: 1, save_count: 250, domain: 'www.ChefBlog.com', metadata: { pinner: { full_name: 'Chef &amp; Co' } } },
      { pin_id: '11', rank_position: 2, save_count: 500, domain: '', clean_domain: 'other.example', metadata: { pinner: { username: 'baker_sam' } } }
    ]
  };
  kw.displacedPins = [{ pin_id: '12', is_displaced: true, save_count: 5, domain: 'old.example' }];
  kw._recomputePinScopes();
  kw.setIntelScope('all');
  assert.equal(kw.serpIntelV6.benchmarks.p1Floor, 250, 'Page-1 Floor must stay strictly Page-1 even when displaced pins have lower saves');

  const chefDomain = kw.serpIntelV6.dominance.topDomains.find((d) => d.domain === 'chefblog.com');
  assert.ok(chefDomain, 'Domain dominance must normalize www. prefix');
  kw.filterByDomain('www.ChefBlog.com');
  assert.equal(kw.activeDomainFilter, 'chefblog.com');
  assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id), ['10']);
  kw.filterByDomain('other.example');
  assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id), ['11']);
  kw.activeDomainFilter = '';

  const entCreator = kw.serpIntelV6.dominance.topCreators.find((c) => c.key === 'chef & co');
  assert.ok(entCreator, 'Creator dominance must decode HTML entities in full_name');
  kw.filterByCreator(entCreator.key);
  assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id), ['10']);
  kw.activeCreatorFilter = '';
}
