/**
 * tests/208-wave1-overview-speed-promoted-ssot.test.mjs
 *
 * Wave 1 Offline Behavioral Suite Part 2 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. Campaign Overview Flash Fix, Plan C SQL CTEs & Fail-Closed 404 Parallelism.
 *  2. Promoted Ads Default-OFF (`capture_promoted_ads = false`) across settings/SSR/crawler.
 *  3. `POST /api/workspaces/retention/clear-promoted` Fastify route contract (200 reclamation,
 *     workspace isolation, concurrency 409, cooldown 429, VACUUM outside tx & schema validation).
 *  4. Option A Hygiene (`cleanPromotedDestinationUrl`, `MAX(ad_seen_count)`, `matched_keywords_count`,
 *     `[1:12]` wire cap, `.slice(0, 4)` + `+N more` UI, `buildPromotedHasDossierSql` decoupled &
 *     zero 1h write churn in `serp-promoted-store`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_WORKSPACE_SETTINGS,
  getWorkspaceSettings
} from '../src/modules/workspaces/context.mjs';
import { getAppSettings } from '../src/modules/keywords/settings.mjs';
import { loadKeywordCrawlContext } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import { persistSerpPromotedPinsTx, listFolderPromotedPins } from '../src/modules/keywords/serp-promoted-store.mjs';
import { cleanPromotedDestinationUrl, extractPromotedPinRecord } from '../src/modules/keywords/displaced-helpers.mjs';
import { sanitizePromotedRow } from '../src/modules/keywords/serp-promoted-query-helpers.mjs';
import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import { queryAggregatedFolderPins } from '../src/modules/keywords/folders-crossover-sql.mjs';
import { projectSettingsSlice } from '../src/routes/ssr-bootstrap-slices.mjs';
import {
  WORKSPACE_SETTINGS_200_SCHEMA,
  WORKSPACE_RETENTION_CLEAR_PROMOTED_200_SCHEMA
} from '../src/routes/schemas/hot-responses.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getFoldersCrossoverTableHtml } from '../src/ui/folders/folders-crossover-table.mjs';
import { getFoldersPromotedViewHtml } from '../src/ui/folders/folders-promoted-view.mjs';
import { instantiateStudioWithShell, assertAlpineTemplateBindings } from './helpers/ui-shell-alpine-audit.mjs';
import {
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  TWO_WORKSPACES_FIXTURE
} from './helpers/mock-harness.mjs';

const LEASE_TOKEN = '00000000-0000-4000-8000-000000000208';

describe('208.1 Campaign Overview Flash Fix, Plan C SQL & Fail-Closed 404 Parallelism', () => {
  it('boots with synchronous crossoverLoading=true, gates empty state on _crossoverBooted & shows honest unhydrated scope pills', async () => {
    const tableHtml = getFoldersCrossoverTableHtml();
    assert.match(tableHtml, /x-show="!crossoverLoading && _crossoverBooted && !paginatedPins\(\)\.length"/);

    const foldersHtml = getCampaignFoldersPageHtml('12', 'crossover');
    let rejectNext = false;
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'crossover')",
      pathname: '/campaigns/12',
      fetchImpl: async () => {
        if (rejectNext) return new Response(JSON.stringify({ success: false, error: 'TEMP_500' }), { status: 500 });
        return new Response(JSON.stringify({
          success: true,
          crossover: {
            folder: { id: 12, name: 'Camp 12', header_counts: { unique_pins_count: 42 } },
            summary: { total_unique_pins: 42, scope_counts: { all: 42, active_only: 30, vault_only: 5, newborn_only: 7, related_only: 0 } },
            all_pins: [],
            pagination: { page: 1, page_size: 10, total_items: 42, total_pages: 5 }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const vm = rig.appInstance;
    assertAlpineTemplateBindings({ html: foldersHtml, appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'folders-wave1-208' });

    // Pre-boot state: crossoverLoading=true, _crossoverBooted=false, unhydrated pills emit '—' (or header_counts.unique_pins_count for 'all')
    assert.equal(vm.crossoverLoading, true, 'Overview room must boot with crossoverLoading=true synchronously');
    assert.equal(Boolean(vm._crossoverBooted), false);
    assert.equal(vm.scopePinCount('active_only'), '—');
    assert.equal(vm.scopePinCount('vault_only'), '—');
    assert.equal(vm.scopePinCount('all'), '—');

    vm.activeFolder = { id: 12, header_counts: { unique_pins_count: 128 } };
    assert.equal(vm.scopePinCount('all'), '128', 'Unhydrated all pill falls back to header_counts.unique_pins_count');
    assert.equal(vm.scopePinCount('newborn_only'), '—', 'Unhydrated non-all pills stay honest —');

    // Error response still guarantees _crossoverBooted=true & crossoverLoading=false in finally
    rejectNext = true;
    await vm.fetchCrossoverPage({ refresh: false });
    assert.equal(vm._crossoverBooted, true, 'fetchCrossoverPage finally must set _crossoverBooted=true even on error');
    assert.equal(vm.crossoverLoading, false);

    // Non-crossover room starts with crossoverLoading=false
    const taxRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')",
      pathname: '/campaigns/12/taxonomy'
    });
    assert.equal(taxRig.appInstance.crossoverLoading, false);
  });

  it('fails closed with 404 before parallel queries in calculateFolderCrossover & emits Plan C SQL late materialization', async () => {
    const missSql = createMockSql(() => []);
    await assert.rejects(
      () => calculateFolderCrossover(missSql, 999, { workspaceId: 2, refresh: true }),
      (err) => err?.status === 404
    );
    assert.equal(missSql.calls.length, 1, 'Missing/foreign folder must fail closed with 404 after 1 ownership query (0 parallel queries fired)');

    // Plan C SQL structure: folder_kw_meta AS MATERIALIZED, creator_kw_counts (0 correlated SubPlan), skinny default projection
    const planSql = createMockSql(() => []);
    await queryAggregatedFolderPins(planSql, 12, 2, {
      queryOpts: { window: '24h', scope: 'all', sort: 'velocity_desc', page: 1, pageSize: 10, q: '', tags: [], tagMode: 'anchors', domain: '', creator: '' }
    });
    const q = planSql.calls[0].sql;
    assert.match(q, /folder_kw_meta AS MATERIALIZED/i);
    assert.match(q, /creator_kw_counts AS \(/i);
    assert.match(q, /NULL::text AS title/i, 'Default Overview base_raw must defer ump.title');
    assert.match(q, /NULL::jsonb AS visual_annotations/i, 'Default Overview base_raw must defer ump.visual_annotations');
    assert.match(q, /NULL::text AS modifier_blob/i, 'Default Overview must defer modifier_blob');
    assert.match(q, /paged_pins AS MATERIALIZED[\s\S]*paged_positions AS[\s\S]*paged_rankings AS[\s\S]*paged_enriched AS/i);
    const topCreatorsSection = q.slice(q.indexOf('top_creators_agg AS'), q.indexOf('campaign_summary AS'));
    assert.equal(/UNNEST\(bp\.kw_lower_arr\)/i.test(topCreatorsSection), false, 'top_creators_agg must have 0 correlated kw_lower_arr SubPlan');
  });
});

describe('208.2 Promoted Ads Default-OFF Across Settings, SSR Bootstrap & Crawler Gate', () => {
  it('defaults capture_promoted_ads to false everywhere and skips persistSerpPromotedPinsTx unless explicitly enabled', async () => {
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.capture_promoted_ads, false);

    const wsSet = await getWorkspaceSettings(createMockSql(() => []), 2);
    assert.equal(wsSet.capture_promoted_ads, false);

    const appSet = await getAppSettings(createMockSql(() => []), { workspaceId: 2 });
    assert.equal(appSet.capture_promoted_ads, false);

    const ssrSlice = projectSettingsSlice({ workspace_id: 2, settings: { workspace_id: 2 } }, { includeFullRules: true });
    assert.equal(ssrSlice.settings.capture_promoted_ads, false);

    const ctxSql = createMockSql(() => [{ id: 10, keyword: 'linen', target_pin_count: 25, capture_promoted_ads: false }]);
    const kwCtx = await loadKeywordCrawlContext(ctxSql, { workspaceId: 2, keywordId: 10, explicitFolderId: null });
    assert.equal(kwCtx.capture_promoted_ads, false);
    assert.match(ctxSql.calls[0].sql, /COALESCE\(ws\.capture_promoted_ads,\s*FALSE\) AS capture_promoted_ads/i);

    // Default-OFF skips keyword_serp_promoted_pins persistence while committing organic Auth/Guest pins
    const offTxSql = createMockSql(() => []);
    const offOut = await persistSerpTransaction(offTxSql, {
      kid: 10, effectiveWorkspaceId: 2,
      keywordRow: { id: 10, keyword: 'linen', capture_promoted_ads: false },
      authPassRan: true, guestPassRan: false,
      preparedPins: [{ pin_id: '960000000001', rank_position: 1, image_signature: 'a'.repeat(32) }],
      hubSerpPayload: [{ pin_id: '960000000001', rank_position: 1 }],
      authPromoted: [{ pin_id: '960000000099', slot: 1, advertiser_name: 'AdCo' }],
      effectiveToken: LEASE_TOKEN, newbornCaptureEnabled: false
    });
    assert.equal(offOut.promotedPersistedCount, 0);
    assert.equal(offTxSql.calls.some((c) => /INSERT INTO keyword_serp_promoted_pins/i.test(c.sql)), false);

    // Opt-in ON persists promoted ads
    const onTxSql = createMockSql(() => []);
    const onOut = await persistSerpTransaction(onTxSql, {
      kid: 10, effectiveWorkspaceId: 2,
      keywordRow: { id: 10, keyword: 'linen', capture_promoted_ads: true },
      authPassRan: true, guestPassRan: false,
      preparedPins: [{ pin_id: '960000000001', rank_position: 1, image_signature: 'a'.repeat(32) }],
      hubSerpPayload: [{ pin_id: '960000000001', rank_position: 1 }],
      authPromoted: [{ pin_id: '960000000099', slot: 1, advertiser_name: 'AdCo' }],
      effectiveToken: LEASE_TOKEN, newbornCaptureEnabled: false
    });
    assert.equal(onOut.promotedPersistedCount, 1);
    assert.equal(onTxSql.calls.some((c) => /INSERT INTO keyword_serp_promoted_pins/i.test(c.sql)), true);
  });
});

describe('208.3 POST /api/workspaces/retention/clear-promoted Route Contract', () => {
  it('enforces workspace isolation, folder_summary_stats reset, post-commit VACUUM, concurrency 409, cooldown 429 & schemas', async () => {
    assert.equal(WORKSPACE_RETENTION_CLEAR_PROMOTED_200_SCHEMA.additionalProperties, true);
    assert.equal(WORKSPACE_SETTINGS_200_SCHEMA.properties.settings.additionalProperties, false);
    assert.ok(WORKSPACE_SETTINGS_200_SCHEMA.properties.settings.properties.capture_promoted_ads);

    // 1. Happy path + cooldown 429 on WS2 + sibling WS1 unaffected
    const clearSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) return [{ deleted_count: 14 }];
      if (/UPDATE folder_summary_stats/i.test(q)) return [{ folder_id: 7 }, { folder_id: 8 }];
      return [];
    });
    const app = makeTestApp({ sql: clearSql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '60000' } });
    try {
      const res1 = await app.inject({
        method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {}
      });
      assert.equal(res1.statusCode, 200, res1.body);
      assert.match(String(res1.headers['cache-control'] || ''), /no-store/i);
      const b1 = res1.json();
      assert.deepEqual(
        [b1.success, b1.workspace_id, b1.deleted_count, b1.batches, b1.budget_exhausted, b1.folder_stats_reset, b1.vacuum_status],
        [true, 2, 14, 1, false, 2, 'completed']
      );

      const delCall = clearSql.calls.find((c) => /DELETE FROM keyword_serp_promoted_pins/i.test(c.sql));
      assert.deepEqual(delCall.values, [2, 25000]);
      const fssCall = clearSql.calls.find((c) => /UPDATE folder_summary_stats/i.test(c.sql));
      assert.match(fssCall.sql, /promoted_ads_count = 0[\s\S]*dirty_version = dirty_version \+ 1/i);
      assert.deepEqual(fssCall.values, [2]);
      const vacCall = clearSql.calls.find((c) => /VACUUM \(ANALYZE\) public\.keyword_serp_promoted_pins/i.test(c.sql));
      assert.ok(vacCall && vacCall.inTx === false, 'VACUUM (ANALYZE) must run outside any transaction');

      // Cooldown 429 on immediate repeat for WS2
      const res429 = await app.inject({
        method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {}
      });
      assert.equal(res429.statusCode, 429);
      assert.equal(res429.json().code, 'CLEAR_PROMOTED_COOLDOWN_ACTIVE');
      assert.ok(Number(res429.headers['retry-after']) >= 1);

      // Sibling WS1 is NOT blocked by WS2's cooldown
      const resWs1 = await app.inject({
        method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(1), payload: {}
      });
      assert.equal(resWs1.statusCode, 200);
      assert.equal(resWs1.json().workspace_id, 1);
    } finally {
      await app.close();
    }

    // 2. Per-workspace concurrency 409 lock (same WS blocked 409 while sibling WS succeeds)
    let releaseWs2 = null;
    const gateWs2 = new Promise((r) => { releaseWs2 = r; });
    const concSql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/DELETE FROM keyword_serp_promoted_pins/i.test(q)) {
        if (vals[0] === 2) return gateWs2.then(() => [{ deleted_count: 0 }]);
        return [{ deleted_count: 0 }];
      }
      return [];
    });
    const concApp = makeTestApp({ sql: concSql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '0' } });
    try {
      const p1 = concApp.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {} });
      await new Promise((r) => setTimeout(r, 25));
      const res409 = await concApp.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(2), payload: {} });
      assert.equal(res409.statusCode, 409);
      assert.equal(res409.json().code, 'CLEAR_PROMOTED_IN_PROGRESS');

      const resOtherWs = await concApp.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(1), payload: {} });
      assert.equal(resOtherWs.statusCode, 200, 'Sibling workspace clear must not be blocked by WS2 lock');

      releaseWs2();
      const r1 = await p1;
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.json().vacuum_status, 'skipped', '0 deleted rows must skip VACUUM');
    } finally {
      releaseWs2?.();
      await concApp.close();
    }
  });
});

describe('208.4 Option A Promoted Ads Hygiene & Zero-404 Dossier Decoupling', () => {
  it('unwraps/drops /ct/ URLs, strips tracking params, caps matched_keywords[1:12], decouples has_dossier & removes 1h write churn', async () => {
    // 1. cleanPromotedDestinationUrl
    assert.equal(
      cleanPromotedDestinationUrl('https://www.pinterest.com/ct/?url=https%3A%2F%2Fshop.example%2Frug%3Fcolor%3Doat%26utm_source%3Dpin%26EPIK%3Dabc%26gclid%3D1%26fbclid%3D2'),
      'https://shop.example/rug?color=oat'
    );
    assert.equal(cleanPromotedDestinationUrl('https://www.pinterest.com/ct/opaque-click-token-without-url'), null);
    assert.equal(
      cleanPromotedDestinationUrl('https://shop.example/chair?sku=42&utm_campaign=fall&utm_medium=cpc&epik=xyz'),
      'https://shop.example/chair?sku=42'
    );
    assert.equal(cleanPromotedDestinationUrl('javascript:alert(1)'), null);

    const rec = extractPromotedPinRecord({
      id: '970000000001',
      link: 'https://www.pinterest.com/ct/?destination=https%3A%2F%2Fbrand.example%2Fitem%3Fid%3D9%26utm_term%3Dsofa',
      domain: 'brand.example',
      title: 'Sofa Ad'
    }, { slot: 2, mode: 'auth' });
    assert.equal(rec.destination_url, 'https://brand.example/item?id=9');

    // 2. listFolderPromotedPins SQL contracts: MAX(ad_seen_count), matched_keywords_count, [1:12] slice after filtered_ads, decoupled has_dossier
    const promSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 2, name: 'Camp 12' }];
      return [];
    });
    await listFolderPromotedPins(promSql, 12, { workspaceId: 2, bypassCache: true });
    const listQ = promSql.calls.find((c) => /WITH scoped_raw AS MATERIALIZED/i.test(c.sql))?.sql || '';
    assert.match(listQ, /MAX\(COALESCE\(sr\.ad_seen_count,\s*1\)\)::int AS ad_seen_count/i);
    assert.match(listQ, /SUM\(COALESCE\(sr\.ad_seen_count,\s*1\)\)::int AS total_ad_sightings/i);
    assert.match(listQ, /COUNT\(DISTINCT sr\.keyword_id\)::int AS matched_keywords_count/i);
    assert.match(listQ, /\(COALESCE\(kspp\.matched_keywords,\s*ARRAY\[\]::text\[\]\)\)\[1:12\] AS matched_keywords/i);
    const hasDossierSection = listQ.slice(listQ.indexOf('CROSS JOIN LATERAL (SELECT ('), listQ.indexOf('AS has_dossier'));
    assert.equal(/keyword_serp_promoted_pins/i.test(hasDossierSection), false, 'buildPromotedHasDossierSql must NEVER self-admit promoted-only pins');

    // 3. sanitizePromotedRow preserves matched_keywords_count > matched_keywords.length & null internal_pin_href when has_dossier=false
    const sanitized = sanitizePromotedRow({
      ad_identity_key: '970000000001', pin_id: '970000000001', has_dossier: false,
      ad_seen_count: 5, total_ad_sightings: 14,
      matched_keywords: ['kw1', 'kw2'], matched_keywords_count: 15,
      destination_url: 'https://brand.example/p?a=1&gclid=999'
    });
    assert.deepEqual(
      [sanitized.has_dossier, sanitized.internal_pin_href, sanitized.matched_keywords_count, sanitized.total_ad_sightings, sanitized.destination_url],
      [false, null, 15, 14, 'https://brand.example/p?a=1']
    );

    // 4. UI folders-promoted-view renders .slice(0, 4) + expandable +N more
    const promHtml = getFoldersPromotedViewHtml();
    assert.ok(promHtml.includes('getPromotedMatchedKeywords(ad).slice(0, 4)'));
    assert.ok(promHtml.includes("expanded = true") && promHtml.includes("+ ' more'"));

    // 5. serp-promoted-store zero hourly write churn
    const storeSql = createMockSql(() => []);
    await persistSerpPromotedPinsTx(storeSql, {
      workspaceId: 2, keywordId: 10,
      authPromoted: [{ pin_id: '970000000001', slot: 1, advertiser_name: 'Brand' }]
    });
    assert.equal(/INTERVAL '1 hour'/i.test(storeSql.calls[0].sql), false);
  });
});
