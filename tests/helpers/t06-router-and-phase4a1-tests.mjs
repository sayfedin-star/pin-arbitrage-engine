/**
 * tests/helpers/t06-router-and-phase4a1-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 3:
 * NewbornCookieRouter zero-cookie header stripping, vault cookie health, Pidgets 429 & AIMD,
 * Phase 4A.1 XSS URL sanitization, Newborn campaign switch gates, and fail-closed fleet dispatch.
 */

import assert from 'node:assert/strict';

import { formatPinterestBoardUrl } from '../../src/domain/wire-sanitizer.mjs';
import {
  normalizeSurfaceCandidatePin
} from '../../src/modules/newborn/surface-normalizers.mjs';
import { NewbornCookieRouter } from '../../src/modules/newborn/cookie-router.mjs';
import {
  pretriageCandidatesWithPidgets,
  hydrateUserZeroCookie
} from '../../src/modules/newborn/surface-hydrators.mjs';
import {
  runNewbornDiscovery
} from '../../src/modules/newborn/harvester.mjs';
import {
  isNewbornCampaignBlocked,
  runNewbornFleetDispatch
} from '../../scripts/lib/newborn-fleet-dispatch.mjs';
import {
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import { normalizeCandidateForMasterIngest } from '../../src/modules/keywords/campaign-enrollment.mjs';
import { prepareBatchIngestionPayload } from '../../src/modules/pins/ingest-normalizer.mjs';
import {
  globalPidgetsCircuitBreaker
} from '../../src/core/pinterest/client.mjs';
import {
  enqueueNewbornRun,
  createFleetBackedNewbornRun
} from '../../src/modules/newborn/run-queue.mjs';
import { listNewbornCandidates } from '../../src/modules/newborn/queries.mjs';
import { formatNewbornWireItem } from '../../src/modules/newborn/provenance-sql-helpers.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runNewbornCookieRouterAndAimdTests() {
  try {
    globalPidgetsCircuitBreaker.reset();
    globalPinterestCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    // 1. NewbornCookieRouter strips both cookie and x-csrftoken on ZERO_COOKIE endpoints
    const seenHeaders = [];
    const zcRouter = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=secretSess; csrftoken=secretCsrf; _auth=1',
      dispatcher: null,
      fetchImpl: async (url, init = {}) => {
        seenHeaders.push({ url: String(url), headers: init.headers || {} });
        return new Response(JSON.stringify({ resource_response: { data: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });
    const zeroCookieEndpoints = [
      ['https://www.pinterest.com/resource/UserActivityPinsResource/get/?data=%7B%7D', 'user_activity_pins'],
      ['https://www.pinterest.com/resource/BoardsResource/get/?data=%7B%7D', 'boards_resource'],
      ['https://www.pinterest.com/resource/BoardFeedResource/get/?data=%7B%7D', 'board_feed'],
      ['https://www.pinterest.com/resource/BoardSectionsResource/get/?data=%7B%7D', 'board_sections'],
      ['https://www.pinterest.com/resource/AdvancedTypeaheadResource/get/?data=%7B%7D', 'typeahead'],
      ['https://www.pinterest.com/resource/RelatedPinFeedResource/get/?data=%7B%7D', 'related_pin_feed']
    ];
    for (const [url, endpointKey] of zeroCookieEndpoints) {
      await zcRouter.requestJson(url, { endpointKey, extraHeaders: { 'X-CSRFToken': 'leaked', Cookie: 'leaked=1' } });
    }
    assert.equal(seenHeaders.length, zeroCookieEndpoints.length);
    for (const req of seenHeaders) {
      const lowerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
      assert.equal(lowerKeys.includes('cookie'), false, `ZERO_COOKIE endpoint ${req.url} must strip Cookie header`);
      assert.equal(lowerKeys.includes('x-csrftoken'), false, `ZERO_COOKIE endpoint ${req.url} must strip X-CSRFToken header`);
    }

    // 2. HTTP 401 -> immediate cookie_health='expired' without tripping breaker (Zone A RelatedModulesResource)
    const sql401 = createMockSql(() => []);
    globalPinterestCircuitBreaker.reset();
    const router401 = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=vaultTok401; csrftoken=csrf401; _auth=1',
      sql: sql401, workspaceId: 2, cookieId: 11, cookieSource: 'workspace:2:pool:11', discoveryBreaker: globalPinterestCircuitBreaker, dispatcher: null,
      fetchImpl: async () => new Response('Unauthorized', { status: 401 })
    });
    const res401 = await router401.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    assert.equal(res401.status, 401);
    assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED');
    assert.ok(sql401.calls.some((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql) && /cookie_health\s*=\s*'expired'/i.test(c.sql) && c.values.includes(2) && c.values.includes(11)));

    // 3. 3 consecutive 412s -> expired on 3rd without tripping breaker
    const sql412 = createMockSql(() => []);
    globalPinterestCircuitBreaker.reset();
    const router412 = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=vaultTok412; csrftoken=csrf412; _auth=1',
      sql: sql412, workspaceId: 3, cookieId: 12, cookieSource: 'workspace:3:pool:12', discoveryBreaker: globalPinterestCircuitBreaker, dispatcher: null,
      fetchImpl: async () => new Response('Precondition Failed', { status: 412 })
    });
    const hasExpired412 = () => sql412.calls.some((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql) && /cookie_health\s*=\s*'expired'/i.test(c.sql) && c.values.includes(3) && c.values.includes(12));
    await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    assert.equal(hasExpired412(), false);
    await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    assert.equal(hasExpired412(), false);
    await router412.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    assert.equal(hasExpired412(), true);
    assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED');

    // 4. Verified 200 auth -> untested->valid once
    const sqlValid = createMockSql(() => []);
    globalPinterestCircuitBreaker.reset();
    const routerValid = new NewbornCookieRouter({
      rawCookie: '_pinterest_sess=vaultTok200; csrftoken=csrf200; _auth=1',
      sql: sqlValid, workspaceId: 4, cookieId: 13, cookieSource: 'workspace:4:pool:13',
      discoveryBreaker: globalPinterestCircuitBreaker,
      dispatcher: null,
      fetchImpl: async () => new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    await routerValid.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    await routerValid.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    assert.equal(sqlValid.calls.filter((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql) && /cookie_health\s*=\s*'valid'/i.test(c.sql) && c.values.includes(4) && c.values.includes(13)).length, 1);

    // 5. Pidgets 429 + Retry-After propagation
    const realPidgetsRouter = new NewbornCookieRouter({
      rawCookie: '', pidgetsBreaker: globalPidgetsCircuitBreaker, dispatcher: null,
      fetchImpl: async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '60' } })
    });
    await pretriageCandidatesWithPidgets(['91000000000201'], realPidgetsRouter, { concurrency: 1 });
    assert.equal(globalPidgetsCircuitBreaker.getState().consecutiveFailures, 1);
    const mockUnrecordedRouter = {
      requestJson: async () => ({ ok: false, status: 429, retryAfter: '75', breakerRecorded: false, data: null })
    };
    for (let i = 0; i < 5 && globalPidgetsCircuitBreaker.getState().state !== 'OPEN'; i++) {
      await pretriageCandidatesWithPidgets([`9100000000021${i}`], mockUnrecordedRouter, { concurrency: 1 });
    }
    assert.equal(globalPidgetsCircuitBreaker.getState().state, 'OPEN');
    assert.ok(globalPidgetsCircuitBreaker.getRemainingCooldownMs() > 50_000);
    globalPidgetsCircuitBreaker.reset();
    globalPinterestCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();

    // 6. normalizeCandidateForMasterIngest -> UMP -> live AIMD concurrency gating
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const normalized = normalizeCandidateForMasterIngest({
      pin_id: '91000000000301', title: 'Cozy Knit Mug', is_repin: false,
      created_at_pinterest: new Date(nowMs - (3 * 86_400_000)).toISOString(),
      save_count: 180, repin_count: 90, visual_annotations: [], upload_provenance: 'PINNER_WEB', is_linkless: true,
      metadata: { deep_dna_checked_at: new Date(nowMs - (2 * 86_400_000)).toISOString() }
    });
    const prepared = prepareBatchIngestionPayload([normalized], { pillar: 'newborn' });
    assert.equal(prepared.rows[0].root_age_verified, true);

    globalPinterestAimdController.reset();
    globalPinterestAimdController.recordFailure('www.pinterest.com', 429);
    const limit = globalPinterestAimdController.getLimit('www.pinterest.com');
    assert.equal(limit, 2);

    let inFlight = 0;
    let peakInFlight = 0;
    const gatedRouter = new NewbornCookieRouter({
      rawCookie: '', aimdController: globalPinterestAimdController,
      discoveryBreaker: globalPinterestCircuitBreaker,
      dispatcher: null,
      fetchImpl: async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        return new Response(JSON.stringify({ resource_response: { data: { id: '91000000000301' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => gatedRouter.requestJson('https://www.pinterest.com/resource/PinResource/get/?data=%7B%7D', { endpointKey: 'pin_resource' }))
    );
    assert.equal(results.every((r) => r.ok === true), true);
    assert.ok(peakInFlight >= 1 && peakInFlight <= limit);
    assert.equal(globalPinterestAimdController.getSnapshot()['www.pinterest.com'].inFlight, 0);
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}

export async function runNewbornPhase4A1XssTests() {
  const xssUrl = '&#106;avascript:alert(1)';
  const dataUrl = '&#100;ata:text/html,<script>alert(1)</script>';

  // 1. formatPinterestBoardUrl rejects entity-encoded javascript:/data: schemes and preserves safe URLs
  assert.equal(formatPinterestBoardUrl(xssUrl), '', 'formatPinterestBoardUrl must reject entity-encoded javascript: URL');
  assert.equal(formatPinterestBoardUrl(dataUrl), '', 'formatPinterestBoardUrl must reject entity-encoded data: URL');
  assert.equal(formatPinterestBoardUrl('https://www.pinterest.com/chef/cozy-pasta/'), 'https://www.pinterest.com/chef/cozy-pasta/');
  assert.equal(formatPinterestBoardUrl('/chef/cozy-pasta'), 'https://www.pinterest.com/chef/cozy-pasta/');

  // 2. normalizeSurfaceCandidatePin strips entity-encoded javascript: link and decodes entities
  const normPin = normalizeSurfaceCandidatePin({
    id: '940000000001',
    title: 'Boho &amp; Brass&#174;',
    description: 'Warm &amp; Cozy',
    link: xssUrl,
    board: { name: 'Lamps &amp; Lighting', url: xssUrl }
  }, { surface: 'pin_serp_capsules', seedQuery: 'boho lamp' });
  assert.ok(normPin);
  assert.equal(normPin.destination_url, null, 'normalizeSurfaceCandidatePin must drop post-decode XSS destination_url');
  assert.equal(normPin.board_url, null, 'normalizeSurfaceCandidatePin must drop post-decode XSS board_url');
  assert.equal(normPin.title, 'Boho & Brass®');

  // 3. pretriageCandidatesWithPidgets & hydrateUserZeroCookie strip XSS URLs and decode HTML text
  const mockHydratorRouter = {
    requestJson: async (url) => {
      if (String(url).includes('pidgets')) {
        return {
          ok: true,
          status: 200,
          data: {
            data: [
              {
                id: '940000000002',
                title: 'Sourdough &amp; Rye&#174;',
                description: 'Tangy &amp; Crusty',
                link: xssUrl,
                repin_count: 45,
                aggregated_pin_data: { aggregated_stats: { saves: 190 } },
                pinner: { username: 'baker_one', full_name: 'Baker &amp; Mill&#174;', follower_count: 100, pin_count: 25 },
                board: { name: 'Bread &amp; Rolls', url: xssUrl }
              }
            ]
          }
        };
      }
      return {
        ok: true,
        status: 200,
        data: {
          resource_response: {
            data: {
              username: 'baker_one',
              full_name: 'Baker &amp; Mill&#174;',
              website_url: xssUrl,
              follower_count: 100,
              profile_reach: 12000,
              profile_views: 15000,
              pin_count: 25,
              board_count: 5
            }
          }
        }
      };
    }
  };

  const pidgetsMap = await pretriageCandidatesWithPidgets(['940000000002'], mockHydratorRouter, { concurrency: 1 });
  const pidgetRec = pidgetsMap.get('940000000002');
  assert.ok(pidgetRec);
  assert.equal(pidgetRec.destination_url, null, 'Pidgets hydrator must drop post-decode XSS link');
  assert.equal(pidgetRec.board_url, null);
  assert.equal(pidgetRec.title, 'Sourdough & Rye®');
  assert.equal(pidgetRec.pinner_full_name, 'Baker & Mill®');
  assert.equal(pidgetRec.board_name, 'Bread & Rolls');

  const userRes = await hydrateUserZeroCookie('baker_one', mockHydratorRouter);
  assert.equal(userRes.ok, true);
  assert.equal(userRes.user.website_url, null, 'hydrateUserZeroCookie must drop post-decode XSS website_url');
  assert.equal(userRes.user.display_name, 'Baker & Mill®');

  // 4. listFolderNewbornInbox & listNewbornCandidates sanitize destination_url post-decode on read
  const readSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 13, name: 'Test Folder', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1 }];
    if (/FROM workspace_newborn_pins/i.test(q)) {
      return [{
        workspace_id: 2,
        pin_id: '940000000003',
        folder_id: 13,
        stage: 'discovered',
        qualified: true,
        destination_url: xssUrl,
        title: 'Safe Pin',
        save_count: 120,
        repin_count: 55,
        golden_score: 82,
        is_golden_pin: true,
        first_surface: 'pin_serp_capsules',
        discovered_surfaces: ['pin_serp_capsules'],
        metadata: {}
      }];
    }
    return [];
  });

  const wireOut = formatNewbornWireItem({
    workspace_id: 2, pin_id: '940000000003', folder_id: 13, stage: 'discovered', destination_url: xssUrl, title: 'Safe Pin', metadata: {}
  });
  assert.equal(wireOut.destination_url, null, 'formatNewbornWireItem must reject post-decode XSS destination_url');

  const listOut = await listNewbornCandidates(readSql, { workspaceId: 2, stage: 'all' });
  assert.equal(listOut.candidates.length, 1);
  assert.equal(listOut.candidates[0].destination_url, null, 'listNewbornCandidates read mapper must reject post-decode XSS destination_url');
}

