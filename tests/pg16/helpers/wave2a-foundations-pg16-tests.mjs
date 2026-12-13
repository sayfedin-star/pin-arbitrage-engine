/**
 * tests/pg16/helpers/wave2a-foundations-pg16-tests.mjs
 *
 * Dedicated Wave 2.0-A Real PostgreSQL 16.16 Integration & Planner SLA Suite (< 450 LOC, 0 node:fs):
 *  1. Two-Tier Loop-Safe Upsert De-Amplification (0 burst writes across 7 tables) & Zero Infinite Re-Crawl Loops
 *  2. Canonical /api/workspaces/settings Contract, Non-Clobbering Partial PATCH, Zero-Secret Leakage & /api/newborn/settings 404
 *  3. Functional GIN Visual-Annotation Tag Filtering (idx_ump_visual_annotations_tags_gin <3ms/<1ms) & Taxonomy Non-Regression
 *  4. <15ms Inverted Domain Eligibility & Pre-Aggregated listCompetitors (0 UMP Seq Scan), 404/410 Sync Accuracy, Dismissal Parity & Bulk Enrollment
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { buildWorkspaceCookieAad, encryptSecret } from '../../../src/lib/secret-crypto.mjs';
import { _resetCacheEpochsForTest } from '../../../src/lib/cache-registry.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { syncPinAcrossAllFourPillars } from '../../../src/modules/pins/four-pillar-sync.mjs';
import { recheckPinAnnotationsZeroCookie } from '../../../src/modules/pins/annotations-recheck.mjs';
import { upsertCandidateGraphEdges } from '../../../src/modules/related-pins/graph-writer.mjs';
import { fetchAndCacheDomainAge } from '../../../src/modules/domains/whois-resolver.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../../src/modules/domains/ad-network-fetcher.mjs';
import { queryDomainsWithDossierSet, queryAllowedDomainsInWorkspace } from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import { setTrendsCacheEntry, setInterestTaxonomyCacheEntry, setInterestTaxonomyCacheBatch } from '../../../src/modules/keywords/trends-cache.mjs';
import { getCampaignTaxonomyPins } from '../../../src/modules/keywords/campaign-taxonomy-service.mjs';
import { ensureFolderKeywordsLinkedTx } from '../../../src/modules/keywords/campaign-enrollment.mjs';
import { listNewbornCandidates } from '../../../src/modules/newborn/queries-candidates.mjs';
import { listCompetitors } from '../../../src/modules/creators/competitors-crud.mjs';
import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { upsertCreatorProfileMetricsBatch, countDueCreatorMetricsTargets } from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { TEST_API_KEY, makeTestApp } from '../../helpers/mock-harness.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave2a_foundations_rollback__');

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

async function createTestWs(tx, slug, extractionTargets = {}, pinGraphRules = {}) {
  const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`Wave2A ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;`;
  await tx`INSERT INTO public.workspace_settings (workspace_id, extraction_targets, pin_graph_rules) VALUES (${ws.id}, ${jsonbParam(tx, extractionTargets)}, ${jsonbParam(tx, pinGraphRules)});`;
  return ws;
}

function createExplainRecorder(tx, captured) {
  return new Proxy(tx, {
    apply(target, thisArg, args) {
      const pending = Reflect.apply(target, thisArg, args);
      const isTpl = Array.isArray(args[0]) && Object.hasOwn(args[0], 'raw');
      if (!isTpl || !pending || typeof pending.then !== 'function') return pending;
      const origThen = pending.then.bind(pending);
      let recorded = false;
      Object.defineProperty(pending, 'then', {
        value(onFulfilled, onRejected) {
          if (!recorded) { recorded = true; captured.push({ strings: args[0], values: args.slice(1) }); }
          return origThen(onFulfilled, onRejected);
        },
        configurable: true, enumerable: false, writable: true
      });
      return pending;
    }
  });
}

function createDomainCacheMissRaceProxy(tx) {
  return new Proxy(tx, {
    apply(target, thisArg, args) {
      const firstStr = Array.isArray(args[0]) ? String(args[0].join(' ')) : '';
      if (/SELECT[\s\S]*FROM\s+domain_facts\s+WHERE\s+domain\s*=/i.test(firstStr) && !/INSERT\s+INTO\s+domain_facts/i.test(firstStr)) {
        return Promise.resolve([]);
      }
      return Reflect.apply(target, thisArg, args);
    }
  });
}

async function explainCaptured(tx, entry) {
  const head = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\n${entry.strings[0]}`;
  const expTpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
  const planRows = await tx(expTpl, ...entry.values);
  const root = planRows?.[0]?.['QUERY PLAN']?.[0] || {};
  return { execMs: Number(root['Execution Time'] ?? 999), plan: root.Plan || {}, jit: root.JIT };
}

async function measureBaseline10kMs(tx) {
  await tx`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT COUNT(*), SUM(g::bigint) FROM generate_series(1, 10000) g;`;
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const r = await tx`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT COUNT(*), SUM(g::bigint) FROM generate_series(1, 10000) g;`;
    const ms = Number(r?.[0]?.['QUERY PLAN']?.[0]?.['Execution Time'] ?? 999);
    if (ms < best) best = ms;
  }
  return best;
}

function walkPlanNodes(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const child of (Array.isArray(node.Plans) ? node.Plans : [])) walkPlanNodes(child, visit);
}

export async function runWave2aFoundationsPg16Tests(sql) {
  await sql`VACUUM public.universal_master_pins, public.keyword_serp_positions, public.workspace_newborn_pins;`;
  // 1. Two-Tier Loop-Safe Upsert De-Amplification (7 tables) & Zero Infinite Re-Crawl Loops
  await withRolledBackTx(sql, async (tx) => {
    _resetCacheEpochsForTest();
    const ws = await createTestWs(tx, 'w2a-upsert-ws', {
      taxonomy_refresh_days: 7, taxonomy_annotation_cooldown_days: 60, taxonomy_unmapped_retry_days: 30, taxonomy_min_annotation_pins: 1
    });
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W2A Due Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('wave2a sourdough', 'wave2a-sourdough') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const [pinId, seedId, candId, domain, creator] = ['998200000000000001', '998200000000000002', '998200000000000003', 'wave2a-due-domain.com', 'wave2a_due_chef'];
    const pinPayload = {
      pin_id: pinId, title: 'Wave2A Artisanal Loaf', description: 'Crisp crust', alt_text: 'Loaf',
      domain, clean_domain: domain, destination_url: `https://${domain}/loaf`,
      image_url: 'https://i.pinimg.com/736x/ab/cd/ef/w2a1.jpg', dominant_color: '#aabbcc',
      creator_username: creator, pinner_username: creator, origin_creator_username: creator,
      board_id: '88001', board_name: 'Bread', board_slug: 'bread', board_url: `/${creator}/bread/`,
      save_count: 420, repin_count: 85, has_explicit_repins: true, comment_count: 4, share_count: 2, reaction_count: 9,
      is_hydrated: true, visual_annotations: ['Wave2A Herb Butter'],
      created_at_pinterest: '2026-08-01T00:00:00.000Z', upload_provenance: 'ORGANIC_WEB', creation_method: 'organic_web',
      was_live_scraped: true, keyword_id: kw.id, workspace_id: ws.id, rank_position: 2
    };
    await ingestPinsBatch(tx, [pinPayload, { ...pinPayload, pin_id: seedId, keyword_id: null, rank_position: null }], { inTransaction: true });
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${seedId}, 'W2A Seed', NOW());`;
    const edgePayload = [{
      seed_pin_id: seedId, candidate_pin_id: candId, title: 'Related Brioche Loaf',
      image_url: 'https://i.pinimg.com/736x/11/22/33/brioche.jpg', dominant_color: '#ccbbaa',
      aspect_ratio: 0.67, saves: 310, repins: 40, domain, destination_url: `https://${domain}/brioche`,
      is_product: false, ocr_text: 'Brioche', pin_created_at: '2026-08-10T00:00:00.000Z', age_days: 15,
      daily_velocity: 12, provenance_engine: 'P2P_TWO_TOWER', individual_prod_score: 0.8,
      recgpt_transition_score: 0.7, sequence_role: 'DIRECT_MATCH', is_video: false,
      creator_username: creator, creator_name: 'Wave2A Chef'
    }];
    await upsertCandidateGraphEdges(tx, edgePayload, { mode: 'deep' });

    const creatorMetric = {
      username: creator, display_name: 'Wave2A Chef', avatar_url: 'https://i.pinimg.com/avatars/w2a.jpg',
      bio: 'Breads', website_url: `https://${domain}`, monthly_reach: 250000, delta_reach_24h: 1200, reach_delta_7d: 8400,
      profile_views: 400000, delta_views_24h: 2000, views_delta_7d: 14000, total_pins: 180, delta_pins_24h: 2, pins_delta_7d: 10,
      total_boards: 12, delta_boards_24h: 0, boards_delta_7d: 1, follower_count: 9500, following_count: 120, activity_status: 'active'
    };
    await upsertCreatorProfileMetricsBatch(tx, [creatorMetric]);
    const [cpRow] = await tx`SELECT id FROM public.competitor_profiles WHERE username = ${creator};`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${folder.id}, ${ws.id}, ${cpRow.id}, TRUE);`;
    await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws.id}, ${domain});`;
    await tx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain, refreshed_at) VALUES (${ws.id}, ${domain}, NOW());`;

    const whoisFn = async () => ({ created: '2019-05-01T00:00:00.000Z', updated: '2025-05-01T00:00:00.000Z', expires: '2028-05-01T00:00:00.000Z', source: 'rdap' });
    const adsFn = async () => ({ ok: true, status: 'resolved', content: 'mediavine.com, 12345, DIRECT, f08c47fec0942fa0\n' });
    await fetchAndCacheDomainAge(tx, domain, { workspaceId: ws.id, resolveDatesFn: whoisFn });
    await fetchAndCacheDomainAdNetwork(tx, domain, { workspaceId: ws.id, fetchAdsTxtFn: adsFn });
    await setTrendsCacheEntry(tx, { cacheKind: 'growing_trends', country: 'US', filterKey: 'w2a-food', payload: { items: ['loaf'] }, ttlSeconds: 21600 });
    await setInterestTaxonomyCacheEntry(tx, 'wave2a-sourdough', { mapped: true, interest_id: '9101', name: 'Wave2A Sourdough', search_volume: 50000, fetched_at: '2026-12-01T00:00:00Z' });
    await setInterestTaxonomyCacheBatch(tx, [{ slug: 'wave2a-herb-butter', payload: { mapped: true, interest_id: '9102', name: 'Wave2A Herb Butter', search_volume: 20000, checked_at: '2026-12-01T00:00:00Z' } }]);

    // Backdate 30s (inside 2m domain_facts & 15m crawler/taxonomy debounce windows)
    await tx`UPDATE public.universal_master_pins SET last_scraped_at = NOW() - INTERVAL '30 seconds', updated_at = NOW() - INTERVAL '30 seconds' WHERE pin_id = ${pinId};`;
    await tx`UPDATE public.pins_daily_metrics SET updated_at = NOW() - INTERVAL '30 seconds' WHERE pin_id = ${pinId};`;
    await tx`UPDATE public.keyword_serp_positions SET crawled_at = NOW() - INTERVAL '30 seconds', updated_at = NOW() - INTERVAL '30 seconds' WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pinId};`;
    await tx`UPDATE public.candidate_graph_nodes SET extracted_at = NOW() - INTERVAL '30 seconds' WHERE seed_pin_id = ${seedId} AND candidate_pin_id = ${candId};`;
    await tx`UPDATE public.competitor_profiles SET last_synced_at = NOW() - INTERVAL '30 seconds', updated_at = NOW() - INTERVAL '30 seconds' WHERE id = ${cpRow.id};`;
    await tx`UPDATE public.domain_facts SET whois_checked_at = NOW() - INTERVAL '30 seconds', ads_checked_at = NOW() - INTERVAL '30 seconds', updated_at = NOW() - INTERVAL '30 seconds' WHERE domain = ${domain};`;
    await tx`UPDATE public.trends_cache SET updated_at = NOW() - INTERVAL '30 seconds' WHERE filter_key IN ('w2a-food', 'wave2a-sourdough', 'wave2a-herb-butter');`;

    const snapState = async () => ({
      u: (await tx`SELECT ctid::text AS ctid, last_scraped_at::text AS ts FROM public.universal_master_pins WHERE pin_id = ${pinId};`)[0],
      d: (await tx`SELECT ctid::text AS ctid, updated_at::text AS ts FROM public.pins_daily_metrics WHERE pin_id = ${pinId};`)[0],
      k: (await tx`SELECT ctid::text AS ctid, crawled_at::text AS ts FROM public.keyword_serp_positions WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pinId};`)[0],
      g: (await tx`SELECT ctid::text AS ctid, extracted_at::text AS ts FROM public.candidate_graph_nodes WHERE seed_pin_id = ${seedId} AND candidate_pin_id = ${candId};`)[0],
      c: (await tx`SELECT ctid::text AS ctid, last_synced_at::text AS ts FROM public.competitor_profiles WHERE id = ${cpRow.id};`)[0],
      cs: (await tx`SELECT ctid::text AS ctid FROM public.competitor_history_snapshots WHERE competitor_id = ${cpRow.id};`)[0],
      df: (await tx`SELECT ctid::text AS ctid, whois_checked_at::text AS wts, ads_checked_at::text AS ats FROM public.domain_facts WHERE domain = ${domain};`)[0],
      tc: await tx`SELECT filter_key, ctid::text AS ctid, updated_at::text AS ts, expires_at::text AS exp FROM public.trends_cache WHERE filter_key IN ('w2a-food', 'wave2a-sourdough', 'wave2a-herb-butter') ORDER BY filter_key ASC;`
    });
    const beforeBurst = await snapState();

    // Tier 1: Identical burst upserts within debounce window (including racing cache-miss SQL path on domain_facts & transient timestamps on taxonomy)
    await ingestPinsBatch(tx, [pinPayload], { inTransaction: true });
    await upsertCandidateGraphEdges(tx, edgePayload, { mode: 'deep' });
    await upsertCandidateGraphEdges(tx, edgePayload, { mode: 'quick' });
    await upsertCreatorProfileMetricsBatch(tx, [creatorMetric]);
    await fetchAndCacheDomainAge(tx, domain, { workspaceId: ws.id, resolveDatesFn: whoisFn });
    await fetchAndCacheDomainAdNetwork(tx, domain, { workspaceId: ws.id, fetchAdsTxtFn: adsFn });
    const raceTx = createDomainCacheMissRaceProxy(tx);
    await fetchAndCacheDomainAge(raceTx, domain, { workspaceId: ws.id, resolveDatesFn: whoisFn });
    await fetchAndCacheDomainAdNetwork(raceTx, domain, { workspaceId: ws.id, fetchAdsTxtFn: adsFn });
    await setTrendsCacheEntry(tx, { cacheKind: 'growing_trends', country: 'US', filterKey: 'w2a-food', payload: { items: ['loaf'] }, ttlSeconds: 21600 });
    await setInterestTaxonomyCacheEntry(tx, 'wave2a-sourdough', { mapped: true, interest_id: '9101', name: 'Wave2A Sourdough', search_volume: 50000, fetched_at: '2026-12-12T12:00:00Z' });
    await setInterestTaxonomyCacheBatch(tx, [{ slug: 'wave2a-herb-butter', payload: { mapped: true, interest_id: '9102', name: 'Wave2A Herb Butter', search_volume: 20000, checked_at: '2026-12-12T12:00:00Z' } }]);
    assert.deepEqual(await snapState(), beforeBurst, 'Identical burst upserts within debounce window must perform 0 redundant writes across all 7 tables');

    // Tier 2: Aged past due windows -> unchanged business metrics DO advance freshness timestamps and flip due-probes true -> false
    await tx`UPDATE public.universal_master_pins SET last_scraped_at = NOW() - INTERVAL '2 hours' WHERE pin_id = ${pinId};`;
    await tx`UPDATE public.keyword_serp_positions SET crawled_at = NOW() - INTERVAL '2 hours' WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pinId};`;
    await ingestPinsBatch(tx, [pinPayload], { inTransaction: true });
    const [umpAdv] = await tx`SELECT (last_scraped_at = NOW()) AS ump_now FROM public.universal_master_pins WHERE pin_id = ${pinId};`;
    const [kspAdv] = await tx`SELECT (crawled_at = NOW()) AS ksp_now FROM public.keyword_serp_positions WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pinId};`;
    const [pdmUnch] = await tx`SELECT ctid::text AS ctid FROM public.pins_daily_metrics WHERE pin_id = ${pinId};`;
    assert.deepEqual([umpAdv.ump_now, kspAdv.ksp_now, pdmUnch.ctid], [true, true, beforeBurst.d.ctid]);

    assert.equal((await probeCreatorsDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due, false);
    await tx`UPDATE public.competitor_profiles SET last_synced_at = NOW() - INTERVAL '25 hours' WHERE id = ${cpRow.id};`;
    assert.equal((await probeCreatorsDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due, true);
    await upsertCreatorProfileMetricsBatch(tx, [creatorMetric]);
    assert.equal((await tx`SELECT (last_synced_at = NOW()) AS ok FROM public.competitor_profiles WHERE id = ${cpRow.id};`)[0].ok, true);
    assert.equal((await probeCreatorsDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due, false);

    await tx`
      UPDATE public.domain_facts
      SET domain_created_at = NULL, age_days = NULL, age_years = NULL, lookup_source = NULL,
          lookup_status = 'failed', age_status = 'failed', whois_checked_at = NOW() - INTERVAL '31 days',
          ad_network = 'protected', ads_txt_status = 'protected', ads_checked_at = NOW() - INTERVAL '15 days', updated_at = NOW() - INTERVAL '31 days'
      WHERE domain = ${domain};
    `;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due, true);
    await fetchAndCacheDomainAge(tx, domain, { workspaceId: ws.id, resolveDatesFn: async () => ({ created: null }) });
    await fetchAndCacheDomainAdNetwork(tx, domain, { workspaceId: ws.id, fetchAdsTxtFn: async () => ({ ok: false, status: 'protected', content: '' }) });
    const [dfAdv] = await tx`SELECT (whois_checked_at = NOW()) AS w_now, (ads_checked_at = NOW()) AS a_now FROM public.domain_facts WHERE domain = ${domain};`;
    assert.deepEqual([dfAdv.w_now, dfAdv.a_now, (await probeDomainsDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due], [true, true, false]);

    assert.equal((await probeTaxonomyDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due, false);
    await tx`UPDATE public.trends_cache SET updated_at = NOW() - INTERVAL '20 minutes' WHERE filter_key = 'w2a-food';`;
    await tx`UPDATE public.trends_cache SET updated_at = NOW() - INTERVAL '10 days' WHERE filter_key = 'wave2a-sourdough';`;
    await tx`UPDATE public.trends_cache SET updated_at = NOW() - INTERVAL '70 days' WHERE filter_key = 'wave2a-herb-butter';`;
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due, true);
    await setTrendsCacheEntry(tx, { cacheKind: 'growing_trends', country: 'US', filterKey: 'w2a-food', payload: { items: ['loaf'] }, ttlSeconds: 21600 });
    await setInterestTaxonomyCacheEntry(tx, 'wave2a-sourdough', { mapped: true, interest_id: '9101', name: 'Wave2A Sourdough', search_volume: 50000 });
    await setInterestTaxonomyCacheBatch(tx, [{ slug: 'wave2a-herb-butter', payload: { mapped: true, interest_id: '9102', name: 'Wave2A Herb Butter', search_volume: 20000 } }]);
    const tcAdv = await tx`SELECT filter_key, (updated_at = NOW()) AS u_now, expires_at::text AS exp FROM public.trends_cache WHERE filter_key IN ('w2a-food', 'wave2a-sourdough', 'wave2a-herb-butter') ORDER BY filter_key ASC;`;
    assert.deepEqual(tcAdv.map((r) => r.u_now), [true, true, true]);
    assert.equal(tcAdv.find((r) => r.filter_key === 'wave2a-sourdough').exp, beforeBurst.tc.find((r) => r.filter_key === 'wave2a-sourdough').exp);
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: ws.id, folderId: folder.id })).has_due, false);
  });

  // 2. Canonical Workspace Settings Contract, Partial Non-Clobbering PATCH & Zero-Secret Leakage
  await withRolledBackTx(sql, async (tx) => {
    const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const rawCookie = '_pinterest_sess=Wave2AVaultSuperSecret99887766; _auth=1;';
    const ws = await createTestWs(tx, 'w2a-settings-ws', {
      taxonomy_refresh_days: 14, empty_annotation_retry_days: 10, default_capsule_mode: 'raw_capsule',
      search: { enabled: true, target_pins: 450 }, boards: { enabled: true, max_boards: 9, target_pins_per_board: 80 }
    }, {
      auto_trigger_enabled: true, min_saves: 400, min_repins: 1800, max_pin_age_days: 60,
      match_mode: 'all', linkless_only: true, max_pages: 40, seed_dedup_days: 21, engine_mode: 'seo_pure'
    });
    const encBlob = encryptSecret(rawCookie, { aad: buildWorkspaceCookieAad(ws.id), env: { COOKIE_ENCRYPTION_KEY: encKey } });
    await tx`
      UPDATE public.workspace_settings
      SET pinterest_cookie_enc = ${encBlob}, cookie_health = 'valid', newborn_settings = ${jsonbParam(tx, { sentinel_raw_nb: 'NEVER_EXPOSE_RAW_NB_COL' })}
      WHERE workspace_id = ${ws.id};
    `;
    const hdr = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(ws.id), 'content-type': 'application/json' };
    const app = makeTestApp({ sql: tx, env: { COOKIE_ENCRYPTION_KEY: encKey } });
    try {
      const assertCleanWire = (rawText, json) => {
        for (const forbidden of ['"pinterest_cookie_enc"', 'Wave2AVaultSuperSecret99887766', encBlob, '"newborn_settings"', 'NEVER_EXPOSE_RAW_NB_COL']) {
          assert.equal(rawText.includes(forbidden), false, `Settings wire leaked ${forbidden}`);
        }
        for (const key of ['schedule', 'cookie_status', 'related_pins_status', 'surfaces_catalog', 'valid_upload_provenance', 'l1_interests_catalog', 'supported_trend_types', 'supported_countries']) {
          assert.ok(json[key] !== undefined && json[key] !== null, `Missing canonical settings key ${key}`);
        }
        assert.deepEqual([json.cookie_status.has_cookie, json.cookie_status.preview, json.cookie_status.cookie_health], [true, '[CONFIGURED]', 'valid']);
      };
      const g1 = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: hdr });
      assert.equal(g1.statusCode, 200, g1.body);
      assertCleanWire(g1.body, g1.json());

      const p1 = await app.inject({
        method: 'PATCH', url: '/api/workspaces/settings', headers: hdr,
        payload: { extraction_targets: { search: { enabled: true, target_pins: 650 } }, pin_graph_rules: { min_saves: 750 } }
      });
      assert.equal(p1.statusCode, 200, p1.body);
      const p1Json = p1.json();
      assertCleanWire(p1.body, p1Json);
      assert.deepEqual([
        p1Json.settings.extraction_targets.search.target_pins, p1Json.settings.extraction_targets.boards.max_boards,
        p1Json.settings.default_taxonomy_refresh_days, p1Json.pin_graph_rules.min_saves,
        p1Json.pin_graph_rules.max_pages, p1Json.pin_graph_rules.seed_dedup_days
      ], [650, 9, 14, 750, 40, 21]);

      for (const method of ['GET', 'PATCH']) {
        const ret = await app.inject({ method, url: '/api/newborn/settings', headers: hdr, ...(method === 'PATCH' ? { payload: {} } : {}) });
        assert.equal(ret.statusCode, 404);
        assert.deepEqual({ success: ret.json().success, error: ret.json().error }, { success: false, error: 'NOT_FOUND' });
      }
    } finally { await app.close(); }
  });

  // 3. Functional GIN Visual-Annotation Tag Filtering (<3ms cold / <1ms warm) & Campaign Taxonomy Non-Regression
  await withRolledBackTx(sql, async (tx) => {
    _resetCacheEpochsForTest();
    const ws = await createTestWs(tx, 'w2a-gin-ws');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W2A GIN Camp', ${ws.id}, 'default') RETURNING id;`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, is_repin, is_linkless, save_count, repin_count, is_hydrated, visual_annotations)
      SELECT ('99830000000' || LPAD(g::text, 7, '0')), 'Noise Pin ' || g, FALSE, FALSE, 150, 30, TRUE,
             jsonb_build_array('Background Decor ' || (g % 40), 'Seasonal Craft ' || (g % 25))
      FROM generate_series(1, 600) AS g;
    `;
    const [knifePin, pastaPin] = ['998399900000000001', '998399900000000002'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, is_repin, is_linkless, save_count, repin_count, is_hydrated, visual_annotations)
      VALUES (${knifePin}, 'Artisan Cutlery', FALSE, FALSE, 900, 210, TRUE, ${jsonbParam(tx, ['Chef&rsquo;s Knife &amp; Board', 'Kitchen Prep'])}),
             (${pastaPin}, 'Skillet Dinner', FALSE, FALSE, 780, 190, TRUE, ${jsonbParam(tx, ['One-Pot Pasta', 'Weeknight Meals'])});
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, golden_score, qualified)
      SELECT ${ws.id}, ${folder.id}, ump.pin_id, 'discovered', 72, TRUE FROM public.universal_master_pins ump WHERE ump.pin_id LIKE '9983%';
    `;
    await tx`ANALYZE public.universal_master_pins, public.workspace_newborn_pins;`;

    const resDecoded = await listNewbornCandidates(tx, { workspace_id: ws.id, annotation: 'Chef\u2019s Knife & Board' });
    const resEntity = await listNewbornCandidates(tx, { workspace_id: ws.id, annotation: 'Chef&rsquo;s Knife &amp; Board' });
    const resSlug = await listNewbornCandidates(tx, { workspace_id: ws.id, annotation: 'chef-s-knife-board' });
    assert.deepEqual([resDecoded.candidates.map((r) => r.pin_id), resEntity.candidates.map((r) => r.pin_id), resSlug.candidates.length], [[knifePin], [knifePin], 0]);

    const capCold = [];
    await listNewbornCandidates(createExplainRecorder(tx, capCold), { workspace_id: ws.id, annotation: 'Chef\u2019s Knife & Board' });
    const listStmt = capCold.find((c) => /paged_candidates/i.test(c.strings.join(' ')));
    assert.ok(listStmt, 'listNewbornCandidates must capture paged_candidates query');

    const bestOf3Explain = async () => {
      let best = await explainCaptured(tx, listStmt);
      for (let i = 0; i < 2; i += 1) {
        const next = await explainCaptured(tx, listStmt);
        if (next.execMs < best.execMs) best = next;
      }
      return best;
    };
    const baseline10kMs = await measureBaseline10kMs(tx);
    const cpuScale = (process.env.CI === 'true' || baseline10kMs <= 2.0) ? 1.0 : Math.max(1.0, baseline10kMs / 1.1);
    const coldCeilingMs = 3.0 * cpuScale;
    const warmCeilingMs = 1.0 * cpuScale;
    let coldPlan = await bestOf3Explain();
    let warmPlan = await bestOf3Explain();
    const usesGinIdx = (p) => { let hit = false; walkPlanNodes(p, (n) => { if (n['Node Type'] === 'Bitmap Index Scan' && n['Index Name'] === 'idx_ump_visual_annotations_tags_gin') hit = true; }); return hit; };
    if (!usesGinIdx(warmPlan.plan)) {
      await tx`SET LOCAL enable_seqscan = off;`;
      coldPlan = await bestOf3Explain();
      warmPlan = await bestOf3Explain();
      await tx`SET LOCAL enable_seqscan = on;`;
    }
    assert.equal(usesGinIdx(warmPlan.plan), true, 'Expected Bitmap Index Scan on idx_ump_visual_annotations_tags_gin');
    assert.equal(coldPlan.jit, undefined, 'Cold GIN annotation filter must contain 0 JIT blocks');
    assert.equal(warmPlan.jit, undefined, 'Warm GIN annotation filter must contain 0 JIT blocks');
    assert.ok(coldPlan.execMs < coldCeilingMs, `Cold GIN annotation filter exceeded ${coldCeilingMs.toFixed(2)}ms (baseline10k=${baseline10kMs.toFixed(2)}ms): ${coldPlan.execMs.toFixed(3)}ms`);
    assert.ok(warmPlan.execMs < warmCeilingMs, `Warm GIN annotation filter exceeded ${warmCeilingMs.toFixed(2)}ms (baseline10k=${baseline10kMs.toFixed(2)}ms): ${warmPlan.execMs.toFixed(3)}ms`);

    const slugPins = await getCampaignTaxonomyPins(tx, folder.id, { workspaceId: ws.id, tags: ['one-pot-pasta'], mode: 'all', refresh: true });
    const modPins = await getCampaignTaxonomyPins(tx, folder.id, { workspaceId: ws.id, tags: ['pasta'], mode: 'modifier', refresh: true });
    assert.deepEqual([slugPins.pins.map((p) => p.pin_id), modPins.pins.map((p) => p.pin_id)], [[pastaPin], [pastaPin]]);
  });

  // 4. <15ms Inverted Domain Eligibility & listCompetitors, 404/410 Sync Accuracy, Dismissal Parity & Bulk Enrollment
  await withRolledBackTx(sql, async (tx) => {
    _resetCacheEpochsForTest();
    const ws = await createTestWs(tx, 'w2a-perf-parity-ws');
    const [folderA] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W2A Camp A', ${ws.id}, 'default') RETURNING id;`;
    const [folderB] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W2A Camp B', ${ws.id}, 'default') RETURNING id;`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, is_repin, save_count, is_hydrated)
      SELECT ('99840000000' || LPAD(g::text, 7, '0')), 'Global UMP ' || g, 'global-' || (g % 50) || '.com', 'global-' || (g % 50) || '.com', FALSE, 100, TRUE
      FROM generate_series(1, 500) AS g;
    `;
    const [ownedPin, ownedDom] = ['998499900000000001', 'owned-w2a-site.com'];
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, is_repin, save_count, is_hydrated) VALUES (${ownedPin}, 'Owned Pin', ${ownedDom}, ${ownedDom}, ${`https://${ownedDom}/p`}, FALSE, 400, TRUE);`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${folderA.id}, ${ws.id}, ${ownedPin}, 'newborn', TRUE);`;

    const [cp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, total_pins, total_boards, last_synced_at) VALUES ('w2a_listed_chef', 'W2A Listed Chef', 180000, 320000, 90, 4, NOW()) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active) VALUES (${folderA.id}, ${ws.id}, ${cp.id}, 'full_sweep', TRUE), (${folderB.id}, ${ws.id}, ${cp.id}, 'metrics_only', TRUE);`;
    await tx`INSERT INTO public.competitor_boards (competitor_id, board_id, name, url, pin_count, metadata) VALUES (${cp.id}, 'b_w2a_1', 'Dinner Ideas', '/w2a_listed_chef/dinner-ideas/', 40, '{}'::jsonb);`;
    await tx`ANALYZE public.universal_master_pins, public.campaign_tracked_pins, public.competitor_profiles, public.folder_competitor_items, public.competitor_boards;`;

    await queryDomainsWithDossierSet(tx, ws.id, [ownedDom, 'unowned-w2a.com']);
    await queryAllowedDomainsInWorkspace(tx, [ownedDom, 'unowned-w2a.com'], ws.id);
    await listCompetitors(tx, { workspaceId: ws.id });

    const cap = [];
    const recTx = createExplainRecorder(tx, cap);
    const dSet = await queryDomainsWithDossierSet(recTx, ws.id, [ownedDom, 'unowned-w2a.com']);
    const aSet = await queryAllowedDomainsInWorkspace(recTx, [ownedDom, 'unowned-w2a.com'], ws.id);
    const comps = await listCompetitors(recTx, { workspaceId: ws.id });
    assert.deepEqual([[...dSet], [...aSet], comps.map((c) => c.username)], [[ownedDom], [ownedDom], ['w2a_listed_chef']]);

    for (let i = 0; i < cap.length; i += 1) {
      const { execMs, plan } = await explainCaptured(tx, cap[i]);
      assert.ok(execMs < 15.0, `Wave 2.0-A query[${i}] exceeded 15ms SLA: ${execMs.toFixed(3)}ms`);
      let umpSeqScan = false;
      walkPlanNodes(plan, (n) => { if (n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'universal_master_pins') umpSeqScan = true; });
      assert.equal(umpSeqScan, false, `Wave 2.0-A query[${i}] must execute 0 Seq Scans on universal_master_pins`);
    }

    const firstDeletedAt = '2026-09-01T00:00:00.000Z';
    const tombPins = ['998499900000000011', '998499900000000012', '998499900000000013'];
    for (const pid of tombPins) {
      await tx`
        INSERT INTO public.universal_master_pins (
          pin_id, title, save_count, repin_count, is_hydrated, daily_save_velocity, daily_repin_velocity,
          delta_saves_24h, delta_repins_24h, gains_5d, gains_7d, gains_10d, gains_15d, last_scraped_at, metadata
        ) VALUES (${pid}, 'Pre-404 Pin', 500, 80, TRUE, 42, 9, 42, 9, 100, 140, 200, 300, NOW() - INTERVAL '3 days', ${jsonbParam(tx, { deleted_at: firstDeletedAt })});
      `;
    }
    await syncPinAcrossAllFourPillars({
      sql: tx, pinId: tombPins[0], workspaceId: ws.id,
      scrapedPin: { pin_id: tombPins[0], is_deleted: true, status: 410, deleted_status: 'deleted_410', was_live_scraped: true },
      fetchUniversalPinDossier: async () => ({ pin_id: tombPins[0] })
    });
    await ingestPinsBatch(tx, [{ pin_id: tombPins[1], is_deleted: true, deleted_status: 'deleted_404', was_live_scraped: true }], { inTransaction: true, isLiveSync: true });
    await recheckPinAnnotationsZeroCookie({ sql: tx, pinId: tombPins[2], workspaceId: ws.id, fetchPinResourceFn: async () => ({ ok: false, status: 410, confirmed_deleted: true }) });

    const verifiedTombs = await tx`
      SELECT pin_id, (last_scraped_at = NOW()) AS scraped_now, metadata->>'deleted_at' AS del_at, metadata->>'is_deleted' AS is_del,
             daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h, gains_5d, gains_7d, gains_10d, gains_15d
      FROM public.universal_master_pins WHERE pin_id = ANY(${tombPins}::text[]) ORDER BY pin_id ASC;
    `;
    assert.equal(verifiedTombs.length, 3);
    for (const r of verifiedTombs) {
      assert.deepEqual([r.scraped_now, r.del_at, r.is_del], [true, firstDeletedAt, 'true']);
      assert.deepEqual([r.daily_save_velocity, r.daily_repin_velocity, r.delta_saves_24h, r.delta_repins_24h, r.gains_5d, r.gains_7d, r.gains_10d, r.gains_15d], [null, null, null, null, null, null, null, null]);
    }

    const dismPin = '998499900000000021';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, save_count, is_hydrated) VALUES (${dismPin}, 'Dismissed Discovery Pin', 'w2a_dismissed_chef', 120, TRUE);`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, metadata) VALUES (${ws.id}, ${folderA.id}, ${dismPin}, 'discovered', ${jsonbParam(tx, { dismissed_folder_ids: [folderA.id] })});`;
    assert.deepEqual([(await probeCreatorsDue(tx, { workspaceId: ws.id, folderId: folderA.id })).has_due, await countDueCreatorMetricsTargets(tx, { workspaceId: ws.id, folderId: folderA.id })], [false, 0]);
    await tx`UPDATE public.workspace_newborn_pins SET metadata = '{}'::jsonb WHERE workspace_id = ${ws.id} AND pin_id = ${dismPin};`;
    assert.deepEqual([(await probeCreatorsDue(tx, { workspaceId: ws.id, folderId: folderA.id })).has_due, await countDueCreatorMetricsTargets(tx, { workspaceId: ws.id, folderId: folderA.id })], [true, 1]);

    const enrolled = await ensureFolderKeywordsLinkedTx(tx, { folderId: folderA.id, workspaceId: ws.id, keywords: ['Wave2A Crispy Focaccia', 'wave2a herb ciabatta', 'manual', '123456789012'] });
    assert.equal(enrolled.length, 2);
    const enrolledIds = enrolled.map((e) => e.id);
    const [counts] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.workspace_keywords WHERE workspace_id = ${ws.id} AND keyword_id = ANY(${enrolledIds}::int[]) AND is_active = TRUE) AS wk_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_folder_items WHERE folder_id = ${folderA.id} AND workspace_id = ${ws.id} AND keyword_id = ANY(${enrolledIds}::int[]) AND is_active = TRUE) AS kfi_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_serp_positions WHERE workspace_id = ${ws.id} AND keyword_id = ANY(${enrolledIds}::int[])) AS ksp_cnt;
    `;
    assert.deepEqual([counts.wk_cnt, counts.kfi_cnt, counts.ksp_cnt], [2, 2, 0]);
  });
}
