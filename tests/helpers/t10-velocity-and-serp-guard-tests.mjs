/**
 * tests/helpers/t10-velocity-and-serp-guard-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 3:
 * Hydrated 0->12/8 organic velocity & repin deltas, unhydrated 0->12/8 suppression,
 * and root_age_verified guards across processCreatorCatalogPin and crawlKeywordSERP.
 */

import assert from 'node:assert/strict';

import { processCreatorCatalogPin } from '../../scripts/creator-velocity-crawler.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { prepareBatchIngestionPayload } from '../../src/modules/pins/ingest-normalizer.mjs';
import {
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import {
  createMockSql,
  createMockFetchRouter,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runHydratedVelocityAndSerpGuardTests() {
  const nowMs = Date.now();
  const yesterdayIso = new Date(nowMs - 86_400_000).toISOString();
  const yesterdayDate = yesterdayIso.slice(0, 10);
  const threeDaysAgoIso = new Date(nowMs - (3 * 86_400_000)).toISOString();

  try {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    // 1. processCreatorCatalogPin: Hydrated Day-1 0/0 -> Day-2 12/8 via Pidgets preserves velocity=12 & delta_repins=8, keeps root_age_verified=false
    const hydratedCollectors = { refreshedPins: [], masterPinsToSync: [] };
    const pidgetsHydrated = new Map([
      ['96000000000001', { pin_id: '96000000000001', saves: 12, repins: 8, has_explicit_saves: true, has_explicit_repins: true }]
    ]);
    const resHydrated = await processCreatorCatalogPin(
      {
        pin_id: '96000000000001',
        saves: 0,
        repins: 0,
        is_hydrated: true,
        last_updated_at: yesterdayIso,
        last_scraped_at: yesterdayIso,
        created_at_pinterest: threeDaysAgoIso,
        visual_annotations: ['Organic Pasta'],
        metadata: {}
      },
      {
        fallbackUsername: 'testcreator',
        useFreshnessGate: false,
        pidgetsMap: pidgetsHydrated,
        nowMs
      },
      hydratedCollectors
    );
    assert.equal(resHydrated.refreshed, true);
    assert.equal(resHydrated.usedPidgets, true);
    assert.equal(hydratedCollectors.refreshedPins[0]?.velocity, 12, 'Hydrated Day-1 0->12 must preserve velocity === 12');
    assert.equal(hydratedCollectors.refreshedPins[0]?.delta_repins, 8, 'Hydrated Day-1 0->8 must preserve delta_repins === 8');
    assert.equal(hydratedCollectors.masterPinsToSync[0]?.daily_repin_velocity, 8);
    const pidgetsPrepared = prepareBatchIngestionPayload(hydratedCollectors.masterPinsToSync, { pillar: 'creator' });
    assert.equal(
      pidgetsPrepared.rows[0]?.root_age_verified,
      false,
      'Shallow Pidgets creator refresh must keep root_age_verified === false'
    );

    // 2. processCreatorCatalogPin: Unhydrated Day-1 0/0 (is_hydrated: false) -> Day-2 12/8 suppresses BOTH velocity & repins to 0
    const unhydratedCollectors = { refreshedPins: [], masterPinsToSync: [] };
    const pidgetsUnhydrated = new Map([
      ['96000000000002', { pin_id: '96000000000002', saves: 12, repins: 8, has_explicit_saves: true, has_explicit_repins: true }]
    ]);
    const resUnhydrated = await processCreatorCatalogPin(
      {
        pin_id: '96000000000002',
        saves: 0,
        repins: 0,
        is_hydrated: false,
        last_updated_at: yesterdayIso,
        last_scraped_at: yesterdayIso,
        created_at_pinterest: threeDaysAgoIso,
        visual_annotations: ['Organic Pasta'],
        metadata: {}
      },
      {
        fallbackUsername: 'testcreator',
        useFreshnessGate: false,
        pidgetsMap: pidgetsUnhydrated,
        nowMs
      },
      unhydratedCollectors
    );
    assert.equal(resUnhydrated.refreshed, true);
    assert.equal(unhydratedCollectors.refreshedPins[0]?.velocity, 0, 'Unhydrated Day-1 0->12 must suppress velocity to 0');
    assert.equal(unhydratedCollectors.refreshedPins[0]?.delta_repins, 0, 'Unhydrated Day-1 0->8 must suppress delta_repins to 0');
    assert.equal(unhydratedCollectors.masterPinsToSync[0]?.daily_repin_velocity, 0);

    // 3. processCreatorCatalogPin: Deep PinResource/get (is_repin: false) forwards root_age_verified: true
    const deepCollectors = { refreshedPins: [], masterPinsToSync: [] };
    const resDeep = await processCreatorCatalogPin(
      {
        pin_id: '96000000000003',
        saves: 0,
        repins: 0,
        is_hydrated: true,
        last_updated_at: yesterdayIso,
        last_scraped_at: yesterdayIso,
        created_at_pinterest: null,
        visual_annotations: [],
        metadata: {}
      },
      {
        fallbackUsername: 'testcreator',
        useFreshnessGate: false,
        fetchPinFromPinResourceFn: async () => ({
          pin_id: '96000000000003',
          saves: 12,
          repins: 8,
          has_explicit_saves: true,
          has_explicit_repins: true,
          created_at: threeDaysAgoIso,
          is_repin: false,
          has_explicit_repin_flag: true,
          root_pin_id: '96000000000003',
          root_age_verified: true,
          visual_annotations: ['Organic Pasta']
        }),
        nowMs
      },
      deepCollectors
    );
    assert.equal(resDeep.refreshed, true);
    assert.equal(resDeep.usedPidgets, false);
    assert.equal(deepCollectors.refreshedPins[0]?.velocity, 12);
    assert.equal(deepCollectors.refreshedPins[0]?.delta_repins, 8);
    assert.equal(deepCollectors.masterPinsToSync[0]?.daily_repin_velocity, 8);
    assert.equal(deepCollectors.masterPinsToSync[0]?.root_age_verified, true);
    const deepPrepared = prepareBatchIngestionPayload(deepCollectors.masterPinsToSync, { pillar: 'creator' });
    assert.equal(
      deepPrepared.rows[0]?.root_age_verified,
      true,
      'Deep PinResource/get with is_repin: false must persist root_age_verified === true'
    );

    // 4. crawlKeywordSERP: verifies hydrated 0->12/8 vs unhydrated 0->12/8 and PinResource root_age_verified=true vs shallow Pidgets/SERP root_age_verified=false
    const serpSql = createMockSql((q) => {
      if (q.includes('UPDATE tracked_keywords') && q.includes('RETURNING id')) {
        return [{ id: 707 }];
      }
      if (q.includes('INSERT INTO workspace_keywords') && q.includes('crawl_lease_token')) {
        return [{ keyword_id: 707 }];
      }
      if (q.includes('FROM tracked_keywords') && q.includes('WHERE')) {
        return [{
          id: 707,
          keyword: 'organic pasta',
          target_pin_count: 10,
          crawl_pages_limit: 1,
          is_active: true,
          first_tracked_at: `${yesterdayDate}T00:00:00.000Z`,
          metadata: {}
        }];
      }
      if (q.includes('FROM pins_daily_metrics')) {
        return [
          { pin_id: '95000000000001', snapshot_date: yesterdayDate, save_count: 0, repin_count: 0, is_hydrated: true },
          { pin_id: '95000000000002', snapshot_date: yesterdayDate, save_count: 0, repin_count: 0, is_hydrated: false },
          { pin_id: '95000000000003', snapshot_date: yesterdayDate, save_count: 0, repin_count: 0, is_hydrated: true }
        ];
      }
      if (q.includes('FROM universal_master_pins') && q.includes('WHERE pin_id = ANY')) {
        return [
          {
            pin_id: '95000000000001',
            save_count: 0,
            repin_count: 0,
            created_at_pinterest: threeDaysAgoIso,
            is_hydrated: true,
            visual_annotations: ['Organic Pasta'],
            root_age_verified: false,
            metadata: {}
          },
          {
            pin_id: '95000000000004',
            save_count: 20,
            repin_count: 5,
            created_at_pinterest: threeDaysAgoIso,
            is_hydrated: true,
            visual_annotations: ['Organic Pasta'],
            root_age_verified: false,
            metadata: {}
          },
          {
            pin_id: '95000000000005',
            save_count: 30,
            repin_count: 6,
            created_at_pinterest: threeDaysAgoIso,
            is_hydrated: true,
            visual_annotations: ['Organic Pasta'],
            root_age_verified: false,
            metadata: {}
          },
          {
            pin_id: '95000000000006',
            save_count: 40,
            repin_count: 7,
            created_at_pinterest: threeDaysAgoIso,
            is_hydrated: true,
            visual_annotations: ['Organic Pasta'],
            root_age_verified: false,
            metadata: {}
          },
          {
            pin_id: '95000000000007',
            save_count: 50,
            repin_count: 8,
            created_at_pinterest: threeDaysAgoIso,
            is_hydrated: true,
            visual_annotations: ['Organic Pasta'],
            root_age_verified: false,
            metadata: {}
          }
        ];
      }
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [
          { pin_id: '95000000000001', is_inserted: false },
          { pin_id: '95000000000002', is_inserted: false },
          { pin_id: '95000000000003', is_inserted: true },
          { pin_id: '95000000000004', is_inserted: false },
          { pin_id: '95000000000005', is_inserted: false },
          { pin_id: '95000000000006', is_inserted: false },
          { pin_id: '95000000000007', is_inserted: false }
        ];
      }
      return [];
    });

    const makeShallowSerpPin = (id, title) => ({
      id,
      type: 'pin',
      title,
      description: title,
      images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${id}.jpg`, width: 736, height: 1104 } },
      pinner: { username: 'serpchef' }
    });

    const serpMockFetch = createMockFetchRouter([
      {
        match: /BaseSearchResource\/get/i,
        json: {
          resource_response: {
            data: {
              results: [
                makeShallowSerpPin('95000000000001', 'Hydrated Pidgets Pasta'),
                makeShallowSerpPin('95000000000002', 'Unhydrated Deep Pasta'),
                makeShallowSerpPin('95000000000003', 'Hydrated Deep Pasta'),
                makeShallowSerpPin('95000000000004', 'Shallow Grid Pasta 4'),
                makeShallowSerpPin('95000000000005', 'Shallow Grid Pasta 5'),
                makeShallowSerpPin('95000000000006', 'Shallow Grid Pasta 6'),
                makeShallowSerpPin('95000000000007', 'Shallow Grid Pasta 7')
              ]
            }
          }
        }
      },
      {
        match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
        json: {
          status: 'success',
          data: [
            { id: '95000000000001', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 12 } } },
            { id: '95000000000002', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 12 } } },
            { id: '95000000000003', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 12 } } },
            { id: '95000000000004', repin_count: 5, aggregated_pin_data: { aggregated_stats: { saves: 22 } } },
            { id: '95000000000005', repin_count: 6, aggregated_pin_data: { aggregated_stats: { saves: 32 } } },
            { id: '95000000000006', repin_count: 7, aggregated_pin_data: { aggregated_stats: { saves: 42 } } },
            { id: '95000000000007', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 52 } } }
          ]
        }
      },
      {
        match: /PinResource\/get/i,
        handler: async (url) => {
          const matchId = decodeURIComponent(url).match(/"id"\s*:\s*"(\d+)"/);
          const pid = matchId ? matchId[1] : '95000000000003';
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                id: pid,
                title: `Deep Hydrated ${pid}`,
                created_at: threeDaysAgoIso,
                is_repin: false,
                repin_count: 8,
                aggregated_pin_data: { aggregated_stats: { saves: 12 } },
                pinner: { username: 'origchef' },
                pin_join: { visual_annotation: ['Organic Pasta'] }
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
    ]);

    await withMockedGlobalFetch(serpMockFetch, async () => {
      const crawlRes = await crawlKeywordSERP(serpSql, 707, {
        force: true,
        max_serp_pins: 10,
        crawl_pages: 1,
        disableGlobalCookieFallback: true,
        workspaceId: 1
      });
      assert.equal(crawlRes.success, true);
    });

    const umpIngestCall = serpSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(umpIngestCall, 'crawlKeywordSERP must persist crawled pins via ingestPinsBatch');
    const ingestedRows = JSON.parse(String(umpIngestCall.values[0]));
    const bySerpId = new Map(ingestedRows.map((r) => [r.pin_id, r]));

    // Pin 1 (hydrated Day-1 0/0, Pidgets-only): velocity=12, delta_repins_24h=8, daily_repin_velocity=8, root_age_verified=false
    assert.equal(bySerpId.get('95000000000001')?.daily_save_velocity, 12);
    assert.equal(bySerpId.get('95000000000001')?.delta_repins_24h, 8);
    assert.equal(bySerpId.get('95000000000001')?.daily_repin_velocity, 8);
    assert.equal(bySerpId.get('95000000000001')?.root_age_verified, false);

    // Pin 2 (unhydrated Day-1 0/0, deep PinResource is_repin=false): velocity=0, delta_repins_24h=0, daily_repin_velocity=0, root_age_verified=true
    assert.equal(bySerpId.get('95000000000002')?.daily_save_velocity, 0);
    assert.equal(bySerpId.get('95000000000002')?.delta_repins_24h, 0);
    assert.equal(bySerpId.get('95000000000002')?.daily_repin_velocity, 0);
    assert.equal(bySerpId.get('95000000000002')?.root_age_verified, true);

    // Pin 3 (hydrated Day-1 0/0, deep PinResource is_repin=false): velocity=12, delta_repins_24h=8, daily_repin_velocity=8, root_age_verified=true
    assert.equal(bySerpId.get('95000000000003')?.daily_save_velocity, 12);
    assert.equal(bySerpId.get('95000000000003')?.delta_repins_24h, 8);
    assert.equal(bySerpId.get('95000000000003')?.daily_repin_velocity, 8);
    assert.equal(bySerpId.get('95000000000003')?.root_age_verified, true);

    // Pins 4 & 5 (shallow SERP/Pidgets grid items): root_age_verified=false
    assert.equal(bySerpId.get('95000000000004')?.root_age_verified, false);
    assert.equal(bySerpId.get('95000000000005')?.root_age_verified, false);
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}
