/**
 * tests/228-pr04-rfc3-hydration-and-domain-dossier-nullability.test.mjs
 *
 * PR-04 Wave 2A Comprehensive Behavioral Suite (<= 490 NL, zero fs reads):
 * 1. RFC-3 hydration invariants (`catalog-hydration`, `ingest-normalizer-fields`, `repository-upsert-sql`)
 * 2. Strict 7d rolling gains (`ROLLING_GAINS_7D_MIN_SPAN_DAYS = 7`: 5d/6d -> null, 7d -> exact int,
 *    optional `referenceDate` staleness gate, ceiling `>= 10,000,001` -> 0, hydration jump -> 0)
 * 3. Domain Dossier Multi-WS `gains_7d` isolation across all SQL query branches + `NULL` preservation
 *    (`saves`, `gains_7d`, `delta_saves_24h`, `delta_repins_24h`, `summary.avg_saves`, `total_gains_7d`,
 *    `accounts`, `money_urls`, `keyword_monopoly`, Visual DNA split, client `compareNullableDesc` & `getArtG7`)
 * 4. Pin Dossier nullable engagement counts (`comment_count`, `share_count`, `reaction_count`) & staleness
 * 5. Pulse `repin_count: null` + Search Autocomplete `save_count: null` & workspace-anchored `live_domains` velocity
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ROLLING_GAINS_7D_MIN_SPAN_DAYS,
  PINTEREST_METRIC_CEILING
} from '../src/lib/hydration-sql.mjs';
import { calculateRollingGainsFromSnapshots } from '../src/lib/math-rolling-gains.mjs';
import {
  normalizePinResourceDetails,
  upsertMasterCatalogNonDestructiveTx
} from '../src/modules/pins/catalog-hydration.mjs';
import { extractIncomingMetricSignals } from '../src/modules/pins/ingest-normalizer-fields.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import { computeSaveWindowGain } from '../src/modules/pins/dossier-velocity-helpers.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import {
  queryDomainSerpPins,
  queryDomainMasterPins
} from '../src/modules/domains/dossier-blueprint-queries.mjs';
import { consolidateDomainPins } from '../src/modules/domains/dossier-blueprint-aggregators.mjs';
import { buildVisualDnaProfile } from '../src/modules/domains/dossier-blueprint-visual-dna.mjs';
import { getDomainDeepDossier } from '../src/modules/domains/dossier-blueprint-service.mjs';
import { getGlobal24hPulseService } from '../src/modules/pulse/service.mjs';
import {
  queryAutocompleteDomains,
  queryAutocompletePins
} from '../src/modules/search/autocomplete-queries.mjs';
import { searchMultiEntityAutocomplete } from '../src/modules/search/autocomplete-service.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDomainsStudioHubPinsKeywordsHtml } from '../src/ui/domains/domains-studio-hub-pins-keywords.mjs';
import { getDomainsStudioHubArticlesHtml } from '../src/ui/domains/domains-studio-hub-articles.mjs';
import { getPinDetailsOverviewHtml } from '../src/ui/pin-details/view-overview.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { makePinDossierRig } from './helpers/phase4-pin-dossier-ui-tests.mjs';

describe('228.1 RFC-3 Hydration Invariants & Strict 7d Rolling Gains SSOT', () => {
  it('enforces is_hydrated === (saves !== null), suppresses unhydrated repin leaks, and strips hydration_attempted_utc on hydration', async () => {
    assert.equal(ROLLING_GAINS_7D_MIN_SPAN_DAYS, 7);

    // 1. normalizePinResourceDetails: null saves MUST emit is_hydrated: false even with repins/annotations/created_at
    const unhydratedDetails = normalizePinResourceDetails({
      pin_id: '228000000001',
      save_count: null,
      repin_count: 88,
      visual_annotations: ['Modern Kitchen'],
      created_at_pinterest: '2026-01-10T00:00:00Z'
    });
    assert.equal(unhydratedDetails.saves, null);
    assert.equal(unhydratedDetails.is_hydrated, false);

    const zeroHydrated = normalizePinResourceDetails({
      pin_id: '228000000002',
      save_count: 0,
      repin_count: 0
    });
    assert.equal(zeroHydrated.saves, 0);
    assert.equal(zeroHydrated.is_hydrated, true);

    const catSql = createMockSql(() => [{ pin_id: '228000000001' }]);
    await upsertMasterCatalogNonDestructiveTx(catSql, [unhydratedDetails, zeroHydrated]);
    const catUpsert = catSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(catUpsert);
    assert.match(catUpsert.sql, /EXCLUDED\.save_count IS NOT NULL/i);
    assert.match(catUpsert.sql, /-\s*CASE\s+WHEN[\s\S]*?THEN\s+'hydration_attempted_utc'/i);

    // 2. extractIncomingMetricSignals: unhydrated grid source (BaseSearchResource) suppresses leaked repins AND unhydrated 0 saves
    const gridLeakedRepin = extractIncomingMetricSignals({
      pin_id: '228000000003',
      _source: 'BaseSearchResource',
      repin_count: 42,
      save_count: 0
    });
    assert.deepEqual([gridLeakedRepin.saveCount, gridLeakedRepin.repinCount, gridLeakedRepin.hasExplicitRepins], [null, null, false]);
    const gridPosSaveLeakRepin = extractIncomingMetricSignals({
      pin_id: '228000000003',
      _source: 'BaseSearchResource',
      repin_count: 42,
      save_count: 150
    });
    assert.deepEqual([gridPosSaveLeakRepin.saveCount, gridPosSaveLeakRepin.repinCount, gridPosSaveLeakRepin.hasExplicitRepins], [150, null, false]);

    const explicitPidgetsRepin = extractIncomingMetricSignals({
      pin_id: '228000000004',
      repin_count: 42,
      save_count: null,
      is_hydrated: false,
      _repin_source: 'pidgets',
      has_explicit_repins: true
    });
    assert.equal(explicitPidgetsRepin.repinCount, 42);
    assert.equal(explicitPidgetsRepin.hasExplicitRepins, true);

    const genuineZeroRepin = extractIncomingMetricSignals({
      pin_id: '228000000005',
      repin_count: 0,
      save_count: 100,
      is_hydrated: true,
      has_explicit_repins: true
    });
    assert.equal(genuineZeroRepin.repinCount, 0);
    assert.equal(genuineZeroRepin.hasExplicitRepins, true);

    // 3. repository upsert strips hydration_attempted_utc on hydration
    const repoSql = createMockSql(() => [{ pin_id: '228000000002', is_insert: false }]);
    await ingestPinsBatch(repoSql, [{ pin_id: '228000000002', save_count: 100, is_hydrated: true }], {
      inTransaction: true, skipSerpUpsert: true, skipGuestPromotion: true
    });
    const repoUpsert = repoSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(repoUpsert);
    assert.match(repoUpsert.sql, /-\s*CASE\s+WHEN[\s\S]*?THEN\s+'hydration_attempted_utc'/i);
  });

  it('enforces strict >= 7d span (5d/6d -> null, 7d -> exact int), optional referenceDate staleness, ceiling 0, and jump 0', () => {
    const snaps5d = [
      { snapshot_date: '2026-12-06', save_count: 650, is_hydrated: true },
      { snapshot_date: '2026-12-01', save_count: 500, is_hydrated: true }
    ];
    const snaps6d = [
      { snapshot_date: '2026-12-07', save_count: 680, is_hydrated: true },
      { snapshot_date: '2026-12-01', save_count: 500, is_hydrated: true }
    ];
    const snaps7d = [
      { snapshot_date: '2026-12-08', save_count: 710, is_hydrated: true },
      { snapshot_date: '2026-12-01', save_count: 500, is_hydrated: true }
    ];

    // Both math-rolling-gains and dossier-velocity-helpers enforce strict >= 7d span
    assert.equal(calculateRollingGainsFromSnapshots(snaps5d, '2026-12-06').gains_7d, null);
    assert.equal(calculateRollingGainsFromSnapshots(snaps6d, '2026-12-07').gains_7d, null);
    assert.equal(calculateRollingGainsFromSnapshots(snaps7d, '2026-12-08').gains_7d, 210);

    assert.equal(computeSaveWindowGain(7, { isTombstoned: false, isDay1Baseline: false, saveDaysDesc: snaps5d, wsElapsedDays: 5, creativeSaves: 650 }), null);
    assert.equal(computeSaveWindowGain(5, { isTombstoned: false, isDay1Baseline: false, saveDaysDesc: snaps5d, wsElapsedDays: 5, creativeSaves: 650 }), null);
    assert.equal(computeSaveWindowGain(7, { isTombstoned: false, isDay1Baseline: false, saveDaysDesc: snaps6d, wsElapsedDays: 6, creativeSaves: 680 }), null);
    assert.equal(computeSaveWindowGain(7, { isTombstoned: false, isDay1Baseline: false, saveDaysDesc: snaps7d, wsElapsedDays: 7, creativeSaves: 710 }), 210);

    // Optional referenceDate staleness gate (within <= 3d tolerance stays fresh; > 3d nulls)
    assert.equal(computeSaveWindowGain(7, {
      isTombstoned: false, isDay1Baseline: false, saveDaysDesc: snaps7d, wsElapsedDays: 7, creativeSaves: 710, referenceDate: '2026-12-11'
    }), 210);
    assert.equal(computeSaveWindowGain(7, {
      isTombstoned: false, isDay1Baseline: false, saveDaysDesc: snaps7d, wsElapsedDays: 7, creativeSaves: 710, referenceDate: '2026-12-12'
    }), null);

    // Ceiling >= 10,000,001 suppresses to 0; mid-window hydration jump suppresses to 0
    const ceilSnaps = [
      { snapshot_date: '2026-12-08', save_count: PINTEREST_METRIC_CEILING, is_hydrated: true },
      { snapshot_date: '2026-12-01', save_count: 9_999_500, is_hydrated: true }
    ];
    assert.equal(computeSaveWindowGain(7, { isTombstoned: false, isDay1Baseline: false, saveDaysDesc: ceilSnaps, wsElapsedDays: 7, creativeSaves: PINTEREST_METRIC_CEILING }), 0);

    const jumpSnaps = [
      { snapshot_date: '2026-12-08', save_count: 4200, is_hydrated: true },
      { snapshot_date: '2026-12-04', save_count: 4100, is_hydrated: true },
      { snapshot_date: '2026-12-01', save_count: 100, is_hydrated: true }
    ];
    assert.equal(computeSaveWindowGain(7, { isTombstoned: false, isDay1Baseline: false, saveDaysDesc: jumpSnaps, wsElapsedDays: 7, creativeSaves: 4200 }), 0);
  });
});

describe('228.2 Domain Dossier Multi-WS gains_7d Isolation, NULL Preservation & Client Sorting', () => {
  it('wires workspace-anchored ws_span gains_7d lateral SQL across all 5 Domain Dossier query branches with zero raw ump.gains_7d', async () => {
    const sql = createMockSql(() => []);
    const noopTimeout = (e) => { throw e; };

    await queryDomainSerpPins(sql, { cleanDomain: 'alpha.com', isOrganicVault: false, fId: null, kId: null, wid: 2, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: 'alpha.com', isOrganicVault: false, fId: null, kId: null, wid: 2, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: null, isOrganicVault: true, fId: null, kId: null, wid: 2, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: 'alpha.com', isOrganicVault: false, fId: null, kId: null, wid: null, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: 'alpha.com', isOrganicVault: false, fId: 14, kId: null, wid: 2, guardQueryTimeout: noopTimeout });

    assert.equal(sql.calls.length, 5, 'Expected all 5 Domain Dossier SQL branches to execute');
    for (let i = 0; i < sql.calls.length; i++) {
      const q = sql.calls[i].sql;
      assert.match(q, /LEFT JOIN LATERAL[\s\S]*AS ws_gains_7d[\s\S]*\)\s*ws_span\s+ON\s+TRUE/i, `Branch ${i + 1} must join ws_span lateral`);
      assert.match(q, /COALESCE\(ws_span\.elapsed_days,\s*0\)\s*<\s*7/i, `Branch ${i + 1} must enforce strict >= 7d elapsed span`);
      assert.match(q, /ws_span\.ws_gains_7d[\s\S]*END\s+AS\s+gains_7d\b/i, `Branch ${i + 1} must select workspace-isolated gains_7d`);
      assert.equal(/ump\.gains_7d::bigint\s+AS\s+gains_7d\b/i.test(q), false, `Branch ${i + 1} must NOT project raw global ump.gains_7d`);
    }
  });

  it('preserves null for unhydrated saves/gains_7d/deltas and emits null aggregates when unmeasured while preserving measured zeros', async () => {
    // A. All-unhydrated domain: every unmeasured metric & summary aggregate MUST be null (never fabricated 0)
    const unhydratedSql = createMockSql((q) => {
      if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
        return [
          {
            pin_id: '228100000001', keyword_id: 10, keyword_name: 'minimal desk', rank_position: 2,
            is_displaced: false, title: 'Minimal Desk Setup', destination_url: 'https://nullcheck.com/desk',
            creator_username: 'desk_maker', saves: null, is_hydrated: false, repins: null,
            velocity: null, repin_velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null
          },
          {
            pin_id: '228100000002', keyword_id: 10, keyword_name: 'minimal desk', rank_position: 5,
            is_displaced: false, title: 'Fake Zero Unhydrated', destination_url: 'https://nullcheck.com/desk',
            creator_username: 'desk_maker', saves: 0, is_hydrated: false, repins: null,
            velocity: null, repin_velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null
          }
        ];
      }
      return [];
    });

    const nullDossier = await getDomainDeepDossier(unhydratedSql, 'nullcheck.com', { workspaceId: 2, fastPath: true });
    assert.deepEqual([nullDossier.summary.avg_saves, nullDossier.summary.total_daily_velocity, nullDossier.summary.total_delta_saves_24h, nullDossier.summary.total_gains_7d], [null, null, null, null]);
    for (const p of nullDossier.ranked_pins) {
      assert.deepEqual([p.saves, p.raw_saves, p.is_hydrated, p.velocity, p.delta_saves_24h, p.delta_repins_24h, p.gains_7d], [null, null, false, null, null, null, null]);
    }
    assert.deepEqual([nullDossier.accounts[0].daily_velocity, nullDossier.accounts[0].gains_7d], [null, null]);
    assert.deepEqual([nullDossier.money_urls[0].daily_velocity, nullDossier.money_urls[0].delta_saves_24h, nullDossier.money_urls[0].delta_repins_24h, nullDossier.money_urls[0].gains_7d, nullDossier.money_urls[0].pins, nullDossier.money_urls[0].pin_ids.length], [null, null, null, null, undefined, 2]);
    assert.deepEqual([nullDossier.keyword_monopoly[0].daily_velocity, nullDossier.keyword_monopoly[0].delta_saves_24h, nullDossier.keyword_monopoly[0].gains_7d, nullDossier.keyword_monopoly[0].slots, nullDossier.keyword_monopoly[0].slot_refs.length], [null, null, null, undefined, 2]);

    // B. Mixed measured-zero + unhydrated pins: measured 0 survives across summary, accounts, money_urls, keyword_monopoly
    const mixedSql = createMockSql((q) => {
      if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
        return [
          {
            pin_id: '228100000011', keyword_id: 20, keyword_name: 'oak shelf', rank_position: 1,
            is_displaced: false, title: 'Oak Shelf Zero', destination_url: 'https://mixedsite.com/oak',
            creator_username: 'wood_shop', saves: 0, is_hydrated: true, repins: 0,
            velocity: 0, delta_saves_24h: 0, delta_repins_24h: 0, gains_7d: 0
          },
          {
            pin_id: '228100000012', keyword_id: 20, keyword_name: 'oak shelf', rank_position: 3,
            is_displaced: false, title: 'Oak Shelf Unhydrated', destination_url: 'https://mixedsite.com/oak',
            creator_username: 'wood_shop', saves: null, is_hydrated: false, repins: null,
            velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null
          }
        ];
      }
      return [];
    });

    const mixedDossier = await getDomainDeepDossier(mixedSql, 'mixedsite.com', { workspaceId: 2, fastPath: true });
    assert.deepEqual([mixedDossier.summary.avg_saves, mixedDossier.summary.total_daily_velocity, mixedDossier.summary.total_delta_saves_24h, mixedDossier.summary.total_gains_7d], [0, 0, 0, 0]);
    assert.deepEqual([mixedDossier.accounts[0].daily_velocity, mixedDossier.accounts[0].gains_7d], [0, 0]);
    assert.deepEqual([mixedDossier.money_urls[0].daily_velocity, mixedDossier.money_urls[0].delta_saves_24h, mixedDossier.money_urls[0].delta_repins_24h, mixedDossier.money_urls[0].gains_7d], [0, 0, 0, 0]);
    assert.deepEqual([mixedDossier.keyword_monopoly[0].daily_velocity, mixedDossier.keyword_monopoly[0].delta_saves_24h, mixedDossier.keyword_monopoly[0].gains_7d], [0, 0, 0]);
    assert.equal(Buffer.byteLength(JSON.stringify(mixedDossier), 'utf8') < 65 * 1024, true);

    // Visual DNA split module exports work directly and consolidateDomainPins merges null -> measured cleanly
    const dna = buildVisualDnaProfile([{ title: 'Cozy Handmade Oak Shelf', dominant_color: '#a1b2c3', visual_annotations: ['Oak'] }]);
    assert.equal(dna.visual_tags_cloud[0].tag, 'Oak');
    const merged = consolidateDomainPins({
      serpPins: [{ pin_id: '228100000099', saves: null, is_hydrated: false, gains_7d: null, delta_saves_24h: null }],
      umpPins: [{ pin_id: '228100000099', saves: 0, is_hydrated: true, gains_7d: 0, delta_saves_24h: 0 }]
    });
    const mPin = merged.pinsMap.get('228100000099');
    assert.deepEqual([mPin.saves, mPin.is_hydrated, mPin.gains_7d, mPin.delta_saves_24h], [0, true, 0, 0]);
  });

  it('sorts null saves & gains_7d strictly NULLS LAST via compareNullableDesc and keeps getArtG7 null when unmeasured', () => {
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('domains').code,
      factoryExpr: 'domainsApp()',
      pathname: '/domains'
    });
    const app = rig.appInstance;

    assert.equal(app.compareNullableDesc(0, null) < 0, true);
    assert.equal(app.compareNullableDesc(null, 0) > 0, true);
    assert.equal(app.compareNullableDesc(null, undefined), 0);
    assert.equal(app.compareNullableDesc(25, 10) < 0, true);

    app.dossierData = app.hydrateDossierPinRefs({
      summary: { is_organic_vault: false },
      ranked_pins: [
        { pin_id: 'p_null', saves: null, velocity: null, gains_7d: null },
        { pin_id: 'p_zero', saves: 0, velocity: 0, gains_7d: 0 },
        { pin_id: 'p_pos', saves: 40, velocity: 5, gains_7d: 12 }
      ],
      money_urls: [
        { clean_slug: '/unmeasured', total_saves: null, daily_velocity: null, gains_7d: null, pin_ids: ['p_null'] },
        { clean_slug: '/zero', total_saves: 0, daily_velocity: 0, gains_7d: 0, pin_ids: ['p_zero'] },
        { clean_slug: '/derived-null', total_saves: 10, daily_velocity: null, pin_ids: ['p_null'] }
      ],
      keyword_monopoly: [
        { keyword_id: 1, keyword_name: 'kw-null', total_saves: null, daily_velocity: null, gains_7d: null, slot_refs: [{ pin_id: 'p_null', rank_position: 1 }] },
        { keyword_id: 2, keyword_name: 'kw-zero', total_saves: 0, daily_velocity: 0, gains_7d: 0, slot_refs: [{ pin_id: 'p_zero', rank_position: 2 }] }
      ]
    });

    app.dossierSort = 'saves';
    assert.deepEqual(Array.from(app.filteredDossierPins(), (p) => p.pin_id), ['p_pos', 'p_zero', 'p_null']);
    assert.deepEqual(Array.from(app.filteredDossierArticles(), (a) => a.clean_slug), ['/derived-null', '/zero', '/unmeasured']);
    assert.deepEqual(Array.from(app.filteredDossierKeywords(), (k) => k.keyword_name), ['kw-zero', 'kw-null']);

    app.dossierSort = 'gains_7d';
    assert.deepEqual(Array.from(app.filteredDossierPins(), (p) => p.pin_id), ['p_pos', 'p_zero', 'p_null']);
    assert.equal(app.filteredDossierArticles()[0].clean_slug, '/zero', 'Measured 0 gains_7d article must sort ahead of both explicit-null and derived-null articles');
    assert.deepEqual(Array.from(app.filteredDossierKeywords(), (k) => k.keyword_name), ['kw-zero', 'kw-null']);

    // Domain Dossier UI null guards: never emit literal "— saves" or "— saves (0%)" on null saves
    const pinsKwHtml = getDomainsStudioHubPinsKeywordsHtml();
    const articlesHtml = getDomainsStudioHubArticlesHtml();
    assert.equal(pinsKwHtml.includes("x-text=\"formatNumber(p.saves) + ' saves'\""), false);
    assert.equal(pinsKwHtml.includes("x-text=\"formatNumber(kw.top_slot_attribution.saves) + ' saves"), false);
    assert.ok(pinsKwHtml.includes("p.saves != null ? (formatNumber(p.saves) + ' saves') : '—'"));
    assert.ok(pinsKwHtml.includes("kw.top_slot_attribution.saves != null ? (formatNumber(kw.top_slot_attribution.saves) + ' saves (' + formatNon100Pct(kw.top_slot_share_pct, kw.top_slot_attribution.saves, kw.total_saves) + ')') : '—'"));
    assert.equal(articlesHtml.includes("x-text=\"formatNumber(p.saves) + ' saves'\""), false);
    assert.equal(articlesHtml.includes("x-text=\"formatNumber(art.total_saves) + ' saves'\""), false);
    assert.ok(articlesHtml.includes("p.saves != null ? (formatNumber(p.saves) + ' saves') : '—'"));
    assert.ok(articlesHtml.includes("art.total_saves != null ? (formatNumber(art.total_saves) + ' saves') : '—'"));
  });
});

describe('228.3 Pin Dossier Nullable Engagement Counts, Pulse repin_count & Autocomplete Parity', () => {
  it('preserves null comment_count/share_count/reaction_count on unhydrated pins while keeping genuine hydrated zeros and counts', () => {
    const unhydratedNull = buildUnifiedDossier({
      cleanPinId: '228200000001',
      pin: {
        pin_id: '228200000001', title: 'Unhydrated Stub', is_hydrated: false,
        save_count: null, repin_count: null, comment_count: null, share_count: null, reaction_count: null, metadata: {}
      }
    });
    assert.deepEqual(
      [unhydratedNull.creative.comment_count, unhydratedNull.creative.share_count, unhydratedNull.creative.reaction_count],
      [null, null, null]
    );

    // Unhydrated stub carrying DB-default 0s still emits null (never fake measured 0)
    const unhydratedZeroStub = buildUnifiedDossier({
      cleanPinId: '228200000002',
      pin: {
        pin_id: '228200000002', title: 'Unhydrated Default-0 Stub', is_hydrated: false,
        save_count: null, repin_count: null, comment_count: 0, share_count: 0, reaction_count: 0, metadata: {}
      }
    });
    assert.deepEqual(
      [unhydratedZeroStub.creative.comment_count, unhydratedZeroStub.creative.share_count, unhydratedZeroStub.creative.reaction_count],
      [null, null, null]
    );

    // Hydrated pin with genuine zeros preserves exact 0s
    const hydratedZeros = buildUnifiedDossier({
      cleanPinId: '228200000003',
      pin: {
        pin_id: '228200000003', title: 'Hydrated Zero Pin', is_hydrated: true,
        save_count: 0, repin_count: 0, comment_count: 0, share_count: 0, reaction_count: 0, metadata: {}
      }
    });
    assert.deepEqual(
      [hydratedZeros.creative.save_count, hydratedZeros.creative.comment_count, hydratedZeros.creative.share_count, hydratedZeros.creative.reaction_count],
      [0, 0, 0, 0]
    );

    // Hydrated pin with explicit counts & reactions breakdown + referenceNow staleness on gains_7d
    const hydratedCounts = buildUnifiedDossier({
      cleanPinId: '228200000004',
      wsAnchorDate: '2026-12-01',
      referenceNow: '2026-12-09',
      pin: {
        pin_id: '228200000004', title: 'Hydrated Rich Pin', is_hydrated: true,
        save_count: 900, repin_count: 120, comment_count: 7, share_count: 14, reaction_count: 0,
        metadata: { reactions: { love: 10, good_idea: 5 } }
      },
      trajectoryRows: [
        { snapshot_date: '2026-12-01', save_count: 700, is_hydrated: true },
        { snapshot_date: '2026-12-08', save_count: 900, is_hydrated: true }
      ]
    });
    assert.deepEqual(
      [hydratedCounts.creative.comment_count, hydratedCounts.creative.share_count, hydratedCounts.creative.reaction_count, hydratedCounts.creative.gains_7d],
      [7, 14, 15, 200]
    );

    const stale7d = buildUnifiedDossier({
      cleanPinId: '228200000004',
      wsAnchorDate: '2026-12-01',
      referenceNow: '2026-12-15',
      pin: { pin_id: '228200000004', title: 'Stale 7d Pin', is_hydrated: true, save_count: 900, metadata: {} },
      trajectoryRows: [
        { snapshot_date: '2026-12-01', save_count: 700, is_hydrated: true },
        { snapshot_date: '2026-12-08', save_count: 900, is_hydrated: true }
      ]
    });
    assert.equal(stale7d.creative.gains_7d, null);

    // Pin Dossier UI engagement null-honesty & chart hover/aria save_count null guards
    const pinRig = makePinDossierRig('228200000001');
    const pinApp = pinRig.appInstance;
    pinApp._applyDossierData(unhydratedNull);
    assert.deepEqual([pinApp.totalComments(), pinApp.totalShares(), pinApp.totalReactions(), pinApp.totalEngagementScore()], [null, null, null, null]);
    assert.equal(pinApp.formatNumber(pinApp.totalEngagementScore()), '—');
    assert.equal(pinApp.formatEngagementBreakdown(), '—');

    // Unhydrated pin carrying a DB-default-0 snapshot row still renders null / '—'
    pinApp._applyDossierData({
      ...unhydratedNull,
      trajectory: { daily_rows: [{ snapshot_date: '2026-12-08', save_count: null, comment_count: 0, share_count: 0, reaction_count: 0 }] }
    });
    assert.deepEqual([pinApp.totalComments(), pinApp.totalShares(), pinApp.totalReactions(), pinApp.totalEngagementScore()], [null, null, null, null]);
    assert.equal(pinApp.formatEngagementBreakdown(), '—');

    // Hydrated genuine-zero pin preserves 0 & full breakdown; partial measured sums measured counts only
    pinApp._applyDossierData(hydratedZeros);
    assert.deepEqual([pinApp.totalComments(), pinApp.totalShares(), pinApp.totalReactions(), pinApp.totalEngagementScore()], [0, 0, 0, 0]);
    assert.equal(pinApp.formatEngagementBreakdown(), '0 reactions · 0 comments · 0 shares');
    pinApp._applyDossierData({ success: true, pin_id: '228200000005', creative: { is_hydrated: true, save_count: 10, reaction_count: 5, comment_count: null, share_count: 2 }, trajectory: { daily_rows: [] } });
    assert.deepEqual([pinApp.totalReactions(), pinApp.totalComments(), pinApp.totalShares(), pinApp.totalEngagementScore()], [5, null, 2, 7]);
    assert.equal(pinApp.formatEngagementBreakdown(), '5 reactions · 2 shares');

    const overviewHtml = getPinDetailsOverviewHtml();
    assert.ok(overviewHtml.includes('x-text="formatEngagementBreakdown()"'));
    assert.equal(overviewHtml.includes("formatNumber(hoveredChartPoint.snapshot?.save_count) + ' saves'"), false);
    assert.equal(overviewHtml.includes("formatNumber(pt.snapshot?.save_count) + ' saves"), false);
    assert.ok(overviewHtml.includes("hoveredChartPoint.snapshot?.save_count != null ? (formatNumber(hoveredChartPoint.snapshot.save_count) + ' saves') : '—'"));
    assert.ok(overviewHtml.includes("pt.snapshot?.save_count != null ? (formatNumber(pt.snapshot.save_count) + ' saves') : '—'"));
  });

  it('preserves null repin_count in Pulse service and workspace-anchors live_domains + nullable save_count in Autocomplete SQL', async () => {
    const pulseSql = createMockSql((q) => {
      if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
        return [{
          total_active_serp_pins: 2, total_active_serp_slots: 2, pins_gaining_in_window: 2, active_domains_24h: 1,
          winning_pins: [
            {
              pin_id: '228300000001', has_active_serp: true, title: 'Null Repin Winner',
              clean_domain: 'pulse.example', domain: 'pulse.example', save_count: 500, repin_count: null,
              is_hydrated: true, daily_save_velocity: 40, delta_saves_24h: 40, ws_win_gain: 40,
              serp_keywords: [{ keyword_id: 1, keyword_text: 'fall craft', keyword_slug: 'fall-craft', rank_position: 1, is_displaced: false }]
            },
            {
              pin_id: '228300000002', has_active_serp: true, title: 'Positive Repin Winner',
              clean_domain: 'pulse.example', domain: 'pulse.example', save_count: 450, repin_count: 35,
              is_hydrated: true, daily_save_velocity: 30, delta_saves_24h: 30, ws_win_gain: 30,
              serp_keywords: [{ keyword_id: 1, keyword_text: 'fall craft', keyword_slug: 'fall-craft', rank_position: 2, is_displaced: false }]
            }
          ]
        }];
      }
      return [];
    });

    const pulseOut = await getGlobal24hPulseService(pulseSql, {}, { workspaceId: 2, window: '24h', bypassCache: true });
    const nullRepinPin = pulseOut.breakout_pins.find((p) => p.pin_id === '228300000001');
    const posRepinPin = pulseOut.breakout_pins.find((p) => p.pin_id === '228300000002');
    assert.equal(nullRepinPin.repin_count, undefined, 'Pulse wire summary must omit unhydrated null repin_count (never coerce to 0)');
    assert.equal(posRepinPin.repin_count, 35);

    const acSql = createMockSql(() => []);
    const norm = { raw: 'example', matchPattern: '%example%', prefixPattern: 'example%' };
    await queryAutocompletePins(acSql, { wid: 2, norm, lim: 5 });
    await queryAutocompleteDomains(acSql, { wid: 2, norm, lim: 5 });

    const pinQuery = acSql.calls[0].sql;
    assert.equal(/COALESCE\(\s*ump_v\.save_count\s*,\s*0\s*\)/i.test(pinQuery), false, 'Autocomplete pin SQL must NOT coerce NULL save_count to 0');
    assert.match(pinQuery, /\bump_v\.save_count\s+AS\s+save_count\b/i);

    const domQuery = acSql.calls[1].sql;
    assert.match(domQuery, /\bws_dom_anchors\s+AS\s*\(/i, 'Autocomplete live_domains must compute workspace admission anchors');
    assert.match(domQuery, /\bws_vel\.daily_save_velocity\b/i, 'Autocomplete live_domains must aggregate workspace-anchored ws_vel.daily_save_velocity');
    const liveDomainsSelect = domQuery.slice(domQuery.indexOf('live_domains AS'), domQuery.indexOf('FROM live_domain_pins ldp'));
    assert.match(liveDomainsSelect, /\bws_vel\.daily_save_velocity\b/i, 'live_domains SELECT must project ws_vel.daily_save_velocity');
    assert.equal(/\bump\.daily_save_velocity\b/i.test(liveDomainsSelect), false, 'live_domains SELECT must NOT read raw global ump.daily_save_velocity');
    const liveDomainPinsCte = domQuery.slice(domQuery.indexOf('live_domain_pins AS'), domQuery.indexOf('ws_dom_anchors AS'));
    assert.equal(/\bdaily_save_velocity\b/i.test(liveDomainPinsCte), false, 'live_domain_pins must NOT project global daily_save_velocity');

    // Autocomplete service layer preserves save_count: null vs genuine 0 vs positive without zero-coercion
    const acSvcSql = createMockSql((q) => (/FROM paged_pins pp/i.test(q) ? [
      { pin_id: '228300000101', title: 'Unhydrated Pin', clean_domain: 'ex.com', is_hydrated: false, save_count: null, daily_save_velocity: null, is_deleted: false },
      { pin_id: '228300000102', title: 'Hydrated Zero Pin', clean_domain: 'ex.com', is_hydrated: true, save_count: 0, daily_save_velocity: 0, is_deleted: false },
      { pin_id: '228300000103', title: 'Hydrated Pos Pin', clean_domain: 'ex.com', is_hydrated: true, save_count: '250', daily_save_velocity: '5.5', is_deleted: false }
    ] : []));
    const acOut = await searchMultiEntityAutocomplete(acSvcSql, { query: 'pin', types: 'pins', workspaceId: 2, forceRefresh: true });
    assert.deepEqual(acOut.entities.pins.map((p) => [p.pin_id, p.save_count]), [['228300000101', null], ['228300000102', 0], ['228300000103', 250]]);
  });
});
