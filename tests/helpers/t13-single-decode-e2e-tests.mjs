/**
 * tests/helpers/t13-single-decode-e2e-tests.mjs
 *
 * Extracted behavioral tests for Suite 13 Part 2 (Phase 4A.9):
 * End-to-end exact 1x HTML decoding across Pin Dossier, Keyword Pin Dossier,
 * SERP Compare, Domain Dossier/Blueprint, Pulse 24h, Cluster Build,
 * Folder Domains & Creator Detail.
 */

import assert from 'node:assert/strict';

import {
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import {
  WS_HEADERS,
  WORKSPACES_FIXTURE,
  DOUBLE_ENCODED_RAW,
  SINGLE_DECODED_EXPECTED
} from './t13-cb-and-wire-tests.mjs';

export async function runPhase4A9SingleDecodeE2eTests() {
  const hostile = { toString: 1, valueOf: 1 };
  const sql = createMockSql((q, vals = []) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    if (/WITH caller_links AS|WITH pin_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH kw_workspaces AS|BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/creator_workspaces/i.test(q)) {
      return [{
        id: 10, username: 'chef', display_name: DOUBLE_ENCODED_RAW, custom_label: DOUBLE_ENCODED_RAW,
        bio: '', avatar_url: 'https://i.pinimg.com/75x75/c.jpg', website_url: 'https://shop.example.com',
        owned: true, other_workspace_count: 0, has_full_sweep: true, watchlist_mode: 'full_sweep',
        metadata: { notes: DOUBLE_ENCODED_RAW }
      }];
    }
    if (/base_serp_and_tracked AS MATERIALIZED/i.test(q)) {
      return [{
        total_active_serp_pins: 1,
        total_active_serp_slots: 1,
        active_pins_24h: 1,
        pins_gaining_in_window: 1,
        total_window_saves_gain: 45,
        total_24h_saves_velocity: 45,
        total_24h_repins_delta: 0,
        fresh_rocket_pins_30d_count: 0,
        fresh_rocket_pins_14d_count: 0,
        vault_surge_pins_count: 0,
        domainless_viral_pins_count: 0,
        active_domains_24h: 1,
        active_creators_24h: 1,
        avg_velocity_24h: 45,
        max_velocity_24h: 45,
        total_delta_saves_24h: 45,
        winning_pins: [{
          pin_id: '900000000905',
          title: DOUBLE_ENCODED_RAW,
          board_name: DOUBLE_ENCODED_RAW,
          description: DOUBLE_ENCODED_RAW,
          alt_text: DOUBLE_ENCODED_RAW,
          domain: 'shop.example.com',
          clean_domain: 'shop.example.com',
          destination_url: 'https://shop.example.com/p1',
          image_url: 'https://i.pinimg.com/736x/p1.jpg',
          creator_username: 'chef',
          save_count: 900,
          repin_count: 100,
          is_hydrated: true,
          daily_save_velocity: 45,
          delta_saves_24h: 45,
          ws_win_gain: 45,
          has_active_serp: true,
          is_vault_only: false,
          visual_annotations: [DOUBLE_ENCODED_RAW],
          serp_keywords: [{
            keyword_id: 50,
            keyword_text: DOUBLE_ENCODED_RAW,
            keyword_slug: 'double-encoded',
            keyword_category: 'General',
            rank_position: 1,
            is_displaced: false,
            folders: [{ folder_id: 10, folder_name: DOUBLE_ENCODED_RAW, folder_color: '#111' }]
          }]
        }]
      }];
    }
    if (/WITH ws_serp AS/i.test(q)) {
      return [{
        serp_json: [{
          keyword_id: 50,
          keyword_name: DOUBLE_ENCODED_RAW,
          rank_position: 1,
          is_displaced: false,
          crawled_at: new Date().toISOString()
        }],
        campaigns_json: [{ folder_id: 10, folder_name: DOUBLE_ENCODED_RAW, seed_query: DOUBLE_ENCODED_RAW, notes: DOUBLE_ENCODED_RAW, source_type: 'tracked' }],
        newborn_json: null
      }];
    }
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

    // 2. SERP Compare (active + displaced) & Trends cache (hostile objects + 1x decode)
    if (/FROM trends_cache/i.test(q) && (vals[0] === 'term_trends' || /'term_trends'/i.test(q))) {
      return [{
        payload: {
          success: true,
          term: DOUBLE_ENCODED_RAW,
          counts_52_weeks: [10],
          collage_images: [hostile, 'https://i.pinimg.com/236x/ok/a.jpg'],
          popular_pins: [{ pin_id: hostile, title: DOUBLE_ENCODED_RAW, image_url: hostile, link: hostile, destination_url: hostile }]
        },
        expires_at: new Date(Date.now() + 600_000).toISOString()
      }];
    }
    if (/FROM tracked_keywords/i.test(q) && /WHERE (?:tk\.)?id =/i.test(q)) {
      return [{ id: 50, keyword: DOUBLE_ENCODED_RAW, last_crawled_at: new Date().toISOString(), metadata: {} }];
    }
    if (/FROM keyword_serp_positions ksp/i.test(q) && /ksp\.is_displaced = FALSE/i.test(q) && /ORDER BY (?:COALESCE\()?ksp\.rank_position/i.test(q)) {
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
    if (/\bAS allowed\b/i.test(q)) return [{ allowed: true }];
    if (/FROM eligible_domains/i.test(q)) return [{ domain: 'shop.example.com' }];
    if (/WITH ws_pin_scope AS/i.test(q)) return [{ domain: 'shop.example.com' }];
    if (/FROM workspace_watchlist/i.test(q) && /AS dom/i.test(q)) return [{ dom: 'shop.example.com' }];
    if (/FROM (?:domain_facts|domain_intelligence_rollup)/i.test(q) && /WHERE domain =/i.test(q)) {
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
        owned: true, other_workspace_count: 0, has_full_sweep: true,
        metadata: { notes: DOUBLE_ENCODED_RAW }
      }];
    }

    // 7. Cluster build persistence
    if (/INSERT INTO newborn_keyword_clusters/i.test(q)) {
      return [{ id: 91, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql });
  try {
    // (a) GET /api/pins/:pin_id — 1x decode + zero 500 on hostile metadata.description/alt_text + zero raw metadata leak
    const pinRes = await app.inject({ method: 'GET', url: '/api/pins/900000000901', headers: WS_HEADERS(1) });
    assert.equal(pinRes.statusCode, 200);
    const pinBody = pinRes.json();
    assert.equal(pinBody.creative.title, SINGLE_DECODED_EXPECTED);
    assert.equal(pinBody.creative.board_name, SINGLE_DECODED_EXPECTED);
    assert.equal(pinBody.creative.alt_text, SINGLE_DECODED_EXPECTED);
    assert.equal(pinBody.creator_summary.display_name, SINGLE_DECODED_EXPECTED);
    assert.equal(pinBody.creative.visual_annotations[0], SINGLE_DECODED_EXPECTED);
    assert.equal(pinBody.creative.visual_annotations_detailed[0].name, SINGLE_DECODED_EXPECTED);
    assert.equal(pinBody.campaigns[0].seed_query, SINGLE_DECODED_EXPECTED);
    assert.equal(pinBody.creative.metadata, undefined);

    // (b) GET /api/keywords/trends — zero 500 on hostile popular_pins/collage objects + exact 1x decode
    await withMockedGlobalFetch(async () => new Response(JSON.stringify([{ term: 'autumn', counts: [10] }]), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }), async () => {
      const trendRes = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=autumn', headers: WS_HEADERS(1) });
      assert.equal(trendRes.statusCode, 200);
      const tBody = trendRes.json();
      assert.equal(tBody.term, SINGLE_DECODED_EXPECTED);
      assert.equal(tBody.popular_pins.length, 1);
      assert.equal(tBody.popular_pins[0].title, `${SINGLE_DECODED_EXPECTED} Trend Pin`);
      assert.equal(tBody.popular_pins[0].image_url, 'https://i.pinimg.com/736x/ok/a.jpg');
      assert.equal(tBody.popular_pins[0].pin_id, '');
      assert.equal(tBody.popular_pins[0].source, 'trends_collage');
    });

    // (c) Unified GET /api/pins/:pin_id?keyword_id=50&range=all — 1x decode + retired /api/keywords/pins/dossier returns 404
    const kwPinRes = await app.inject({ method: 'GET', url: '/api/pins/900000000901?keyword_id=50&range=all', headers: WS_HEADERS(1) });
    assert.equal(kwPinRes.statusCode, 200);
    const kwPin = kwPinRes.json();
    assert.equal(kwPin.focused_keyword_id, 50);
    assert.equal(kwPin.creative.title, SINGLE_DECODED_EXPECTED);
    assert.equal(kwPin.creative.description, SINGLE_DECODED_EXPECTED);
    assert.equal(kwPin.creative.board_name, SINGLE_DECODED_EXPECTED);
    assert.equal(kwPin.creative.alt_text, SINGLE_DECODED_EXPECTED);
    assert.equal(kwPin.creator_summary.display_name, SINGLE_DECODED_EXPECTED);
    assert.equal(kwPin.dual_serp.ranking_keywords[0].keyword, SINGLE_DECODED_EXPECTED);
    const legacyKwDossierRes = await app.inject({ method: 'GET', url: '/api/keywords/pins/dossier?pin_id=900000000901&keyword_id=50', headers: WS_HEADERS(1) });
    assert.equal(legacyKwDossierRes.statusCode, 404);

    // (d) GET /api/keywords/serp-compare — 1x decode on current_pins & dropped_out_pins
    const serpRes = await app.inject({ method: 'GET', url: '/api/keywords/serp-compare?keyword_id=50', headers: WS_HEADERS(1) });
    assert.equal(serpRes.statusCode, 200);
    const serp = serpRes.json();
    assert.equal(serp.current_pins[0].title, SINGLE_DECODED_EXPECTED);
    assert.equal(serp.dropped_out_pins[0].title, SINGLE_DECODED_EXPECTED);
    assert.equal(serp.dropped_out_pins[0].board_name, SINGLE_DECODED_EXPECTED);

    // (e) GET /api/domains/dossier (1x decode) & retired GET /api/domains/blueprint -> 404
    const domRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=shop.example.com', headers: WS_HEADERS(1) });
    assert.equal(domRes.statusCode, 200);
    assert.equal(domRes.json().ranked_pins[0].title, SINGLE_DECODED_EXPECTED);
    assert.equal(domRes.json().visual_dna.visual_tags_cloud[0].tag, SINGLE_DECODED_EXPECTED);

    const bpRes = await app.inject({ method: 'GET', url: '/api/domains/blueprint?domain=shop.example.com', headers: WS_HEADERS(1) });
    assert.equal(bpRes.statusCode, 404, 'Retired /api/domains/blueprint route must return 404');

    // (f) GET /api/pulse/24h — live end-to-end 1x decode (breakout_pins annotations, keyword_text & lean V6 contract)
    const pulseRes = await app.inject({ method: 'GET', url: '/api/pulse/24h?bypass_cache=1', headers: WS_HEADERS(1) });
    assert.equal(pulseRes.statusCode, 200);
    const pulse = pulseRes.json();
    assert.equal(pulse.breakout_pins[0].visual_annotations[0], SINGLE_DECODED_EXPECTED);
    assert.equal(pulse.breakout_pins[0].keyword_text, SINGLE_DECODED_EXPECTED);
    assert.equal(pulse.kpis.total_active_serp_pins, 1);
    assert.equal(pulse.hidden_gems_telemetry, undefined);
    assert.equal(pulse.keyword_vacuums_and_bridges, undefined);
    assert.equal(pulse.annotation_crossovers, undefined);
    assert.equal(pulse.pinarchive_winners, undefined);
    assert.equal(pulse.guided_capsule_crossovers, undefined);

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
}
