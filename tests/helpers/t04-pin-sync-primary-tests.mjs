/**
 * tests/helpers/t04-pin-sync-primary-tests.mjs
 *
 * Suite 04: POST /api/pins/:pin_id/sync PinResource/get PRIMARY and SSR skip tests.
 */

import assert from 'node:assert/strict';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import {
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import { globalPidgetsCircuitBreaker } from '../../src/core/pinterest/client.mjs';
import {
  TEST_API_KEY,
  loadFixtureText,
  createMockSql,
  createMockFetchRouter,
  withMockedGlobalFetch,
  makeTestApp
} from './mock-harness.mjs';

export async function runPinSyncPrimaryResourceTests() {
  const htmlFixture = await loadFixtureText('pin-ssr-page.html');
  const makeSyncSql = (pinId) => createMockSql((q) => {
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
    }
    if (q.includes('INSERT INTO universal_master_pins')) {
      return [{ pin_id: pinId, is_inserted: false }];
    }
    if (q.includes('FROM universal_master_pins')) {
      return [{
        pin_id: pinId,
        title: 'Synced Pin',
        save_count: 410,
        repin_count: 64,
        is_hydrated: true,
        visual_annotations: ['Garlic Pasta'],
        metadata: {}
      }];
    }
    return [];
  });

  try {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    // Case 1: PinResource/get returns explicit metrics -> 1 request only, SSR HTML skipped completely
    const appPrimary = makeTestApp({ sql: makeSyncSql('123456789012345678') });
    try {
      const mockPrimaryFetch = createMockFetchRouter([
        {
          match: /PinResource\/get/i,
          json: {
            resource_response: {
              data: {
                id: '123456789012345678',
                title: 'Primary PinResource Pasta',
                repin_count: 64,
                created_at: 'Mon, 02 Nov 2026 12:00:00 +0000',
                aggregated_pin_data: { aggregated_stats: { saves: 410 } },
                pinner: { username: 'pastachef' },
                pin_join: { visual_annotation: ['Garlic Pasta'] }
              }
            }
          }
        }
      ]);

      await withMockedGlobalFetch(mockPrimaryFetch, async () => {
        const syncRes = await appPrimary.inject({
          method: 'POST',
          url: '/api/pins/123456789012345678/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
        });
        assert.equal(syncRes.statusCode, 200);
        assert.equal(syncRes.json().synced, true);
      });

      assert.equal(mockPrimaryFetch.requests.length, 1, 'POST /api/pins/:id/sync must stop after 1 PinResource/get call when explicit metrics exist');
      assert.match(mockPrimaryFetch.requests[0].url, /PinResource\/get/i);
      assert.equal(
        mockPrimaryFetch.requests.some((r) => /\/pin\/123456789012345678\/?$/i.test(r.url)),
        false,
        'SSR HTML must be skipped when PinResource/get already returns explicit metrics'
      );
    } finally {
      await appPrimary.close();
    }

    // Case 2: PinResource/get lacks explicit metrics -> PinResource runs FIRST, SSR HTML runs strictly as fallback
    const appFallback = makeTestApp({ sql: makeSyncSql('223456789012345678') });
    try {
      const mockFallbackFetch = createMockFetchRouter([
        {
          match: /PinResource\/get/i,
          json: {
            resource_response: {
              data: {
                id: '223456789012345678',
                title: 'Structural Only Pin',
                aggregated_pin_data: {},
                pinner: { username: 'structchef' },
                pin_join: {
                  annotations_with_links: {
                    'Garlic Pasta': '/ideas/garlic-pasta/912345678/'
                  }
                }
              }
            }
          }
        },
        {
          match: /\/pin\/223456789012345678\/?$/i,
          contentType: 'text/html; charset=utf-8',
          text: htmlFixture.replaceAll('70437491132581', '223456789012345678')
        }
      ]);

      await withMockedGlobalFetch(mockFallbackFetch, async () => {
        const syncRes = await appFallback.inject({
          method: 'POST',
          url: '/api/pins/223456789012345678/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
        });
        assert.equal(syncRes.statusCode, 200);
        assert.equal(syncRes.json().synced, true);
      });

      assert.ok(mockFallbackFetch.requests.length >= 2, 'Missing explicit metrics must trigger SSR HTML fallback');
      assert.match(mockFallbackFetch.requests[0].url, /PinResource\/get/i, 'PinResource/get must execute PRIMARY before SSR HTML');
      assert.match(mockFallbackFetch.requests[1].url, /\/pin\/223456789012345678\/?$/i, 'SSR HTML must execute AFTER PinResource/get as fallback');
    } finally {
      await appFallback.close();
    }

    // Phase 4A.1 P0-2 & P2-2: ingest-normalizer URL sanitization, urls-global-saves decode-first, and idx_ump_creator_clean alignment
    const xssIngestSql = createMockSql(() => []);
    await ingestPinsBatch(xssIngestSql, [
      {
        pin_id: '555666777888991',
        title: 'Safe Entity URL',
        destination_url: 'https://example.com/recipe?a=1&amp;b=2',
        save_count: 10
      },
      {
        pin_id: '555666777888992',
        title: 'Encoded XSS URL',
        destination_url: '&#106;avascript:alert(1)',
        save_count: 10
      }
    ], { pillar: 'creator' });
    const xssUmpCall = xssIngestSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    const xssRows = JSON.parse(String(xssUmpCall.values[0]));
    const safeRow = xssRows.find((r) => r.pin_id === '555666777888991');
    const badRow = xssRows.find((r) => r.pin_id === '555666777888992');
    assert.equal(safeRow.destination_url, 'https://example.com/recipe?a=1&b=2');
    assert.equal(badRow.destination_url, null, 'Encoded javascript: URI must be rejected as null by ingest-normalizer');

    // urls-global-saves GET & POST decode HTML entities BEFORE sanitizeDestinationUrl
    const urlSavesApp = makeTestApp({ sql: createMockSql(() => []) });
    try {
      const badGet = await urlSavesApp.inject({
        method: 'GET',
        url: '/api/urls/global-saves?url=' + encodeURIComponent('&#106;avascript:alert(1)'),
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(badGet.statusCode, 400, 'GET /api/urls/global-saves must reject entity-encoded javascript: URI');

      const badBatch = await urlSavesApp.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { urls: ['&#106;avascript:alert(1)'] }
      });
      assert.equal(badBatch.statusCode, 200);
      assert.equal(badBatch.json().total, 0, 'POST /api/urls/batch-global-saves must drop entity-encoded javascript: URIs');
    } finally {
      await urlSavesApp.close();
    }

    // P2-2: dossier-queries.mjs creator lookup uses REPLACE(COALESCE(creator_username, ''), '@', '')
    const dossierSql = createMockSql((q) => {
      if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
        return [{ pin_id: '555666777888991', title: 'Test', creator_username: '@chef_clean', save_count: 10 }];
      }
      return [];
    });
    await fetchUniversalPinDossier({ sql: dossierSql, pinId: '555666777888991', workspaceId: 1 });
    const creatorJoinCall = dossierSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp'));
    assert.ok(
      creatorJoinCall?.sql.includes("TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', ''))"),
      'dossier-queries.mjs must use idx_ump_creator_clean expression'
    );
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}
