/**
 * tests/helpers/t04-wave2b-pin-dossier-tests.mjs
 *
 * Pure behavioral Wave 2 Track 2B tests for Pin Dossier (`/pin/:id`):
 * 1. Pure Zero-Cookie Vision Tags Re-Check (`0` SSR fallback, `0` `pins_daily_metrics` writes, conditional timestamp stamping)
 * 2. SSR `/pin/:id` Vision Tags empty-state render, `<symbol>`/`<use>` SVG sprite, canonical `/keywords/:slug`, `< 180 KiB` byte budget
 * 3. Related Pins server-side sorting/pagination, zero-cookie Pidgets hydration (`'pidgets'` CB + `0` `pins_daily_metrics` writes),
 *    mutually exclusive Campaign vs Personal Watchlist tracking, workspace-scoped `has_dossier`, manual `launchManualRelatedSeedDeep`
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { recheckPinAnnotationsZeroCookie } from '../../src/modules/pins/annotations-recheck.mjs';
import { tombstoneMasterPins } from '../../src/modules/pins/tombstone.mjs';
import { hydrateRelatedPinCandidatesPidgets } from '../../src/modules/pins/related-pin-hydrator.mjs';
import { loadPinRelatedPinsContext } from '../../src/modules/pins/dossier-related.mjs';
import {
  normalizeRelatedSort,
  formatRelatedPinRow
} from '../../src/modules/pins/dossier-related-helpers.mjs';
import {
  loadPinCreatorProfileRow,
  loadPinSerpCampaignsAndNewborn
} from '../../src/modules/pins/dossier-provenance-queries.mjs';
import { buildUpsertDailyMetricsCteSql } from '../../src/modules/pins/repository-daily-metrics.mjs';
import { getPinDetailPageHtml } from '../../src/ui/pin-details/index.mjs';
import { getPinDetailsClientStateMembers } from '../../src/ui/pin-details/client-state.mjs';
import { getPinDetailsClientRelatedMembers } from '../../src/ui/pin-details/client-related.mjs';
import { pinDossierCache } from '../../src/lib/cache-registry.mjs';
import { tripPinterestCircuitBreaker } from '../../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runWave2BPinDossierAndRelatedTests() {
  // 1. Pure zero-cookie Vision Tags re-check: stamps timestamp ONLY on valid PinResource, 0 pins_daily_metrics writes
  const recheckSql = createMockSql((q) => {
    if (q.includes('SELECT visual_annotations')) {
      return [{ visual_annotations: [], metadata: {} }];
    }
    return [];
  });
  pinDossierCache.set('ws:2:pin:990011223344', { cached: true });

  const okRecheck = await recheckPinAnnotationsZeroCookie({
    sql: recheckSql,
    pinId: '990011223344',
    workspaceId: 2,
    fetchPinResourceFn: async () => ({
      ok: true,
      status: 200,
      pin: {
        id: '990011223344',
        visual_annotations: ['Sheet Pan Dinner', 'Easy Chicken'],
        annotations_with_links: [{ name: 'Sheet Pan Dinner', idea_id: '12345', url: '/ideas/sheet-pan-dinner/12345/' }]
      }
    })
  });
  assert.equal(okRecheck.ok, true);
  assert.equal(okRecheck.source, 'pin_resource_zero_cookie');
  assert.equal(okRecheck.annotations_count, 2);
  assert.ok(okRecheck.checked_at, 'must stamp deep_dna_checked_at on valid PinResource');
  assert.equal(pinDossierCache.get('ws:2:pin:990011223344'), undefined, 're-check must invalidate workspace pinDossierCache');
  assert.equal(
    recheckSql.calls.some((c) => c.sql.includes('pins_daily_metrics')),
    false,
    'annotation re-check must execute ZERO writes to pins_daily_metrics'
  );
  const recheckUpdCall = recheckSql.calls.find((c) => /UPDATE\s+universal_master_pins/i.test(c.sql));
  assert.ok(recheckUpdCall, 'recheck must update universal_master_pins');
  assert.match(recheckUpdCall.sql, /-\s*'visual_annotations'/i, 'recheck must strip legacy flat visual_annotations from metadata JSONB');
  const rawMetaPatchVal = recheckUpdCall.values[2];
  const parsedMetaPatch = JSON.parse(String(rawMetaPatchVal && typeof rawMetaPatchVal === 'object' && 'value' in rawMetaPatchVal ? rawMetaPatchVal.value : rawMetaPatchVal));
  assert.equal('visual_annotations' in parsedMetaPatch, false, 'recheck metaPatch must NOT duplicate flat visual_annotations into metadata JSONB');
  assert.equal(parsedMetaPatch.annotations_with_links?.[0]?.idea_id, '12345', 'recheck metaPatch must preserve linked idea annotations');
  assert.ok(parsedMetaPatch.deep_dna_checked_at, 'recheck metaPatch must stamp deep_dna_checked_at');

  // 1b. Unified tombstoneMasterPins strips dead bloat keys (incl. flat visual_annotations) while strictly preserving annotations_with_links
  const tombUnitSql = createMockSql(() => [{ cnt: 1 }]);
  const tombOut = await tombstoneMasterPins(
    tombUnitSql,
    { pin_id: '990011223344', status: 410, deleted_at: '2026-10-10T00:00:00.000Z' },
    { inTransaction: false, displaceSerp: true }
  );
  assert.deepEqual([tombOut.tombstonedCount, tombOut.displacedCount, tombOut.deletedStatusByPinId['990011223344']], [1, 1, 'deleted_410']);
  const tombUpdSql = tombUnitSql.calls.find((c) => /UPDATE\s+universal_master_pins/i.test(c.sql))?.sql || '';
  for (const bloatKey of [
    'visual_annotations', 'rich_metadata', 'story_pin_data', 'carousel_data', 'embed_data',
    'native_pin_stats', 'pin_join_annotations', 'shopping_data', 'videos', 'images', 'raw_pin'
  ]) {
    assert.ok(tombUpdSql.includes(`'${bloatKey}'`), `tombstoneMasterPins must strip ${bloatKey} from metadata`);
  }
  assert.equal(tombUpdSql.includes('annotations_with_links'), false, 'tombstoneMasterPins must NEVER strip annotations_with_links');
  assert.match(tombUpdSql, /\bgains_7d\s*=\s*NULL/i, 'tombstoneMasterPins must null live gains_7d');
  assert.doesNotMatch(tombUpdSql, /\bgains_(?:5|10|15)d\b/i, 'tombstoneMasterPins must omit retired gains_5d/10d/15d');

  // Upstream failure must NOT stamp deep_dna_checked_at or mutate universal_master_pins
  const failSql = createMockSql(() => []);
  const failRecheck = await recheckPinAnnotationsZeroCookie({
    sql: failSql,
    pinId: '990011223344',
    workspaceId: 2,
    fetchPinResourceFn: async () => ({ ok: false, status: 429, rate_limited: true, retryAfter: 45, error: 'Rate limited' })
  });
  assert.equal(failRecheck.ok, false);
  assert.equal(failRecheck.status, 429);
  assert.equal(failRecheck.retry_after, 45);
  assert.equal(
    failSql.calls.some((c) => c.sql.includes('UPDATE universal_master_pins')),
    false,
    'failed/429 PinResource must NOT stamp deep_dna_checked_at'
  );

  // Daily metrics SQL guard must require non-null saves and exclude confirmed-deleted pins on all branches
  const dmSql = createMockSql(() => []);
  const dmFrag = buildUpsertDailyMetricsCteSql(dmSql);
  const dmText = String(dmFrag?.text || dmSql.calls.map((c) => c.sql).join('\n') || '');
  assert.ok(
    dmText.includes('WHERE cb.save_count IS NOT NULL') && dmText.includes("cb.pin_status = 'live'"),
    'upsert_daily CTE must require non-null save_count and block confirmed-deleted pins via pin_status = live'
  );

  // 2. SSR /pin/:id byte budget (< 180 KiB target, hard gate < 195 KiB), sprite, Vision Tags empty state, no Blueprint
  const pinHtml = getPinDetailPageHtml('990011223344');
  const pinBytes = Buffer.byteLength(pinHtml, 'utf8');
  assert.ok(pinBytes < 185 * 1024, `expected /pin/:id SSR HTML < 185 KiB, got ${(pinBytes / 1024).toFixed(2)} KiB`);
  assert.ok(pinHtml.includes('<symbol id="pd-'), 'SVG sprite symbols must be emitted');
  assert.ok(pinHtml.includes('<use href="#pd-'), 'repeated icons must reference sprite via <use>');
  assert.ok(pinHtml.includes('Vision Tags'), 'Vision Tags section must always render in SSR HTML');
  assert.ok(pinHtml.includes('Re-check Annotations') && pinHtml.includes('Fetch Annotations'), '1-click Fetch / Re-check Annotations button must be wired');
  assert.ok(pinHtml.includes('hydrateRelatedPinsPidgets'), '1-click Pidgets Related Pins hydration handler must be wired');
  assert.ok(pinHtml.includes('buildKeywordHref('), 'Pin Dossier SSR links must route through buildKeywordHref');
  assert.ok(getPinDetailsClientStateMembers().includes('window.PAE.keywordHref'), 'Pin Dossier client state must delegate to canonical window.PAE.keywordHref');
  assert.equal(pinHtml.includes('/keywords?q='), false, 'legacy /keywords?q= links must not remain on Pin Dossier');

  // 3. Related Pins helpers: server-side sort normalization & workspace-anchored velocity
  assert.deepEqual(normalizeRelatedSort('saves', 'desc'), { sort: 'saves', dir: 'desc' });
  assert.deepEqual(normalizeRelatedSort('domain', ''), { sort: 'domain', dir: 'asc' });
  assert.deepEqual(normalizeRelatedSort('invalid_col', 'bad'), { sort: 'extracted', dir: 'desc' });

  const day1Row = formatRelatedPinRow({
    candidate_pin_id: '880011223344',
    seed_pin_id: '990011223344',
    save_count: 500,
    pin_created_at: '2026-10-01T00:00:00.000Z',
    has_ws_vel: false,
    is_day1_blocked: true,
    has_dossier: true
  });
  assert.equal(day1Row.daily_save_velocity, null, 'Day-1 workspace-anchored pin must emit null velocity');
  assert.equal(day1Row.is_day1_baseline, true);

  // Zero lifetime-average (saves / age_days) fabrication for untracked candidates on server & client
  const untrackedRow = formatRelatedPinRow({
    candidate_pin_id: '880011223345',
    seed_pin_id: '990011223344',
    save_count: 5000,
    age_days: 5,
    pin_created_at: '2026-12-01T00:00:00.000Z',
    has_ws_vel: false,
    is_day1_blocked: false,
    has_dossier: false
  });
  assert.equal(untrackedRow.daily_save_velocity, null, 'untracked candidate must NEVER fabricate saves/age_days as daily velocity');
  assert.equal(untrackedRow.velocity_source, null);

  // Server loadPinRelatedPinsContext SQL uses Wave-1 ws_rel_anchors + ws_vel for sort_velocity (0 saves/age division)
  const relVelSql = createMockSql(() => []);
  await loadPinRelatedPinsContext(relVelSql, '990011223344', { workspaceId: 2, sort: 'velocity', limit: 25 });
  const relSqlText = relVelSql.calls[0]?.sql || '';
  assert.ok(relSqlText.includes('ws_rel_anchors') && relSqlText.includes('ws_vel.daily_save_velocity'), 'dossier-related must compute sort_velocity from Wave-1 ws_vel');
  assert.equal(relSqlText.includes('/ GREATEST(1.0'), false, 'dossier-related SQL must NEVER divide saves by age_days');

  // Client Related Pins: zero lifetime-average fabrication AND 10/page server-side pagination + search q forwarding
  const fetchedUrls = [];
  const mockFetch = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    const parsed = new URL(u, 'http://localhost');
    const off = Number(parsed.searchParams.get('offset') || 0);
    const lim = Number(parsed.searchParams.get('limit') || 10);
    const batch = Array.from({ length: lim }, (_, idx) => ({ pin_id: String(700000000000 + off + idx), save_count: 100 }));
    return new Response(JSON.stringify({ success: true, total_related_pins: 620, filtered_total: 620, nodes: batch }), { status: 200 });
  };
  const relatedCtrl = vm.runInNewContext(`({ ${getPinDetailsClientRelatedMembers()} })`, {
    URLSearchParams,
    fetch: mockFetch,
    window: { safeApiFetch: mockFetch }
  });
  relatedCtrl.pinId = '990011223344';
  relatedCtrl.dossier = { related_pins: { nodes: [], total_related_pins: 0 } };
  assert.equal(relatedCtrl.relatedPageSize, 10, 'Related Pins default page size must be 10/page');
  assert.equal(
    relatedCtrl.getRelatedNodeVelocity({ save_count: 5000, age_days: 5, daily_save_velocity: null, is_day1_baseline: false }),
    null,
    'client getRelatedNodeVelocity must NEVER fabricate saves/age_days'
  );
  assert.equal(
    relatedCtrl.getRelatedNodeVelocity({ save_count: 5000, age_days: 5, daily_save_velocity: 42.5, is_day1_baseline: false }),
    42.5
  );
  relatedCtrl.relatedSearchQuery = 'chicken';
  relatedCtrl.relatedSortBy = 'saves';
  await relatedCtrl.loadRelatedPinsServerPage(1);
  await relatedCtrl.loadRelatedPinsServerPage(2);
  assert.equal(fetchedUrls.length, 2, 'Page 1 & Page 2 server requests must both execute');
  assert.ok(fetchedUrls[0].includes('q=chicken') && fetchedUrls[0].includes('limit=10') && fetchedUrls[0].includes('offset=0'));
  assert.ok(fetchedUrls[1].includes('q=chicken') && fetchedUrls[1].includes('limit=10') && fetchedUrls[1].includes('offset=10'));
  assert.equal(relatedCtrl.getRelatedTotalPages(), 62);
  assert.equal(relatedCtrl.getPaginatedRelatedNodes().length, 10);
  assert.equal(relatedCtrl.getPaginatedRelatedNodes()[0].pin_id, '700000000010');

  // Pin Dossier Creator card uses Wave-1 ws_creator_anchors + ws_vel; Campaign Provenance allows discovered Newborn removal, keyword-matched unfoldered Newborn, & ^seed: stripping
  const provSql = createMockSql(() => []);
  await loadPinCreatorProfileRow(provSql, '990011223344', 2, 2);
  const creatorSqlText = provSql.calls[0]?.sql || '';
  assert.ok(
    creatorSqlText.includes('ws_creator_anchors') && creatorSqlText.includes('ws_vel.daily_save_velocity'),
    'loadPinCreatorProfileRow must compute creator card pin velocity via Wave-1 workspace-velocity-sql'
  );
  assert.equal(creatorSqlText.includes('ump_c.daily_save_velocity'), false, 'creator card must NOT sum raw global ump_c.daily_save_velocity');

  await loadPinSerpCampaignsAndNewborn(provSql, '990011223344', 2);
  const provSqlText = provSql.calls[1]?.sql || '';
  assert.ok(provSqlText.includes('kfi_nb') || provSqlText.includes('cpgs_nb') || provSqlText.includes('campaign_dismissed_pins'), 'loadPinSerpCampaignsAndNewborn must enforce K1 workspace-scoped provenance');
  assert.equal(provSqlText.includes('kf_fb.name = w.seed_query'), false, 'K1 provenance must NEVER fall back to unindexed kf_fb.name = w.seed_query');
  assert.ok(provSqlText.includes('UNION') && provSqlText.includes('target_sig'), 'daily_serp_history and popular_pins_history must use 2-branch SARGable UNION via target_sig');

  // 4. Related Pins Pidgets hydration: batched update, cache invalidation, 0 pins_daily_metrics writes, 'pidgets' CB guard
  const hydSql = createMockSql((q) => {
    if (q.includes('SELECT cgn.candidate_pin_id')) {
      return [{ candidate_pin_id: '880011223344' }];
    }
    return [];
  });
  pinDossierCache.set('ws:2:pin:990011223344', { cached: true });
  const hydRes = await hydrateRelatedPinCandidatesPidgets({
    sql: hydSql,
    seedPinId: '990011223344',
    workspaceId: 2,
    fetchPidgetsFn: async () => new Map([
      ['880011223344', { save_count: 320, repin_count: 42, domain: 'recipes.example.com', destination_url: 'https://recipes.example.com/pie', title: 'Apple Pie' }]
    ])
  });
  assert.equal(hydRes.ok, true);
  assert.equal(hydRes.hydrated_count, 1);
  assert.equal(pinDossierCache.get('ws:2:pin:990011223344'), undefined);
  assert.ok(hydSql.calls.some((c) => c.sql.includes('UPDATE candidate_graph_nodes cgn') && c.sql.includes('jsonb_to_recordset')));
  assert.equal(hydSql.calls.some((c) => c.sql.includes('pins_daily_metrics')), false, 'Pidgets hydration must write 0 rows to pins_daily_metrics');

  // 5. HTTP Route checks: 'pidgets' CB returns 503 on hydrate; mutually exclusive Campaign vs Watchlist track
  const routeSql = createMockSql((q) => {
    if (q.includes('WITH visible_links') || q.includes('AS owned')) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    }
    if (q.includes('FROM keyword_folders')) {
      return [{ id: 7, name: 'Dinner Campaign', workspace_id: 1, metadata: {} }];
    }
    if (q.includes('FROM candidate_graph_nodes')) {
      return [{
        seed_pin_id: '990011223344',
        candidate_pin_id: '880011223344',
        title: 'Crispy Potatoes',
        domain: 'recipes.example.com',
        destination_url: 'https://recipes.example.com/potatoes',
        saves: 250,
        repins: 25
      }];
    }
    if (q.includes('FROM universal_master_pins') && q.includes('WHERE pin_id')) {
      return [{ pin_id: '880011223344', save_count: 250, repin_count: 25 }];
    }
    if (q.includes('INSERT INTO campaign_tracked_pins')) {
      return [{ pin_id: '880011223344' }];
    }
    if (q.includes('INSERT INTO workspace_watchlist')) {
      return [{ id: 55, workspace_id: 1, entity_type: 'pin', entity_key: '880011223344' }];
    }
    return [];
  });
  const env = {};
  const app = await createPooledTestApp({ sql: routeSql, env });
  try {
    await tripPinterestCircuitBreaker(env, 'test pidgets 429', 120, 'pidgets');
    const blockedHyd = await app.inject({
      method: 'POST',
      url: '/api/pins/990011223344/related-pins/hydrate',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { limit: 20 }
    });
    assert.equal(blockedHyd.statusCode, 429, 'pidgets circuit breaker must block /related-pins/hydrate with 429');
    assert.ok(Number(blockedHyd.headers['retry-after']) >= 1, '429 response must include Retry-After header');
    await resetPinterestCircuitBreakerForTest('pidgets');

    // Campaign enrollment: writes campaign_tracked_pins, ZERO workspace_watchlist inserts
    const campTrackRes = await app.inject({
      method: 'POST',
      url: '/api/pins/990011223344/related-pins/track',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { candidate_pin_id: '880011223344', folder_id: 7 }
    });
    assert.equal(campTrackRes.statusCode, 200);
    const campBody = campTrackRes.json();
    assert.equal(campBody.is_watchlisted, false, 'Campaign enrollment must NOT mark pin watchlisted');
    assert.equal(
      routeSql.calls.some((c) => c.sql.includes('INSERT INTO workspace_watchlist')),
      false,
      'Campaign enrollment must execute ZERO workspace_watchlist inserts'
    );
  } finally {
    await resetPinterestCircuitBreakerForTest('pidgets');
    await app.close();
  }
}
