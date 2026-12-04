/**
 * tests/helpers/t13-cb-and-wire-tests.mjs
 *
 * Extracted behavioral tests for Suite 13 Part 1 (Phase 4A.9):
 * Direct-mode circuit breaker zero-fallthrough, Option A completeness,
 * L0 hostile-object immunity, URL key hardening, and outbound JSONB/SELECT * sweep.
 */

import assert from 'node:assert/strict';

import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { decodeHtmlEntities, normalizeCanonicalCreationMethod, normalizePinterestUsername } from '../../src/domain/normalizers.mjs';
import { decodeWireTextOnce, sanitizeWireMetadata } from '../../src/domain/wire-sanitizer.mjs';
import { tripPinterestCircuitBreaker, resetPinterestCircuitBreaker } from '../../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../src/http/github-workflow.mjs';

export const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

export const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export const DOUBLE_ENCODED_RAW = 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;';
export const SINGLE_DECODED_EXPECTED = 'AT&amp;T &lt;script&gt; &#x27;';

export async function runPhase4A9CircuitBreakerTests() {
  let insertedKeywords = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_baker', is_active: true, metadata: {} }];
    if (/FROM competitor_boards/i.test(q)) return [{ id: 1, board_id: 'b1', name: 'Dinner', url: '/chef_baker/dinner/', metadata: {} }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp', serp_crawl_enabled: true, metadata: {} }];
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'direct', rule_profiles: [] }];
    if (/FROM universal_master_pins ump/i.test(q) && /url_global_saves/i.test(q)) {
      const candidates = Array.isArray(vals[1]) ? vals[1] : [];
      if (candidates.some((u) => String(u).includes('cached.example.com'))) {
        return [{ destination_url: 'https://cached.example.com/post', url_global_saves: 420 }];
      }
      return [];
    }
    if (/INSERT INTO tracked_keywords/i.test(q)) {
      insertedKeywords++;
      return [{ id: 777, keyword: 'autumn soup' }];
    }
    return [];
  });

  let outboundCalls = 0;
  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
  try {
    await tripPinterestCircuitBreaker({}, 'phase_4a9_cb_open', 120);
    await withMockedGlobalFetch(async () => {
      outboundCalls++;
      return new Response(JSON.stringify({ resource_response: { data: {} } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }, async () => {
      // 1. ALL direct creator routes must return 429 + X-Circuit-Breaker: OPEN with 0 outbound calls and 0 background fallthrough
      const creatorDirectReqs = [
        { url: '/api/creators/full-sweep', body: { username: 'chef_baker', execution_mode: 'direct' } },
        { url: '/api/creators/quick-pulse', body: { username: 'chef_baker', execution_mode: 'direct' } },
        { url: '/api/creators/deep-harvest', body: { username: 'chef_baker', execution_mode: 'direct', async: true } },
        { url: '/api/creators/sync', body: { username: 'chef_baker', execution_mode: 'direct' } },
        { url: '/api/creators/sync-boards', body: { username: 'chef_baker', execution_mode: 'direct' } },
        { url: '/api/creators/sync-pins', body: { username: 'chef_baker', execution_mode: 'direct' } },
        { url: '/api/creators/fast-refresh', body: { username: 'chef_baker', execution_mode: 'direct' } },
        { url: '/api/creators/fast-refresh', body: { competitor_ids: [10], execution_mode: 'direct' } },
        { url: '/api/creators/audit-sweep', body: { username: 'chef_baker', execution_mode: 'direct', async: true } },
        { url: '/api/creators/audit-sweep', body: { competitor_ids: [10], execution_mode: 'direct', async: true } },
        { url: '/api/creators/related-pins/harvest-live', body: { username: 'chef_baker', pin_id: '900000000101', execution_mode: 'direct' } },
        { url: '/api/creators/board-detail', body: { username: 'chef_baker', board: 'dinner', execution_mode: 'direct' } },
        { url: '/api/creators/board-detail/sync', body: { username: 'chef_baker', board: 'dinner', execution_mode: 'direct' } }
      ];
      for (const req of creatorDirectReqs) {
        const res = await app.inject({ method: 'POST', url: req.url, headers: WS_HEADERS(1), payload: JSON.stringify(req.body) });
        assert.equal(res.statusCode, 429, `${req.url} must return 429 when CB is OPEN`);
        assert.equal(res.headers['x-circuit-breaker'], 'OPEN', `${req.url} must set X-Circuit-Breaker: OPEN`);
        assert.equal(res.json().error, 'PINTEREST_RATE_LIMITED');
      }

      // 2. POST /api/urls/batch-global-saves: uncached -> 429 (0 outbound), cached -> 200 (0-blocked)
      const uncachedRes = await app.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ urls: ['https://uncached.example.com/recipe'] })
      });
      assert.equal(uncachedRes.statusCode, 429);
      assert.equal(uncachedRes.headers['x-circuit-breaker'], 'OPEN');

      const cachedRes = await app.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ urls: ['https://cached.example.com/post'] })
      });
      assert.equal(cachedRes.statusCode, 200);
      assert.equal(cachedRes.json().results['https://cached.example.com/post'], 420);

      // 3. Direct-mode POST /api/keywords/intake returns 429 BEFORE any tracked_keywords write
      const intakeDirect = await app.inject({
        method: 'POST',
        url: '/api/keywords/intake',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ keyword: 'autumn soup', folder_id: 10, execution_mode: 'direct', run_serp: true })
      });
      assert.equal(intakeDirect.statusCode, 429);
      assert.equal(intakeDirect.headers['x-circuit-breaker'], 'OPEN');
      assert.equal(insertedKeywords, 0, 'Direct /api/keywords/intake must NOT persist keyword when CB is OPEN');

      // 4. NEW-P3-3 & NEW-P2-2 on POST /api/folders/:id/creators/bulk-pulse-track
      const badMode = await app.inject({
        method: 'POST',
        url: '/api/folders/10/creators/bulk-pulse-track',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ usernames: ['chef_baker'], tracking_mode: 'bogus_mode', sync_now: true })
      });
      assert.equal(badMode.statusCode, 400, 'Invalid tracking_mode must return 400 BEFORE 503 GITHUB_TOKEN_MISSING or 429 CB');

      const directBulkPulse = await app.inject({
        method: 'POST',
        url: '/api/folders/10/creators/bulk-pulse-track',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ usernames: ['chef_baker'], sync_now: true, execution_mode: 'direct' })
      });
      assert.equal(directBulkPulse.statusCode, 429);
      assert.equal(directBulkPulse.headers['x-circuit-breaker'], 'OPEN');

      // Let any accidental background safeWaitUntil microtasks settle and prove 0 outbound calls
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(outboundCalls, 0, 'Zero outbound Pinterest requests may fire after 429 circuit-breaker responses');
    });

    // 5. NEW-P3-3: dispatchGitHubWorkflow trims whitespace-only ref to 'main'
    let dispatchedRef = null;
    await withMockedGlobalFetch(async (_url, init) => {
      dispatchedRef = JSON.parse(init.body).ref;
      return new Response(null, { status: 204 });
    }, async () => {
      const ghRes = await dispatchGitHubWorkflow({ GITHUB_TOKEN: 'ghp_valid_test_token_123456' }, {
        workflowFile: 'crawler-pipeline.yml',
        ref: '   ',
        inputs: { workspace_id: '1' }
      });
      assert.equal(ghRes.ok, true);
      assert.equal(dispatchedRef, 'main');
    });
  } finally {
    await resetPinterestCircuitBreaker({});
    await app.close();
  }
}

