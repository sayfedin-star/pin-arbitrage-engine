/**
 * tests/13-phase-4a9-closure.test.mjs
 *
 * Phase 4A.9 Root-Cause Engineering Closure — End-to-End Adversarial & Regression Tests:
 *   Suite 1: Fastify v5 Reply circuit-breaker zero-fallthrough & Option A CB completeness
 *            (NEW-P1-1, NEW-P2-2, NEW-P3-3).
 *   Suite 2: L0 hostile-object immunity, case-insensitive URL/relative-URL key rules, true
 *            single-pass HTML decoding across all 8 live HTTP pipelines, and outbound JSONB/SELECT *
 *            sanitization (NEW-P1-2, NEW-P1-3, NEW-P1-4, NEW-P2-3, NEW-P2-5, NEW-P3-11).
 *   Suite 3: Multi-workspace WS1 unowned creator symmetry, targeted DELETE /api/newborn/runs
 *            non-fallthrough, strict IDs, dual profile_id/profile + fleet-dispatch slug forwarding,
 *            workspace-scoped folder creator unlink, and WS1 fail-closed 503
 *            (NEW-P1-5, NEW-P2-1, NEW-P2-4, NEW-P3-2, NEW-P3-4, NEW-P3-10).
 *   Suite 4: Static AST gate edge cases, board matcher double-encoding/plain-colon titles,
 *            BaseSearchResource scope=boards priority over endpointHint, shardModSql parity,
 *            and run-queue-state ::bigint[] cast (NEW-P3-5..NEW-P3-9).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as acorn from 'acorn';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';
import { decodeHtmlEntities, normalizeCanonicalCreationMethod, normalizePinterestUsername } from '../src/domain/normalizers.mjs';
import { decodeWireTextOnce, sanitizeWireMetadata } from '../src/domain/wire-sanitizer.mjs';
import { isBaseSearchBoardsUrl, resolveEffectiveZoneForUrl } from '../src/core/pinterest/client-transport.mjs';
import { COOKIE_ZONES, resolveUrlCookieZone } from '../src/modules/newborn/cookie-router.mjs';
import { tripPinterestCircuitBreaker, resetPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../src/modules/creators/tracked-pins-repo.mjs';
import { pollNewbornWatchlist } from '../src/modules/newborn/orchestrator.mjs';
import { activeRunAbortControllers, newbornBackgroundQueue } from '../src/modules/newborn/run-queue-state.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { inspectRuntimeRawJsonbHygiene, inspectTestFileAstHygiene } from '../scripts/lib/dag-ast-hygiene.mjs';
import { matchesTargetBoard } from '../scripts/lib/creator-board-matcher.mjs';

const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

const DOUBLE_ENCODED_RAW = 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;';
const SINGLE_DECODED_EXPECTED = 'AT&amp;T &lt;script&gt; &#x27;';

describe('13. Phase 4A.9 Suite 1 — Direct-Mode Circuit Breaker Zero-Fallthrough & Option A Completeness (NEW-P1-1, NEW-P2-2, NEW-P3-3)', () => {
  it('NEW-P1-1 & NEW-P2-2: direct creator routes, urls/batch-global-saves, direct keywords/intake, and direct bulk-pulse-track return 429 with 0 outbound calls and 0 post-429 fallthrough', async () => {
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
  });
});

describe('13. Phase 4A.9 Suite 2 — L0 Hostile Objects, URL Key Hardening, True 1x Decode & Outbound JSONB Sweep (NEW-P1-2..4, NEW-P2-3, NEW-P2-5, NEW-P3-11)', () => {
  it('NEW-P1-2, NEW-P2-3 & NEW-P2-5: neutralizes hostile toString/valueOf objects, enforces case-insensitive URL & relative-URL rules, and expands TEXT_KEY_RE', () => {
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
  });

  it('NEW-P1-2, NEW-P1-3, NEW-P2-5 & NEW-P3-11: proves exact 1x HTML decoding end-to-end across Pin Dossier, Keyword Pin Dossier, SERP Compare, Domain Dossier/Blueprint, Pulse 24h, Cluster Build, Folder Domains & Creator Detail', async () => {
    const hostile = { toString: 1, valueOf: 1 };
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH pin_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 1, name: DOUBLE_ENCODED_RAW, metadata: {} }];

      // 1. Pin Dossier + Keyword Pin Dossier
      if (/FROM universal_master_pins/i.test(q) && /WHERE pin_id =/i.test(q)) {
        return [{
          pin_id: '900000000901',
          title: DOUBLE_ENCODED_RAW,
          description: DOUBLE_ENCODED_RAW,
          alt_text: DOUBLE_ENCODED_RAW,
          board_name: DOUBLE_ENCODED_RAW,
          image_url: 'https://i.pinimg.com/736x/pin.jpg',
          destination_url: 'https://shop.example.com/item',
          clean_domain: 'shop.example.com',
          domain: 'shop.example.com',
          creator_username: 'chef',
          visual_annotations: [DOUBLE_ENCODED_RAW],
          metadata: {
            title: DOUBLE_ENCODED_RAW,
            board_name: DOUBLE_ENCODED_RAW,
            description: hostile,
            alt_text: hostile,
            seo_title: DOUBLE_ENCODED_RAW,
            pinner: { username: 'chef', full_name: DOUBLE_ENCODED_RAW },
            annotations_with_links: [{ name: DOUBLE_ENCODED_RAW, url: '/ideas/test/123456/' }]
          }
        }];
      }
      if (/FROM campaign_tracked_pins/i.test(q) && /seed_query/i.test(q) && /folder_name/i.test(q) && !/WITH tracked_folders/i.test(q)) {
        return [{ folder_id: 10, folder_name: DOUBLE_ENCODED_RAW, seed_query: DOUBLE_ENCODED_RAW, notes: DOUBLE_ENCODED_RAW, source_type: 'tracked' }];
      }

      // 2. SERP Compare (active + displaced)
      if (/FROM tracked_keywords/i.test(q) && /popular_pins/i.test(q)) {
        return [{ id: 50, popular_pins: [{ pin_id: hostile, title: DOUBLE_ENCODED_RAW, image_url: hostile, link: hostile, destination_url: hostile }] }];
      }
      if (/FROM tracked_keywords/i.test(q) && /WHERE id =/i.test(q)) {
        return [{ id: 50, keyword: DOUBLE_ENCODED_RAW, last_crawled_at: new Date().toISOString(), metadata: {} }];
      }
      if (/FROM keyword_serp_positions ksp/i.test(q) && /ksp\.is_displaced = FALSE/i.test(q) && /ORDER BY ksp\.rank_position ASC/i.test(q)) {
        return [{
          pin_id: '900000000902', keyword_id: 50, rank_position: 1, title: DOUBLE_ENCODED_RAW,
          board_name: DOUBLE_ENCODED_RAW, description: DOUBLE_ENCODED_RAW,
          image_url: 'https://i.pinimg.com/736x/s1.jpg', destination_url: 'https://shop.example.com/s1',
          save_count: 500, daily_save_velocity: 25, crawled_at: new Date().toISOString(),
          visual_annotations: [DOUBLE_ENCODED_RAW], metadata: { board_name: DOUBLE_ENCODED_RAW }
        }];
      }
      if (/FROM keyword_serp_positions ksp/i.test(q) && /ksp\.is_displaced = TRUE/i.test(q) && /ORDER BY ksp\.vacuum_opportunity_score/i.test(q)) {
        return [{
          pin_id: '900000000903', keyword_id: 50, last_known_rank: 3, title: DOUBLE_ENCODED_RAW,
          board_name: DOUBLE_ENCODED_RAW, seo_alt_text: DOUBLE_ENCODED_RAW,
          image_url: 'https://i.pinimg.com/736x/d1.jpg', destination_url: 'https://shop.example.com/d1',
          save_count: 400, daily_save_velocity: 15, annotations: [DOUBLE_ENCODED_RAW],
          metadata: { board_name: DOUBLE_ENCODED_RAW }
        }];
      }

      // 3. Domain Dossier & Blueprint
      if (/FROM domain_intelligence_rollup/i.test(q) && /WHERE domain =/i.test(q)) {
        return [{ domain: 'shop.example.com', age_days: 500, age_years: 1.4, ad_network: 'mediavine' }];
      }
      if (/FROM keyword_serp_positions ksp/i.test(q) && /ump\.clean_domain/i.test(q) && /tk\.keyword AS keyword_name/i.test(q)) {
        return [{
          pin_id: '900000000904', keyword_id: 50, keyword_name: DOUBLE_ENCODED_RAW, rank_position: 2,
          title: DOUBLE_ENCODED_RAW, board_name: DOUBLE_ENCODED_RAW, description: DOUBLE_ENCODED_RAW,
          alt_text: DOUBLE_ENCODED_RAW, destination_url: 'https://shop.example.com/guide',
          image_url: 'https://i.pinimg.com/736x/dom.jpg', creator_username: 'chef',
          saves: 600, velocity: 20, visual_annotations: [DOUBLE_ENCODED_RAW]
        }];
      }

      // 4. Pulse 24h (active SERP + vacuum rows)
      if (/COUNT\(\*\) OVER\(\)/i.test(q) && /FROM keyword_serp_positions ksp/i.test(q)) {
        return [{
          full_count: 1, keyword_id: 50, keyword_text: DOUBLE_ENCODED_RAW, keyword_category: 'General',
          folders: [{ folder_id: 10, folder_name: DOUBLE_ENCODED_RAW, folder_color: '#111' }],
          pin_id: '900000000905', rank_position: 1, title: DOUBLE_ENCODED_RAW, board_name: DOUBLE_ENCODED_RAW,
          description: DOUBLE_ENCODED_RAW, alt_text: DOUBLE_ENCODED_RAW, domain: 'shop.example.com',
          destination_url: 'https://shop.example.com/p1', image_url: 'https://i.pinimg.com/736x/p1.jpg',
          creator_username: 'chef', save_count: 900, repin_count: 100, is_hydrated: true,
          daily_save_velocity: 45, delta_saves_24h: 45, visual_annotations: [DOUBLE_ENCODED_RAW]
        }];
      }
      if (/displaced_24h_count/i.test(q) && /FROM keyword_serp_positions ksp/i.test(q)) {
        return [{ keyword_id: 50, keyword_text: DOUBLE_ENCODED_RAW, displaced_24h_count: 2, displaced_top10_24h_count: 2, displaced_top10_7d_count: 3 }];
      }

      // 5. Folder pinned domains
      if (/FROM folder_pinned_domains fpd/i.test(q)) {
        return [{ id: 1, folder_id: 10, domain: 'shop.example.com', notes: DOUBLE_ENCODED_RAW, pinned_at: new Date().toISOString() }];
      }
      if (/INSERT INTO folder_pinned_domains/i.test(q)) {
        return [{ id: 1, folder_id: 10, domain: 'shop.example.com', notes: DOUBLE_ENCODED_RAW, pinned_at: new Date().toISOString() }];
      }

      // 6. Creator Detail (`custom_label` + `metadata.notes`)
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 10, username: 'chef', display_name: DOUBLE_ENCODED_RAW, custom_label: DOUBLE_ENCODED_RAW,
          bio: '', avatar_url: 'https://i.pinimg.com/75x75/c.jpg', website_url: 'https://shop.example.com',
          metadata: { notes: DOUBLE_ENCODED_RAW }
        }];
      }

      // 7. Cluster build persistence
      if (/INSERT INTO newborn_keyword_clusters/i.test(q)) {
        return [{ id: 91, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      // (a) GET /api/pins/:pin_id — 1x decode + zero 500 on hostile metadata.description/alt_text
      const pinRes = await app.inject({ method: 'GET', url: '/api/pins/900000000901', headers: WS_HEADERS(1) });
      assert.equal(pinRes.statusCode, 200);
      const pinBody = pinRes.json();
      assert.equal(pinBody.creative.title, SINGLE_DECODED_EXPECTED);
      assert.equal(pinBody.pillar_1_creator_context.board_name, SINGLE_DECODED_EXPECTED);
      assert.equal(pinBody.creative.metadata.title, SINGLE_DECODED_EXPECTED);
      assert.equal(pinBody.creative.metadata.board_name, SINGLE_DECODED_EXPECTED);
      assert.equal(pinBody.creative.metadata.pinner.full_name, SINGLE_DECODED_EXPECTED);
      assert.equal(pinBody.creative.visual_annotations[0], SINGLE_DECODED_EXPECTED);
      assert.equal(pinBody.creative.metadata.annotations_with_links[0].name, SINGLE_DECODED_EXPECTED);
      assert.equal(pinBody.tracked_campaigns[0].seed_query, SINGLE_DECODED_EXPECTED);

      // (b) GET /api/keywords/trends — zero 500 on hostile popular_pins objects
      await withMockedGlobalFetch(async () => new Response(JSON.stringify([{ term: 'autumn', counts: [10] }]), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      }), async () => {
        const trendRes = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=autumn', headers: WS_HEADERS(1) });
        assert.equal(trendRes.statusCode, 200);
        assert.equal(trendRes.json().popular_pins[0].title, SINGLE_DECODED_EXPECTED);
        assert.equal(trendRes.json().popular_pins[0].image_url, '');
      });

      // (c) GET /api/keywords/pins/dossier — 1x decode (no 2x on top-level fields)
      const kwPinRes = await app.inject({ method: 'GET', url: '/api/keywords/pins/dossier?pin_id=900000000901&keyword_id=50&refresh=true', headers: WS_HEADERS(1) });
      assert.equal(kwPinRes.statusCode, 200);
      const kwPin = kwPinRes.json();
      assert.equal(kwPin.title, SINGLE_DECODED_EXPECTED);
      assert.equal(kwPin.description, SINGLE_DECODED_EXPECTED);
      assert.equal(kwPin.board_name, SINGLE_DECODED_EXPECTED);
      assert.equal(kwPin.seo_alt_text, SINGLE_DECODED_EXPECTED);
      assert.equal(kwPin.creator_name, SINGLE_DECODED_EXPECTED);

      // (d) GET /api/keywords/serp-compare — 1x decode on current_pins & dropped_out_pins
      const serpRes = await app.inject({ method: 'GET', url: '/api/keywords/serp-compare?keyword_id=50', headers: WS_HEADERS(1) });
      assert.equal(serpRes.statusCode, 200);
      const serp = serpRes.json();
      assert.equal(serp.current_pins[0].title, SINGLE_DECODED_EXPECTED);
      assert.equal(serp.dropped_out_pins[0].title, SINGLE_DECODED_EXPECTED);
      assert.equal(serp.dropped_out_pins[0].board_name, SINGLE_DECODED_EXPECTED);

      // (e) GET /api/domains/dossier & /api/domains/blueprint — 1x decode (no 2x/3x)
      const domRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=shop.example.com', headers: WS_HEADERS(1) });
      assert.equal(domRes.statusCode, 200);
      assert.equal(domRes.json().ranked_pins[0].title, SINGLE_DECODED_EXPECTED);
      assert.equal(domRes.json().visual_dna.visual_tags_cloud[0].tag, SINGLE_DECODED_EXPECTED);

      const bpRes = await app.inject({ method: 'GET', url: '/api/domains/blueprint?domain=shop.example.com', headers: WS_HEADERS(1) });
      assert.equal(bpRes.statusCode, 200);
      assert.equal(bpRes.json().visual_tags_checklist[0].tag, SINGLE_DECODED_EXPECTED);
      assert.equal(bpRes.json().top_articles[0].target_keywords[0], SINGLE_DECODED_EXPECTED);

      // (f) GET /api/pulse/24h — live end-to-end 1x decode (winning_boards, top_pin, annotations, keyword_text)
      const pulseRes = await app.inject({ method: 'GET', url: '/api/pulse/24h?bypass_cache=1', headers: WS_HEADERS(1) });
      assert.equal(pulseRes.statusCode, 200);
      const pulse = pulseRes.json();
      assert.equal(pulse.hidden_gems_telemetry.winning_boards[0].board_name, SINGLE_DECODED_EXPECTED);
      assert.equal(pulse.keyword_vacuums_and_bridges.keyword_vacuum_opportunities[0].top_pin.title, SINGLE_DECODED_EXPECTED);
      assert.equal(pulse.keyword_vacuums_and_bridges.keyword_vacuum_opportunities[0].keyword_text, SINGLE_DECODED_EXPECTED);
      assert.equal(pulse.breakout_pins[0].visual_annotations[0], SINGLE_DECODED_EXPECTED);
      assert.equal(pulse.breakout_pins[0].keyword_text, SINGLE_DECODED_EXPECTED);
      assert.equal(pulse.annotation_crossovers.single_annotations[0].label, SINGLE_DECODED_EXPECTED);

      // (g) POST /api/newborn/cluster/build — 1x decode on discovered_accounts[].full_name
      await withMockedGlobalFetch(async (url) => {
        const u = String(url);
        if (u.includes('AdvancedTypeaheadResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                items: [
                  { type: 'user', username: 'ta_chef', full_name: DOUBLE_ENCODED_RAW, image_medium_url: 'https://i.pinimg.com/75x75/ta.jpg' },
                  { query: DOUBLE_ENCODED_RAW }
                ]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ resource_response: { data: {} }, trends: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const clRes = await app.inject({
          method: 'POST',
          url: '/api/newborn/cluster/build',
          headers: WS_HEADERS(1),
          payload: JSON.stringify({ seed_keyword: 'pasta', folder_id: 10, enrich_limit: 5 })
        });
        assert.equal(clRes.statusCode, 200);
        const cl = clRes.json().cluster;
        assert.equal(cl.discovered_accounts[0].full_name, SINGLE_DECODED_EXPECTED);
      });

      // (h) Folder pinned domains notes (GET & POST) — 1x decode
      const domList = await app.inject({ method: 'GET', url: '/api/folders/10/domains', headers: WS_HEADERS(1) });
      assert.equal(domList.statusCode, 200);
      assert.equal(domList.json().domains[0].notes, SINGLE_DECODED_EXPECTED);
      const domPin = await app.inject({ method: 'POST', url: '/api/folders/10/domains', headers: WS_HEADERS(1), payload: JSON.stringify({ domain: 'shop.example.com', notes: DOUBLE_ENCODED_RAW }) });
      assert.equal(domPin.statusCode, 200);
      assert.equal(domPin.json().pinned.notes, SINGLE_DECODED_EXPECTED);

      // (i) Creator detail custom_label & metadata.notes — 1x decode
      const crDet = await app.inject({ method: 'GET', url: '/api/creators/detail?id=10', headers: WS_HEADERS(1) });
      assert.equal(crDet.statusCode, 200);
      assert.equal(crDet.json().profile.custom_label, SINGLE_DECODED_EXPECTED);
      assert.equal(crDet.json().profile.notes, SINGLE_DECODED_EXPECTED);
    } finally {
      await app.close();
    }
  });

  it('NEW-P1-4: sanitizes outbound JSONB/SELECT * across /folders/:id/crossover, /newborn/candidates & /:pinId, /newborn-inbox, /workspaces/settings rule_profiles, and /newborn/rules', async () => {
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
  });
});

describe('13. Phase 4A.9 Suite 3 — Multi-Workspace Symmetries, Targeted Run Deletion & Strict Validation (NEW-P1-5, NEW-P2-1, NEW-P2-4, NEW-P3-2, NEW-P3-4, NEW-P3-10)', () => {
  it('NEW-P2-1: restores unowned WS1 creator enrollment symmetry in tracked-pins-repo while preserving WS2+ isolation', async () => {
    const enrollSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM (?:public\.)?competitor_profiles\b/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 101, username: 'legacy_ws1', source_folder_id: null }];
      if (/SELECT cp\.id, LOWER\(cp\.username/i.test(q)) return [{ id: 101, username_lower: 'legacy_ws1' }];
      if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) return [{ competitor_id: 101, pin_id: '900000000801' }];
      return [];
    });

    const batchRes = await autoEnrollCreatorTrackedPinsBatch(enrollSql, {
      workspaceId: 1,
      items: [{ pin_id: '900000000801', creator_username: 'legacy_ws1' }]
    });
    assert.equal(batchRes.enrolled_count, 1);
    const selectCall = enrollSql.calls.find((c) => /SELECT cp\.id, LOWER\(cp\.username/i.test(c.sql));
    const insertCall = enrollSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql));
    assert.ok(selectCall && /::integer = 1[\s\S]*workspace_id <> 1/i.test(selectCall.sql), 'Handle lookup must include canonical unowned WS1 branch');
    assert.ok(insertCall && /::integer = 1[\s\S]*workspace_id <> 1/i.test(insertCall.sql), 'Batch insert must include canonical unowned WS1 branch');

    const app = makeTestApp({ sql: enrollSql });
    try {
      const bulkRes = await app.inject({
        method: 'POST',
        url: '/api/creators/tracked-pins/bulk',
        headers: WS_HEADERS(1),
        payload: JSON.stringify({ competitor_id: 101, mode: 'ids', pin_ids: ['900000000801'] })
      });
      assert.equal(bulkRes.statusCode, 200);
      assert.equal(bulkRes.json().enrolled_count, 1);
      const idInsertCall = enrollSql.calls.filter((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql)).pop();
      assert.ok(idInsertCall && /::integer = 1[\s\S]*workspace_id <> 1/i.test(idInsertCall.sql), 'enrollCreatorTrackedPinsByIds must include canonical unowned WS1 branch');
    } finally {
      await app.close();
    }
  });

  it('NEW-P1-5: DELETE /api/newborn/runs honors query-string run_ids/ids and rejects malformed or empty explicit targets with 400 (0 workspace-wipe fallthrough)', async () => {
    let clearEmptyCalled = 0;
    const deletedBulkArgs = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/DELETE FROM newborn_runs[\s\S]*status IN \('failed'/i.test(q) || /total_discovered\s*=\s*0/i.test(q)) {
        clearEmptyCalled++;
        return [];
      }
      if (/SELECT id, status[\s\S]*FROM newborn_runs[\s\S]*ANY/i.test(q)) {
        const ids = Array.isArray(vals[0]) ? vals[0].map(Number) : [];
        deletedBulkArgs.push(ids);
        return ids.map((id) => ({ id, status: 'completed' }));
      }
      if (/DELETE FROM newborn_runs[\s\S]*ANY/i.test(q)) {
        return [{ id: 101 }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      for (const badReq of [
        { url: '/api/newborn/runs?run_ids=-5' },
        { url: '/api/newborn/runs?run_ids=' },
        { url: '/api/newborn/runs?ids=101,bad' },
        { url: '/api/newborn/runs?run_id=' },
        { url: '/api/newborn/runs?id=' },
        { url: '/api/newborn/runs?folder_id=' },
        { url: '/api/newborn/runs', payload: JSON.stringify({ run_id: '' }) },
        { url: '/api/newborn/runs', payload: JSON.stringify({ run_ids: [] }) },
        { url: '/api/newborn/runs', payload: JSON.stringify({ folder_id: '' }) }
      ]) {
        const res = await app.inject({ method: 'DELETE', headers: WS_HEADERS(2), ...badReq });
        assert.equal(res.statusCode, 400, `Expected 400 for ${badReq.url} ${badReq.payload || ''}`);
      }
      assert.equal(clearEmptyCalled, 0, 'Malformed/empty targeted DELETE /api/newborn/runs must NEVER fall through to workspace-wide clear');

      const qBulk = await app.inject({ method: 'DELETE', url: '/api/newborn/runs?run_ids=101,102', headers: WS_HEADERS(2) });
      assert.equal(qBulk.statusCode, 200);
      assert.deepEqual(deletedBulkArgs[0], [101, 102]);
      assert.equal(clearEmptyCalled, 0, 'Targeted query ?run_ids=101,102 must NOT invoke clearFailedAndEmptyNewbornRuns');
    } finally {
      await app.close();
    }
  });

  it('NEW-P2-4, NEW-P3-2, NEW-P3-4 & NEW-P3-10: enforces strict IDs on /folders & creators, dual profile validation + fleet-dispatch slug forwarding, workspace-scoped folder creator unlink, and WS1 503 fail-closed', async () => {
    let globalProfileLookupByUsername = 0;
    let folderUpdatedAtWrites = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        if (fid === 20 && wid === 2) return [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }];
        return [];
      }
      if (/UPDATE keyword_folders SET updated_at/i.test(q)) { folderUpdatedAtWrites++; return []; }
      if (/SELECT id FROM competitor_profiles WHERE LOWER\(username\)/i.test(q)) {
        globalProfileLookupByUsername++;
        return [{ id: 501 }];
      }
      if (/FROM folder_competitor_items fci[\s\S]*JOIN competitor_profiles cp/i.test(q)) return [];
      if (/WITH creator_workspaces/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
      if (/FROM newborn_rule_profiles/i.test(q)) {
        const key = String(vals[0]);
        if (key === '5' || key === 'aggressive-v2') {
          return [{ id: 5, workspace_id: 2, slug: 'aggressive-v2', name: 'Aggressive V2', is_default: false, is_active: true, folder_id: null }];
        }
        if (key === '6' || key === 'conservative') {
          return [{ id: 6, workspace_id: 2, slug: 'conservative', name: 'Conservative', is_default: false, is_active: true, folder_id: null }];
        }
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      // NEW-P2-4: GET /api/folders?folder_id= bad values -> 400
      for (const qStr of ['?folder_id=abc', '?folder_id=-5', '?folder_id=0', '?folder_id=01', '?folder_id=', '?id=abc']) {
        const r = await app.inject({ method: 'GET', url: `/api/folders${qStr}`, headers: WS_HEADERS(2) });
        assert.equal(r.statusCode, 400, `GET /api/folders${qStr} must return 400`);
      }

      // NEW-P2-4: Creator routes reject non-numeric competitor_id & empty/bad competitor_ids with 400 (never 404 or username fallback)
      for (const req of [
        { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_id: 'abc' }) },
        { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_id: 'abc', username: 'chef' }) },
        { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_ids: [], username: 'chef' }) },
        { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_ids: [201, 'bad'], username: 'chef' }) },
        { method: 'POST', url: '/api/creators/audit-sweep', payload: JSON.stringify({ competitor_ids: [] }) },
        { method: 'POST', url: '/api/creators/dispatch-crawl', payload: JSON.stringify({ competitor_id: 'abc' }) },
        { method: 'POST', url: '/api/creators/status', payload: JSON.stringify({ competitor_id: 'abc', is_active: false }) },
        { method: 'GET', url: '/api/creators/boards?competitor_id=abc' },
        { method: 'GET', url: '/api/creators/detail?id=abc' },
        { method: 'GET', url: '/api/creators/pins?competitor_id=abc' },
        { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: JSON.stringify({ competitor_id: 'abc', pin_ids: ['900000000101'] }) }
      ]) {
        const r = await app.inject({ ...req, headers: WS_HEADERS(2) });
        assert.equal(r.statusCode, 400, `${req.method} ${req.url} must return 400 on malformed ID`);
      }

      // NEW-P3-2: Dual profile_id + profile mismatch -> 400; fleet-dispatch forwards resolved slug from profile_id
      const mismatch = await app.inject({
        method: 'POST',
        url: '/api/newborn/fleet-dispatch',
        headers: WS_HEADERS(2),
        payload: JSON.stringify({ profile_id: 5, profile: 'conservative' })
      });
      assert.equal(mismatch.statusCode, 400);

      let forwardedInputs = null;
      await withMockedGlobalFetch(async (_url, init) => {
        forwardedInputs = JSON.parse(init.body).inputs;
        return new Response(null, { status: 204 });
      }, async () => {
        const okDispatch = await app.inject({
          method: 'POST',
          url: '/api/newborn/fleet-dispatch',
          headers: WS_HEADERS(2),
          payload: JSON.stringify({ profile_id: 5 })
        });
        assert.equal(okDispatch.statusCode, 200);
        assert.equal(forwardedInputs?.profile, 'aggressive-v2');
      });

      // NEW-P3-4: DELETE /api/folders/20/creators with foreign username returns byte-identical skipped response & 0 global lookups/writes; foreign cid -> 404
      const foreignUser = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators?username=ws1_secret_handle', headers: WS_HEADERS(2) });
      const unknownUser = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators?username=totally_nonexistent_999', headers: WS_HEADERS(2) });
      assert.equal(foreignUser.statusCode, 200);
      assert.equal(foreignUser.body, unknownUser.body, 'Foreign and nonexistent usernames must return byte-identical responses');
      assert.equal(globalProfileLookupByUsername, 0);
      assert.equal(folderUpdatedAtWrites, 0);

      const foreignCid = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/501', headers: WS_HEADERS(2) });
      assert.equal(foreignCid.statusCode, 404);
    } finally {
      await app.close();
    }

    // NEW-P3-10: WS1 GET /api/creators fails closed (503) when any auxiliary scope query rejects (never leaks WS2 rows)
    const failingWs1Sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/SELECT workspace_id, LOWER\(LTRIM\(BTRIM\(entity_key\)/i.test(q)) {
        return Promise.reject(new Error('transient_pg_error'));
      }
      if (/FROM competitor_profiles cp/i.test(q) && /COUNT\(\*\)::int AS total_profiles/i.test(q)) {
        return [{ total_profiles: 1, active_count: 1, paused_count: 0, total_audience: 1000, total_impressions: 2000, combined_reach: 1000, total_pins_tracked: 50 }];
      }
      if (/FROM competitor_profiles cp/i.test(q) && /cp\.custom_label/i.test(q)) {
        return [{ id: 999, username: 'ws2_secret_creator', display_name: 'WS2 Secret', is_active: true, monthly_reach: 1000, profile_views: 2000 }];
      }
      return [];
    });
    const ws1App = makeTestApp({ sql: failingWs1Sql });
    try {
      const r503 = await ws1App.inject({ method: 'GET', url: '/api/creators?search=ws1_fail_503&refresh=true', headers: WS_HEADERS(1) });
      assert.equal(r503.statusCode, 503, 'WS1 GET /api/creators must fail closed with 503 when auxiliary scope queries error');
      assert.equal(r503.body.includes('ws2_secret_creator'), false, 'Failed WS1 scope query must NEVER leak WS2-exclusive creators');
    } finally {
      await ws1App.close();
    }
  });
});

describe('13. Phase 4A.9 Suite 4 — Static Gate Hardening, Board Matcher, Transport Priority & SQL Parity (NEW-P3-5..NEW-P3-9)', () => {
  it('NEW-P3-5: catches pg_catalog/quoted/COALESCE JSONB casts, advanced fs bypasses, and avoids barrel false-positive dead exports', async () => {
    const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

    const sqlCases = [
      'const a = sql`SELECT ${x}::pg_catalog.jsonb`;',
      'const b = sql`SELECT ${x}::"jsonb"`;',
      "const c = sql`SELECT COALESCE(${x}, '{}')::jsonb`;",
      "const d = sql`SELECT CAST(COALESCE(${x}, '{}') AS pg_catalog.jsonb)`;",
      "const ok = sql`SELECT '{}'::jsonb, ${jsonbParam(sql, x)}`;"
    ].join('\n');
    const viols = inspectRuntimeRawJsonbHygiene(parse(sqlCases), sqlCases, 'src/demo.mjs');
    assert.equal(viols.length, 4, `Expected 4 raw JSONB violations, got: ${viols.join('; ')}`);

    const bypasses = [
      "process[`getBuiltinModule`]('node:fs');",
      "const { getBuiltinModule: gbm } = process; gbm('node:fs');",
      "const p = process; p.getBuiltinModule('fs/promises');",
      "import { createRequire } from 'node:module'; let r; r = createRequire(import.meta.url); r('node:fs');",
      "const { createRequire: cr } = await import('node:module'); cr(import.meta.url)('node:fs');",
      "export * from 'node:fs';",
      "export { readFile } from 'node:fs';"
    ];
    for (const snippet of bypasses) {
      assert.equal(inspectTestFileAstHygiene(parse(snippet), snippet).hasFsReadViolation, true, `Must catch fs bypass: ${snippet}`);
    }

    // Barrel `export *` must NOT report leaf export as dead on barrel when imported directly from leaf
    await withTempSyntheticRepo('pae-4a9-barrel-', {
      'src/leaf.mjs': 'export const usedDirect = 1;\nexport const usedViaBarrel = 2;\n',
      'src/barrel.mjs': "export * from './leaf.mjs';\n",
      'src/consumer.mjs': "import { usedDirect } from './leaf.mjs';\nimport { usedViaBarrel } from './barrel.mjs';\nconsole.log(usedDirect, usedViaBarrel);\n"
    }, (rootDir) => {
      const report = verifyAcyclicModuleDag(rootDir);
      assert.equal(report.ok, true, `Direct leaf import must NOT cause false dead-export on barrel: ${JSON.stringify(report.deadExports)}`);
    });
  });

  it('NEW-P3-6 & NEW-P3-7: hardens matchesTargetBoard (%252f, .., IPv6, tel/urn, plain "About: ..." titles) and prioritizes BaseSearchResource scope=boards over endpointHint', () => {
    const board = { board_id: '888', name: 'About: Kitchen Ideas', url: '/chef/about-kitchen/', username: 'chef' };
    assert.equal(matchesTargetBoard(board, ['About: Kitchen Ideas']), true);
    assert.equal(matchesTargetBoard({ board_id: '889', name: 'Data: Charts & Tables', url: '/chef/data-charts/', username: 'chef' }, ['Data: Charts & Tables']), true);
    assert.equal(matchesTargetBoard({ board_id: '890', name: 'File: Home Organization', url: '/chef/file-org/', username: 'chef' }, ['File: Home Organization']), true);

    for (const bad of [
      'https://www.pinterest.com/chef%252fother/about-kitchen/',
      'https://www.pinterest.com/chef%255cother/about-kitchen/',
      'https://www.pinterest.com/chef/../about-kitchen/',
      '[::1]/chef/about-kitchen/',
      'tel:+123456789',
      'urn:isbn:0451450523',
      'about:blank',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd'
    ]) {
      assert.equal(matchesTargetBoard(board, [bad]), false, `Must reject hostile token: ${bad}`);
    }

    // NEW-P3-7: malformed percent escape + scope=boards + conflicting endpointHint='search_pins'
    const malformedBoardsUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?bad=%E0%A4%A&data=%7B%22options%22%3A%7B%22scope%22%3A%22boards%22%7D%7D';
    assert.equal(isBaseSearchBoardsUrl(malformedBoardsUrl), true);
    assert.equal(resolveEffectiveZoneForUrl(malformedBoardsUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
    assert.equal(resolveUrlCookieZone(malformedBoardsUrl, 'search_pins').zone, COOKIE_ZONES.ZERO_COOKIE);
  });

  it('NEW-P3-8 & NEW-P3-9: uses shardModSql (% 20) in pollNewbornWatchlist and ::bigint[] in run-queue-state drain', async () => {
    const wlSql = createMockSql(() => []);
    await pollNewbornWatchlist(wlSql, {
      workspaceId: 1,
      workerIndex: 3,
      workerTotal: 20,
      runId: null,
      settingsOverride: { discovery: {}, qualification: {}, automation: {} }
    }).catch(() => {});
    const wlQuery = wlSql.calls.find((c) => /FROM workspace_newborn_pins wnp/i.test(c.sql));
    assert.ok(wlQuery && /%\s*20\)\s*=/.test(wlQuery.sql), 'Watchlist cycle must use shardModSql literal % 20 for expression index hits');

    // NEW-P3-9: drain({ abortOnShutdown: true, sql }) updates cancelled runs with ::bigint[]
    const drainSql = createMockSql(() => []);
    const ac = new AbortController();
    activeRunAbortControllers.set(9000001, ac);
    try {
      await newbornBackgroundQueue.drain(50, { abortOnShutdown: true, sql: drainSql });
    } finally {
      activeRunAbortControllers.delete(9000001);
    }
    const cancelCall = drainSql.calls.find((c) => /UPDATE newborn_runs[\s\S]*status = 'cancelled'/i.test(c.sql));
    assert.ok(cancelCall, 'Shutdown drain must issue UPDATE newborn_runs cancellation SQL');
    assert.match(cancelCall.sql, /::bigint\[\]/i, 'Shutdown drain must cast run IDs as ::bigint[]');
    assert.doesNotMatch(cancelCall.sql, /::int\[\]/i);
  });
});
