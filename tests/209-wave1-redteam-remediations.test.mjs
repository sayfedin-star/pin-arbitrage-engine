/**
 * tests/209-wave1-redteam-remediations.test.mjs
 *
 * Wave 1 Red-Team Audit Remediation Offline Behavioral Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. [P0] Campaign Overview `'grace'` parity (`folders-crossover-pins`, `folders-crossover-query`,
 *     `folders-crossover-table`, `folders-client-dismiss` sorting & `can_remove_tracked === false`).
 *  2. [P1] Ad-starved cutoff & genuine `-end-` pagination (`evaluateSerpSideCompletion` + crawler persistence).
 *  3. [P1] Domain Dossier `'grace'` parity (`dossier-blueprint-aggregators`, `dossier-blueprint-matrices`,
 *     `domains-client-dossier-filters` & Hub templates via VM).
 *  4. [P1] `/pin/:id`, Keyword Drawer & Creator Studio `'grace'` rendering (`client-ledger`,
 *     `keywords-drawers`, `creators-profile-pins`, `creators-profile-boards`, `serp-grace-expr`).
 *  5. [P2] `popstate` campaign switch race (`folders-client-core` abort + seq bump + state reset + fetch).
 *  6. [P2] Promoted metadata gate, `clear-promoted` partial-budget cooldown & `/ct/` trailing-dot + fallback.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { buildNormalizedCatalogPins } from '../src/modules/keywords/folders-crossover-pins.mjs';
import { sliceFolderCrossoverResponse } from '../src/modules/keywords/folders-crossover-query.mjs';
import {
  computeDualSerpEvictionThresholds,
  evaluateSerpSideCompletion,
  buildDualSerpMetadataAndStatus
} from '../src/modules/keywords/serp-crawler-dual.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import { persistGuestSerpAndUnresolvedTx } from '../src/modules/keywords/serp-guest-store.mjs';
import { cleanPromotedDestinationUrl, extractPromotedPinRecord } from '../src/modules/keywords/displaced-helpers.mjs';
import { consolidateDomainPins } from '../src/modules/domains/dossier-blueprint-aggregators.mjs';
import { buildMoneyUrlsAndFinalizePins, buildKeywordMonopolyMatrix } from '../src/modules/domains/dossier-blueprint-matrices.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getFoldersCrossoverTableHtml } from '../src/ui/folders/folders-crossover-table.mjs';
import { getDomainsStudioHubPinsKeywordsHtml } from '../src/ui/domains/domains-studio-hub-pins-keywords.mjs';
import { getDomainsStudioHubArticlesHtml } from '../src/ui/domains/domains-studio-hub-articles.mjs';
import { getKeywordDrawersAndModalsHtml } from '../src/ui/keywords-drawers.mjs';
import { renderCreatorsProfilePins } from '../src/ui/dashboard/creators-profile-pins.mjs';
import { renderCreatorsProfileUrls } from '../src/ui/dashboard/creators-profile-boards.mjs';
import { gracePredExpr, graceLabelExpr, vaultLabelExpr } from '../src/ui/shared/serp-grace-expr.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { createMockSql, makeTestApp, makeWsHeaders, TWO_WORKSPACES_FIXTURE } from './helpers/mock-harness.mjs';

const decodeAttr = (s) => String(s || '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const evalExpr = (expr, scope) => vm.runInNewContext(`(${decodeAttr(expr)})`, scope);
const extractAttrs = (html, regex) => Array.from(html.matchAll(regex), (m) => m[1]);
const bootRig = (asset, factoryExpr, pathname) => instantiateStudioWithShell({
  shellCode: PAE_SHELL_TEXT,
  cmdCode: getClientJsAsset('command-palette').code,
  studioCode: getClientJsAsset(asset).code,
  factoryExpr,
  pathname
});

describe('209.1 [P0] Campaign Overview grace Parity & Zero Premature Dismissal', () => {
  it('preserves grace rankings, min_rank, overlap_count, has_active_rank=true, can_remove_tracked=false & active>grace>displaced sort', () => {
    const folder = { id: 10, name: 'Oak Desks', created_at: '2026-12-01T00:00:00Z' };
    const folderKeywords = [{ id: 101, keyword: 'oak desk' }, { id: 102, keyword: 'walnut desk' }, { id: 103, keyword: 'linen desk' }];
    const { allPins } = buildNormalizedCatalogPins({
      folder,
      folderKeywords,
      totalKeywords: 3,
      pinRows: [
        {
          pin_id: '900000000001', title: 'Grace Tracked Newborn Pin', domain: 'shop.example', save_count: 420,
          is_tracked_pin: true, is_newborn_tracked: true, tracked_sources: ['newborn'], surfaces: ['active_serp', 'newborn'],
          rankings: [{ keyword_id: 101, keyword: 'oak desk', rank_position: null, guest_rank_position: null, last_known_rank: 5, serp_presence: 'grace', is_displaced: false }]
        },
        {
          pin_id: '900000000002', title: 'Mixed Rank Tiers Pin', domain: 'shop.example', save_count: 500,
          rankings: [
            { keyword_id: 103, keyword: 'linen desk', rank_position: null, last_known_rank: 1, serp_presence: 'displaced', is_displaced: true },
            { keyword_id: 102, keyword: 'walnut desk', rank_position: null, last_known_rank: 5, serp_presence: 'grace', is_displaced: false },
            { keyword_id: 101, keyword: 'oak desk', rank_position: 9, last_known_rank: 9, serp_presence: 'auth_only', is_displaced: false }
          ]
        },
        {
          pin_id: '900000000003', title: 'Scalar Grace Row', keyword_id: 101, keyword_text: 'oak desk',
          rank_position: null, guest_rank_position: null, last_known_rank: 7, serp_presence: 'grace', is_displaced: false,
          is_tracked_pin: true, tracked_sources: ['manual']
        }
      ],
      displacedRows: [
        {
          pin_id: '900000000004', title: 'Truly Displaced Tracked Pin', is_tracked_pin: true, tracked_sources: ['newborn'],
          rankings: [{ keyword_id: 101, keyword: 'oak desk', rank_position: null, guest_rank_position: null, last_known_rank: 5, serp_presence: 'displaced', is_displaced: true }]
        }
      ],
      repinWindowRows: [],
      todayUtcDate: '2026-12-24'
    });

    const pGrace = allPins.find((p) => p.pin_id === '900000000001');
    const pMixed = allPins.find((p) => p.pin_id === '900000000002');
    const pScalar = allPins.find((p) => p.pin_id === '900000000003');
    const pDisp = allPins.find((p) => p.pin_id === '900000000004');
    assert.deepEqual([pGrace.rankings.length, pGrace.rankings[0].serp_presence, pGrace.rankings[0].last_known_rank, pGrace.rankings[0].is_displaced], [1, 'grace', 5, false]);
    assert.deepEqual([pGrace.min_rank, pGrace.overlap_count, pGrace.has_active_rank, pGrace.can_remove_tracked], [5, 1, true, false]);
    assert.deepEqual([pScalar.min_rank, pScalar.overlap_count, pScalar.has_active_rank, pScalar.can_remove_tracked], [7, 1, true, false]);
    assert.deepEqual([pDisp.has_active_rank, pDisp.has_vault_rank, pDisp.can_remove_tracked], [false, true, true]);
    assert.deepEqual(pMixed.rankings.map((r) => r.serp_presence), ['auth_only', 'grace', 'displaced']);

    // Lean wire projection retains grace fields & keeps can_remove_tracked off wire
    const wire = sliceFolderCrossoverResponse({ folder, summary: {}, all_pins: allPins, _sql_filtered_total: allPins.length }, { page: 1, pageSize: 10 });
    const wGrace = wire.all_pins.find((p) => p.pin_id === '900000000001');
    assert.deepEqual(wGrace.rankings, [{ keyword_id: 101, keyword: 'oak desk', serp_presence: 'grace', last_known_rank: 5 }]);
    assert.deepEqual([wGrace.min_rank, wGrace.overlap_count, wGrace.has_active_rank, Boolean(wGrace.can_remove_tracked)], [5, 1, true, false]);

    // Rendered Overview markup expressions + foldersApp client helpers
    const tableHtml = getFoldersCrossoverTableHtml();
    const rkLoopMatch = tableHtml.match(/<template x-for="rk in[\s\S]*?<\/template>/);
    assert.ok(rkLoopMatch, 'Overview table must render rk loop');
    const spanAttrs = Array.from(rkLoopMatch[0].matchAll(/<span\s+x-show="([^"]+)"[^>]*x-text="([^"]+)"/g));
    assert.equal(spanAttrs.length, 3);

    const rig = bootRig('folders', "foldersApp('10', 'crossover')", '/campaigns/10');
    const graceRk = { keyword: 'oak desk', is_displaced: false, serp_presence: 'grace', rank_position: null, guest_rank_position: null, last_known_rank: 5 };
    const dispRk = { keyword: 'oak desk', is_displaced: true, serp_presence: 'displaced', rank_position: null, guest_rank_position: null, last_known_rank: 5, displaced_origin: 'auth_only' };
    const activeRk = { keyword: 'oak desk', is_displaced: false, serp_presence: 'auth_only', rank_position: 2, guest_rank_position: null, last_known_rank: 2 };
    assert.deepEqual(spanAttrs.map(([, sh]) => Boolean(evalExpr(sh, { window: rig.win, rk: graceRk }))), [false, true, false]);
    assert.equal(evalExpr(spanAttrs[1][2], { window: rig.win, rk: graceRk }), 'Holding · Last #5');
    assert.deepEqual(spanAttrs.map(([, sh]) => Boolean(evalExpr(sh, { window: rig.win, rk: dispRk }))), [false, false, true]);
    assert.equal(evalExpr(spanAttrs[2][2], { window: rig.win, rk: dispRk }), 'Was Auth #5');
    assert.deepEqual(spanAttrs.map(([, sh]) => Boolean(evalExpr(sh, { window: rig.win, rk: activeRk }))), [true, false, false]);
    assert.equal(evalExpr(spanAttrs[0][2], { window: rig.win, rk: activeRk }), '#2');

    const sorted = Array.from(rig.appInstance.getSortedPinRankings({ rankings: [dispRk, graceRk, activeRk] }));
    assert.deepEqual(sorted.map((r) => r.serp_presence), ['auth_only', 'grace', 'displaced']);
    assert.equal(rig.appInstance.canRemoveCampaignPin(wGrace), false, 'Grace tracked pin must never render × dismiss button');
  });
});

describe('209.2 [P1] Ad-Starved Cutoff & Genuine -end- Pagination (evaluateSerpSideCompletion + Crawler Flows)', () => {
  it('commits Case A (ad-starved hasMore) & Case B (genuine -end-) with crawlStatus=ok while preserving fail-closed guards', async () => {
    assert.deepEqual(
      computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 25, priorGuestCount: 25 }),
      { expectedCount: 25, minRequiredForEviction: 17, expectedGuestCount: 25, guestMinRequiredForEviction: 17 }
    );
    const metaBase = {
      keywordRow: { metadata: {} }, authPassAttempted: true, authPassSucceeded: true,
      guestPassSucceeded: true, runGuestPass: true, authFetchRes: { authExpired: false },
      crawledCount: 14, guestResolution: { resolvedGuestPins: [], unresolvedGuestPins: [] },
      totalGuestObserved: 14, guestIncomplete: false,
      climbedCount: 1, droppedCount: 0, stableCount: 13, newEntryCount: 0, droppedOutList: []
    };

    // Case A: prior=25, organic=14, hasMore=true, promoted=11, httpAbort=false
    const caseA = evaluateSerpSideCompletion({
      passSucceeded: true, organicCount: 14, maxObservedRank: 14, effectiveTarget: 25,
      priorCount: 25, expectedCount: 25, minRequiredForEviction: 17,
      hasMore: true, paginationAbortedByHttp: false, promotedObservedCount: 11
    });
    assert.deepEqual([caseA.isSuspectedIncomplete, caseA.canCommit, caseA.cutoffTruncated, caseA.effectiveMinRequired], [false, true, true, 5]);
    assert.equal(buildDualSerpMetadataAndStatus({ ...metaBase, totalPromotedObserved: 11, capturePromotedAds: true, isSuspectedIncompleteCrawl: caseA.isSuspectedIncomplete }).crawlStatus, 'ok');

    // Case B: prior=25, organic=14, hasMore=false, promoted=0, httpAbort=false
    const caseB = evaluateSerpSideCompletion({
      passSucceeded: true, organicCount: 14, maxObservedRank: 14, effectiveTarget: 25,
      priorCount: 25, expectedCount: 25, minRequiredForEviction: 17,
      hasMore: false, paginationAbortedByHttp: false, promotedObservedCount: 0
    });
    assert.deepEqual([caseB.isSuspectedIncomplete, caseB.canCommit, caseB.cutoffTruncated, caseB.effectiveMinRequired], [false, true, false, 10]);
    assert.equal(buildDualSerpMetadataAndStatus({ ...metaBase, totalPromotedObserved: 0, capturePromotedAds: false, isSuspectedIncompleteCrawl: caseB.isSuspectedIncomplete }).crawlStatus, 'ok');

    // Fail-closed cases: httpAbort, organic=3 (<5), non-ad hasMore=true, and catastrophic 25->6 0-ad -end- drop
    for (const [label, opts] of [
      ['httpAbort=true', { organicCount: 18, hasMore: true, promotedObservedCount: 11, paginationAbortedByHttp: true }],
      ['organic=3 < coldFloor', { organicCount: 3, hasMore: false, promotedObservedCount: 20, paginationAbortedByHttp: false }],
      ['non-ad hasMore=true', { organicCount: 14, hasMore: true, promotedObservedCount: 0, paginationAbortedByHttp: false }],
      ['25->6 0-ad -end- drop', { organicCount: 6, hasMore: false, promotedObservedCount: 0, paginationAbortedByHttp: false }]
    ]) {
      const r = evaluateSerpSideCompletion({
        passSucceeded: true, effectiveTarget: 25, priorCount: 25, expectedCount: 25, minRequiredForEviction: 17,
        maxObservedRank: opts.organicCount, ...opts
      });
      assert.deepEqual([r.isSuspectedIncomplete, r.canCommit], [true, false], `Fail-closed violated for ${label}`);
    }

    // Crawler persistence flows commit Case A with <=14 cutoff shield & Case B without cutoff guard
    const pins14 = Array.from({ length: 14 }, (_, i) => ({
      pin_id: String(900000000100 + i), rank_position: i + 1, image_signature: `${String(i).padStart(2, '0')}${'a'.repeat(30)}`
    }));
    const sqlCaseA = createMockSql(() => []);
    await persistSerpTransaction(sqlCaseA, {
      kid: 31, effectiveWorkspaceId: 2, keywordRow: { id: 31, keyword: 'oak desk' },
      authPassRan: true, guestPassRan: false, preparedPins: pins14, hubSerpPayload: pins14,
      isSuspectedIncompleteCrawl: caseA.isSuspectedIncomplete, minRequiredForEviction: caseA.effectiveMinRequired,
      authMaxObservedRank: 14, authCutoffTruncated: caseA.cutoffTruncated,
      effectiveToken: '00000000-0000-4000-8000-000000000209', newbornCaptureEnabled: false
    });
    const evA = sqlCaseA.calls.find((c) => /UPDATE keyword_serp_positions SET[\s\S]*missed_auth_days/i.test(c.sql));
    assert.ok(evA && /COALESCE\(ksp_ev\.rank_position,\s*ksp_ev\.last_known_rank,\s*0\)\s*<=\s*\$\d+/i.test(evA.sql) && evA.values.includes(14));

    const guestCaseB = createMockSql(() => []);
    await persistGuestSerpAndUnresolvedTx(guestCaseB, {
      workspaceId: 2, keywordId: 31,
      resolvedGuestPins: pins14.map((p) => ({ pin_id: p.pin_id, guest_rank_position: p.rank_position })),
      unresolvedGuestPins: [], minRequiredForEviction: caseB.effectiveMinRequired,
      guestIncomplete: caseB.isSuspectedIncomplete, maxObservedRank: 14, cutoffTruncated: caseB.cutoffTruncated
    });
    const evB = guestCaseB.calls.find((c) => /UPDATE keyword_serp_positions SET[\s\S]*missed_guest_days/i.test(c.sql));
    assert.ok(evB && !/COALESCE\(ksp_ev\.guest_rank_position,\s*ksp_ev\.last_known_guest_rank,\s*0\)\s*<=\s*\$\d+/i.test(evB.sql));
  });
});

describe('209.3 [P1] Domain Dossier grace Parity (Aggregators, Matrices, Filters & Hub Templates)', () => {
  it('keeps grace pins out of Vault/displaced_slots, under active filter (zero limbo) & renders Holding · Last #6', () => {
    const serpPins = [
      { pin_id: '900000000201', keyword_id: 21, keyword_name: 'oak desk', keyword_slug: 'oak-desk', title: 'Grace Domain Pin', destination_url: 'https://decor.example/oak-desk', saves: 600, rank_position: null, guest_rank_position: null, last_known_rank: 6, serp_presence: 'grace', is_displaced: false },
      { pin_id: '900000000202', keyword_id: 21, keyword_name: 'oak desk', keyword_slug: 'oak-desk', title: 'Displaced Domain Pin', destination_url: 'https://decor.example/oak-old', saves: 300, rank_position: null, guest_rank_position: null, last_known_rank: 6, serp_presence: 'displaced', is_displaced: true },
      { pin_id: '900000000201', keyword_id: 22, keyword_name: 'walnut table', keyword_slug: 'walnut-table', title: 'Grace Domain Pin', destination_url: 'https://decor.example/oak-desk', saves: 600, rank_position: null, guest_rank_position: null, last_known_rank: 6, serp_presence: 'grace', is_displaced: false }
    ];
    const { pinsMap, keywordMatrixMap, accountsMap } = consolidateDomainPins({ serpPins, umpPins: [], kId: null, isOrganicVault: false });
    const { allPins, moneyUrls } = buildMoneyUrlsAndFinalizePins({ pinsMap, accountsMap, cleanDomain: 'decor.example', isOrganicVault: false });
    const kwMatrix = buildKeywordMonopolyMatrix(keywordMatrixMap, { pinsMap });

    const pGrace = allPins.find((p) => p.pin_id === '900000000201');
    const pDisp = allPins.find((p) => p.pin_id === '900000000202');
    assert.deepEqual([pGrace.is_grace, pGrace.is_displaced, pGrace.serp_presence, pGrace.best_rank, pGrace.best_grace_rank, pGrace.best_vault_rank, pGrace.displaced_origin], [true, false, 'grace', null, 6, null, null]);
    assert.deepEqual([pDisp.is_grace, pDisp.is_displaced, pDisp.best_vault_rank, pDisp.displaced_origin], [false, true, 6, 'auth_only']);

    const kwMixed = kwMatrix.find((k) => k.keyword_id === 21);
    const kwGraceOnly = kwMatrix.find((k) => k.keyword_id === 22);
    assert.deepEqual([kwMixed.active_slots, kwMixed.grace_slots, kwMixed.displaced_slots, kwMixed.grace_ranks, kwMixed.vault_ranks], [0, 1, 1, [6], [6]]);
    assert.deepEqual([kwGraceOnly.active_slots, kwGraceOnly.grace_slots, kwGraceOnly.displaced_slots, kwGraceOnly.best_vault_rank, kwGraceOnly.vault_ranks], [0, 1, 0, null, []]);
    const artGrace = moneyUrls.find((u) => u.clean_slug === '/oak-desk');
    assert.deepEqual([artGrace.active_pins_count, artGrace.vault_pins_count, artGrace.best_grace_rank, artGrace.best_vault_rank], [0, 0, 6, null]);

    // Domains Client Dossier Filters VM: grace appears under 'active', NOT 'displaced'
    const vmDom = bootRig('domains', "domainsApp('decor.example', '')", '/domains/decor.example').appInstance;
    vmDom.dossierData = {
      summary: { is_organic_vault: false },
      ranked_pins: allPins,
      money_urls: moneyUrls.map((u) => ({ ...u, pins: allPins.filter((p) => u.pin_ids.includes(p.pin_id)) })),
      keyword_monopoly: kwMatrix.map((k) => ({ ...k, slots: k.slot_refs }))
    };

    vmDom.dossierStatusFilter = 'active';
    assert.deepEqual(Array.from(vmDom.filteredDossierPins(), (p) => p.pin_id), ['900000000201']);
    assert.deepEqual(Array.from(vmDom.filteredDossierKeywords(), (k) => k.keyword_id).sort(), [21, 22]);
    assert.deepEqual(Array.from(vmDom.filteredDossierArticles(), (a) => a.clean_slug), ['/oak-desk']);

    vmDom.dossierStatusFilter = 'displaced';
    assert.deepEqual(Array.from(vmDom.filteredDossierPins(), (p) => p.pin_id), ['900000000202']);
    assert.deepEqual(Array.from(vmDom.filteredDossierKeywords(), (k) => k.keyword_id), [21]);
    assert.deepEqual(Array.from(vmDom.filteredDossierArticles(), (a) => a.clean_slug), ['/oak-old']);

    // Evaluate rendered Domain Hub templates (`By-Pin`, `By-Keyword`, `By-Article`) in VM
    const pkHtml = getDomainsStudioHubPinsKeywordsHtml();
    const appExpr = extractAttrs(pkHtml, /<span x-text="([^"]*app\.is_displaced[^"]*)" class="font-bold">/g)[0];
    const slotExpr = extractAttrs(pkHtml, /<span x-text="([^"]*slot\.is_displaced[^"]*)"><\/span>/g)[0];
    const saGrace = pGrace.serp_appearances[0];
    const saDisp = pDisp.serp_appearances[0];
    assert.equal(evalExpr(appExpr, { app: saGrace }), 'Holding · Last #6');
    assert.equal(evalExpr(appExpr, { app: saDisp }), 'Was Auth #6');
    assert.equal(evalExpr(slotExpr, { slot: kwMixed.slot_refs[0] }), 'Holding · Last #6');
    assert.equal(evalExpr(slotExpr, { slot: kwMixed.slot_refs[1] }), 'Was Auth #6');

    const artHtml = getDomainsStudioHubArticlesHtml();
    const artPinRankExpr = extractAttrs(artHtml, /<span class="font-bold pae-text" x-text="([^"]*p\.best_rank[^"]*)"><\/span>/g)[0];
    const artSaExpr = extractAttrs(artHtml, /<span class="font-bold" x-text="([^"]*sa\.is_displaced[^"]*)"><\/span>/g)[0];
    assert.equal(evalExpr(artPinRankExpr, { p: pGrace }), 'Holding · Last #6');
    assert.equal(evalExpr(artPinRankExpr, { p: pDisp }), 'Was Auth #6');
    assert.equal(evalExpr(artSaExpr, { sa: saGrace }), 'Holding · Last #6');
    assert.equal(evalExpr(artSaExpr, { sa: saDisp }), 'Was Auth #6');
  });
});

describe('209.4 [P1] /pin/:id, Keyword Drawer & Creator Studio grace Rendering', () => {
  it('renders Holding · Last #N across pin-details ledger, keywords drawer, creator studio & serp-grace-expr', () => {
    const graceKw = { keyword_id: 31, keyword: 'linen lamp', serp_presence: 'grace', is_displaced: false, rank_position: null, guest_rank_position: null, last_known_rank: 6, last_known_guest_rank: null };
    const dispKw = { keyword_id: 32, keyword: 'linen lamp', serp_presence: 'displaced', is_displaced: true, rank_position: null, guest_rank_position: null, last_known_rank: 6, last_known_guest_rank: null, displaced_origin: 'auth_only' };
    const dispNoRank = { keyword_id: 33, keyword: 'linen lamp', serp_presence: 'displaced', is_displaced: true, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null };

    // 1. /pin/:id client-ledger.mjs
    const pVm = bootRig('pin-details', "pinDetailApp('900000000201')", '/pin/900000000201').appInstance;
    assert.deepEqual([pVm.isKeywordInGrace(graceKw), pVm.isKeywordDisplacedOrUnranked(graceKw), pVm.formatKeywordGraceLabel(graceKw)], [true, false, 'Holding · Last #6']);
    assert.deepEqual([pVm.formatKeywordRankBadge(graceKw), pVm.formatSerpPresenceLabel(graceKw), pVm.formatAuthRankCell(graceKw)], ['Holding · Last #6', 'Holding', 'Holding · Last #6']);
    assert.match(pVm.getSerpPresenceTooltip(graceKw), /Holding · Last #6/);
    assert.match(pVm.getSerpPresenceClass(graceKw), /amber/);
    assert.match(pVm.getKeywordTierClass(graceKw), /amber/);
    assert.deepEqual([pVm.isKeywordInGrace(dispKw), pVm.isKeywordDisplacedOrUnranked(dispKw), pVm.formatKeywordRankBadge(dispKw), pVm.formatSerpPresenceLabel(dispKw)], [false, true, 'Was Auth #6', 'Vault · Auth']);
    assert.equal(pVm.formatKeywordRankBadge(dispNoRank), 'Vault');

    // 2. Keywords Drawer header branches (`keywords-drawers.mjs`)
    const kwVm = bootRig('keywords', 'keywordStudio()', '/keywords').appInstance;
    const drawerConds = extractAttrs(getKeywordDrawersAndModalsHtml(), /<template x-if="([^"]*isPinInGrace\(_p\(\)\)[^"]*)">/g);
    assert.equal(drawerConds.length, 3);
    const drawerScope = (pin) => ({
      _p: () => pin, isPinInGrace: (x) => kwVm.isPinInGrace(x), getGraceLabel: (x) => kwVm.getGraceLabel(x),
      getVaultLabel: (x, m) => kwVm.getVaultLabel(x, m), getPrimaryRankLabel: (x) => kwVm.getPrimaryRankLabel(x)
    });
    assert.deepEqual(drawerConds.map((c) => Boolean(evalExpr(c, drawerScope(graceKw)))), [true, false, false]);
    assert.equal(kwVm.getGraceLabel(graceKw), 'Holding · Last #6');
    assert.deepEqual(drawerConds.map((c) => Boolean(evalExpr(c, drawerScope(dispKw)))), [false, true, false]);
    assert.equal(kwVm.getVaultLabel(dispKw), 'Was Auth #6');

    // 3. Creator Studio (`creators-profile-pins`, `creators-profile-boards`) & `serp-grace-expr`
    const cpPinExpr = extractAttrs(renderCreatorsProfilePins(), /<span class="pae-badge rounded px-1\.5" x-text="([^"]+)"><\/span>/g)[0];
    assert.equal(evalExpr(cpPinExpr, { p: { ...graceKw, is_vault_serp: false } }), 'Holding · Last #6');
    assert.equal(evalExpr(cpPinExpr, { p: { ...dispKw, is_vault_serp: true } }), 'Was Auth #6');
    assert.equal(evalExpr(cpPinExpr, { p: { ...dispNoRank, is_vault_serp: true } }), 'Vault');

    const cpUrlsHtml = renderCreatorsProfileUrls();
    const cpKwExpr = extractAttrs(cpUrlsHtml, /<span class="pae-num pae-muted" x-text="([^"]+)"><\/span>/g)[0];
    const cpUpExpr = extractAttrs(cpUrlsHtml, /<span class="pae-badge rounded px-1 text-\[9\.5px\]" x-text="([^"]+)"><\/span>/g)[0];
    assert.equal(evalExpr(cpKwExpr, { kw: graceKw }), 'Holding · Last #6');
    assert.equal(evalExpr(cpKwExpr, { kw: dispKw }), 'Was Auth #6');
    assert.equal(evalExpr(cpUpExpr, { up: graceKw }), 'Holding · Last #6');
    assert.equal(evalExpr(cpUpExpr, { up: dispKw }), 'Was Auth #6');

    assert.equal(Boolean(evalExpr(gracePredExpr('x'), { x: graceKw })), true);
    assert.equal(Boolean(evalExpr(gracePredExpr('x'), { x: dispKw })), false);
    assert.equal(evalExpr(graceLabelExpr('x'), { x: graceKw }), 'Holding · Last #6');
    assert.equal(evalExpr(graceLabelExpr('x'), { x: { ...graceKw, last_known_rank: null } }), 'Holding');
    assert.equal(evalExpr(vaultLabelExpr('x.last_known_rank', 'x.last_known_guest_rank', 'x.displaced_origin'), { x: dispKw }), 'Was Auth #6');
    assert.equal(evalExpr(vaultLabelExpr('x.last_known_rank', 'x.last_known_guest_rank', 'x.displaced_origin'), { x: dispNoRank }), 'Vault');
  });
});

describe('209.5 [P2] popstate Campaign Switch Race (folders-client-core.mjs)', () => {
  it('aborts in-flight folder 10 fetch, bumps _crossoverReqSeq, resets state & fetches folder 20 despite crossoverLoading=true', async () => {
    const rig = bootRig('folders', "foldersApp('10', 'crossover')", '/campaigns/10');
    const listeners = new Map();
    rig.win.addEventListener = (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    };
    const fVm = rig.appInstance;
    fVm.$watch = () => {};
    fVm.loadActiveFolder = async () => {};
    fVm._consumePreload = async () => null;
    await fVm.init();

    const popHandlers = listeners.get('popstate') || [];
    assert.equal(popHandlers.length, 1);

    let aborted = false;
    const fetchCalls = [];
    Object.assign(fVm, {
      activeFolderId: '10', currentRoom: 'crossover', crossoverLoading: true,
      crossoverData: { folder: { id: 10 }, all_pins: [{ pin_id: '1' }] },
      promotedAdsLoaded: true, pinGraphSeedsLoaded: true, selectedStudioPinIds: ['1'], pruneKeywordsLoaded: true,
      _crossoverAbortController: { abort() { aborted = true; } },
      fetchCrossoverPage: async (opts) => { fetchCalls.push({ folderId: String(fVm.activeFolderId), refresh: Boolean(opts?.refresh) }); }
    });
    const seqBefore = Number(fVm._crossoverReqSeq || 0);

    rig.win.location.pathname = '/campaigns/20';
    popHandlers[0]();

    assert.equal(aborted, true, 'Rapid popstate must abort folder 10 AbortController');
    assert.equal(fVm._crossoverReqSeq, seqBefore + 1);
    assert.deepEqual(
      [fVm.activeFolderId, fVm.crossoverData, fVm.promotedAdsLoaded, fVm.pinGraphSeedsLoaded, fVm.selectedStudioPinIds.length, fVm.pruneKeywordsLoaded],
      ['20', null, false, false, 0, false]
    );
    assert.deepEqual(fetchCalls, [{ folderId: '20', refresh: false }]);
  });
});

describe('209.6 [P2] Promoted Metadata, clear-promoted Partial Cooldown & /ct/ Trailing-Dot Fallback', () => {
  it('gates promoted_count on capturePromotedAds, avoids 429 cooldown on budgetExhausted & unwraps/falls back trailing-dot /ct/', async () => {
    const baseArgs = {
      keywordRow: { metadata: {} }, authPassAttempted: true, authPassSucceeded: true,
      guestPassSucceeded: true, runGuestPass: true, authFetchRes: { authExpired: false },
      crawledCount: 25, guestResolution: { resolvedGuestPins: [], unresolvedGuestPins: [] },
      totalGuestObserved: 25, totalPromotedObserved: 19,
      isSuspectedIncompleteCrawl: false, guestIncomplete: false,
      climbedCount: 2, droppedCount: 1, stableCount: 22, newEntryCount: 0, droppedOutList: []
    };
    assert.equal(buildDualSerpMetadataAndStatus({ ...baseArgs, capturePromotedAds: false }).updatedMetadata.last_crawl_summary.promoted_count, 0);
    assert.equal(buildDualSerpMetadataAndStatus({ ...baseArgs, capturePromotedAds: true }).updatedMetadata.last_crawl_summary.promoted_count, 19);

    let runIndex = 0;
    let delCallsInRun = 0;
    const mockSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) {
        delCallsInRun++;
        return [{ deleted_count: runIndex === 1 ? 25000 : 120 }];
      }
      if (/UPDATE folder_summary_stats/i.test(q)) return /RETURNING folder_id/i.test(q) ? [{ folder_id: 7 }] : [];
      return [];
    });
    const app = makeTestApp({ sql: mockSql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '60000' } });
    try {
      runIndex = 1;
      const rPartial = await app.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {} });
      assert.equal(rPartial.statusCode, 200, rPartial.body);
      const b1 = rPartial.json();
      assert.deepEqual([b1.budget_exhausted, b1.batches, b1.folder_stats_reset, delCallsInRun], [true, 40, 0, 40]);
      const fssPartial = mockSql.calls.filter((c) => /UPDATE folder_summary_stats/i.test(c.sql));
      assert.equal(fssPartial.length, 1);
      assert.match(fssPartial[0].sql, /dirty_version = dirty_version \+ 1/i);
      assert.equal(/promoted_ads_count\s*=\s*0/i.test(fssPartial[0].sql), false, 'Partial run must NOT zero promoted_ads_count');

      runIndex = 2;
      const rComplete = await app.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {} });
      assert.equal(rComplete.statusCode, 200, rComplete.body);
      const b2 = rComplete.json();
      assert.deepEqual([b2.budget_exhausted, b2.folder_stats_reset, b2.deleted_count], [false, 1, 120]);
      assert.match(mockSql.calls.filter((c) => /UPDATE folder_summary_stats/i.test(c.sql)).at(-1).sql, /promoted_ads_count\s*=\s*0/i);

      const r429 = await app.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {} });
      assert.equal(r429.statusCode, 429);
    } finally {
      await app.close();
    }

    assert.equal(cleanPromotedDestinationUrl('https://www.pinterest.com./ct/opaque'), null);
    assert.equal(
      cleanPromotedDestinationUrl('https://www.pinterest.com./ct/?url=https%3A%2F%2Fshop.example.com%2Fitem%3Fid%3D9%26utm_source%3Dpin'),
      'https://shop.example.com/item?id=9'
    );
    assert.equal(cleanPromotedDestinationUrl('javascript:alert(1)'), null);
    const extracted = extractPromotedPinRecord({
      id: '900000000999',
      ad_destination_url: 'https://www.pinterest.com./ct/opaque',
      link: 'https://shop.example.com/item?id=9&utm_campaign=spring&epik=xyz'
    });
    assert.deepEqual([extracted.destination_url, extracted.clean_domain], ['https://shop.example.com/item?id=9', 'shop.example.com']);
  });
});
