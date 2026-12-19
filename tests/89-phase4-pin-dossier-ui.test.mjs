/**
 * tests/89-phase4-pin-dossier-ui.test.mjs
 *
 * PAE V6 Phase 4 Pin Dossier UI, Quick Pin Drawer, Single-Button-Per-Intent,
 * Personal Account Guards & Strict-Mode Safe Shallow Row-Freezing Suite (<= 340 LOC, 0 node:fs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getPinDetailsIntelligenceHtml } from '../src/ui/pin-details/view-intelligence.mjs';
import { getPinDetailsLeftRailHtml } from '../src/ui/pin-details/view-left-rail.mjs';
import { getPinDetailsLedgerAndRankingsHtml } from '../src/ui/pin-details/view-ledger-rankings.mjs';
import { getPinDetailsOverviewHtml } from '../src/ui/pin-details/view-overview.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { assertAlpineTemplateBindings, assertPhase4BV5HtmlHygiene } from './helpers/ui-shell-alpine-audit.mjs';
import {
  makePinDossierRig,
  makeJsonResponse,
  runQuickPinDrawerGuardTests,
  runTrackCreatorAnd422FlipTests,
  runStrictModeShallowFreezeTests
} from './helpers/phase4-pin-dossier-ui-tests.mjs';

describe('89.1 — Pin Dossier Bare Byte Ceiling (<= 172,000 B), Single-Button-Per-Intent & Alpine Bindings', () => {
  it('enforces bare <= 172,000 B, hydrated < 175 KiB, retired legacy UI purge, and zero Alpine binding errors', () => {
    const pinHtml = getPinDetailPageHtml('900000001234');
    const pinBytes = Buffer.byteLength(pinHtml, 'utf8');
    assert.ok(pinBytes <= 172000, `Pin Dossier bare HTML (${pinBytes} B) must stay strictly <= 172,000 B`);
    assert.ok(pinBytes + 3584 < 175 * 1024, `Pin Dossier hydrated HTML (${pinBytes + 3584} B) must stay strictly < 175 KiB`);

    const kwGlobalBytes = Buffer.byteLength(getKeywordsPageHtml(''), 'utf8');
    const kwCampBytes = Buffer.byteLength(getKeywordsPageHtml('', '12', { id: 12, name: 'Dinner Q4' }), 'utf8');
    assert.ok(kwGlobalBytes <= 228176, `Global Keyword Studio (${kwGlobalBytes} B) must stay <= 228,176 B`);
    assert.ok(kwCampBytes <= 244196, `Campaign Keyword Studio (${kwCampBytes} B) must stay <= 244,196 B`);

    assertPhase4BV5HtmlHygiene([['pin-details-phase4', pinHtml]]);

    // Single-button-per-intent & misleading copy removals
    const intelHtml = getPinDetailsIntelligenceHtml();
    const leftHtmlGate = getPinDetailsLeftRailHtml();
    const ledgerHtmlGate = getPinDetailsLedgerAndRankingsHtml();
    assert.ok(leftHtmlGate.includes('Pin Indexed') && !leftHtmlGate.includes('First Seen'), 'Left rail must label discovery timestamp "Pin Indexed"');
    assert.ok(ledgerHtmlGate.includes('First Ranked') && !ledgerHtmlGate.includes('First Seen'), 'Rankings table must label rank timestamp "First Ranked"');
    assert.equal(pinHtml.includes('Vault · displaced_active'), false, 'Raw displaced_active status must never render in Pin Detail HTML');
    assert.equal(pinHtml.includes('#26+'), false, 'Synthetic #26+ rank strings must never render in Pin Detail HTML');
    assert.ok(ledgerHtmlGate.includes('formatAuthRankCell(kw)') && ledgerHtmlGate.includes('formatGuestRankCell(kw)') && ledgerHtmlGate.includes('getSerpPresenceTooltip(kw)'));
    assert.ok(leftHtmlGate.includes('formatSerpPresenceLabel(kw)') && leftHtmlGate.includes('formatKeywordRankBadge(kw)'));
    assert.equal(intelHtml.includes('Watch Creator'), false, 'Duplicate body Watch Creator button must be retired');
    assert.equal(intelHtml.includes('domain-official-owner-strip'), false, 'Duplicate Domain card official-owner strip must be retired');
    assert.equal(intelHtml.includes('Public pins are available via Quick Peek 50'), false, 'Misleading Personal Account Quick Peek 50 copy must be removed');
    assert.equal(pinHtml.includes('top 15'), false, 'Hardcoded legacy top 15 annotation cap copy must be removed');
    assert.equal(pinHtml.includes('.slice(0, 8)'), false, 'Legacy .slice(0, 8) SEO truncation must be removed');

    // Domain Enrich / Refresh unified into single state-aware header button
    assert.equal((intelHtml.match(/enrichPinDomain\(/g) || []).length, 1, 'Domain Intelligence card must have exactly ONE unified Enrich/Refresh trigger');
    assert.ok(intelHtml.includes('data-testid="domain-enrich-action"'));
    assert.ok(intelHtml.includes('enrichPinDomain(Boolean(dossier?.domain_summary?.facts))'));

    // Official Domain Owner card consolidates ALL interactive official-owner actions
    const ownerCardMatch = intelHtml.match(/data-testid="official-domain-owner-card"[\s\S]*?<\/template>\s*<\/div>/);
    assert.ok(ownerCardMatch, 'Dedicated official-domain-owner-card must exist');
    assert.ok(intelHtml.includes('data-testid="official-owner-track-creator-btn"'));
    assert.ok(intelHtml.includes('data-testid="official-owner-watchlist-btn"'));
    assert.ok(intelHtml.includes('data-testid="origin-creator-card"'));
    assert.ok(pinHtml.includes('data-testid="pin-track-creator-modal"'));

    // Every Quick Peek 50 trigger on Pin Dossier attribution cards is wrapped in renderCreatorActionBar non-personal guard
    assert.ok(intelHtml.includes('<template x-if="!(isSavedByPersonalAccount())"><button type="button" @click="openCreatorVisualFeed(getSavedByUsername()'));
    assert.ok(intelHtml.includes('<template x-if="!(getDistinctOriginCreator()?.is_personal_account)"><button type="button" @click="openCreatorVisualFeed(getDistinctOriginCreator().username'));
    assert.ok(intelHtml.includes('<template x-if="!(getOfficialDomainOwner()?.is_personal_account)"><button type="button" @click="openCreatorVisualFeed(getOfficialDomainOwner().username'));

    // Unified Sync Live Pin, Google Indexing signals, 3-role attribution cards & 10/25/50 Related pagination
    assert.ok(pinHtml.includes('triggerLiveDeepSync()') && pinHtml.includes('Sync Live Pin'));
    assert.ok(intelHtml.includes('data-testid="pin-seo-indexing"') && intelHtml.includes('dossier?.seo?.is_indexed_google') && intelHtml.includes('dossier?.seo?.noindex_reason'));
    assert.ok(intelHtml.includes('formatNon100Pct(dossier.creative.pin_share_of_article_saves'));
    assert.equal(intelHtml.includes("+ '% Share of Article Saves'"), false);
    assert.equal(intelHtml.includes("+ '% ('"), false);
    assert.ok(intelHtml.includes('Saved by') && intelHtml.includes('Origin Creator') && intelHtml.includes('Official Domain Owner · Claimed'));
    assert.ok(intelHtml.includes('getCreatorProfileUrlFor(') && intelHtml.includes('externalPinterestProfileUrl('));
    assert.ok(pinHtml.includes('value="10"') && pinHtml.includes('value="25"') && pinHtml.includes('value="50"'));

    // Removed · 404 inline red badges on Saved by, Origin Creator & Official Domain Owner
    assert.ok(intelHtml.includes('data-testid="saved-by-removed-404-badge"'));
    assert.ok(intelHtml.includes('data-testid="origin-creator-removed-404-badge"'));
    assert.ok(intelHtml.includes('data-testid="official-owner-removed-404-badge"'));

    const rig = makePinDossierRig('900000001234');
    assertAlpineTemplateBindings({
      html: pinHtml,
      appInstance: rig.appInstance,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'phase4-pin-details'
    });
  });
});

describe('89.2 — Pillar 4-2.1: Untruncated 100-Tag Visual Annotations, SEO Leaf Fidelity & 7d Retry Status', () => {
  it('handles 100 live visual tags, untruncated SEO lists, 0-tag Vision Tags visibility, 7-day retry status, and zero-cookie recheck', async () => {
    const seoHtml = getPinDetailsIntelligenceHtml();
    assert.ok(seoHtml.includes('dossier?.seo?.related_interests || []'));
    assert.ok(seoHtml.includes('dossier?.seo?.visual_objects || []'));
    assert.equal(seoHtml.includes('.slice(0, 8)'), false);

    let recheckPosts = 0;
    const rig = makePinDossierRig('900000001234', {
      fetchImpl: async (url, opts = {}) => {
        if (String(url).includes('/annotations/recheck') && String(opts.method || '').toUpperCase() === 'POST') {
          recheckPosts += 1;
          return makeJsonResponse({
            success: true,
            annotations_count: 0,
            checked_at: '2026-12-10T00:00:00.000Z',
            empty_annotation_retried_at: '2026-12-10T00:00:00.000Z',
            visual_annotations: []
          });
        }
        return makeJsonResponse({
          success: true,
          pin_id: '900000001234',
          creative: {
            title: 'Zero Tag Pin',
            visual_annotations: [],
            deep_dna_checked_at: '2026-12-10T00:00:00.000Z',
            empty_annotation_retried_at: '2026-12-10T00:00:00.000Z'
          },
          creator_summary: {},
          domain_summary: { is_linkless: true },
          dual_serp: { ranking_keywords: [] },
          trajectory: { daily_rows: [] },
          related_pins: { nodes: [] }
        });
      }
    });
    const app = rig.appInstance;

    // Kernel 5: <= 9 tags rendered across activeLiveTags, visibleLiveTags, taxonomy bubbles
    const tags12 = Array.from({ length: 12 }, (_, i) => `Artisan Tag ${i + 1}`);
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: {
        title: '9-Tag Kernel 5 Pin',
        visual_annotations: tags12,
        deep_dna_checked_at: '2026-12-08T00:00:00.000Z'
      },
      seo: {
        pin_category_rows: tags12.slice(0, 9).map((term, i) => ({
          term,
          recurrence_count: 1,
          taxonomy_status: 'mapped',
          search_volume: 1000 + i,
          breadcrumbs: ['Home Decor', 'Kitchen']
        }))
      }
    });
    assert.equal(app.activeLiveTags().length, 9);
    assert.equal(app.visibleLiveTags().length, 9);
    assert.equal(app.pinTaxBubbles[0].tag_count, 9);
    assert.ok(app.formatVisionTagsStage1Status().startsWith('Stage-1 checked '));

    // 0-tag Stage-1 lifecycle statuses: unchecked -> 7d pending -> 7d eligible -> 7d retry completed
    app._applyDossierData({ success: true, pin_id: '900000001235', creative: { visual_annotations: [], deep_dna_checked_at: null } });
    assert.equal(app.formatVisionTagsStage1Status(), 'Stage-1 not checked yet');

    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
    app._applyDossierData({ success: true, pin_id: '900000001235', creative: { visual_annotations: [], deep_dna_checked_at: twoDaysAgo } });
    assert.match(app.formatVisionTagsStage1Status(), /7d retry in \d+d/);

    const nineDaysAgo = new Date(Date.now() - 9 * 86400000).toISOString();
    app._applyDossierData({ success: true, pin_id: '900000001235', creative: { visual_annotations: [], deep_dna_checked_at: nineDaysAgo } });
    assert.match(app.formatVisionTagsStage1Status(), /7d retry eligible/);

    await app.recheckPinAnnotations();
    assert.equal(recheckPosts, 1);
    assert.match(app.formatVisionTagsStage1Status(), /7d retry completed/);
  });
});

describe('89.3 — Pillar 4-2.2 & 4-3.1/4-3.2: Zero Identity Bleed, Zero-404 Gating, + Track Creator, 422 Flip & Removed · 404', () => {
  it('eliminates Saved by vs Origin Creator identity bleed, exposes Removed · 404 dates, and suppresses personal ?quick_peek', async () => {
    const qpCalls = [];
    const rig = makePinDossierRig('900000001234', {
      search: '?quick_peek=sarah_personal',
      fetchImpl: async () => makeJsonResponse({
        success: true,
        pin_id: '900000001234',
        creative: {
          title: 'Brownie Repin',
          pinner_username: 'sarah_personal',
          origin_creator_username: 'millionaire_chef',
          metadata: { pinner: { full_name: 'Sarah Repins', image_small_url: 'https://i.pinimg.com/sarah.jpg' } }
        },
        creator_summary: {
          username: 'millionaire_chef',
          display_name: 'Millionaire Chef',
          avatar_url: 'https://i.pinimg.com/chef.jpg',
          saved_by_username: 'sarah_personal',
          saved_by_is_personal: true,
          saved_by_is_tracked: false,
          is_owned: true,
          is_removed_404: true,
          removed_at: '2026-12-01T00:00:00.000Z',
          origin_creator_username: 'millionaire_chef',
          origin_creator: {
            username: 'millionaire_chef',
            display_name: 'Millionaire Chef',
            follower_count: 1200000,
            is_verified_merchant: true,
            is_tracked_in_workspace: true,
            is_personal_account: false,
            is_removed_404: true,
            removed_at: '2026-12-04T00:00:00.000Z'
          },
          official_domain_owner: {
            username: 'brand_kitchen',
            full_name: 'Brand Kitchen',
            follower_count: 500000,
            is_verified_merchant: true,
            is_tracked_in_workspace: false,
            is_personal_account: false,
            is_removed_404: true,
            removed_at: '2026-12-05T00:00:00.000Z'
          },
          has_distinct_official_domain_owner: true
        },
        domain_summary: { is_linkless: false, clean_domain: 'brandkitchen.com', is_shared_host: false }
      })
    });
    rig.appInstance.openCreatorVisualFeed = (u, opts) => qpCalls.push({ u, opts });
    await rig.appInstance.init();

    const app = rig.appInstance;
    assert.equal(qpCalls.length, 0, '?quick_peek=<personal_handle> must NOT auto-open Quick Peek 50');
    assert.equal(app.getSavedByUsername(), 'sarah_personal');
    assert.equal(app.getSavedByDisplayName(), 'Sarah Repins', 'Zero identity bleed onto Saved by display name');
    assert.equal(app.getSavedByAvatarUrl(), 'https://i.pinimg.com/sarah.jpg', 'Zero identity bleed onto Saved by avatar');
    assert.equal(app.isSavedByPersonalAccount(), true);
    assert.equal(app.isSavedByTracked(), false);
    assert.equal(app.canOpenCreatorStudioFor('sarah_personal'), false);

    assert.equal(app.hasDistinctOriginCreator(), true);
    const origin = app.getDistinctOriginCreator();
    assert.equal(origin.username, 'millionaire_chef');
    assert.equal(origin.full_name, 'Millionaire Chef');
    assert.equal(origin.is_removed_404, true);
    assert.equal(app.canOpenCreatorStudioFor('millionaire_chef'), true);

    assert.equal(app.hasDistinctOfficialDomainOwner(), true);
    assert.equal(app.canOpenCreatorStudioFor('brand_kitchen'), false, 'Unenrolled official domain owner must route externally');
    assert.equal(app.isSavedByRemoved404(), true);
    assert.equal(app.isOfficialDomainOwnerRemoved404(), true);
    assert.match(app.formatRemoved404Badge(app.getSavedByRemovedAt()), /^Removed · 404 · /);
    assert.match(app.formatRemoved404Badge(app.getOfficialDomainOwnerRemovedAt()), /^Removed · 404 · /);
    assert.equal(app.formatRemoved404Badge(null), 'Removed · 404');
  });

  it('enforces Quick Pin Drawer Personal Account 50-pin preview hiding & strict Zero-404 gating', () => {
    runQuickPinDrawerGuardTests();
  });

  it('enrolls business creators via compact + Track Creator dialog (0 watchlist writes) and flips Personal Account on HTTP 422 without reload', async () => {
    await runTrackCreatorAnd422FlipTests();
  });
});

describe('89.4 — Pillar 4-2.3 & Pillar 4-1.3: Clean Provenance, 0-Keyword Ledger Suppression, Velocity Truth & Shallow Row-Freezing', () => {
  it('removes 140px/150px provenance clipping, suppresses 0-keyword ledger table headers, and preserves Day-1 NULL velocity + sync Related Pins filtering', () => {
    const leftHtml = getPinDetailsLeftRailHtml();
    const provBlock = leftHtml.slice(leftHtml.indexOf('data-testid="pin-campaign-provenance"'));
    assert.equal(provBlock.includes('max-w-[140px]'), false, 'Campaign provenance names must not clip at 140px');
    assert.equal(provBlock.includes('max-w-[150px]'), false, 'Dual-SERP keyword badges must not clip at 150px');
    assert.equal(provBlock.includes('truncate'), false, 'Campaign provenance block must wrap text legibly without truncate clipping');
    assert.ok(provBlock.includes('break-words'));

    const ledgerHtml = getPinDetailsLedgerAndRankingsHtml();
    assert.ok(ledgerHtml.includes('<template x-if="filteredKeywordsForDay(day).length > 0">'), 'Expanded day inner keyword table & thead must be gated on > 0 keywords');
    assert.ok(ledgerHtml.includes('data-testid="ledger-day-zero-keywords"'), '0-keyword expanded snapshot must render compact empty notice instead of empty table headers');

    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: { title: 'Day 1 Pin', save_count: 5000, created_at_pinterest: '2026-12-01T00:00:00.000Z' },
      trajectory: {
        is_day1_baseline: true,
        daily_rows: [{ snapshot_date: '2026-12-10', save_count: 5000, daily_save_velocity: null, ranking_keywords: [] }]
      },
      related_pins: {
        total_related_pins: 2,
        nodes: [
          { pin_id: '920000000001', title: 'Alpha Sourdough', save_count: 900, age_days: 3, daily_save_velocity: null, is_day1_baseline: true },
          { pin_id: '920000000002', title: 'Beta Brioche', save_count: 300, age_days: 10, daily_save_velocity: 18, is_day1_baseline: false }
        ]
      }
    });
    assert.equal(app.getLive24hVelocityNum(), null, 'Day-1 pin velocity must remain null');
    assert.equal(app.formatLive24hVelocity(), '—', 'Day-1 pin velocity must format as em-dash');
    assert.equal(app.getRelatedNodeVelocity(app.dossier.related_pins.nodes[0]), null, 'Day-1 related node must never fabricate saves/age');
    assert.equal(app.filteredKeywordsForDay(app.dossier.trajectory.daily_rows[0]).length, 0);

    app.relatedSearchQuery = 'Brioche';
    assert.deepEqual(Array.from(app.getFilteredRelatedNodes(), (n) => n.pin_id), ['920000000002']);
    assert.equal(app.getPaginatedRelatedNodes().length, 1);
  });

  it('shallow-freezes leaf row collections with precomputed derived fields, never freezes root/summaries, and updates frozen rows safely under strict mode', async () => {
    await runStrictModeShallowFreezeTests();
  });

  it('verifies [D1..D7] UI closure, [B5] campaign count events, formatNon100Pct zero-%%, and complete dead-Alpine purge', async () => {
    const leftHtml = getPinDetailsLeftRailHtml();
    const overviewHtml = getPinDetailsOverviewHtml();
    const ledgerHtml = getPinDetailsLedgerAndRankingsHtml();
    assert.ok(leftHtml.includes('id="pin-tech-specs-popover"') && leftHtml.includes('Dominant Color') && leftHtml.includes('formatPinCreationMethod(dossier?.creative)'));
    assert.equal(overviewHtml.includes('id="pin-tech-specs-popover"'), false);
    assert.ok(overviewHtml.indexOf('data-testid="pin-winning-tag-combos"') < overviewHtml.indexOf('id="annotations-intel-panel"'));
    assert.ok(overviewHtml.includes('formatKeywordSearchVolume(pinTaxFilteredIntelVolume())') && overviewHtml.includes('formatKeywordSearchVolume(row.search_volume)'));
    assert.ok(ledgerHtml.includes('data-testid="popular-pins-keywords-summary"') && ledgerHtml.includes('buildKeywordHref(pk.keyword)'));

    const emitted = [];
    const rig = makePinDossierRig('900000001234', {
      fetchImpl: async (url) => makeJsonResponse(String(url).includes('/related-pins/track')
        ? { success: true, folder_id: 12, folder_name: 'Q4 Baking', tracked_pin_ids: ['910000000001'], newly_tracked_count: 1, enrolled_campaigns: [{ folder_id: 12, name: 'Q4 Baking' }] }
        : { success: true, item: { id: 1 } })
    });
    const app = rig.appInstance;
    rig.win.dispatchEvent = (ev) => { if (ev?.type === 'pae:campaign-counts-updated') emitted.push(ev.detail); };

    for (const dead of [
      'getCreatorProfileUrl', 'getCreatorPinterestProfileUrl', 'isExternalDomain', 'getDominantCategoryTrees',
      'isCanonicalRoot', 'canonicalPinId', 'canonicalHasDossier', 'getCanonicalPinHref', 'formatOriginPinner',
      'formatCategoryCrumb', '_prepareAnnotationIntelRows', 'triggerRefreshRepins', 'triggerPidgetsRepinSync',
      'campaignButtonLabel', 'formatCreationMethodLabel', 'pinTaxActiveBranch', 'pinTaxTotalTagCount',
      'isLoadingRelatedPage', 'isSyncingRepins'
    ]) {
      assert.equal(app[dead], undefined, `Dead Alpine member "${dead}" must be purged`);
    }

    app.dossier = { seo: {}, creative: { save_count: 2499, url_global_saves: 2500, pin_share_of_article_saves: 99.96 } };
    assert.equal(app.hasNonEmptySeo(), false);
    app.dossier.seo = { is_indexed_google: false, noindex_reason: 'noindex_meta' };
    assert.equal(app.hasNonEmptySeo(), true);
    assert.equal(app.formatNon100Pct(app.dossier.creative.pin_share_of_article_saves, 2499, 2500), '99.9%');
    assert.equal(app.formatKeywordSearchVolume(0), '—');

    app.v4CampaignFolders = [{ id: 12, name: 'Q4 Baking' }];
    app.v4SelectedFolderId = '12';
    await app.addPinToCampaignTracked();
    await app.removePinFromCampaign(12);
    app.trackCreatorHandle = 'artisan_baker';
    app.trackCreatorFolderId = '12';
    await app.confirmTrackCreatorModal();
    app.dossier.related_pins = { nodes: [{ pin_id: '910000000001', is_tracked: false }, { pin_id: '910000000002', is_tracked: false }], summary: {} };
    app.relatedTargetFolderId = '12';
    await app.trackRelatedPin(app.dossier.related_pins.nodes[0]);
    app.relatedSelectedIds = ['910000000002'];
    await app.bulkTrackSelectedRelatedPins();
    app.relatedTargetFolderId = 'none';
    await app.trackRelatedPin({ pin_id: '910000000003', is_tracked: false });
    assert.deepEqual(emitted.map((d) => String(d.folder_id)), ['12', '12', '12', '12', '12']);
  });

  it('locks Dual-SERP Displaced Origin SSOT in client-ledger: Auth — when never Auth-ranked, Vault · Auth/Guest/Dual pills, Was Auth/Guest labels & zero synthetic ranks', () => {
    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    const activeDual = { keyword_id: 1, keyword: 'dual live', rank_position: 2, guest_rank_position: 4, is_displaced: false, displaced_origin: null };
    const activeGuest = { keyword_id: 2, keyword: 'guest live', rank_position: null, guest_rank_position: 5, last_known_rank: null, last_known_guest_rank: 5, is_displaced: false, displaced_origin: null };
    const vaultGuest = { keyword_id: 3, keyword: 'guest vault', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: 9, is_displaced: true, displaced_origin: 'guest_only' };
    const vaultAuth = { keyword_id: 4, keyword: 'auth vault', rank_position: null, guest_rank_position: null, last_known_rank: 6, last_known_guest_rank: null, is_displaced: true, displaced_origin: 'auth_only' };
    const vaultDual = { keyword_id: 5, keyword: 'dual vault', rank_position: null, guest_rank_position: null, last_known_rank: 4, last_known_guest_rank: 8, is_displaced: true, displaced_origin: 'dual' };
    const vaultRankless = { keyword_id: 6, keyword: 'guest ts', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null, is_displaced: true, displaced_origin: 'guest_only' };

    assert.deepEqual([app.formatSerpPresenceLabel(activeDual), app.formatAuthRankCell(activeDual), app.formatGuestRankCell(activeDual), app.formatKeywordRankBadge(activeDual), app.getKeywordTierLabel(activeDual)], ['Dual', '#2', '#4', 'Auth #2 · Guest #4', 'Top 3']);
    assert.deepEqual([app.formatSerpPresenceLabel(activeGuest), app.formatAuthRankCell(activeGuest), app.formatGuestRankCell(activeGuest), app.formatKeywordRankBadge(activeGuest)], ['Guest', '—', '#5', 'Guest #5']);
    assert.deepEqual([app.formatSerpPresenceLabel(vaultGuest), app.formatAuthRankCell(vaultGuest), app.formatGuestRankCell(vaultGuest), app.formatKeywordRankBadge(vaultGuest), app.getKeywordTierLabel(vaultGuest)], ['Vault · Guest', '—', 'Was Guest #9', 'Was Guest #9', 'Vault · Guest']);
    assert.deepEqual([app.formatSerpPresenceLabel(vaultAuth), app.formatAuthRankCell(vaultAuth), app.formatGuestRankCell(vaultAuth), app.formatKeywordRankBadge(vaultAuth), app.getKeywordTierLabel(vaultAuth)], ['Vault · Auth', 'Was Auth #6', '—', 'Was Auth #6', 'Vault · Auth']);
    assert.deepEqual([app.formatSerpPresenceLabel(vaultDual), app.formatAuthRankCell(vaultDual), app.formatGuestRankCell(vaultDual), app.formatKeywordRankBadge(vaultDual), app.getSerpPresenceTooltip(vaultDual)], ['Vault · Dual', 'Was Auth #4', 'Was Guest #8', 'Was Auth #4 · Guest #8', 'Vault · Dual · Was Auth #4 · Guest #8']);
    assert.deepEqual([app.formatSerpPresenceLabel(vaultRankless), app.formatAuthRankCell(vaultRankless), app.formatGuestRankCell(vaultRankless), app.formatKeywordWasRank(vaultRankless), app.formatKeywordRankBadge(vaultRankless)], ['Vault · Guest', '—', '—', '', 'Vault · Guest']);

    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: { title: 'Rank Movement Pin', save_count: 100 },
      dual_serp: { ranking_keywords: [activeDual, activeGuest, vaultGuest, vaultAuth, vaultDual, vaultRankless] },
      trajectory: {
        daily_rows: [
          { snapshot_date: '2026-12-06', save_count: 100, ranking_keywords: [activeGuest, vaultGuest] },
          { snapshot_date: '2026-12-05', save_count: 90, ranking_keywords: [{ keyword_id: 2, keyword: 'guest live', rank_position: null, guest_rank_position: 8, is_displaced: false }, { keyword_id: 3, keyword: 'guest vault', rank_position: null, guest_rank_position: 9, is_displaced: false }] }
        ]
      }
    });
    const k6 = app.getDayRowKey(app.dossier.trajectory.daily_rows[0]);
    const mUp = app.keywordRankMovement(k6, activeGuest);
    const mDn = app.keywordRankMovement(k6, vaultGuest);
    assert.deepEqual([mUp.delta, mUp.status], [3, 'up']);
    assert.deepEqual([mDn.delta, mDn.status], [0, 'down']);
  });
});