export async function runNewbornPhase4A1SwitchGateTests() {
  const disabledFolderSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{
        id: 55,
        name: 'Newborn Disabled Campaign',
        workspace_id: 2,
        serp_top_n: 20,
        serp_crawl_enabled: true,
        newborn_crawl_enabled: false,
        velocity_tracking_enabled: true,
        pin_graph_rules: {},
        metadata: {}
      }];
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
    }
    return [];
  });

  // 1. enqueueNewbornRun throws 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED
  await assert.rejects(
    () => enqueueNewbornRun(disabledFolderSql, {
      workspaceId: 2,
      folderId: 55,
      seedQueries: ['boho lamp']
    }),
    (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
  );

  // 2. createFleetBackedNewbornRun throws 409 CAMPAIGN_NEWBORN_CRAWL_DISABLED
  await assert.rejects(
    () => createFleetBackedNewbornRun(disabledFolderSql, {
      workspaceId: 2,
      folderId: 55,
      seedQueries: ['boho lamp'],
      env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' }
    }),
    (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
  );

  // 3. runNewbornDiscovery throws 409 for explicit disabled folderId with 0 Pinterest HTTP fetches
  let unexpectedFetches = 0;
  await assert.rejects(
    () => runNewbornDiscovery(disabledFolderSql, {
      workspaceId: 2,
      folderId: 55,
      seedQueries: ['boho lamp'],
      rawCookieOverride: '',
      routerOptions: {
        fetchImpl: async () => {
          unexpectedFetches += 1;
          return new Response('{}', { status: 200 });
        }
      }
    }),
    (err) => err?.status === 409 && err?.code === 'CAMPAIGN_NEWBORN_CRAWL_DISABLED'
  );
  assert.equal(unexpectedFetches, 0, 'runNewbornDiscovery must throw 409 before issuing any Pinterest HTTP calls');

  // 4. P2-7: isNewbornCampaignBlocked and runNewbornFleetDispatch fail closed on DB error (no silent .catch swallowing)
  const failingDbSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) throw new Error('simulated DB connection lost');
    return [];
  });
  await assert.rejects(
    () => isNewbornCampaignBlocked(failingDbSql, 55),
    /simulated DB connection lost/
  );

  const dispatchFailSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) throw new Error('campaign query failed');
    return [];
  });
  await assert.rejects(
    () => runNewbornFleetDispatch({
      sql: dispatchFailSql,
      parsedArgs: { targetMode: 'discovery', force: true, workspaceId: 2, folderId: 55 },
      env: {}
    }),
    /campaign query failed/
  );
}
