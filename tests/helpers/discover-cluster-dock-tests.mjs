/**
 * tests/helpers/discover-cluster-dock-tests.mjs
 *
 * Behavioral Alpine VM tests for Discovery Studio Tab 2 (`4-Source Cluster Builder`)
 * and the Auto-Hiding Single-Row Contextual Basket Command Bar (`#discover-launch-dock`).
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function buildSyntheticClusterKeywords(count = 332) {
  return Array.from({ length: count }, (_, i) => {
    const idx = i + 1;
    const isChicken = idx % 2 === 0;
    const isVegan = idx % 6 === 0;
    const label = isVegan
      ? `vegan chicken soup recipe ${idx}`
      : (isChicken ? `creamy chicken soup ${idx}` : `autumn squash stew ${idx}`);
    return {
      keyword: label,
      idea_url: idx % 3 === 0 ? `https://www.pinterest.com/ideas/soup-${idx}/${100000 + idx}/` : null,
      sources: idx % 3 === 0 ? ['trends_growing'] : ['typeahead'],
      has_taxonomy: idx % 4 === 0,
      volume: idx <= 5 ? 0 : (count - i) * 100,
      volume_enriched: idx > 5,
      cluster_score: count - i,
      weekly_change: idx % 5 === 0 ? 45 + idx : 10,
      monthly_change: 25 + (idx % 10),
      yearly_change: 60 + (idx % 20)
    };
  });
}

export async function runDiscoverClusterAndDockTests() {
  const cmdCode = getClientJsAsset('command-palette').code;
  const requests = [];
  let syntheticClusterKeywords = buildSyntheticClusterKeywords(332);

  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('newborn').code,
    factoryExpr: "newbornStudioApp('', 'cluster')",
    pathname: '/discover',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });

      if (u === '/api/newborn/cluster/build' && method === 'POST') {
        syntheticClusterKeywords = buildSyntheticClusterKeywords(332);
        return makeJsonRes({
          success: true,
          cluster: {
            id: 99,
            seed_keyword: body?.seed_keyword || 'soup',
            keyword_count: 332,
            enriched_count: 327,
            keywords: syntheticClusterKeywords
          }
        });
      }
      if (u === '/api/newborn/cluster/enrich' && method === 'POST') {
        const retries = new Set((body?.retry_keywords || []).map((k) => String(k).toLowerCase()));
        syntheticClusterKeywords = syntheticClusterKeywords.map((kw) => {
          if (retries.has(kw.keyword.toLowerCase())) {
            return { ...kw, volume: 42000, volume_enriched: true, has_taxonomy: true };
          }
          return kw;
        });
        return makeJsonRes({
          success: true,
          cluster: {
            id: 99,
            seed_keyword: 'soup',
            keyword_count: 332,
            enriched_count: syntheticClusterKeywords.filter((k) => k.volume_enriched).length,
            keywords: syntheticClusterKeywords
          }
        });
      }
      if (u === '/api/newborn/auto-run' && method === 'POST') {
        return makeJsonRes({ success: true, run_id: 707, run: { id: 707, status: 'completed' } }, 202);
      }
      if (u.startsWith('/api/newborn/runs/707')) {
        return makeJsonRes({ success: true, run: { id: 707, status: 'completed' } });
      }
      return makeJsonRes({ success: true, clusters: [], runs: [], candidates: [] });
    }
  });

  const vmApp = rig.appInstance;
  assert.ok(getNewbornPageHtml('', 'cluster').includes('formatKeywordSearchVolume(kw.volume)'), 'Cluster table must render search volume via formatKeywordSearchVolume');

  // 1. Cluster Builder: default 10 / page numbered pagination across 34 pages
  vmApp.clusterForm.seed_keyword = 'soup';
  vmApp.clusterForm.include_terms = 'chicken';
  vmApp.clusterForm.exclude_terms = 'keto';
  await vmApp.buildClusterNow();

  const clusterBuildReq = requests.find((r) => r.url === '/api/newborn/cluster/build' && r.method === 'POST');
  assert.ok(clusterBuildReq);
  assert.equal(clusterBuildReq.body.include_terms, 'chicken');
  assert.equal(clusterBuildReq.body.exclude_terms, 'keto');

  assert.equal(vmApp.clusterPage, 1);
  assert.equal(vmApp.clusterPageSize, 10, 'Cluster Builder must default to 10 / page');
  assert.equal(vmApp.getClusterTotalPages(), 34, '332 keywords at 10/page must span 34 pages');
  assert.equal(vmApp.getPaginatedClusterKeywords().length, 10);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 1–10 of 332');

  const p1Tokens = Array.from(vmApp.buildPaginationItems(1, 34), (t) => t.label);
  assert.deepEqual(p1Tokens, ['1', '2', '...', '34']);
  const p17Tokens = Array.from(vmApp.buildPaginationItems(17, 34), (t) => t.label);
  assert.deepEqual(p17Tokens, ['1', '...', '16', '17', '18', '...', '34']);

  vmApp.nextClusterPage();
  assert.equal(vmApp.clusterPage, 2);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 11–20 of 332');

  vmApp.setClusterPage(34);
  assert.equal(vmApp.getPaginatedClusterKeywords().length, 2);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 331–332 of 332');

  // 2. Canonical Cluster Rank orders volume > 0 first, so unenriched rows sit on pages 33-34; Enrich Page Vol sends retry_keywords for visible page's unenriched rows only
  vmApp.setClusterPage(1);
  assert.equal(vmApp.getClusterCurrentPagePendingKeywords().length, 0, 'Canonical Cluster Rank places volume-bearing rows on Page 1');
  vmApp.setClusterPage(33);
  const pendingPage33 = vmApp.getClusterCurrentPagePendingKeywords();
  assert.equal(pendingPage33.length, 3, 'Page 33 must detect 3 unenriched keywords');
  await vmApp.enrichCurrentClusterPageVolumes();
  const enrichReq = requests.find((r) => r.url === '/api/newborn/cluster/enrich' && r.method === 'POST');
  assert.ok(enrichReq, 'enrichCurrentClusterPageVolumes must POST /api/newborn/cluster/enrich');
  assert.equal(enrichReq.body.cluster_id, 99);
  assert.equal(enrichReq.body.retry_keywords.length, 3);
  assert.equal(vmApp.getClusterCurrentPagePendingKeywords().length, 0, 'Page 33 unenriched count must drop to 0 after enrichment');
  vmApp.setClusterPage(34);
  assert.equal(vmApp.getClusterCurrentPagePendingKeywords().length, 2, 'Page 34 must detect remaining 2 unenriched keywords');
  await vmApp.enrichCurrentClusterPageVolumes();
  assert.equal(vmApp.getClusterCurrentPagePendingKeywords().length, 0, 'Page 34 unenriched count must drop to 0 after enrichment');

  // 3. Clickable column sorting (asc/desc on Keyword, Search Volume, Taxonomy, 7d, 30d, 1y)
  vmApp.toggleClusterSort('keyword');
  assert.equal(vmApp.clusterFilters.sort, 'keyword');
  assert.equal(vmApp.clusterFilters.sortDir, 'asc');
  const firstAscKw = vmApp.getFilteredClusterKeywords()[0].keyword;
  assert.ok(firstAscKw.startsWith('autumn squash stew'));
  vmApp.toggleClusterSort('keyword');
  assert.equal(vmApp.clusterFilters.sortDir, 'desc');
  const firstDescKw = vmApp.getFilteredClusterKeywords()[0].keyword;
  assert.ok(firstDescKw.startsWith('vegan chicken soup'));

  vmApp.toggleClusterSort('volume');
  assert.equal(vmApp.clusterFilters.sortDir, 'desc');
  assert.equal(vmApp.getFilteredClusterKeywords()[0].volume, 42000);
  vmApp.toggleClusterSort('volume');
  assert.equal(vmApp.clusterFilters.sortDir, 'asc');
  assert.equal(vmApp.getFilteredClusterKeywords()[0].volume, 100);

  vmApp.toggleClusterSort('taxonomy');
  assert.equal(vmApp.getFilteredClusterKeywords()[0].has_taxonomy, true);
  vmApp.toggleClusterSort('weekly');
  assert.ok(vmApp.getFilteredClusterKeywords()[0].weekly_change >= 300);
  vmApp.toggleClusterSort('monthly');
  assert.equal(vmApp.getFilteredClusterKeywords()[0].monthly_change, 34);
  vmApp.toggleClusterSort('yearly');
  assert.equal(vmApp.getFilteredClusterKeywords()[0].yearly_change, 79);

  // 4. Filter reset, Include/Exclude chips, page size switching, and Select Page
  vmApp.setClusterPage(3);
  vmApp.clusterIncludeDraft = 'chicken';
  vmApp.addClusterIncludeTerms();
  assert.equal(vmApp.clusterPage, 1, 'Adding include chip must reset clusterPage to 1');
  assert.equal(vmApp.getFilteredClusterKeywords().length, 166);

  vmApp.clusterExcludeDraft = 'vegan';
  vmApp.addClusterExcludeTerms();
  assert.equal(vmApp.clusterPage, 1, 'Adding exclude chip must reset clusterPage to 1');
  assert.equal(vmApp.getFilteredClusterKeywords().length, 111);
  assert.equal(vmApp.getFilteredClusterKeywords().some((k) => k.keyword.includes('vegan')), false);

  vmApp.resetClusterFilters();
  assert.equal(vmApp.getFilteredClusterKeywords().length, 332);
  assert.equal(vmApp.clusterPage, 1);

  vmApp.setClusterPageSize(25);
  assert.equal(vmApp.clusterPageSize, 25);
  assert.equal(vmApp.getPaginatedClusterKeywords().length, 25);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 1–25 of 332');
  vmApp.setClusterPageSize(10);

  vmApp.clearBasket();
  vmApp.toggleSelectCurrentClusterPage();
  assert.equal(vmApp.selectedClusterKeywords.length, 10);
  assert.equal(vmApp.clusterBasket.length, 10);
  assert.equal(vmApp.areAllCurrentPageClusterKeywordsSelected(), true);
  vmApp.nextClusterPage();
  assert.equal(vmApp.areAllCurrentPageClusterKeywordsSelected(), false);
  vmApp.prevClusterPage();
  vmApp.toggleSelectCurrentClusterPage();
  assert.equal(vmApp.selectedClusterKeywords.length, 0);
  assert.equal(vmApp.clusterBasket.length, 0);

  // 5. Unified Sticky Top Basket Bar, Decoupled Per-Row + Campaign Modal & 500-kw Batch Cap
  assert.equal(vmApp.clusterBasket.length > 0 || vmApp.selectedPinIds.length > 0, false, 'Top basket bar starts empty');

  vmApp.addKeywordsToBasket(['chicken soup', 'beef stew']);
  assert.equal(vmApp.clusterBasket.length, 2, 'Top basket bar holds selected keywords');

  // Decoupled per-row + Campaign quick-add must NOT mutate clusterBasket and defaults New Campaign Name to Cluster Seed + Extract Newborn ON
  vmApp.openSingleKeywordCampaignModal('garlic bread');
  assert.deepEqual(Array.from(vmApp.clusterBasket), ['chicken soup', 'beef stew'], 'Per-row + Campaign must leave multi-select Basket untouched');
  assert.deepEqual(Array.from(vmApp.campaignModalKeywords), ['garlic bread']);
  assert.equal(vmApp.campaignModalFromBasket, false);
  assert.equal(vmApp.basketCampaignForm.newName, 'soup', 'New Campaign Name must default to active Cluster Seed');
  assert.equal(vmApp.basketCampaignForm.extractNewbornPins, true, 'Extract Newborn Pins must default to ON');
  vmApp.basketCampaignModalOpen = false;

  const bulk287 = Array.from({ length: 287 }, (_, i) => `soup keyword ${i + 1}`);
  vmApp.clearBasket();
  vmApp.addKeywordsToBasket(bulk287);
  assert.equal(vmApp.clusterBasket.length, 287);
  assert.equal(vmApp.basketTrayOpen, false);
  assert.equal(vmApp.basketExpanded, false);
  assert.equal(vmApp.getVisibleBasketKeywords().length, 10, 'Basket tray must render at most 10 chips by default');
  assert.equal(vmApp.clusterBasket.length - 10, 277);
  vmApp.basketTrayOpen = true;
  vmApp.revealMoreBasketChips(50);
  assert.equal(vmApp.getVisibleBasketKeywords().length, 60, 'P2-4 incremental reveal shows 10 + 50 = 60 chips');
  vmApp.revealMoreBasketChips(50);
  assert.equal(vmApp.getVisibleBasketKeywords().length, 110, 'P2-4 second reveal increments to 110 chips');
  vmApp.collapseBasketChips();
  assert.equal(vmApp.getVisibleBasketKeywords().length, 10);
  assert.equal(vmApp.runAutoCycleNow, undefined, 'Retired runAutoCycleNow must be absent');
  assert.equal(vmApp.dispatchFleetWorkflow, undefined, 'Retired dispatchFleetWorkflow must be absent');

  vmApp.clearBasket();
  assert.equal(vmApp.clusterBasket.length, 0);
  assert.equal(vmApp.selectedClusterKeywords.length, 0);
  assert.equal(vmApp.basketExpanded, false);
  assert.equal(vmApp.basketTrayOpen, false);
  assert.equal(vmApp.clusterBasket.length > 0 || vmApp.selectedPinIds.length > 0, false, 'Clear Basket must empty selection cleanly');
}