export function runPhase4A9WireHostileObjectTests() {
  const hostile = { toString: 1, valueOf: 1 };
  const throwPrim = { [Symbol.toPrimitive]() { throw new Error('boom'); } };

  // L0 normalizers & decodeWireTextOnce never throw TypeError or emit [object Object]
  assert.equal(decodeHtmlEntities(hostile), '');
  assert.equal(decodeHtmlEntities(throwPrim), '');
  assert.equal(decodeWireTextOnce(hostile, true), '');
  assert.equal(decodeWireTextOnce(hostile, false), '');
  assert.equal(decodeWireTextOnce(throwPrim, true), '');
  assert.equal(normalizeCanonicalCreationMethod(hostile), null);
  assert.equal(normalizePinterestUsername(hostile), '');

  // Hostile non-primitive objects on scalar URL & text keys are dropped cleanly
  const meta = sanitizeWireMetadata({
    title: hostile,
    description: throwPrim,
    image_url: hostile,
    destinationURL: 'javascript:alert(1)',
    websiteURL: '/api/admin',
    imageURL: '/rel/img.jpg',
    URL: '/rel/bare',
    LINK: '/rel/bare-link',
    HREF: 'javascript:alert(2)',
    SRC: '/rel/src.png',
    IMAGE: 'javascript:alert(3)',
    images: { '736x': { url: '/rel/nested.jpg' }, orig: { url: 'https://i.pinimg.com/orig/ok.jpg' } },
    board_url: '/chef/ok-board/',
    idea_url: '/ideas/pasta/123/',
    note: DOUBLE_ENCODED_RAW,
    summary: DOUBLE_ENCODED_RAW,
    keyword: DOUBLE_ENCODED_RAW,
    seed_keyword: DOUBLE_ENCODED_RAW,
    site_name: DOUBLE_ENCODED_RAW,
    category: DOUBLE_ENCODED_RAW,
    custom_label: DOUBLE_ENCODED_RAW,
    bio: DOUBLE_ENCODED_RAW
  });
  assert.equal(meta.title, undefined);
  assert.equal(meta.description, undefined);
  assert.equal(meta.image_url, undefined);
  assert.equal(meta.destinationURL, undefined);
  assert.equal(meta.websiteURL, undefined);
  assert.equal(meta.imageURL, undefined);
  assert.equal(meta.URL, undefined);
  assert.equal(meta.LINK, undefined);
  assert.equal(meta.HREF, undefined);
  assert.equal(meta.SRC, undefined);
  assert.equal(meta.IMAGE, undefined);
  assert.equal(meta.images['736x'].url, undefined, 'Nested images["736x"].url must reject relative paths');
  assert.equal(meta.images.orig.url, 'https://i.pinimg.com/orig/ok.jpg');
  assert.equal(meta.board_url, '/chef/ok-board/');
  assert.equal(meta.idea_url, '/ideas/pasta/123/');
  for (const k of ['note', 'summary', 'keyword', 'seed_keyword', 'site_name', 'category', 'custom_label', 'bio']) {
    assert.equal(meta[k], SINGLE_DECODED_EXPECTED, `metadata.${k} must decode strictly once`);
  }
  const metaPass2 = sanitizeWireMetadata(meta);
  assert.equal(metaPass2.note, SINGLE_DECODED_EXPECTED, 'Second sanitizeWireMetadata pass must remain single-pass');
}

