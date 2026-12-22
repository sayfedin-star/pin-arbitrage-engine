/**
 * tests/pg16/helpers/phase3b-domain-intelligence-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for Phase 3B (Pillars 3B-1, 3B-2, 3B-3)
 * and orchestrator delegating Pillars 3B-4 & 3B-5 EXPLAIN SLAs to
 * `./phase3b-enrichment-and-perf-pg16-tests.mjs`.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { domainIntelligenceCache, invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import {
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import {
  loadPinMasterAndDomainSummary,
  buildDomainSummaryPayload
} from '../../../src/modules/pins/dossier-domain-summary.mjs';
import { listWatchlist, upsertWatchlistItem } from '../../../src/modules/workspaces/watchlist-service.mjs';
import { pinDomainToFolder, listFolderPinnedDomains } from '../../../src/modules/keywords/folders-pruning.mjs';
import { searchMultiEntityAutocomplete } from '../../../src/modules/search/autocomplete-service.mjs';
import { TEST_API_KEY, makeTestApp } from '../../helpers/mock-harness.mjs';
import { runPhase3bEnrichmentAndPerfPg16Tests } from './phase3b-enrichment-and-perf-pg16-tests.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase3b_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createWs(sqlOrTx, slug) {
  const [ws] = await sqlOrTx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 P3B ${slug}`}, ${slug}, 'globe', FALSE)
    RETURNING id;
  `;
  await sqlOrTx`
    INSERT INTO public.workspace_settings (workspace_id, extraction_targets)
    VALUES (${ws.id}, '{}'::jsonb);
  `;
  return ws;
}

function wsHeaders(wid) {
  return { 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid) };
}

export async function runPhase3bDomainIntelligencePg16Tests(sql) {
  // Pillar 3B-1: External-only executive KPIs, linkless upload-board dossier & sticky displaced clearance
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'p3b-p1-kpis');
    invalidateWorkspaceCaches(ws.id);
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3B1 Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3b1 home recipes', 'p3b1-home-recipes') RETURNING id;`;
    const [kwB] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3b1 home recipes alt', 'p3b1-home-recipes-alt') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE), (${ws.id}, ${kwB.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE), (${folder.id}, ${ws.id}, ${kwB.id}, TRUE);`;

    const extDomains = [
      { dom: 'p3b1-alpha.com', ageY: 0.8, pins: [{ id: '997100000000000001', url: '/a1', r: null, gr: null, disp: true, lastR: 4, kwBGr: 2, s: 2500 }, { id: '997100000000000002', url: '/a1', r: 4, gr: 2, disp: false, s: 1800 }] },
      { dom: 'p3b1-beta.com', ageY: 1.4, pins: [{ id: '997100000000000003', url: '/b1', r: 5, disp: false, s: 1500 }, { id: '997100000000000004', url: '/b2', r: 6, disp: false, s: 1200 }] },
      { dom: 'p3b1-gamma.com', ageY: 4.5, pins: [{ id: '997100000000000005', url: '/g1', r: 7, disp: false, s: 1100 }] },
      { dom: 'p3b1-delta.com', ageY: 6.2, pins: [{ id: '997100000000000006', url: '/d1', r: 8, disp: false, s: 900 }] },
      { dom: 'p3b1-epsilon.com', ageY: 7.0, pins: [{ id: '997100000000000007', url: '/e1', r: 9, disp: false, s: 800 }] },
      { dom: 'p3b1-zeta.com', ageY: 8.1, pins: [{ id: '997100000000000008', url: '/z1', r: 10, disp: false, s: 700 }] }
    ];
    for (const d of extDomains) {
      await tx`
        INSERT INTO public.domain_facts (domain, domain_created_at, age_days, age_years, age_status, lookup_status, ad_network, ads_txt_status, whois_checked_at, ads_checked_at)
        VALUES (${d.dom}, NOW() - (${Math.round(d.ageY * 365)} || ' days')::interval, ${Math.round(d.ageY * 365)}, ${d.ageY}, 'resolved', 'resolved', 'mediavine', 'resolved', NOW(), NOW());
      `;
      for (const p of d.pins) {
        await tx`
          INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, creator_username, save_count, repin_count, is_hydrated, is_linkless)
          VALUES (${p.id}, ${`Pin ${p.id}`}, ${d.dom}, ${d.dom}, ${`https://${d.dom}${p.url}`}, 'p3b1_creator', ${p.s}, 50, TRUE, FALSE);
        `;
        await tx`
          INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, is_displaced, first_seen_at)
          VALUES (${ws.id}, ${kw.id}, ${p.id}, ${p.r ?? null}, ${p.gr ?? null}, ${p.lastR ?? null}, ${p.disp}, NOW() - INTERVAL '4 days');
        `;
        if (p.kwBGr) {
          await tx`
            INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced, first_seen_at)
            VALUES (${ws.id}, ${kwB.id}, ${p.id}, NULL, ${p.kwBGr}, FALSE, NOW() - INTERVAL '4 days');
          `;
        }
      }
    }

    // Linkless bucket ('uploaded by user') with massive saves & top10 slots across 2 upload boards
    const linklessPins = [
      { id: '997100000000000101', board: 'Summer Recipes', slug: 'summer-recipes', bid: 'b_sum', s: 55000, r: 1 },
      { id: '997100000000000102', board: 'Summer Recipes', slug: 'summer-recipes', bid: 'b_sum', s: 48000, r: 2 },
      { id: '997100000000000103', board: 'Winter Bakes', slug: 'winter-bakes', bid: 'b_win', s: 32000, r: 3 }
    ];
    for (const lp of linklessPins) {
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, domain, clean_domain, destination_url, board_id, board_name, board_slug, creator_username, save_count, repin_count, is_hydrated, is_linkless)
        VALUES (${lp.id}, ${`Organic ${lp.id}`}, NULL, NULL, NULL, ${lp.bid}, ${lp.board}, ${lp.slug}, 'organic_uploader', ${lp.s}, 900, TRUE, TRUE);
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
        VALUES (${ws.id}, ${kw.id}, ${lp.id}, ${lp.r}, FALSE, NOW() - INTERVAL '4 days');
      `;
    }

    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id, throwOnError: true });
    const app = makeTestApp({ sql: tx });
    try {
      const lbRes = await app.inject({ method: 'GET', url: '/api/domains?limit=50', headers: wsHeaders(ws.id) });
      assert.equal(lbRes.statusCode, 200);
      const lb = lbRes.json();
      assert.equal(lb.total, 7, 'Leaderboard total includes 6 external + 1 linkless row');
      assert.equal(lb.overview.total_domains, 6, 'KPI total_domains must strictly exclude uploaded by user');
      // External top10 slots = 2 (alpha) + 2 (beta) + 1 (gamma) + 1 (delta) + 1 (epsilon) + 1 (zeta) = 8; top5 = 7 -> 87.5%
      assert.equal(lb.overview.top5_monopoly_pct, 87.5, 'KPI top5_monopoly_pct must strictly exclude linkless slots');
      assert.equal(lb.overview.baby_giants_count, 2, 'KPI baby_giants_count must count only young external domains (alpha, beta)');
      // External pins_per_url: alpha=2.0, others=1.0 -> avg = (2+1+1+1+1+1)/6 = 1.17
      assert.equal(lb.overview.avg_pins_per_url, 1.17, 'KPI avg_pins_per_url must average external domains only');

      // Sticky is_displaced=TRUE on kw1 cleared when active Guest rank=2 exists on kwB (both leaderboard & dossier)
      const alphaRow = lb.domains.find((d) => d.domain === 'p3b1-alpha.com');
      assert.deepEqual([alphaRow?.active_serp_pins, alphaRow?.displaced_pins], [2, 0], 'Sticky displaced flag must clear when active Auth/Guest rank exists');
      const alphaDos = (await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=p3b1-alpha.com', headers: wsHeaders(ws.id) })).json();
      const alphaPin1 = alphaDos.ranked_pins.find((p) => p.pin_id === '997100000000000001');
      assert.deepEqual([alphaPin1?.is_displaced, alphaPin1?.best_rank, alphaDos.summary.displaced_pins_count], [false, 2, 0], 'Dossier must clear sticky is_displaced when active Guest rank exists');

      // Linkless bucket dossier returns HTTP 200 grouped by upload boards with organic_unlinked facts
      const dosRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=uploaded%20by%20user', headers: wsHeaders(ws.id) });
      assert.equal(dosRes.statusCode, 200);
      const dos = dosRes.json();
      assert.equal(dos.domain, 'uploaded by user');
      assert.deepEqual(
        [dos.summary.is_organic_vault, dos.summary.unique_urls, dos.summary.pins_per_url, dos.summary.upload_boards_count, dos.summary.total_pins],
        [true, 0, null, 2, 3]
      );
      assert.deepEqual([dos.age_info.age_status, dos.ad_info.ad_network, dos.ad_info.ads_txt_status], ['organic_unlinked', 'organic_unlinked', 'organic_unlinked']);
      assert.equal(dos.money_urls.length, 2, 'Linkless dossier must group pins into 2 upload boards');
      assert.ok(dos.money_urls.every((b) => b.is_upload_board === true && b.sample_url === null && ['Summer Recipes', 'Winter Bakes'].includes(b.board_name)));
    } finally {
      await app.close();
      invalidateWorkspaceCaches(ws.id);
    }
  });

  // Pillar 3B-2: Day-0 pre-rollup cold self-warming, deterministic verified ownership vs shared host, Fastify schema & 1:1 Dossier KPIs
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'p3b-p2-owners');
    invalidateWorkspaceCaches(ws.id);
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3B2 Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3b2 craft studio', 'p3b2-craft-studio') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    // Verified competitor profiles (profile_verified Day-0 + tracked pin-claimed owner + shared platform Etsy)
    const [profDay0] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, website_url, follower_count, monthly_reach, profile_views, last_synced_at, metadata)
      VALUES ('day0_prof_owner', 'Day0 Prof Owner', 'https://p3b2-day0prof.com', 90000, 180000, 320000, NOW(), ${jsonbParam(tx, { domain_verified: true })})
      RETURNING id;
    `;
    const [claimedComp] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, website_url, follower_count, monthly_reach, profile_views, last_synced_at, metadata)
      VALUES ('claimed_brand_biz', 'Claimed Brand Biz', 'https://p3b2-claimed.com', 120000, 250000, 500000, NOW(), ${jsonbParam(tx, { domain_verified: true })})
      RETURNING id;
    `;
    await tx`
      INSERT INTO public.competitor_profiles (username, display_name, website_url, follower_count, monthly_reach, profile_views, last_synced_at, metadata)
      VALUES ('etsy', 'Etsy', 'https://www.etsy.com', 5000000, 8000000, 9000000, NOW(), ${jsonbParam(tx, { domain_verified: true })});
    `;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${folder.id}, ${ws.id}, ${claimedComp.id}, TRUE);`;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at)
      VALUES ('creator_non_business', 'GL', 'personal_dom_owner', ${jsonbParam(tx, { handle: 'personal_dom_owner', is_personal_account: true })}, NOW() + INTERVAL '30 days');
    `;
    assert.ok(profDay0.id > 0);

    const claimedOfficial = { username: 'claimed_brand_biz', full_name: 'Claimed Brand Biz', follower_count: 120000 };
    const personalOfficial = { username: 'personal_dom_owner', full_name: 'Personal Dom Owner', follower_count: 3500 };
    const etsyOfficial = { username: 'etsy', full_name: 'Etsy', follower_count: 5000000 };
    const p2Pins = [
      { id: '997200000000000001', dom: 'p3b2-day0prof.com', url: '/guide-1', u: 'random_saver', s: 400, r: 1, meta: {} },
      { id: '997200000000000002', dom: 'p3b2-claimed.com', url: '/post-1', u: 'claimed_brand_biz', s: 300, r: 2, meta: { domain_official_user: claimedOfficial } },
      { id: '997200000000000003', dom: 'p3b2-claimed.com', url: '/post-2', u: 'heavy_curator', s: 4500, r: 3, meta: {} },
      { id: '997200000000000004', dom: 'p3b2-personal.com', url: '/diary', u: 'personal_dom_owner', s: 700, r: 4, meta: { domain_official_user: personalOfficial } },
      { id: '997200000000000005', dom: 'etsy.com', url: '/listing/123', u: 'etsy_seller_a', s: 1200, r: 5, meta: { domain_official_user: etsyOfficial } },
      { id: '997200000000000006', dom: 'p3b2-unverified.com', url: '/craft', u: 'p3b2_unverified', s: 900, r: 6, meta: {} }
    ];
    for (const p of p2Pins) {
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, creator_username, save_count, repin_count, is_hydrated, is_linkless, metadata)
        VALUES (${p.id}, ${`P3B2 ${p.id}`}, ${p.dom}, ${p.dom}, ${`https://${p.dom}${p.url}`}, ${p.u}, ${p.s}, 40, TRUE, FALSE, ${jsonbParam(tx, p.meta)});
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
        VALUES (${ws.id}, ${kw.id}, ${p.id}, ${p.r}, FALSE, NOW() - INTERVAL '3 days');
      `;
    }

    // 1. Day-0 pre-rollup cold cache self-warming must discover profile_verified & pin_official_user, excluding etsy.com
    const day0Res = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, allowBackgroundRefresh: false, limit: 50 });
    const [warmedDay0] = await tx`SELECT payload FROM public.trends_cache WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(ws.id)} AND expires_at > NOW();`;
    assert.ok(warmedDay0?.payload?.by_domain, 'Day-0 cold read must self-warm ws_domain_owners into trends_cache');
    assert.equal(warmedDay0.payload.by_domain['p3b2-day0prof.com']?.username, 'day0_prof_owner', 'Day-0 cold warm must include profile_verified owners before rollup exists');
    assert.equal(warmedDay0.payload.by_domain['p3b2-claimed.com']?.username, 'claimed_brand_biz');
    assert.equal(warmedDay0.payload.by_domain['etsy.com'], undefined, 'Shared host etsy.com must never enter ws_domain_owners');
    const day0ProfRow = day0Res.domains.find((d) => d.domain === 'p3b2-day0prof.com');
    assert.deepEqual([day0ProfRow?.official_owner_username, day0ProfRow?.official_owner_verified], ['day0_prof_owner', true]);

    // 2. Refresh rollup, then delete cache to test cold-cache self-warming on fast rollup path + Fastify DOMAINS_LIST_200_SCHEMA
    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id, throwOnError: true });
    await tx`DELETE FROM public.trends_cache WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(ws.id)};`;

    const app = makeTestApp({ sql: tx });
    try {
      const apiRes = await app.inject({ method: 'GET', url: '/api/domains?limit=50', headers: wsHeaders(ws.id) });
      assert.equal(apiRes.statusCode, 200);
      const apiBody = apiRes.json();

      const [reWarmed] = await tx`SELECT payload FROM public.trends_cache WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(ws.id)};`;
      assert.equal(reWarmed?.payload?.by_domain?.['p3b2-claimed.com']?.username, 'claimed_brand_biz', 'Fast rollup cold-cache miss must self-warm trends_cache');

      const claimedRow = apiBody.domains.find((d) => d.domain === 'p3b2-claimed.com');
      const persRow = apiBody.domains.find((d) => d.domain === 'p3b2-personal.com');
      const etsyRow = apiBody.domains.find((d) => d.domain === 'etsy.com');
      const unvRow = apiBody.domains.find((d) => d.domain === 'p3b2-unverified.com');

      // DOMAINS_LIST_200_SCHEMA must preserve all Phase 3B ownership & zero-404 status fields
      assert.deepEqual(
        [claimedRow?.official_owner_username, claimedRow?.official_owner_verified, claimedRow?.official_owner_is_tracked, claimedRow?.official_owner_is_personal, claimedRow?.is_shared_host],
        ['claimed_brand_biz', true, true, false, false]
      );
      assert.equal(claimedRow.sample_accounts[0], 'claimed_brand_biz', 'Verified owner must be prioritized at sample_accounts[0] ahead of higher-save curator');
      assert.ok(claimedRow.sample_accounts.includes('heavy_curator'), 'sample_accounts must preserve contributing curator handle');
      assert.equal(claimedRow.sample_accounts_meta, undefined, 'Track 2 retires heavy per-row sample_accounts_meta hydration from leaderboard list');

      assert.deepEqual([persRow?.official_owner_username, persRow?.official_owner_is_tracked, persRow?.official_owner_is_personal], ['personal_dom_owner', false, true]);
      assert.deepEqual([etsyRow?.is_shared_host, etsyRow?.official_owner_verified, etsyRow?.official_owner_username], [true, false, null]);
      assert.deepEqual([unvRow?.is_shared_host, unvRow?.official_owner_verified, unvRow?.official_owner_username], [false, false, null]);

      // 3. Dossier surfaces: deterministic roles, zero-404 flags & 1:1 Header KPI reconciliation
      const dosRes = await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=p3b2-claimed.com', headers: wsHeaders(ws.id) });
      assert.equal(dosRes.statusCode, 200);
      assert.ok(Buffer.byteLength(dosRes.body, 'utf8') < 65 * 1024, 'PG16 Domain Dossier must stay < 65 KB');
      const dosClaimed = dosRes.json();
      assert.deepEqual([dosClaimed.official_owner_username, dosClaimed.official_owner_verified, dosClaimed.official_owner_is_tracked, dosClaimed.official_owner_is_personal], ['claimed_brand_biz', true, true, false]);
      const accOwn = dosClaimed.accounts.find((a) => a.username === 'claimed_brand_biz');
      const accCur = dosClaimed.accounts.find((a) => a.username === 'heavy_curator');
      assert.deepEqual([accOwn?.role_label, accOwn?.is_official_owner, accOwn?.is_tracked_in_workspace], ['Verified Owner · Claimed', true, true]);
      assert.deepEqual([accCur?.role_label, accCur?.is_official_owner, accCur?.is_tracked_in_workspace], ['Contributing Creator', false, false]);
      const pinOwn = dosClaimed.ranked_pins.find((p) => p.creator_username === 'claimed_brand_biz');
      const pinCur = dosClaimed.ranked_pins.find((p) => p.creator_username === 'heavy_curator');
      assert.deepEqual([pinOwn?.creator_is_tracked_in_workspace, pinCur?.creator_is_tracked_in_workspace], [true, false]);
      assert.ok(pinOwn?.detected_angle && pinOwn?.intent_tag && pinOwn?.badge_color);
      assert.equal(dosClaimed.summary.total_gains_5d, undefined);
      assert.equal(dosClaimed.money_urls.every((u) => u.pins === undefined && Array.isArray(u.pin_ids)), true);
      assert.ok(dosClaimed.money_urls.some((u) => u.pin_ids.includes(pinOwn.pin_id)));
      assert.equal(dosClaimed.keyword_monopoly.every((k) => k.slots === undefined && k.slots_detail === undefined && k.top_slot_attribution === undefined && Array.isArray(k.slot_refs)), true);
      assert.ok(dosClaimed.keyword_monopoly.some((k) => k.slot_refs.some((s) => s.pin_id === pinOwn.pin_id)));

      // Exact 1:1 Header KPI reconciliation with inner Hub tabs
      assert.equal(dosClaimed.summary.total_pins, dosClaimed.ranked_pins.length);
      assert.equal(dosClaimed.summary.unique_urls, dosClaimed.money_urls.length);
      assert.equal(dosClaimed.summary.ranked_keywords_count, dosClaimed.keyword_monopoly.length);
      assert.equal(dosClaimed.summary.accounts_count, dosClaimed.accounts.length);
      assert.equal(dosClaimed.summary.total_saves, dosClaimed.ranked_pins.reduce((sum, p) => sum + Number(p.saves || 0), 0));
      assert.equal(dosClaimed.summary.pins_per_url, Number((dosClaimed.summary.total_pins / dosClaimed.summary.unique_urls).toFixed(2)));

      const dosUnv = (await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=p3b2-unverified.com', headers: wsHeaders(ws.id) })).json();
      assert.equal(dosUnv.official_owner_verified, false);
      assert.equal(dosUnv.accounts[0]?.role_label, 'Contributing Creator', 'Unverified creator matching domain substring must never be promoted to owner');

      const dosEtsy = (await app.inject({ method: 'GET', url: '/api/domains/dossier?domain=etsy.com', headers: wsHeaders(ws.id) })).json();
      assert.deepEqual([dosEtsy.is_shared_host, dosEtsy.official_owner_verified, dosEtsy.official_owner_username], [true, false, null]);
    } finally {
      await app.close();
      invalidateWorkspaceCaches(ws.id);
    }
  });

  // Pillar 3B-3: Zero-DDL -1 velocity sentinel across all 5 readers, independent AND/OR filters + legacy compat, limit=10000 & >200 cache bypass
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'p3b-p3-velocity');
    invalidateWorkspaceCaches(ws.id);
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3B3 Vel Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3b3 velocity crafts', 'p3b3-velocity-crafts') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const [pDay1, pZero, pRocket] = ['997300000000000001', '997300000000000002', '997300000000000003'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, creator_username, save_count, repin_count, is_hydrated, is_linkless, daily_save_velocity, first_discovered_at, last_scraped_at)
      VALUES
        (${pDay1}, 'Day1 Unmeasured', 'p3b3-day1.com', 'p3b3-day1.com', 'https://p3b3-day1.com/a', 'vel_u1', 25000, 100, TRUE, FALSE, NULL, NOW(), NOW()),
        (${pZero}, 'Flat Zero', 'p3b3-flat0.com', 'p3b3-flat0.com', 'https://p3b3-flat0.com/a', 'vel_u2', 600, 20, TRUE, FALSE, 0, NOW() - INTERVAL '5 days', NOW()),
        (${pRocket}, 'Rocket Vel', 'p3b3-rocket.com', 'p3b3-rocket.com', 'https://p3b3-rocket.com/a', 'vel_u3', 1200, 80, TRUE, FALSE, 50, NOW() - INTERVAL '5 days', NOW());
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
      VALUES
        (${ws.id}, ${kw.id}, ${pDay1}, 1, FALSE, NOW()),
        (${ws.id}, ${kw.id}, ${pZero}, 2, FALSE, NOW() - INTERVAL '5 days'),
        (${ws.id}, ${kw.id}, ${pRocket}, 3, FALSE, NOW() - INTERVAL '5 days');
    `;
    // Post-anchor daily snapshots: Day1 has single today snapshot (unmeasured -> -1 -> null); Flat0 has 600 -> 600 (measured 0); Rocket has 1000 -> 1200 over 4d (measured 50)
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 25000, 100),
        (${pZero}, (NOW() AT TIME ZONE 'UTC')::date - 4, TRUE, 600, 20),
        (${pZero}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 600, 20),
        (${pRocket}, (NOW() AT TIME ZONE 'UTC')::date - 4, TRUE, 1000, 40),
        (${pRocket}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 1200, 80);
    `;

    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id, throwOnError: true });

    // Raw DB check: -1 sentinel for unmeasured Day-1 vs 0 for measured flat vs 50 for rocket
    const rawRollup = await tx`
      SELECT domain, daily_saves_velocity::float8 AS dsv, avg_velocity::float8 AS av
      FROM public.domain_intelligence_rollup
      WHERE workspace_id = ${ws.id}
      ORDER BY domain ASC;
    `;
    const byDom = Object.fromEntries(rawRollup.map((r) => [r.domain, [r.dsv, r.av]]));
    assert.deepEqual(byDom['p3b3-day1.com'], [-1, -1], 'Unmeasured Day-1 rollup must store -1 sentinel');
    assert.deepEqual(byDom['p3b3-flat0.com'], [0, 0], 'Measured flat-0 rollup must store 0');
    assert.ok(byDom['p3b3-rocket.com'][0] >= 50, 'Measured rising rollup must store positive velocity');

    // Reader 1: Leaderboard Fast & Live (NULLS LAST sorting + sentinel normalization)
    const fastRes = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, sortBy: 'velocity', allowBackgroundRefresh: false });
    await tx`DELETE FROM public.domain_intelligence_rollup WHERE workspace_id = ${ws.id};`;
    const liveRes = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, sortBy: 'velocity', allowBackgroundRefresh: false });
    for (const [label, res] of [['fast', fastRes], ['live', liveRes]]) {
      assert.deepEqual(res.domains.map((d) => d.domain), ['p3b3-rocket.com', 'p3b3-flat0.com', 'p3b3-day1.com'], `${label} sortBy=velocity must place unmeasured NULLS LAST`);
      assert.equal(res.domains[1].daily_saves_velocity, 0, `${label} measured 0 must remain 0`);
      assert.equal(res.domains[2].daily_saves_velocity, null, `${label} -1 sentinel must normalize to null`);
      assert.equal(res.domains[2].avg_velocity, null, `${label} -1 avg_velocity must normalize to null`);
    }
    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id, throwOnError: true });

    // Reader 2: Pin Dossier domain_summary
    const { pin: pinDay1Row } = await loadPinMasterAndDomainSummary(tx, pDay1, ws.id);
    const { pin: pinZeroRow } = await loadPinMasterAndDomainSummary(tx, pZero, ws.id);
    const sumDay1 = buildDomainSummaryPayload({ pin: pinDay1Row });
    const sumZero = buildDomainSummaryPayload({ pin: pinZeroRow });
    assert.deepEqual([sumDay1.daily_saves_velocity, sumDay1.avg_velocity], [null, null], 'Pin dossier must normalize -1 to null');
    assert.deepEqual([sumZero.daily_saves_velocity, sumZero.avg_velocity], [0, 0], 'Pin dossier must preserve measured 0');

    // Reader 3: Watchlist
    await upsertWatchlistItem(tx, { workspaceId: ws.id, entityType: 'domain', entityKey: 'p3b3-day1.com' });
    await upsertWatchlistItem(tx, { workspaceId: ws.id, entityType: 'domain', entityKey: 'p3b3-flat0.com' });
    const wl = await listWatchlist(tx, { workspaceId: ws.id, entityType: 'domain' });
    const wlDay1 = wl.items.find((i) => i.entity_key === 'p3b3-day1.com');
    const wlZero = wl.items.find((i) => i.entity_key === 'p3b3-flat0.com');
    assert.equal(wlDay1?.domain_daily_saves_velocity, null, 'Watchlist must normalize -1 to null');
    assert.equal(wlZero?.domain_daily_saves_velocity, 0, 'Watchlist must preserve measured 0');

    // Reader 4: Campaign-Pinned Domains
    await pinDomainToFolder(tx, folder.id, 'p3b3-day1.com', '', { workspaceId: ws.id });
    await pinDomainToFolder(tx, folder.id, 'p3b3-flat0.com', '', { workspaceId: ws.id });
    const pinned = await listFolderPinnedDomains(tx, folder.id, { workspaceId: ws.id });
    assert.equal(pinned.find((d) => d.domain === 'p3b3-day1.com')?.avg_velocity, null, 'Campaign-pinned domains must normalize -1 to null');
    assert.equal(pinned.find((d) => d.domain === 'p3b3-flat0.com')?.avg_velocity, 0, 'Campaign-pinned domains must preserve measured 0');

    // Reader 5: Cmd+K Autocomplete
    const ac = await searchMultiEntityAutocomplete(tx, { query: 'p3b3-', workspaceId: ws.id, types: 'domains', limit: 10, forceRefresh: true });
    const acDay1 = ac.entities.domains.find((d) => d.domain === 'p3b3-day1.com');
    const acZero = ac.entities.domains.find((d) => d.domain === 'p3b3-flat0.com');
    assert.equal(acDay1?.avg_velocity, null, 'Cmd+K autocomplete must normalize -1 to null');
    assert.equal(acZero?.avg_velocity, 0, 'Cmd+K autocomplete must preserve measured 0');

    // Independent saves_filter + velocity_filter symmetric AND/OR + legacy saves_filter=vel_20 + limit=10000 & >200 cache bypass
    const app = makeTestApp({ sql: tx });
    try {
      const andRes = (await app.inject({ method: 'GET', url: '/api/domains?saves_filter=ge_10k&velocity_filter=vel_20&logic_mode=and', headers: wsHeaders(ws.id) })).json();
      assert.deepEqual(andRes.domains.map((d) => d.domain), [], 'AND(ge_10k, vel_20) must return 0 rows');

      const orRes = (await app.inject({ method: 'GET', url: '/api/domains?saves_filter=ge_10k&velocity_filter=vel_20&logic_mode=or', headers: wsHeaders(ws.id) })).json();
      assert.deepEqual(orRes.domains.map((d) => d.domain).sort(), ['p3b3-day1.com', 'p3b3-rocket.com'], 'OR(ge_10k, vel_20) must return day1 + rocket');

      const legRes = (await app.inject({ method: 'GET', url: '/api/domains?saves_filter=vel_20', headers: wsHeaders(ws.id) })).json();
      assert.deepEqual(legRes.domains.map((d) => d.domain), ['p3b3-rocket.com'], 'Legacy saves_filter=vel_20 must route to velocity_filter');

      domainIntelligenceCache.invalidateWorkspace(ws.id);
      const nonExp = await app.inject({ method: 'GET', url: '/api/domains?limit=10000', headers: wsHeaders(ws.id) });
      assert.equal(nonExp.statusCode, 200);
      assert.equal(nonExp.json().limit, 200, 'non-export limit=10000 must clamp to 200 (PR #32 P2-15)');

      const exp1 = await app.inject({ method: 'GET', url: '/api/domains?limit=10000&for_export=true', headers: wsHeaders(ws.id) });
      assert.equal(exp1.statusCode, 200);
      assert.equal(exp1.json().limit, 2000, 'for_export limit=10000 must clamp to 2000 (PR #32 P2-15)');
      assert.match(String(exp1.headers['cache-control'] || ''), /no-store|max-age=0/i, 'export must disable HTTP response caching');

      // Mutate total_saves directly in rollup and re-query export to prove export bypasses domainIntelligenceCache
      await tx`UPDATE public.domain_intelligence_rollup SET total_saves = 99999 WHERE workspace_id = ${ws.id} AND domain = 'p3b3-rocket.com';`;
      const exp2 = (await app.inject({ method: 'GET', url: '/api/domains?limit=10000&for_export=true', headers: wsHeaders(ws.id) })).json();
      assert.equal(exp2.domains.find((d) => d.domain === 'p3b3-rocket.com')?.total_saves, 99999, 'for_export must bypass in-memory domainIntelligenceCache');
    } finally {
      await app.close();
      invalidateWorkspaceCaches(ws.id);
    }
  });

  // Pillars 3B-4 & 3B-5: Enrichment resilience, unified 24h cooldowns & jitter-proof PG16 EXPLAIN SLAs
  const perfMetrics = await runPhase3bEnrichmentAndPerfPg16Tests(sql);
  return perfMetrics;
}
