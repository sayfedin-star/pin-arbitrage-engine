/**
 * tests/95-pr13-track5-verifier-v6.test.mjs
 *
 * Dedicated Offline V6 Live Read-Only Verifier Evaluator & Multi-Workspace Loopback Sweep Tests.
 * Covers every Phase 2-4 V6 contract evaluator (valid & failing inputs), strict GET/HEAD-only
 * enforcement, SSR bootstrap byte ceilings & secret redaction, active-workspace isolation,
 * and end-to-end multi-workspace sweep over a real 127.0.0.1:0 Fastify server.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runLiveReadOnlyVerification } from '../scripts/verify-live-readonly.mjs';
import { fetchReadOnly, formatMarkdownSummary } from '../scripts/lib/verify-live-evaluators.mjs';
import {
  V6_BUDGETS,
  extractActiveWorkspaces,
  selectRepresentativePinId,
  evaluateSsrBootstrap,
  evaluateTaxonomyV6Contract,
  evaluateTaxonomyRetiredSurfaceRejection,
  evaluateRadarWindowsContract,
  evaluateDomainsPageContract,
  evaluateDomainsV6Contract,
  evaluateDomainEnrichmentTelemetry,
  evaluatePinDossierHtmlContract,
  evaluatePinDossierV6Contract
} from '../scripts/lib/verify-live-v6-evaluators.mjs';
import {
  evaluateCampaignHeaderRoomParity,
  evaluateWirePayloadCap,
  evaluateBannedLegacyDomTokens,
  evaluateZeroSelfRefPins
} from '../scripts/lib/verify-live-v6-parity.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { TEST_API_KEY, TEST_ENCRYPTION_KEY_HEX, makeTestApp } from './helpers/mock-harness.mjs';
import { buildMultiWorkspaceV6MockSql, TRACK5_POPULATED_PIN_ID } from './helpers/pr13-track5-loopback-fixture.mjs';

function makeBootstrapHtml(bootstrapObj, activeWid = 1, extraHtml = '') {
  return `<!DOCTYPE html><html><head><script>window.__PAE_ACTIVE_WORKSPACE_ID__=${activeWid};</script><script>window.__PAE_SSR_BOOTSTRAP__=${JSON.stringify(bootstrapObj)};</script></head><body>${extraHtml}</body></html>`;
}

function makeValidTaxonomyPayload(overrides = {}) {
  return {
    success: true, workspace_id: 1, surface: 'all',
    surface_counts: { all: 20, active_serp: 12, displaced_vault: 3, newborn: 2, related: 3 },
    tabs: { pairs_triplets: { active_mode: 'pairs', pairs: [{ key: 'a|b', label: 'A + B', pin_count: 5 }], pairs_total: 1, triplets: [{ key: 'a|b|c', label: 'A + B + C', pin_count: 3 }], triplets_total: 1 } },
    ...overrides
  };
}

function makeDomainRow(domain, overrides = {}) {
  const linkless = domain === 'uploaded by user';
  return {
    domain, total_pins: 10, unique_urls: linkless ? 0 : 5, pins_per_url: linkless ? null : 2.0,
    active_serp_pins: 4, top3_pins: 1, top10_pins: 3, displaced_pins: 1, visibility_score: 64,
    total_saves: 2400, daily_saves_velocity: 11.5, avg_velocity: 11.5, accounts_count: 1, sample_accounts: ['creator_one'],
    age_days: linkless ? null : 400, age_years: linkless ? null : 1.1,
    age_status: linkless ? 'organic_unlinked' : 'resolved', ad_network: linkless ? 'organic_unlinked' : 'mediavine',
    ads_txt_status: linkless ? 'organic_unlinked' : 'verified', ...overrides
  };
}

function makeValidDossierPayload(overrides = {}) {
  const tags = Array.from({ length: 9 }, (_, i) => `Vision Tag ${i + 1}`);
  return {
    success: true,
    pin_id: '1098245059167667976',
    creative: {
      visual_annotations: tags,
      visual_annotations_detailed: tags.map((name) => ({ name, is_live: true })),
      is_deleted: false,
      deleted_status: null,
      daily_save_velocity: 14.2,
      delta_saves_24h: 14
    },
    creator_summary: {
      saved_by_username: 'boho_chef',
      saved_by_is_personal: false,
      saved_by_is_tracked: true,
      is_owned: true,
      is_removed_404: false,
      removed_at: null,
      origin_creator: null,
      official_domain_owner: null
    },
    campaigns: [
      { folder_id: 1, folder_name: 'Campaign Alpha', source_type: 'manual', membership_type: 'tracked' },
      { folder_id: 2, folder_name: 'Campaign Beta', source_type: 'serp', membership_type: 'cluster_serp' }
    ],
    dual_serp: { ranking_keywords: [{ keyword_id: 10, keyword: 'boho decor' }] },
    related_pins: { reverse_edges: [] },
    ...overrides
  };
}

describe('95. PR #13 Track 5 — V6 Live Read-Only Verifier Contracts & Multi-Workspace Loopback Sweep', () => {
  it('enforces strictly GET/HEAD verbs in fetchReadOnly and rejects mutating HTTP methods', async () => {
    const seenMethods = [];
    const stubFetch = async (_url, init) => {
      seenMethods.push(init.method);
      return new Response(init.method === 'HEAD' ? '' : '{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    const getRes = await fetchReadOnly('http://127.0.0.1:9999', '/api/health', { apiKey: TEST_API_KEY, fetchImpl: stubFetch });
    const headRes = await fetchReadOnly('http://127.0.0.1:9999', '/vendor/tailwind.css', { method: 'HEAD', apiKey: TEST_API_KEY, fetchImpl: stubFetch });
    assert.equal(getRes.status, 200);
    assert.equal(headRes.status, 200);
    assert.deepEqual(seenMethods, ['GET', 'HEAD']);

    for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await assert.rejects(
        () => fetchReadOnly('http://127.0.0.1:9999', '/api/folders', { method: verb, apiKey: TEST_API_KEY, fetchImpl: stubFetch }),
        /strictly GET\/HEAD only/i
      );
    }
    assert.deepEqual(seenMethods, ['GET', 'HEAD'], 'Rejected mutating verbs must never invoke fetchImpl');
  });

  it('evaluates SSR bootstrap byte ceilings (3,584 B standard / 7,168 B discovery), secret redaction, and workspace isolation', () => {
    assert.equal(V6_BUDGETS.ssrBootstrapStandardMaxBytes, 3584);
    assert.equal(V6_BUDGETS.ssrBootstrapDiscoverMaxBytes, 7168);

    const validBoot = {
      v: 1,
      workspace_id: 2,
      slices: {
        workspaces: { active_workspace_id: 2, workspaces: [{ id: 1 }, { id: 2 }] },
        workspace_settings: { workspace_id: 2, cookie_status: { has_cookie: true, preview: '[CONFIGURED]' } }
      }
    };
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml(validBoot, 2), route: '/radar', expectedWorkspaceId: 2 }).pass, true);

    // Exact standard 3,584 B ceiling vs 3,585 B overflow
    const baseObj = { v: 1, workspace_id: 1, slices: { pad: '' } };
    const overhead = Buffer.byteLength(`<script>window.__PAE_SSR_BOOTSTRAP__=${JSON.stringify(baseObj)};</script>`, 'utf8');
    const exactStandard = { v: 1, workspace_id: 1, slices: { pad: 'a'.repeat(3584 - overhead) } };
    const overStandard = { v: 1, workspace_id: 1, slices: { pad: 'a'.repeat(3585 - overhead) } };
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml(exactStandard, 1), route: '/radar', maxBytes: 3584, expectedWorkspaceId: 1 }).pass, true);
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml(overStandard, 1), route: '/radar', maxBytes: 3584, expectedWorkspaceId: 1 }).pass, false);

    // Exact discovery 7,168 B ceiling vs 7,169 B overflow
    const exactDiscover = { v: 1, workspace_id: 1, slices: { pad: 'b'.repeat(7168 - overhead) } };
    const overDiscover = { v: 1, workspace_id: 1, slices: { pad: 'b'.repeat(7169 - overhead) } };
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml(exactDiscover, 1), route: '/discover', maxBytes: 7168, expectedWorkspaceId: 1 }).pass, true);
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml(overDiscover, 1), route: '/discover', maxBytes: 7168, expectedWorkspaceId: 1 }).pass, false);

    // Secret leaks (enc:v1:, forbidden keys, leaked preview) & workspace isolation failure
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml({ v: 1, workspace_id: 1, slices: { note: 'enc:v1:abc:def:ghi' } }, 1), expectedWorkspaceId: 1 }).pass, false);
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml({ v: 1, workspace_id: 1, slices: { settings: { pinterest_cookie_enc: 'cipher' } } }, 1), expectedWorkspaceId: 1 }).pass, false);
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml({ v: 1, workspace_id: 1, slices: { workspace_settings: { cookie_status: { preview: '_pinterest_sess=leak' } } } }, 1), expectedWorkspaceId: 1 }).pass, false);
    assert.equal(evaluateSsrBootstrap({ html: makeBootstrapHtml(validBoot, 1), route: '/radar', expectedWorkspaceId: 2 }).pass, false);
    assert.equal(evaluateSsrBootstrap({ html: '<html><body>no bootstrap</body></html>', route: '/radar', expectedWorkspaceId: 1 }).pass, false);
  });

  it('evaluates Taxonomy 5-surface purity, Pairs & Triplets, 65 KiB wire cap, and retired creators 400 rejection', () => {
    assert.equal(V6_BUDGETS.taxonomyWireMaxBytes, 65 * 1024);

    const valid = makeValidTaxonomyPayload();
    assert.equal(evaluateTaxonomyV6Contract(valid, 65 * 1024 - 1, { expectedWorkspaceId: 1 }).pass, true);
    assert.equal(evaluateTaxonomyV6Contract(valid, 65 * 1024, { expectedWorkspaceId: 1 }).pass, false, 'Must fail at or above strict < 65 KiB wire cap');

    const withCreatorsCount = makeValidTaxonomyPayload({ surface_counts: { ...valid.surface_counts, creators: 4 } });
    assert.equal(evaluateTaxonomyV6Contract(withCreatorsCount, 4096).pass, false, 'Must fail if retired creators key appears in surface_counts');

    const missingNewborn = makeValidTaxonomyPayload({ surface_counts: { all: 5, active_serp: 5, displaced_vault: 0, related: 0 } });
    assert.equal(evaluateTaxonomyV6Contract(missingNewborn, 4096).pass, false, 'Must fail if any of the 5 surfaces is missing');

    const noPairsTriplets = makeValidTaxonomyPayload({ tabs: {} });
    assert.equal(evaluateTaxonomyV6Contract(noPairsTriplets, 4096).pass, false, 'Must require first-class pairs_triplets');

    const legacyMatrix = makeValidTaxonomyPayload({ tabs: { ...valid.tabs, cross_surface_matrix: [] } });
    assert.equal(evaluateTaxonomyV6Contract(legacyMatrix, 4096).pass, false, 'Must reject retired cross_surface_matrix');

    assert.equal(evaluateTaxonomyV6Contract(valid, 4096, { expectedWorkspaceId: 2 }).pass, false, 'Must fail on workspace_id mismatch');

    assert.equal(evaluateTaxonomyRetiredSurfaceRejection(400, { success: false, error: 'BAD_REQUEST' }).pass, true);
    assert.equal(evaluateTaxonomyRetiredSurfaceRejection(200, { success: true }).pass, false);
    assert.equal(evaluateTaxonomyRetiredSurfaceRejection(404, { success: false }).pass, false);
  });

  it('evaluates Workspace Radar 24h/3d 200 and retired multi-day window 400 rejection', () => {
    const okPulse = { success: true, breakout_pins: [{ pin_id: '100000000001', save_count: 100, daily_save_velocity: 5 }] };
    const passEval = evaluateRadarWindowsContract({
      validResponses: [
        { window: '24h', status: 200, payload: okPulse, bytes: 2048 },
        { window: '3d', status: 200, payload: okPulse, bytes: 2048 }
      ],
      retiredResponses: [
        { window: '7d', status: 400, payload: { success: false, error: 'BAD_REQUEST' } },
        { window: '30d', status: 400, payload: { success: false, error: 'BAD_REQUEST' } }
      ]
    });
    assert.equal(passEval.pass, true);

    const failRetired200 = evaluateRadarWindowsContract({
      validResponses: [
        { window: '24h', status: 200, payload: okPulse, bytes: 2048 },
        { window: '3d', status: 200, payload: okPulse, bytes: 2048 }
      ],
      retiredResponses: [{ window: '7d', status: 200, payload: okPulse }]
    });
    assert.equal(failRetired200.pass, false);

    const failMissing3d = evaluateRadarWindowsContract({
      validResponses: [{ window: '24h', status: 200, payload: okPulse, bytes: 2048 }],
      retiredResponses: [{ window: '30d', status: 400, payload: { success: false } }]
    });
    assert.equal(failMissing3d.pass, false);
  });

  it('evaluates Domain 4-KPI / 5-column contract, organic linkless KPI separation, and non-fatal rollup telemetry', () => {
    const domainsHtml = getDomainsPageHtml('');
    const htmlEval = evaluateDomainsPageContract(domainsHtml);
    assert.equal(htmlEval.pass, true);
    assert.equal(htmlEval.kpiCount, 4);
    assert.equal(htmlEval.columnCount, 5);
    assert.equal(evaluateDomainsPageContract('<table><thead><tr><th>Only 1</th></tr></thead></table>').pass, false);
    const sixColHtml = domainsHtml.replace(/<\/thead>/i, '').replace(/<thead\b[^>]*>[\s\S]*$/i, '') + '<thead><tr><th>1</th><th>2</th><th>3</th><th>4</th><th>5</th><th>6</th></tr></thead>';
    assert.equal(evaluateDomainsPageContract(sixColHtml).pass, false, 'Verifier must fail legacy 6-column leaderboard');

    const extRow = makeDomainRow('alpha.example');
    const linklessRow = makeDomainRow('uploaded by user');
    const validAll = {
      success: true, workspace_id: 1, total: 2, total_domains: 2,
      overview: { total_domains: 1, top5_monopoly_pct: 100, baby_giants_count: 1, avg_pins_per_url: 2.0 },
      domains: [extRow, linklessRow]
    };
    const validLinkless = {
      success: true, workspace_id: 1, total: 1, total_domains: 1,
      overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null },
      domains: [linklessRow]
    };
    assert.equal(evaluateDomainsV6Contract({
      allPayload: validAll, linklessPayload: validLinkless,
      linklessDossierRes: { status: 200, json: { success: true, domain: 'uploaded by user' } }, expectedWorkspaceId: 1
    }).pass, true);

    // Empty workspace passes cleanly
    const emptyDom = {
      success: true, workspace_id: 2, total: 0, total_domains: 0,
      overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null },
      domains: []
    };
    assert.equal(evaluateDomainsV6Contract({ allPayload: emptyDom, linklessPayload: emptyDom, expectedWorkspaceId: 2 }).pass, true);

    // Linkless wrongly included in ranked-domain KPI totals -> FAIL
    const pollutedAll = { ...validAll, overview: { ...validAll.overview, total_domains: 2 } };
    assert.equal(evaluateDomainsV6Contract({ allPayload: pollutedAll, linklessPayload: validLinkless, expectedWorkspaceId: 1 }).pass, false);
    const pollutedLinkless = { ...validLinkless, overview: { ...validLinkless.overview, total_domains: 1 } };
    assert.equal(evaluateDomainsV6Contract({ allPayload: validAll, linklessPayload: pollutedLinkless, expectedWorkspaceId: 1 }).pass, false);
    // External domain leaking into linkless view -> FAIL
    assert.equal(evaluateDomainsV6Contract({ allPayload: validAll, linklessPayload: { ...validLinkless, domains: [extRow] }, expectedWorkspaceId: 1 }).pass, false);
    // Non-interactive linkless dossier 404 when linkless pins exist -> FAIL
    assert.equal(evaluateDomainsV6Contract({ allPayload: validAll, linklessPayload: validLinkless, linklessDossierRes: { status: 404, json: { success: false } }, expectedWorkspaceId: 1 }).pass, false);

    // Non-fatal enrichment telemetry across complete, partial, empty, and degraded 503 states
    for (const [whoisRes, adsRes, expectedState] of [
      [{ status: 200, json: { success: true, stats: { total_domains: 10, checked_domains: 10, percent_complete: 100 } } }, { status: 200, json: { success: true, stats: { total_domains: 10, checked_domains: 10, percent_complete: 100 } } }, 'complete'],
      [{ status: 200, json: { success: true, stats: { total_domains: 10, checked_domains: 4, percent_complete: 40 } } }, { status: 200, json: { success: true, stats: { total_domains: 10, checked_domains: 2, percent_complete: 20 } } }, 'partial'],
      [{ status: 200, json: { success: true, stats: { total_domains: 0, checked_domains: 0, percent_complete: 0 } } }, { status: 200, json: { success: true, stats: { total_domains: 0, checked_domains: 0, percent_complete: 100 } } }, 'empty'],
      [{ status: 503, json: null }, { status: 503, json: null }, 'unavailable']
    ]) {
      const tel = evaluateDomainEnrichmentTelemetry({ domainsPayload: { cached: true, overview: { total_domains: 10 }, missing_age_domains: ['x.com'], missing_ad_domains: [] }, whoisStatusRes: whoisRes, adsStatusRes: adsRes });
      assert.equal(tel.pass, true);
      assert.equal(tel.nonFatal, true);
      assert.equal(tel.coverageState, expectedState);
    }
  });

  it('evaluates Pin Dossier <= 9 visual annotations, untruncated campaign provenance, personal-account & removed-404 indicators', () => {
    const pinHtml = getPinDetailPageHtml(TRACK5_POPULATED_PIN_ID);
    assert.equal(evaluatePinDossierHtmlContract(pinHtml).pass, true);
    assert.equal(evaluatePinDossierHtmlContract('<div>incomplete</div>').pass, false);

    // 9-tag canonical delivery + 6 untruncated campaigns -> PASS
    const tags9 = Array.from({ length: 9 }, (_, i) => `Tag ${i + 1}`);
    const campaigns6 = Array.from({ length: 6 }, (_, i) => ({ folder_id: i + 1, folder_name: `Campaign ${i + 1}`, source_type: 'manual', membership_type: 'tracked' }));
    const maxDossier = makeValidDossierPayload({
      creative: { ...makeValidDossierPayload().creative, visual_annotations: tags9, visual_annotations_detailed: tags9.map((name) => ({ name, is_live: true })) },
      campaigns: campaigns6
    });
    assert.equal(evaluatePinDossierV6Contract(maxDossier, { expectedMinAnnotations: 9, expectedMinCampaigns: 6 }).pass, true);

    // > 9 tags OR truncated visual_annotations_detailed OR campaigns_truncated -> FAIL
    const over9 = makeValidDossierPayload({
      creative: { ...makeValidDossierPayload().creative, visual_annotations: [...tags9, 'Tag 10'], visual_annotations_detailed: [...tags9, 'Tag 10'].map((name) => ({ name })) }
    });
    assert.equal(evaluatePinDossierV6Contract(over9).pass, false);
    const truncatedDetailed = makeValidDossierPayload({
      creative: { ...makeValidDossierPayload().creative, visual_annotations: tags9, visual_annotations_detailed: tags9.slice(0, 5).map((name) => ({ name })) }
    });
    assert.equal(evaluatePinDossierV6Contract(truncatedDetailed).pass, false);
    assert.equal(evaluatePinDossierV6Contract(makeValidDossierPayload({ campaigns_truncated: true })).pass, false);

    // Clean personal-account indicator -> PASS; tracked/404 bleed on personal account -> FAIL
    const personalDossier = makeValidDossierPayload({
      creator_summary: { saved_by_username: 'personal_jane', saved_by_is_personal: true, saved_by_is_tracked: false, is_owned: false, is_removed_404: false, removed_at: null, origin_creator: null, official_domain_owner: null }
    });
    assert.equal(evaluatePinDossierV6Contract(personalDossier).pass, true);
    assert.equal(evaluatePinDossierV6Contract(makeValidDossierPayload({
      creator_summary: { ...personalDossier.creator_summary, saved_by_is_tracked: true }
    })).pass, false);

    // Clean removed-404 pin + business creator tombstones -> PASS; non-null velocity on deleted pin -> FAIL
    const tombstoneDossier = makeValidDossierPayload({
      creative: { ...makeValidDossierPayload().creative, is_deleted: true, deleted_status: 'archived_404', daily_save_velocity: null, delta_saves_24h: null },
      creator_summary: { ...makeValidDossierPayload().creator_summary, is_removed_404: true, removed_at: '2026-12-10T00:00:00.000Z' }
    });
    assert.equal(evaluatePinDossierV6Contract(tombstoneDossier).pass, true);
    assert.equal(evaluatePinDossierV6Contract(makeValidDossierPayload({
      creative: { ...tombstoneDossier.creative, daily_save_velocity: 12 }
    })).pass, false);
    assert.equal(evaluatePinDossierV6Contract(makeValidDossierPayload({
      creator_summary: { ...tombstoneDossier.creator_summary, removed_at: 'not-a-date' }
    })).pass, false);

    // Active workspace & representative pin selectors
    assert.deepEqual(
      extractActiveWorkspaces({ workspaces: [{ id: 1, name: 'WS1' }, { id: 1, name: 'Dup' }, { id: 2, is_active: false }, { id: 3, name: 'WS3' }] }).map((w) => w.id),
      [1, 3]
    );
    assert.equal(selectRepresentativePinId({ watchlistPayload: { items: [{ entity_type: 'pin', entity_key: '987654321012' }] } }), '987654321012');
  });

  it('evaluates V6 Campaign Header parity, <65 KB wire cap, banned legacy DOM tokens (/\\b_isSh\\b/), and zero self-ref/UMP metadata keys', () => {
    const folderPayload = {
      folder: {
        id: 11,
        header_counts: {
          keyword_count: 2, unique_pins_count: 14, promoted_ads_count: 1, taxonomy_terms_count: 5,
          discovered_creator_count: 3, domain_count: 2, pinned_domain_count: 1, newborn_inbox_count: 1
        }
      }
    };
    const matchingRooms = {
      keywords: { status: 200, json: { keywords: [{ id: 1 }, { id: 2 }] } },
      crossover: { status: 200, json: { crossover: { summary: { total_unique_pins: 14 } } } },
      promotedAds: { status: 200, json: { total: 1 } },
      taxonomy: { status: 200, json: { telemetry: { campaign_total_unique_slugs: 5 } } },
      creators: { status: 200, json: { pagination: { total: 3 }, totals: { total_linked: 3, total_discovered: 0, total_creators: 3 } } },
      domains: { status: 200, json: { total_domains: 2, overview: { total_domains: 2 } } },
      pinnedDomains: { status: 200, json: { pinned_domains: [{ domain: 'pinned.example' }] } },
      newbornInbox: { status: 200, json: { total: 1 } }
    };
    assert.equal(evaluateCampaignHeaderRoomParity({ folderPayload, rooms: matchingRooms }).pass, true);
    const badCreators = evaluateCampaignHeaderRoomParity({ folderPayload, rooms: { ...matchingRooms, creators: { status: 200, json: { pagination: { total: 2 }, totals: { total_linked: 1, total_discovered: 1, total_creators: 2 } } } } });
    assert.equal(badCreators.pass, false);
    assert.equal(badCreators.mismatches[0].room, 'creators');
    const badPromoted = evaluateCampaignHeaderRoomParity({ folderPayload, rooms: { ...matchingRooms, promotedAds: { status: 200, json: { total: 9 } } } });
    assert.equal(badPromoted.pass, false);
    assert.equal(badPromoted.mismatches[0].room, 'promotedAds');
    const badDomains = evaluateCampaignHeaderRoomParity({ folderPayload, rooms: { ...matchingRooms, domains: { status: 200, json: { total_domains: 1, overview: { total_domains: 1 } } } } });
    assert.equal(badDomains.pass, false);
    assert.equal(badDomains.mismatches[0].room, 'domains');
    const badPinned = evaluateCampaignHeaderRoomParity({ folderPayload, rooms: { ...matchingRooms, pinnedDomains: { status: 200, json: { pinned_domains: [{ domain: 'a.com' }, { domain: 'b.com' }] } } } });
    assert.equal(badPinned.pass, false);
    assert.equal(badPinned.mismatches[0].room, 'pinnedDomains');
    const badKeywords = evaluateCampaignHeaderRoomParity({ folderPayload, rooms: { ...matchingRooms, keywords: { status: 200, json: { folder: { header_counts: { keyword_count: 2 }, items: [{ id: 1 }] } } } } });
    assert.equal(badKeywords.pass, false);
    assert.equal(badKeywords.mismatches[0].room, 'keywords');

    assert.equal(evaluateWirePayloadCap(65 * 1024 - 1, { label: 'cx' }).pass, true);
    assert.equal(evaluateWirePayloadCap(65 * 1024, { label: 'cx' }).pass, false);
    assert.equal(evaluateWirePayloadCap({ pad: 'x'.repeat(67_000) }).pass, false);

    assert.equal(evaluateBannedLegacyDomTokens('<script>const fn = _isSharedMultiTenantHost;</script>').pass, true);
    for (const tok of [
      'Monthly Reach', 'Profile Views', 'Visual Lens', 'Ungrouped', 'UNASSIGNED',
      'all_creators', 'min_folder_age_days', 'max_daily_velocity', 'skip_rising_velocity', 'tracked_only_pins_count', '_isSh'
    ]) {
      const ev = evaluateBannedLegacyDomTokens(`<div>${tok}</div>`);
      assert.equal(ev.pass, false, `Expected banned DOM token failure for ${tok}`);
      assert.ok(ev.foundTokens.includes(tok));
    }

    assert.equal(evaluateZeroSelfRefPins({ pins: [{ pin_id: '1001', root_pin_id: '999', canonical_pin_id: '888', metadata: { seo_title: 'Clean Pin' } }] }).pass, true);
    assert.equal(evaluateZeroSelfRefPins({ pins: [{ pin_id: '1001', root_pin_id: '1001', metadata: {} }] }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ pins: [{ pin_id: '1001', canonical_pin_id: '1001', metadata: {} }] }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ pins: [{ pin_id: '1001', metadata: { save_count: 10, daily_save_velocity: 2.5 } }] }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ breakout_pins: [{ pin_id: '2001', root_pin_id: '2001', metadata: {} }] }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ fresh_rocket_pins: [{ pin_id: '2002', metadata: { daily_save_velocity: 5 } }] }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ vault_surge_pins: [{ pin_id: '2003', canonical_pin_id: '2003', metadata: {} }] }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ crossover: { pins: [{ pin_id: '2004', root_pin_id: '2004', metadata: {} }] } }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ crossover: { pins: [{ pin_id: '2005', metadata: { repin_count: 99 } }] } }).pass, false);
    assert.equal(evaluateZeroSelfRefPins({ self_ref_pins_count: 1 }).pass, false);
  });

  it('executes full dynamic multi-workspace V6 read-only sweep over loopback 127.0.0.1:0 (populated auth WS1 + empty cookie-less WS2)', async () => {
    invalidateWorkspaceCaches();
    await invalidateEdgeCache();
    const baseSql = buildMultiWorkspaceV6MockSql();
    const v6LoopbackSql = new Proxy(baseSql, {
      apply(target, thisArg, args) {
        const res = Reflect.apply(target, thisArg, args);
        const q = Array.isArray(args[0]) ? args[0].join(' ? ') : '';
        if (!/FROM keyword_folders/i.test(q) || typeof res?.then !== 'function') return res;
        const mapped = res.then((rows) => (Array.isArray(rows)
          ? rows.map((r) => ({ ...r, taxonomy_terms_count: r.taxonomy_terms_count ?? 0, newborn_inbox_count: r.newborn_inbox_count ?? 0, pin_graph_seeds_count: r.pin_graph_seeds_count ?? 0 }))
          : rows));
        return Object.assign(mapped, res);
      }
    });
    const app = makeTestApp({
      sql: v6LoopbackSql,
      env: { APP_COMMIT_SHA: 'abcdef1234567', COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    const recordedCalls = [];
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const spyFetch = async (url, init = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        const headers = init.headers || {};
        recordedCalls.push({
          method,
          url: String(url),
          workspaceId: headers['x-workspace-id'] || null
        });
        return await globalThis.fetch(url, init);
      };

      const report = await runLiveReadOnlyVerification(
        { APP_PUBLIC_URL: address, API_SECRET_KEY: TEST_API_KEY, EXPECTED_SHA: 'abcdef1' },
        { fetchImpl: spyFetch }
      );

      const failed = report.checks.filter((c) => !c.pass);
      assert.equal(report.allPassed, true, `Multi-workspace loopback sweep failed checks: ${JSON.stringify(failed)}`);
      assert.deepEqual(report.workspacesChecked, [1, 2]);
      assert.equal(recordedCalls.length > 30, true);
      assert.equal(
        recordedCalls.every((c) => c.method === 'GET' || c.method === 'HEAD'),
        true,
        `Strictly GET/HEAD verbs only; saw: ${[...new Set(recordedCalls.map((c) => c.method))].join(',')}`
      );
      assert.equal(recordedCalls.some((c) => c.method === 'HEAD'), true, 'Expected read-only HEAD probe');
      assert.equal(recordedCalls.some((c) => c.workspaceId === '1'), true);
      assert.equal(recordedCalls.some((c) => c.workspaceId === '2'), true);

      const ws1Summary = report.workspaceSummaries.find((w) => w.id === 1);
      const ws2Summary = report.workspaceSummaries.find((w) => w.id === 2);
      assert.equal(ws1Summary?.hasCookie, true, 'WS1 must be detected as authenticated cookie profile');
      assert.equal(ws1Summary?.foldersCount, 1);
      assert.equal(ws1Summary?.representativePinId, TRACK5_POPULATED_PIN_ID);
      assert.equal(ws1Summary?.domainEnrichment, 'partial');
      assert.equal(ws2Summary?.hasCookie, false, 'WS2 must be detected as empty cookie-less profile');
      assert.equal(ws2Summary?.foldersCount, 0);
      assert.equal(ws2Summary?.representativePinId, null);
      assert.equal(ws2Summary?.domainEnrichment, 'empty');

      assert.ok(report.checks.some((c) => c.name.includes('[WS1]') && c.name.includes('/api/folders/11/taxonomy') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('[WS1]') && c.name.includes(`/api/pins/${TRACK5_POPULATED_PIN_ID}`) && c.name.includes('<= 9 annotations') && c.detail.includes('annotations=9, campaigns=4') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('[WS1]') && c.name.includes('/api/domains/dossier?domain=bohokitchen.com') && c.detail.includes('norm=ok') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('[WS1]') && c.name.includes('Campaign Header vs Room Counts Parity') && c.detail.includes('pinGraphSeeds:0') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('[WS1]') && c.name.includes('Linkless Separation') && c.detail.includes('rows=2/2, externalKpi=1, linkless=1, linklessDossier=HTTP200') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('[WS1]') && c.name.includes('Diagnostic Telemetry') && c.detail.includes('state=partial') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('[WS2]') && c.name.includes('Empty Fresh DB WS2') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('Cross-WS -> 404') && c.detail.includes('taxonomy=HTTP404') && c.pass));

      const summaryMd = formatMarkdownSummary(report);
      assert.ok(summaryMd.includes('Workspaces Swept**: `[1, 2]`'));

      // Negative fail-closed sweep: inject enc:v1: secret leak on WS2 /radar HTML -> verifier MUST fail closed
      const leakyFetch = async (url, init = {}) => {
        const res = await globalThis.fetch(url, init);
        const rawUrl = String(url);
        const wid = String(init.headers?.['x-workspace-id'] || '');
        if (rawUrl.endsWith('/radar') && wid === '2') {
          const body = await res.text();
          return new Response(body.replace('</body>', '<script>/* enc:v1:leaked */</script></body>'), {
            status: res.status,
            headers: res.headers
          });
        }
        return res;
      };
      const leakyReport = await runLiveReadOnlyVerification(
        { APP_PUBLIC_URL: address, API_SECRET_KEY: TEST_API_KEY, EXPECTED_SHA: 'abcdef1' },
        { fetchImpl: leakyFetch }
      );
      assert.equal(leakyReport.allPassed, false, 'Verifier must fail closed when enc:v1: leaks in SSR HTML');
      assert.ok(leakyReport.checks.some((c) => c.name.includes('[WS2] GET /radar HTML') && !c.pass && c.detail.includes('enc:v1:')));
    } finally {
      invalidateWorkspaceCaches();
      await app.close();
    }
  });
});