export async function runPhase4A9OutboundJsonbSweepTests() {
  let persistedRuleProfiles = null;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/SELECT \* FROM keyword_folders/i.test(q)) {
      return [{
        id: 10, workspace_id: 1, name: DOUBLE_ENCODED_RAW, description: DOUBLE_ENCODED_RAW,
        metadata: { image_url: 'javascript:alert(1)', safe_note: DOUBLE_ENCODED_RAW }
      }];
    }
    if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'F', metadata: {} }];
    if (/FROM workspace_newborn_pins wnp/i.test(q)) {
      return [{
        workspace_id: 1, pin_id: '900000000950', stage: 'discovered', title: DOUBLE_ENCODED_RAW,
        image_url: 'https://i.pinimg.com/736x/nb.jpg', destination_url: 'https://shop.example.com/nb',
        metadata: { image_url: 'javascript:alert(1)' },
        promoted_destinations: ['campaign_folder:10', 'javascript:alert(1)', '/api/admin', { label: DOUBLE_ENCODED_RAW, url: 'javascript:alert(2)' }]
      }];
    }
    if (/INSERT INTO workspace_settings/i.test(q)) {
      const rawRp = vals[9]?.value ?? vals[9];
      persistedRuleProfiles = typeof rawRp === 'string' ? JSON.parse(rawRp) : rawRp;
      return [{
        workspace_id: 1, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, default_serp_top_n: 20,
        watchlist_sweep_interval_days: 7, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {},
        has_cookie: false, rule_profiles: persistedRuleProfiles
      }];
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{
        workspace_id: 1, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, default_serp_top_n: 20,
        watchlist_sweep_interval_days: 7, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {},
        has_cookie: false,
        rule_profiles: persistedRuleProfiles || [{ name: DOUBLE_ENCODED_RAW, url: 'javascript:alert(1)' }]
      }];
    }
    if (/FROM newborn_rule_profiles/i.test(q)) {
      return [{
        id: 5, workspace_id: 1, slug: 'aggressive', name: DOUBLE_ENCODED_RAW, description: DOUBLE_ENCODED_RAW,
        is_default: true, is_active: true, folder_id: null,
        surfaces_config: { url: 'javascript:alert(1)', note: DOUBLE_ENCODED_RAW },
        qualification_config: { image_url: '/rel/bad.jpg' },
        automation_config: { link: 'javascript:alert(2)' }
      }];
    }
    return [];
  });

  const app = makeTestApp({ sql });
  try {
    // 1. GET /api/folders/:id/crossover sanitizes folder row
    const cx = await app.inject({ method: 'GET', url: '/api/folders/10/crossover?refresh=true', headers: WS_HEADERS(1) });
    assert.equal(cx.statusCode, 200);
    assert.equal(cx.json().crossover.folder.name, SINGLE_DECODED_EXPECTED);
    assert.equal(cx.json().crossover.folder.metadata.image_url, undefined);

    // 2. GET /api/newborn/candidates, /:pinId & /folders/:id/newborn-inbox sanitize promoted_destinations AND preserve Array type
    const cands = await app.inject({ method: 'GET', url: '/api/newborn/candidates', headers: WS_HEADERS(1) });
    assert.equal(cands.statusCode, 200);
    const pdList = cands.json().candidates[0].promoted_destinations;
    assert.ok(Array.isArray(pdList));
    assert.equal(pdList.length, 2);
    assert.equal(pdList[0], 'campaign_folder:10');
    assert.equal(pdList[1].label, SINGLE_DECODED_EXPECTED);
    assert.equal(pdList[1].url, undefined);

    const singleCand = await app.inject({ method: 'GET', url: '/api/newborn/candidates/900000000950', headers: WS_HEADERS(1) });
    assert.equal(singleCand.statusCode, 200);
    assert.ok(Array.isArray(singleCand.json().candidate.promoted_destinations));
    assert.equal(singleCand.json().candidate.promoted_destinations[0], 'campaign_folder:10');

    const inbox = await app.inject({ method: 'GET', url: '/api/folders/10/newborn-inbox', headers: WS_HEADERS(1) });
    assert.equal(inbox.statusCode, 200);
    assert.ok(Array.isArray(inbox.json().items[0].promoted_destinations), 'Inbox promoted_destinations must remain an Array (not {})');
    assert.equal(inbox.json().items[0].promoted_destinations[0], 'campaign_folder:10');

    // 3. PUT & GET /api/workspaces/settings rule_profiles: URL stripped on write, 1x decoded on write+read (never 2x)
    const putWs = await app.inject({
      method: 'PUT',
      url: '/api/workspaces/settings',
      headers: WS_HEADERS(1),
      payload: JSON.stringify({ rule_profiles: [{ name: DOUBLE_ENCODED_RAW, url: 'javascript:alert(1)' }] })
    });
    assert.equal(putWs.statusCode, 200);
    assert.equal(putWs.json().settings.rule_profiles[0].name, SINGLE_DECODED_EXPECTED);
    assert.equal(putWs.json().settings.rule_profiles[0].url, undefined);
    assert.equal(persistedRuleProfiles[0].name, DOUBLE_ENCODED_RAW, 'Persisted rule_profiles must NOT pre-decode text');
    assert.equal(persistedRuleProfiles[0].url, undefined, 'Persisted rule_profiles must strip dangerous URLs');

    const getWs = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: WS_HEADERS(1) });
    assert.equal(getWs.statusCode, 200);
    assert.equal(getWs.json().settings.rule_profiles[0].name, SINGLE_DECODED_EXPECTED);

    // 4. GET /api/newborn/rules sanitizes name, description & configs
    const rp = await app.inject({ method: 'GET', url: '/api/newborn/rules', headers: WS_HEADERS(1) });
    assert.equal(rp.statusCode, 200);
    const prof = rp.json().profiles[0];
    assert.equal(prof.name, SINGLE_DECODED_EXPECTED);
    assert.equal(prof.description, SINGLE_DECODED_EXPECTED);
    assert.equal(prof.surfaces_config.url, undefined);
    assert.equal(prof.qualification_config.image_url, undefined);
    assert.equal(prof.automation_config.link, undefined);
  } finally {
    await app.close();
  }
}
