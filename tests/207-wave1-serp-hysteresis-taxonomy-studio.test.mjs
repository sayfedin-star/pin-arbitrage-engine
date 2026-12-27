/**
 * tests/207-wave1-serp-hysteresis-taxonomy-studio.test.mjs
 *
 * Wave 1 Offline Behavioral Suite Part 1 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. Migration `011_serp_hysteresis_and_promoted_toggle.sql` hygiene, parity & double-replay.
 *  2. Ad-compensating pagination (`page_size: 25`, 1 vs 2-3 pages, `<= 4` cap, `hasMore`,
 *     `maxObservedOrganicRank`, unconditional organic ad-stripping, removed `calibrateAdDenseEvictionFloor`,
 *     cutoff-aware non-eviction).
 *  3. Dual-SERP 2-UTC-day hysteresis SQL, same-day `prev_rank_position` guard, `dual-serp-origin`
 *     `'grace'` handling & `effectiveSerpTopNSql` SSOT helper.
 *  4. Taxonomy SSOT (`reconcileTrackedKeywordsFromTaxonomy`, `finalizeTaxonomyHarvest` noop,
 *     `hydrateStage0TaxonomyBatch`, `listKeywords`) & SERP Studio SSOT (`auth_movement`,
 *     `scope_counts`, `taxonomy_status`, empty-breadcrumbs label & `'grace'` `Holding · Last #N` UI).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  getMigrationFiles,
  splitSqlStatements,
  validateMigrationContent,
  applyMigration
} from '../scripts/migrate.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../scripts/lib/migrate-cleanup.mjs';
import { verifyMigrationsDirectoryParity } from '../scripts/lib/dag-migration-parity.mjs';
import * as serpCrawlerDual from '../src/modules/keywords/serp-crawler-dual.mjs';
import { fetchSerpSearchPages } from '../src/modules/keywords/serp-crawler-fetch.mjs';
import { buildPreparedSerpPins } from '../src/modules/keywords/serp-crawler-enrich.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import { persistGuestSerpAndUnresolvedTx } from '../src/modules/keywords/serp-guest-store.mjs';
import {
  evictAbsentSerpSideTx,
  evictAbsentGuestUnresolvedTx,
  tombstoneDisplacedPinsTx
} from '../src/modules/keywords/serp-eviction-ssot.mjs';
import { deriveDisplacedOrigin } from '../src/domain/dual-serp-origin.mjs';
import { effectiveSerpTopNSql } from '../src/lib/sql-guards.mjs';
import { fetchCreatorPinsFacetsAndTotals } from '../src/modules/creators/creator-pins-list-facets.mjs';
import { syncPinAcrossAllFourPillars } from '../src/modules/pins/four-pillar-sync.mjs';
import { getKeywordSERPComparison, listKeywords } from '../src/modules/keywords/serp-dossier-service.mjs';
import { reconcileTrackedKeywordsFromTaxonomy } from '../src/modules/keywords/taxonomy-service.mjs';
import { finalizeTaxonomyHarvest } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { hydrateStage0TaxonomyBatch } from '../src/modules/newborn/stage0-taxonomy-hydrator.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { instantiateStudioWithShell, assertAlpineTemplateBindings } from './helpers/ui-shell-alpine-audit.mjs';
import {
  createMockSql,
  loadMigrationBytes,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const mkOrg = (id, sigSeed = 'a') => ({
  type: 'pin',
  id: String(id),
  title: `Org ${id}`,
  domain: 'decor.example',
  link: `https://decor.example/p/${id}`,
  aggregated_pin_data: { aggregated_stats: { saves: 220 } },
  images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${String(id).slice(-8).padStart(32, sigSeed)}.jpg` } },
  pinner: { username: 'decor_maker' }
});

const mkAd = (id) => ({
  type: 'pin',
  id: String(id),
  is_promoted: true,
  promoted_is_removable: true,
  title: `Ad ${id}`,
  domain: 'sponsor.example',
  link: `https://sponsor.example/ad/${id}`,
  images: { orig: { url: `https://i.pinimg.com/originals/dd/ee/ff/${String(id).slice(-8).padStart(32, 'b')}.jpg` } }
});

describe('207.1 Migration 011_serp_hysteresis_and_promoted_toggle.sql Hygiene & Parity', () => {
  it('enforces LF-only, 0 BOM, 0 BEGIN/COMMIT/CONCURRENTLY, 12 canonical migrations & double tx replay', async () => {
    const raw = await loadMigrationBytes('011_serp_hysteresis_and_promoted_toggle.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '011 must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '011 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const files = getMigrationFiles();
    assert.ok(files.length >= 12);
    assert.ok(CANONICAL_V6_MIGRATIONS.length >= 12);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '011'), {
      version: '011',
      name: 'serp_hysteresis_and_promoted_toggle'
    });

    const mig011 = files.find((f) => f.version === '011');
    assert.ok(mig011 && mig011.filename === '011_serp_hysteresis_and_promoted_toggle.sql');
    const val = validateMigrationContent(mig011, text);
    assert.deepEqual([val.valid, val.hasConcurrently], [true, false]);

    const stripped = text.replace(/^\s*--.*$/gm, '');
    const stmts = splitSqlStatements(stripped);
    const body = stmts.join('\n');
    for (const tok of [
      'missed_auth_days', 'auth_last_miss_date', 'missed_guest_days', 'guest_last_miss_date',
      'chk_ksp_missed_auth_days', 'chk_ksp_missed_guest_days', 'chk_ksp_active_has_slot',
      "'grace'", 'chk_ksgu_missed_guest_days', 'capture_promoted_ads BOOLEAN NOT NULL DEFAULT FALSE',
      'pinterest_interest_taxonomy pit', 'UPDATE public.tracked_keywords tk'
    ]) {
      assert.ok(body.includes(tok), `011 missing required token: ${tok}`);
    }
    assert.equal(/^\s*(?:BEGIN|COMMIT)\s*;/im.test(body), false);
    assert.equal(/\bCONCURRENTLY\b/i.test(body), false);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true, `Migration parity failed: ${parity.violations.join('; ')}`);
    assert.ok(parity.migrations.length >= 12);
    assert.equal(parity.migrations.includes('011_serp_hysteresis_and_promoted_toggle.sql'), true);

    const txStmts = [];
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('011 must execute inside tx'); },
      begin: async (cb) => cb(Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } }))
    });
    assert.equal((await applyMigration(mockTxSql, mig011)).success, true);
    assert.equal((await applyMigration(mockTxSql, mig011)).success, true);
    assert.equal(txStmts.length, stmts.length * 2, '--force double-replay executes all statements cleanly');
  });
});

describe('207.2 Ad-Compensating Pagination & Fail-Closed Eviction', () => {
  it('enforces page_size:25, 1 page on 25 organic, 2-3 pages when ads starve Page 1, 4-page cap for <=50, -end- stop & hasMore/maxObservedOrganicRank', async () => {
    assert.equal('calibrateAdDenseEvictionFloor' in serpCrawlerDual, false, 'calibrateAdDenseEvictionFloor must be removed');
    assert.deepEqual(
      serpCrawlerDual.computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 25, priorGuestCount: 25 }),
      { expectedCount: 25, minRequiredForEviction: 17, expectedGuestCount: 25, guestMinRequiredForEviction: 17 }
    );

    const observedPageSizes = [];
    let callsFull = 0;
    const resFull = await withMockedGlobalFetch(async (url) => {
      callsFull++;
      const dataParam = JSON.parse(new URL(String(url)).searchParams.get('data'));
      observedPageSizes.push(dataParam.options.page_size);
      const results = Array.from({ length: 25 }, (_, i) => mkOrg(910000000001 + i));
      return okJson({ resource_response: { bookmark: 'bm_next', data: { results } } });
    }, () => fetchSerpSearchPages({ query: 'oak desk', targetCount: 25, mode: 'guest', rawCookie: '', skipTopEnrich: true }));
    assert.deepEqual([callsFull, resFull.organicPinsCollected, resFull.maxObservedOrganicRank, resFull.hasMore], [1, 25, 25, true]);
    assert.deepEqual(observedPageSizes, [25]);

    // Ad-starved Page 1 (8 organic + 17 ads) -> 3 pages max for targetCount=25 -> 24 organic, hasMore=true
    let callsStarved25 = 0;
    const resStarved25 = await withMockedGlobalFetch(async (url) => {
      callsStarved25++;
      const dataParam = JSON.parse(new URL(String(url)).searchParams.get('data'));
      assert.equal(dataParam.options.page_size, 25);
      const base = 920000000000 + callsStarved25 * 100;
      const results = [
        ...Array.from({ length: 8 }, (_, i) => mkOrg(base + i)),
        ...Array.from({ length: 17 }, (_, i) => mkAd(base + 50 + i))
      ];
      return okJson({ resource_response: { bookmark: `bm_${callsStarved25}`, data: { results } } });
    }, () => fetchSerpSearchPages({ query: 'oak desk', targetCount: 25, mode: 'guest', rawCookie: '', skipTopEnrich: true }));
    assert.deepEqual([callsStarved25, resStarved25.organicPinsCollected, resStarved25.maxObservedOrganicRank, resStarved25.hasMore], [3, 24, 24, true]);
    assert.equal(resStarved25.promotedPins.length, 51, 'Promoted items are always stripped from organic ranks');

    // targetCount=50 ad-starved -> caps at 4 pages; -end- bookmark stops early at page 2 with hasMore=false
    let calls50 = 0;
    const res50 = await withMockedGlobalFetch(async () => {
      calls50++;
      const base = 930000000000 + calls50 * 100;
      const results = [
        ...Array.from({ length: 10 }, (_, i) => mkOrg(base + i)),
        ...Array.from({ length: 15 }, (_, i) => mkAd(base + 50 + i))
      ];
      return okJson({ resource_response: { bookmark: `bm50_${calls50}`, data: { results } } });
    }, () => fetchSerpSearchPages({ query: 'oak desk', targetCount: 50, mode: 'guest', rawCookie: '', skipTopEnrich: true }));
    assert.deepEqual([calls50, res50.organicPinsCollected, res50.hasMore], [4, 40, true]);

    let callsEnd = 0;
    const resEnd = await withMockedGlobalFetch(async () => {
      callsEnd++;
      const results = Array.from({ length: 9 }, (_, i) => mkOrg(940000000000 + callsEnd * 100 + i));
      return okJson({ resource_response: { bookmark: callsEnd === 1 ? 'bm_1' : '-end-', data: { results } } });
    }, () => fetchSerpSearchPages({ query: 'oak desk', targetCount: 25, mode: 'guest', rawCookie: '', skipTopEnrich: true }));
    assert.deepEqual([callsEnd, resEnd.organicPinsCollected, resEnd.hasMore], [2, 18, false]);

    // Cutoff-aware non-eviction SQL emits <= maxObservedRank predicate when cutoffTruncated=true, omits when false
    const cutSql = createMockSql(() => []);
    await evictAbsentSerpSideTx(cutSql, {
      side: 'auth', workspaceId: 2, keywordId: 11, activePinIds: ['100000000001'],
      maxObservedRank: 18, cutoffTruncated: true, todayUtcIso: '2026-12-24'
    });
    assert.match(cutSql.calls[0].sql, /COALESCE\(ksp_ev\.rank_position,\s*ksp_ev\.last_known_rank,\s*0\)\s*<=\s*\$\d+/i);
    assert.ok(cutSql.calls[0].values.includes(18));

    const noCutSql = createMockSql(() => []);
    await evictAbsentGuestUnresolvedTx(noCutSql, {
      workspaceId: 2, keywordId: 11, activeUnresolvedSigs: [], resolvedSigs: [],
      maxObservedRank: 18, cutoffTruncated: false, todayUtcIso: '2026-12-24'
    });
    assert.equal(/<=\s*\$\d+/.test(noCutSql.calls[0].sql), false, 'cutoffTruncated=false must omit cutoff rank guard');
  });
});

describe('207.3 Dual-SERP Hysteresis, prev_rank_position Guard, dual-serp-origin & effectiveSerpTopNSql', () => {
  it('protects same-UTC-day prev_rank_position, returns null for grace/active in deriveDisplacedOrigin & locks effectiveSerpTopNSql', async () => {
    const todayIso = new Date().toISOString();
    const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString();
    const sameDayBuilt = buildPreparedSerpPins({
      rawResults: [mkOrg('950000000001'), mkOrg('950000000002')],
      keywordText: 'linen sofa', targetCount: 25,
      excludeBoardsAndSuggestions: true, excludePromoted: true, excludeIgnoredPins: true,
      ignoredPinSet: new Set(), existingDisplacedMap: new Map(),
      immediateMap: new Map([
        ['950000000001', { rank: 4, prevRank: 9, authLastSeenAt: todayIso, snapshotDate: todayIso, saves: 200 }],
        ['950000000002', { rank: 7, prevRank: 11, authLastSeenAt: yesterdayIso, snapshotDate: yesterdayIso, saves: 200 }]
      ]),
      baselineMap: new Map(), baselineSnapshotDate: null, globalSavesMap: new Map(), globalRepinsMap: new Map()
    });
    const pSame = sameDayBuilt.preparedPins.find((p) => p.pin_id === '950000000001');
    const pPrevDay = sameDayBuilt.preparedPins.find((p) => p.pin_id === '950000000002');
    assert.equal(pSame._prev_rank, 9, 'Same-UTC-day re-crawl must preserve prior-day prevRank=9 (never poison with rank=4)');
    assert.equal(pPrevDay._prev_rank, 7, 'Next-UTC-day crawl advances prevRank to yesterday rank=7');

    // SQL-level same-UTC-day prev_rank_position guard in serp-crawler-post & serp-guest-store + tombstoneDisplacedPinsTx
    const txSql = createMockSql(() => []);
    await persistSerpTransaction(txSql, {
      kid: 22, effectiveWorkspaceId: 2, keywordRow: { id: 22, keyword: 'linen sofa' },
      authPassRan: true, guestPassRan: true,
      preparedPins: [{ pin_id: '950000000001', rank_position: 1, image_signature: 'a'.repeat(32) }],
      hubSerpPayload: [{ pin_id: '950000000001', rank_position: 1 }],
      resolvedGuestPins: [{ pin_id: '950000000001', guest_rank_position: 2, image_signature: 'a'.repeat(32) }],
      effectiveToken: '00000000-0000-4000-8000-000000000207', newbornCaptureEnabled: false
    });
    const authUpsert = txSql.calls.find((c) => /INSERT INTO keyword_serp_positions[\s\S]*best_auth_rank/i.test(c.sql));
    assert.match(authUpsert.sql, /auth_last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.match(authUpsert.sql, /missed_auth_days = 0[\s\S]*auth_last_miss_date = NULL/i);

    const guestSql = createMockSql(() => []);
    await persistGuestSerpAndUnresolvedTx(guestSql, {
      workspaceId: 2, keywordId: 22,
      resolvedGuestPins: [{ pin_id: '950000000001', guest_rank_position: 2 }],
      unresolvedGuestPins: [{ image_signature: 'b'.repeat(32), guest_rank_position: 3 }]
    });
    const gUpsert = guestSql.calls.find((c) => /INSERT INTO keyword_serp_positions[\s\S]*best_guest_rank/i.test(c.sql));
    assert.match(gUpsert.sql, /guest_last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.match(gUpsert.sql, /missed_guest_days = 0[\s\S]*guest_last_miss_date = NULL/i);

    const tombSql = createMockSql(() => []);
    await tombstoneDisplacedPinsTx(tombSql, { workspaceId: 2, keywordId: 22, deletedPinIds: ['950000000099'] });
    assert.match(tombSql.calls[0].sql, /is_displaced = TRUE[\s\S]*rank_position = NULL[\s\S]*guest_rank_position = NULL/i);

    // deriveDisplacedOrigin returns null for 'grace' and active rows, exact origin for displaced rows
    assert.equal(deriveDisplacedOrigin({ serp_presence: 'grace', is_displaced: false, last_known_rank: 4 }), null);
    assert.equal(deriveDisplacedOrigin({ is_displaced: false, last_known_rank: 4, auth_last_seen_at: todayIso }), null);
    assert.equal(deriveDisplacedOrigin({ serp_presence: 'displaced', is_displaced: true, last_known_rank: 4 }), 'auth_only');
    assert.equal(deriveDisplacedOrigin({ serp_presence: 'displaced', is_displaced: true, last_known_rank: 4, last_known_guest_rank: 7 }), 'dual');
    assert.equal(deriveDisplacedOrigin({ serp_presence: 'displaced', is_displaced: true, last_known_guest_rank: 7 }), 'guest_only');

    // effectiveSerpTopNSql SSOT helper
    assert.equal(String(effectiveSerpTopNSql(null, { kfiAlias: 'kfi', kfAlias: 'kf', wsAlias: 'ws' })), 'COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)');
    assert.equal(String(effectiveSerpTopNSql(null, { kfiAlias: 'kfi', kfAlias: 'kf', fallback: null })), 'COALESCE(kfi.serp_top_n, kf.serp_top_n)');
    assert.equal(String(effectiveSerpTopNSql(null, { wsAlias: 'ws', fallback: 999 })), 'COALESCE(ws.default_serp_top_n, 50)');
    assert.equal(String(effectiveSerpTopNSql(null, { wsAlias: 'ws', fallback: 1 })), 'COALESCE(ws.default_serp_top_n, 5)');
    assert.throws(() => effectiveSerpTopNSql(null, { kfAlias: 'kf; DROP TABLE x' }), TypeError);
  });
});

describe('207.4 Taxonomy SSOT & SERP Studio SSOT (auth_movement, scope_counts, taxonomy_status, grace UI)', () => {
  it('enforces auth_movement invariant, scope_counts reconciliation, taxonomy_status & reconcile paths', async () => {
    // 1. reconcileTrackedKeywordsFromTaxonomy (full sweep & bounded slugs) + finalizeTaxonomyHarvest noop + Stage-0 hydrator
    const recFullSql = createMockSql(() => [{ id: 1 }, { id: 2 }]);
    const recFullCount = await reconcileTrackedKeywordsFromTaxonomy(recFullSql, { country: 'US' });
    assert.equal(recFullCount, 2);
    assert.match(recFullSql.calls[0].sql, /WITH tk_slugs AS[\s\S]*UPDATE tracked_keywords tk/i);

    const recBoundedSql = createMockSql(() => [{ id: 3 }]);
    assert.equal(await reconcileTrackedKeywordsFromTaxonomy(recBoundedSql, { country: 'US', slugs: ['linen-sofa'] }), 1);
    assert.match(recBoundedSql.calls[0].sql, /FROM UNNEST\(/i);

    const noopFinSql = createMockSql((q) => (/UPDATE tracked_keywords tk/i.test(q) ? [{ id: 9 }] : []));
    const noopFin = await finalizeTaxonomyHarvest(noopFinSql, { slugs: [], mode: 'scheduled_due', workspaceId: 2 });
    assert.equal(noopFin.keywords_synced, 1, 'finalizeTaxonomyHarvest with slugs=[] must still reconcile tracked_keywords');

    const stage0Sql = createMockSql((q) => {
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [{ slug: 'linen-sofa', mapped: true, interest_id: '9111', name: 'Linen Sofa', search_volume: 12000, expires_at: new Date(Date.now() + 86400_000).toISOString() }];
      }
      if (/UPDATE tracked_keywords tk/i.test(q)) return [{ id: 11 }];
      return [];
    });
    const st0 = await hydrateStage0TaxonomyBatch(stage0Sql, ['Linen Sofa'], { country: 'US' });
    assert.equal(st0.dbHitCount, 1);
    assert.ok(stage0Sql.calls.some((c) => /UPDATE tracked_keywords tk/i.test(c.sql)), 'Stage-0 hydrator must back-sync tracked_keywords');

    // 2. listKeywords SQL emits LEFT JOIN pinterest_interest_taxonomy & taxonomy_status
    const listSql = createMockSql(() => [{
      id: 1, keyword: 'linen sofa', taxonomy_status: 'mapped', interest_id: '9111', search_volume: 12000,
      seo_breadcrumbs: [], total_count: 1
    }]);
    const listOut = await listKeywords(listSql, { workspaceId: 2 });
    assert.equal(listOut[0].taxonomy_status, 'mapped');
    assert.match(listSql.calls[0].sql, /AS taxonomy_status[\s\S]*LEFT JOIN pinterest_interest_taxonomy pit/i);

    // 3. getKeywordSERPComparison: Day-1 all new_entries + mixed Auth/Guest/Grace/Unresolved/Newborn/Vault reconciliation
    const mkCompareSql = ({ kwRow, activePins, unresolvedPins, displacedPins, newbornPins }) => createMockSql((q) => {
      if (/WITH kw_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/WITH active_ksp AS/i.test(q)) return activePins;
      if (/WITH (matched_wnp|paged_wnp) AS/i.test(q)) return newbornPins;
      if (/WITH agg_wnp AS/i.test(q)) return [{ total: newbornPins.length, win_all: newbornPins.length }];
      if (/FROM keyword_serp_promoted_pins/i.test(q)) return /AS active_total/i.test(q) ? [{ total: 0, active_total: 0 }] : [];
      if (/SELECT LOWER\(BTRIM\(term\)\)/i.test(q)) return [];
      if (/FROM tracked_keywords\b/i.test(q)) return [kwRow];
      if (/SELECT COUNT\(\*\)::int AS total[\s\S]*ksp\.is_displaced = TRUE/i.test(q)) return [{ total: displacedPins.length }];
      if (/FROM keyword_serp_positions ksp/i.test(q) && /ksp\.is_displaced = TRUE/i.test(q)) return displacedPins;
      if (/FROM keyword_serp_guest_unresolved/i.test(q)) return unresolvedPins;
      return [];
    });

    // Day-1 (prev_rank_position = null on all Auth pins) + 1 grace + 1 guest_only + 1 unresolved (dup sig filtered) + 1 newborn overlap + 1 newborn only + 1 vault
    const sigActive = 'a'.repeat(32);
    const sigUnres = 'c'.repeat(32);
    const day1Sql = mkCompareSql({
      kwRow: { id: 50, keyword: 'linen sofa', interest_id: '9111', search_volume: 15000, seo_breadcrumbs: [], pit_mapped: true, last_crawled_at: '2026-12-24T00:00:00Z', metadata: {} },
      activePins: [
        { pin_id: '100000000001', rank_position: 1, prev_rank_position: null, guest_rank_position: 1, image_signature: sigActive, serp_presence: 'dual', is_displaced: false },
        { pin_id: '100000000002', rank_position: 2, prev_rank_position: 5, guest_rank_position: null, serp_presence: 'auth_only', is_displaced: false },
        { pin_id: '100000000003', rank_position: 4, prev_rank_position: 2, guest_rank_position: null, serp_presence: 'auth_only', is_displaced: false },
        { pin_id: '100000000004', rank_position: 6, prev_rank_position: 6, guest_rank_position: null, serp_presence: 'auth_only', is_displaced: false },
        { pin_id: '100000000005', rank_position: null, prev_rank_position: null, guest_rank_position: 3, serp_presence: 'guest_only', is_displaced: false },
        { pin_id: '100000000006', rank_position: null, prev_rank_position: 3, guest_rank_position: null, last_known_rank: 3, serp_presence: 'grace', is_displaced: false }
      ],
      unresolvedPins: [
        { image_signature: sigActive, guest_rank_position: 8 }, // duplicate of active pin sig -> deduped!
        { image_signature: sigUnres, guest_rank_position: 9 }
      ],
      displacedPins: [{ pin_id: '100000000099', is_displaced: true, last_known_rank: 12 }],
      newbornPins: [
        { pin_id: '100000000001', stage: 'discovered', total_count: 2 }, // overlaps active
        { pin_id: '100000000088', stage: 'discovered', total_count: 2 }  // newborn-only
      ]
    });
    const comp = await getKeywordSERPComparison(day1Sql, 50, { workspaceId: 2, forceRefresh: true });
    assert.deepEqual(comp.auth_movement, { climbed: 1, dropped: 1, stable: 1, new_entries: 1, auth_active_count: 4 });
    assert.equal(
      comp.auth_movement.climbed + comp.auth_movement.dropped + comp.auth_movement.stable + comp.auth_movement.new_entries,
      comp.auth_movement.auth_active_count,
      'auth_movement invariant must hold strictly'
    );
    assert.deepEqual(comp.dual_serp_stats, {
      dual_count: 1, auth_only_count: 3, guest_only_count: 1, grace_count: 1,
      auth_total: 4, guest_resolved_total: 2, guest_unresolved_total: 1,
      promoted_active_count: 0, promoted_total_count: 0
    });
    assert.deepEqual(comp.scope_counts, { all: 9, active: 7, guest_gems: 2, newborn: 2, displaced: 1 });
    assert.equal(comp.total_catalog_pins_count, comp.scope_counts.all);
    assert.equal(comp.keyword.taxonomy_status, 'mapped');

    // Unmapped & pending taxonomy_status states
    const unmapComp = await getKeywordSERPComparison(mkCompareSql({
      kwRow: { id: 51, keyword: 'rare xyz', interest_id: null, search_volume: null, seo_breadcrumbs: [], pit_mapped: false, taxonomy_checked_at: '2026-12-24T00:00:00Z', metadata: {} },
      activePins: [], unresolvedPins: [], displacedPins: [], newbornPins: []
    }), 51, { workspaceId: 2, forceRefresh: true });
    assert.equal(unmapComp.keyword.taxonomy_status, 'unmapped');

    const pendComp = await getKeywordSERPComparison(mkCompareSql({
      kwRow: { id: 52, keyword: 'brand new term', interest_id: null, search_volume: null, seo_breadcrumbs: [], pit_mapped: null, taxonomy_checked_at: null, metadata: {} },
      activePins: [], unresolvedPins: [], displacedPins: [], newbornPins: []
    }), 52, { workspaceId: 2, forceRefresh: true });
    assert.equal(pendComp.keyword.taxonomy_status, 'pending');

    // 4. Keywords Studio Alpine VM: empty-breadcrumbs labels & 'grace' Holding · Last #N UI
    const kwHtml = getKeywordsPageHtml('');
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()',
      pathname: '/keywords'
    });
    const vm = rig.appInstance;
    assertAlpineTemplateBindings({ html: kwHtml, appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'keywords-wave1-207' });

    vm.selectedKeywordDetails = { keyword: { taxonomy_status: 'mapped', interest_id: '9111', seo_breadcrumbs: [] } };
    assert.equal(vm.taxonomyEmptyStateLabel, 'Mapped · Root Interest');
    vm.selectedKeywordDetails = { keyword: { taxonomy_status: 'unmapped', interest_id: null, taxonomy_checked_at: '2026-12-24T00:00:00Z', seo_breadcrumbs: [] } };
    assert.equal(vm.taxonomyEmptyStateLabel, 'Unmapped');
    vm.selectedKeywordDetails = { keyword: { taxonomy_status: 'pending', interest_id: null, taxonomy_checked_at: null, seo_breadcrumbs: [] } };
    assert.equal(vm.taxonomyEmptyStateLabel, 'Taxonomy pending sync');

    const gracePin = { pin_id: '100000000006', is_displaced: false, serp_presence: 'grace', rank_position: null, guest_rank_position: null, last_known_rank: 7 };
    assert.equal(vm.isPinInGrace(gracePin), true);
    assert.equal(vm.getGraceLabel(gracePin), 'Holding · Last #7');
    assert.equal(vm.getPrimaryRankLabel(gracePin), 'Holding · Last #7');
    assert.equal(vm.getPinRankMovement(gracePin), 0);

    // 5. Forensic audit regression checks: ksgu 'grace' UI + creator facets + four-pillar-sync 'grace' parity
    const unresGracePin = {
      pin_id: '', image_signature: 'b'.repeat(32), is_unresolved_guest: true, is_displaced: false,
      serp_presence: 'guest_unresolved', rank_position: null, guest_rank_position: null, last_known_guest_rank: 6
    };
    const unresActivePin = {
      pin_id: '', image_signature: 'd'.repeat(32), is_unresolved_guest: true, is_displaced: false,
      serp_presence: 'guest_unresolved', rank_position: null, guest_rank_position: 4, last_known_guest_rank: 4
    };
    assert.deepEqual(
      [vm.getPinPresence(unresGracePin), vm.isPinInGrace(unresGracePin), vm.getPrimaryRankLabel(unresGracePin), vm.getEffectiveSortRank(unresGracePin), vm.getPinRankMovement(unresGracePin)],
      ['guest_unresolved', true, 'Holding · Last #6', 5006, 0]
    );
    assert.deepEqual(
      [vm.getPinPresence(unresActivePin), vm.isPinInGrace(unresActivePin), vm.getPrimaryRankLabel(unresActivePin)],
      ['guest_unresolved', false, 'Guest #4']
    );

    const facetSql = createMockSql(() => [{ catalog_total: 1, active_serp_total: 1, vault_serp_total: 0, boards_json: '[]' }]);
    await fetchCreatorPinsFacetsAndTotals(facetSql, { numericId: 7, normCreatorUser: 'hyst_creator', wid: 2 });
    assert.match(facetSql.calls[0].sql, /BOOL_OR\(ksp_sub\.is_displaced = FALSE\) AS has_active_serp/i);

    const fpSql = createMockSql((q) => {
      if (/FROM keyword_serp_positions ksp[\s\S]*ksp\.is_displaced = FALSE/i.test(q)) {
        return [{ keyword_id: 50, rank_position: null, is_displaced: false, last_known_rank: 7, save_count: 500, is_hydrated: true, ump_metadata: {} }];
      }
      return [];
    });
    await syncPinAcrossAllFourPillars({
      sql: fpSql, pinId: '100000000006', workspaceId: 2,
      scrapedPin: { id: '100000000006', title: 'Grace Pin', save_count: 520, is_hydrated: true },
      fetchUniversalPinDossier: async () => ({ success: true })
    });
    const targetQ = fpSql.calls.find((c) => /FROM keyword_serp_positions ksp[\s\S]*ksp\.is_displaced = FALSE/i.test(c.sql))?.sql || '';
    assert.ok(targetQ.length > 0 && !/ksp\.rank_position IS NOT NULL OR ksp\.guest_rank_position IS NOT NULL/i.test(targetQ));
  });
});
