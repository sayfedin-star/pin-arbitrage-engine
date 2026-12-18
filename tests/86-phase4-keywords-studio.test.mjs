/**
 * tests/86-phase4-keywords-studio.test.mjs
 *
 * PAE V6 Phase 4 Pillar 4-1 Behavioral, SSR Hygiene & Strict-Mode Freezing Verification Suite
 * for Keyword Studio (`/keywords` & `/campaigns/:id/keywords`). Zero `node:fs` reads, strictly < 498 LOC.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getKeywordDrawersAndModalsHtml } from '../src/ui/keywords-drawers.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene
} from './helpers/ui-shell-alpine-audit.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import {
  createPhase4KeywordsRig,
  runBoundedPaginationTests,
  runStrictFreezeAndOptimisticUpdateTests,
  runUncappedTagsAndDominanceTests
} from './helpers/phase4-keywords-studio-tests.mjs';

describe('86.1 — Keyword Studio Byte Ceilings, Single-Button Cleanup, Click Rule & Duplicate Alt-Text Suppression', () => {
  it('enforces exact bare SSR HTML byte ceilings, retires omnibar/actions/pace deltas, and passes Alpine VM + AST audits', () => {
    const globalHtml = getKeywordsPageHtml('');
    const campaignHtml = getKeywordsPageHtml('boho-lamp', '', '42');
    const campaignObjHtml = getKeywordsPageHtml('', '12', { id: 12, name: 'Dinner Q4' });

    const globalBytes = Buffer.byteLength(globalHtml, 'utf8');
    const campaignBytes = Buffer.byteLength(campaignHtml, 'utf8');
    const campaignObjBytes = Buffer.byteLength(campaignObjHtml, 'utf8');

    assert.ok(globalBytes <= 228176, `Global /keywords bare HTML (${globalBytes} B) must be <= 228,176 B`);
    assert.ok(campaignBytes <= 244196, `Campaign /campaigns/42/keywords bare HTML (${campaignBytes} B) must be <= 244,196 B`);
    assert.ok(campaignObjBytes <= 244196, `Campaign object bare HTML (${campaignObjBytes} B) must be <= 244,196 B`);
    assert.ok(campaignObjBytes + 3584 < 250880, `Campaign HTML + 3.5 KiB bootstrap (${campaignObjBytes + 3584} B) must stay < 245 KiB`);

    assertPhase4BV5HtmlHygiene([
      ['phase4-keywords-global', globalHtml],
      ['phase4-keywords-campaign', campaignHtml]
    ]);

    for (const [label, html] of [['global', globalHtml], ['campaign', campaignHtml]]) {
      // Retired center omnibar
      assert.equal(html.includes('omnibarQuery'), false, `[${label}] retired center omnibar input must be removed`);
      assert.equal(html.includes('isOmnibarDropdownOpen'), false, `[${label}] retired center omnibar dropdown must be removed`);
      assert.equal(html.includes('onOmnibarInput'), false, `[${label}] retired onOmnibarInput handler must be removed`);
      assert.equal(html.includes('submitOmnibarKeyword'), false, `[${label}] retired submitOmnibarKeyword handler must be removed`);
      assert.equal(html.includes('Load / Track'), false, `[${label}] retired omnibar submit CTA must be removed`);

      // Keyword Switcher dropdown & Intake flow remain intact
      assert.ok(html.includes('Switch Keyword'), `[${label}] Keyword Switcher dropdown must remain intact`);
      assert.ok(html.includes('keywordSwitcherQuery'), `[${label}] Keyword Switcher query input must remain intact`);
      assert.ok(html.includes('@click="onKeywordLinkClick($event, kw)"'), `[${label}] Keyword Switcher link handler must remain intact`);
      assert.ok(html.includes('openIntakeModal()'), `[${label}] Add Keywords / Keyword Intake modal trigger must remain intact`);
      assert.ok(html.includes('triggerKeywordNewbornExtract()'), `[${label}] Dedicated Newborn extraction trigger must remain intact`);

      // Retired per-row actions column from overview table
      assert.equal(html.includes('visibleColumns.actions'), false, `[${label}] overview table must retire per-row actions column`);
      assert.ok(html.includes(':colspan="activeVisibleColumnCount"'), `[${label}] overview empty state must bind dynamic 7-column colspan`);

      // Retired residual 24h pace delta sub-badges in SERP matrix table rows & cards
      assert.equal(html.includes('getPaceDelta('), false, `[${label}] residual 24h pace delta sub-badges must be removed from SERP matrix`);

      // Universal click rule: Pin Title -> internal Pin Dossier (/pin/:id) or external URL fallback, #PinID -> external Pinterest new tab
      assert.ok(html.includes('<a :href="pin.pin_id ? getPinDossierUrl(pin) : safeUrl(pin.destination_url)"') && html.includes('class="font-semibold kw-i hover:underline'), `[${label}] table Pin Title must open internal Pin Dossier or Zero-404 external destination`);
      assert.ok(
        html.includes('<a :href="externalPinterestPinUrl(pin.pin_id)" @click.stop target="_blank" rel="noopener noreferrer" class="hover:underline truncate kw-rf rounded" title="Open on Pinterest" x-text="\'#\' + pin.pin_id"></a>'),
        `[${label}] table #PinID must open external Pinterest page in a new tab`
      );
      assert.ok(
        html.includes('<a :href="externalPinterestPinUrl(pin.pin_id)" @click.stop target="_blank" rel="noopener noreferrer" class="kw-m hover:underline truncate kw-rf rounded" title="Open on Pinterest" x-text="\'#\' + pin.pin_id"></a>'),
        `[${label}] card #PinID must open external Pinterest page in a new tab`
      );
      assert.equal(html.includes("x-text=\"'ID: ' + pin.pin_id\""), false, `[${label}] legacy internal ID: link must be replaced by external #PinID`);

      // Bounded pagination selects (strictly 10, 25, 50 — zero 100 or unbounded All options)
      assert.equal(html.includes('<option value="all">'), false, `[${label}] pagination selects must have 0 unbounded value="all" options`);
      assert.equal(html.includes('>All Pins</option>'), false, `[${label}] SERP pagination select must not include All Pins option`);
      assert.equal(html.includes('>100 / page</option>'), false, `[${label}] pagination selects must retire 100 / page`);
      assert.ok(
        html.includes('<option :value="10">10 / page</option><option :value="25">25 / page</option><option :value="50">50 / page</option>'),
        `[${label}] overview pagination select must strictly expose 10/25/50`
      );
      assert.ok(
        html.includes('<select x-model.number="pinPageSize" @change="onPinPageSizeChange()"') && html.includes('<option :value="10">10 / page</option>') && html.includes('<option :value="50">50 / page</option>'),
        `[${label}] SERP pagination select must strictly expose 10/25/50`
      );

      // Compiled Tailwind bounded-height scrollable containers on Domain & Creator Dominance lists
      const scrollMatches = html.match(/class="space-y-2 max-h-96 overflow-y-auto pr-1"/g) || [];
      assert.equal(scrollMatches.length, 2, `[${label}] both Domain and Creator Dominance lists must use compiled Tailwind max-h-96 overflow-y-auto container`);
    }

    const kwAsset = getClientJsAsset('keywords');
    const astAudit = inspectBundleAstHygiene(kwAsset.code, 'phase4-keywords');
    assert.deepEqual(astAudit.duplicateKeys, [], 'keywords bundle must have 0 duplicate keys');
    assert.deepEqual(astAudit.eatenRegexes, [], 'keywords bundle must have 0 eaten regexes');
    for (const retiredSymbol of ['omnibarQuery', 'isOmnibarDropdownOpen', 'onOmnibarInput', 'submitOmnibarKeyword', 'omnibarTrackedMatches', 'getPaceDelta']) {
      assert.equal(kwAsset.code.includes(retiredSymbol), false, `keywords bundle must remove retired symbol ${retiredSymbol}`);
    }

    const rig = createPhase4KeywordsRig({ pathname: '/campaigns/42/keywords' });
    for (const [label, html] of [['phase4-kw-global', globalHtml], ['phase4-kw-campaign', campaignHtml]]) {
      assertAlpineTemplateBindings({
        html,
        appInstance: rig.appInstance,
        win: rig.win,
        doc: rig.doc,
        storage: rig.storage,
        extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
        label
      });
    }
  });

  it('retires actions from overview visibleColumns with colspan=7 while preserving controller actions and ignoring legacy localStorage actions', () => {
    const rig = createPhase4KeywordsRig();
    rig.storage.setItem('pae_kw_visible_cols_v6', JSON.stringify({ actions: true, preview: false, keyword: false, status: true }));
    const kw = rig.appInstance;
    kw.init();

    assert.equal('actions' in kw.visibleColumns, false, 'visibleColumns must omit actions even after legacy localStorage hydration');
    assert.deepEqual(Object.keys(kw.visibleColumns).sort(), ['created_at', 'keyword', 'last_crawled', 'preview', 'status', 'total_pins']);
    assert.equal(kw.visibleColumns.keyword, true, 'required keyword column must stay enabled');
    assert.equal(kw.visibleColumns.preview, false);
    assert.equal(kw.activeVisibleColumnCount, 6, 'colspan must equal 1 checkbox + 5 visible data columns');

    kw.resetColumns();
    assert.equal('actions' in kw.visibleColumns, false);
    assert.equal(kw.activeVisibleColumnCount, 7, 'default overview empty-state colspan must be 7 (checkbox + 6 columns)');

    // Underlying controller methods retained for header actions & bulk bars (single-item dead methods purged)
    assert.equal(kw.deleteKeyword, undefined);
    assert.equal(kw.removeKeywordFromActiveFolder, undefined);
    for (const fnName of [
      'rescanKeyword', 'rescanActiveKeyword', 'bulkDeleteKeywords',
      'bulkRemoveFromActiveFolder',
      'toggleKeywordStatus', 'bulkToggleKeywordStatus', 'triggerKeywordNewbornExtract'
    ]) {
      assert.equal(typeof kw[fnName], 'function', `Controller method ${fnName} must remain intact`);
    }
  });

  it('enforces universal click rule URLs and suppresses duplicate SEO Alt-Text in keywords-drawers.mjs', () => {
    const drawersHtml = getKeywordDrawersAndModalsHtml();
    assert.ok(drawersHtml.includes('<template x-if="shouldShowInspectorSeoAlt()">'), 'SEO Alt-Text block must be gated by shouldShowInspectorSeoAlt()');

    const kw = createPhase4KeywordsRig().appInstance;
    kw.selectedKeyword = { id: 42, keyword: 'boho lamp' };
    assert.equal(kw.getPinDossierUrl({ pin_id: '900111222333' }), '/pin/900111222333?keyword_id=42');
    assert.equal(kw.externalPinterestPinUrl('900111222333'), 'https://www.pinterest.com/pin/900111222333/');
    assert.equal(kw.externalPinterestPinUrl(''), '#');
    assert.equal(kw.externalPinterestPinUrl(null), '#');

    // Identical text (exact, case/whitespace/newline, HTML entities, metadata.description fallback) -> SUPPRESS SEO Alt-Text
    kw.activeInspectorPin = { pin_id: '900111222333', seo_alt_text: 'Cozy  Boho &amp; Lamp\nIdeas', description: 'cozy boho & lamp ideas' };
    kw.dossierData = null;
    assert.equal(kw.shouldShowInspectorSeoAlt(), false, 'Identical normalized alt_text and description must suppress SEO Alt-Text block');

    kw.activeInspectorPin = { pin_id: '900111222333', seo_alt_text: 'Rustic Fall Wreath', metadata: { description: '  rustic   fall wreath ' } };
    assert.equal(kw.shouldShowInspectorSeoAlt(), false, 'Identical seo_alt_text and metadata.description must suppress SEO Alt-Text block');

    kw.dossierData = { creative: { alt_text: 'Creamy Garlic Pasta', description: '  creamy   garlic pasta  ' } };
    assert.equal(kw.shouldShowInspectorSeoAlt(), false, 'Identical dossier creative alt_text and description must suppress SEO Alt-Text block');

    // Distinct alt text -> SHOW SEO Alt-Text
    kw.dossierData = { creative: { alt_text: 'Overhead photo of garlic pasta in ceramic bowl', description: 'Easy 20-minute weeknight dinner recipe.' } };
    assert.equal(kw.shouldShowInspectorSeoAlt(), true, 'Distinct alt_text must render SEO Alt-Text block');

    // Empty description with present alt_text -> SHOW SEO Alt-Text
    kw.activeInspectorPin = { pin_id: '900111222333', seo_alt_text: 'Rustic rattan pendant light' };
    kw.dossierData = { creative: { alt_text: 'Rustic rattan pendant light', description: '' } };
    assert.equal(kw.shouldShowInspectorSeoAlt(), true, 'Alt text with empty description must render SEO Alt-Text block');

    // Both empty / loading -> SHOW default block placeholder
    kw.activeInspectorPin = { pin_id: '900111222333' };
    kw.dossierData = { creative: { alt_text: '', description: '' } };
    assert.equal(kw.shouldShowInspectorSeoAlt(), true, 'Empty/loading alt_text and description are not duplicate copy');
  });
});

describe('86.2 — Bounded Pagination (10..100), Uncapped 100-Tag Aggregation & Dominance, and Strict-Mode Row Freezing', () => {
  it('enforces bounded 10..100 pagination with numeric guards on both overview and SERP matrix', () => {
    runBoundedPaginationTests();
  });

  it('aggregates up to 100 visual tags per pin and exposes uncapped Domain & Creator Dominance lists', () => {
    runUncappedTagsAndDominanceTests();
  });

  it('shallow-freezes read-only datasets with precomputed visual tags and keeps strict-mode optimistic updates + unfrozen-row parity green', async () => {
    await runStrictFreezeAndOptimisticUpdateTests();
  });
});
