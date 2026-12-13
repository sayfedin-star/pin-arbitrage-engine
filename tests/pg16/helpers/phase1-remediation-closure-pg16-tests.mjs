/**
 * tests/pg16/helpers/phase1-remediation-closure-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration & SLA Suite for Phase 1 Remediation Closure:
 *  1. P2-16: Bidirectional /api/workspaces/settings <-> /api/newborn/settings PATCH + GET merge
 *  2. P1-07: Stage-1 candidate query (empty/malformed deep_dna_checked_at, dynamic retry, 404 archival)
 *  3. P1-10: 85 RESERVED_PINTEREST_HANDLES + preview_/__system_ 1-to-1 PG16 vs JS parity
 *  4. P1-11 & P2-10: Steady-state rollup refreshed_at > 55m advance & pin-less domain 0 needs_rollup
 *  5. P1-12, P2-08, P2-11: Entity slug parity, 5-surface topic-pure parity & 2,500-row <10ms SLA
 *  6. P1-13, P1-14, P2-14: Day-1 Crossover workspace anchoring (+921/d vs null) & >=10,000,001 suppression
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { TEST_API_KEY, makeTestApp } from '../../helpers/mock-harness.mjs';
import {
  RESERVED_PINTEREST_HANDLES, SQL_BLOCKED_CREATOR_HANDLES, isValidCreatorHandle
} from '../../../src/domain/normalizers.mjs';
import { slugifyInterestTerm, interestSlugPgExprSql } from '../../../src/domain/interest-slug.mjs';
import { buildValidCreatorHandleWhereSql } from '../../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { probeDomainsDue, probeTaxonomyDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { refreshDomainIntelligenceRollup } from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { checkPinBackedRollupDue } from '../../../scripts/lib/domain-enrich-runners.mjs';
import { resolveHarvestScopes, collectShardedGlobalDueTerms } from '../../../scripts/lib/taxonomy-harvester-queries.mjs';
import { enrichCandidatesWithPinMetrics } from '../../../scripts/lib/cluster-intel-enrichment.mjs';
import { loadShardedCandidatesForSeed, pruneArchivedCandidatesInPlace, reloadPostEnrichmentCandidates } from '../../../scripts/lib/cluster-intel-candidate-merge.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { queryAggregatedFolderPins, queryAnchoredPinWindowMetrics } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { listCampaignTrackedPins } from '../../../src/modules/workspaces/campaign-tracking-queries.mjs';
import { _resetCacheEpochsForTest } from '../../../src/lib/cache-registry.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase1_remediation_rollback__');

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
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;
  `;
  await tx`
    INSERT INTO public.workspace_settings (workspace_id, extraction_targets, pin_graph_rules)
    VALUES (${ws.id}, ${jsonbParam(tx, extractionTargets)}, ${jsonbParam(tx, pinGraphRules)});
  `;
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

export async function runPhase1RemediationClosurePg16Tests(sql) {
  // 1. P2-16 / Wave 2.0-A: Real PG16 canonical /api/workspaces/settings partial PATCH + GET merge (retired /api/newborn/settings -> 404)
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createTestWs(tx, 'pg16-rem-settings-ws', {
      taxonomy_refresh_days: 14, empty_annotation_retry_days: 10, default_capsule_mode: 'raw_capsule',
      search: { enabled: true, target_pins: 400 }, boards: { enabled: true, max_boards: 8, target_pins_per_board: 75 },
      idea_page: { enabled: true, target_pins: 250 }, home_feed: { enabled: false, target_pins: 250 }, related_pins: { enabled: false, target_pins: 300 }
    }, {
      auto_trigger_enabled: true, min_saves: 500, min_repins: 2500, max_pin_age_days: 45,
      match_mode: 'all', linkless_only: true, max_pages: 45, seed_dedup_days: 21, engine_mode: 'seo_pure'
    });
    const hdr = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(ws.id), 'content-type': 'application/json' };
    const app = makeTestApp({ sql: tx });
    try {
      const rWs = await app.inject({
        method: 'PATCH', url: '/api/workspaces/settings', headers: hdr,
        payload: { max_pin_age_days: 9999, min_repin_count: 12_000_000, min_save_count: 8_500_000, extraction_targets: { search: { enabled: true, target_pins: 600 } } }
      });
      assert.equal(rWs.statusCode, 200);
      const rAlias = await app.inject({
        method: 'PATCH', url: '/api/workspaces/settings', headers: hdr,
        payload: { qualification: { max_age_days: 180, min_save_count: 9_250_000 }, discovery: { related_engine_mode: 'both' } }
      });
      assert.equal(rAlias.statusCode, 200);
      const [dbWs] = await tx`SELECT extraction_targets, pin_graph_rules FROM public.workspace_settings WHERE workspace_id = ${ws.id};`;
      const wsGet = (await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: hdr })).json();
      const s = wsGet.settings || wsGet;
      assert.deepEqual([s.max_pin_age_days, s.min_repin_count, s.min_save_count], [180, 10_000_000, 9_250_000]);
      assert.deepEqual([
        dbWs.extraction_targets.taxonomy_refresh_days, dbWs.extraction_targets.empty_annotation_retry_days,
        dbWs.extraction_targets.default_capsule_mode, dbWs.extraction_targets.boards.max_boards, dbWs.extraction_targets.search.target_pins
      ], [14, 10, 'raw_capsule', 8, 600]);
      assert.deepEqual([
        s.default_taxonomy_refresh_days, s.empty_annotation_retry_days, s.default_capsule_mode,
        s.extraction_targets.boards.max_boards, s.extraction_targets.search.target_pins
      ], [14, 10, 'raw_capsule', 8, 600]);
      assert.deepEqual([
        dbWs.pin_graph_rules.min_saves, dbWs.pin_graph_rules.min_repins, dbWs.pin_graph_rules.linkless_only,
        dbWs.pin_graph_rules.max_pages, dbWs.pin_graph_rules.seed_dedup_days, dbWs.pin_graph_rules.engine_mode
      ], [500, 2500, true, 45, 21, 'both']);
      assert.deepEqual([wsGet.pin_graph_rules.min_saves, wsGet.pin_graph_rules.engine_mode], [500, 'both']);
      assert.equal((await app.inject({ method: 'GET', url: '/api/newborn/settings', headers: hdr })).statusCode, 404);
      assert.equal((await app.inject({ method: 'PATCH', url: '/api/newborn/settings', headers: hdr, payload: {} })).statusCode, 404);
    } finally { await app.close(); }
  });

  // 2. P1-07: Real PG16 Stage-1 candidate query (empty/bad deep_dna_checked_at, dynamic retry, 404 archival)
  await withRolledBackTx(sql, async (tx) => {
    const seed = '995100000000000000';
    const p = {
      emptyTs: '995100000000000001', badTs: '995100000000000002', age5d: '995100000000000003',
      delFlag: '995100000000000004', arch404: '995100000000000005', live404: '995100000000000006',
      live429: '995100000000000007', uncat404: '995100000000000008'
    };
    const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const createdAt = new Date(Date.now() - 20 * 86_400_000).toISOString();
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, is_hydrated, creation_method) VALUES (${seed}, 'Seed', TRUE, 'pinterest_platform');`;
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${seed}, 'Stage1 Seed', NOW());`;
    const rows = [
      [p.emptyTs, { deep_dna_checked_at: '' }, 100, 20, 'ok-site.com', 'https://ok-site.com/1'],
      [p.badTs, { deep_dna_checked_at: 'not-a-date' }, 100, 20, 'ok-site.com', 'https://ok-site.com/2'],
      [p.age5d, { deep_dna_checked_at: fiveDaysAgo }, 100, 20, 'ok-site.com', 'https://ok-site.com/3'],
      [p.delFlag, { is_deleted: true }, null, null, null, null],
      [p.arch404, { deleted_status: 'archived_404' }, null, null, null, null],
      [p.live404, {}, null, null, null, null],
      [p.live429, {}, null, null, null, null]
    ];
    for (const [pid, meta, saves, repins, dom, dest] of rows) {
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, creation_method, created_at_pinterest, visual_annotations, metadata)
        VALUES (${pid}, 'Cand', ${saves}, ${repins}, TRUE, 'pinterest_platform', ${createdAt}::timestamptz, ${jsonbParam(tx, [])}, ${jsonbParam(tx, meta)});
      `;
      await tx`
        INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, domain, destination_url, pin_created_at)
        VALUES (${seed}, ${pid}, 'Cand', ${saves}, ${repins}, ${dom}, ${dest}, ${createdAt}::timestamptz);
      `;
    }
    await tx`
      INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, domain, destination_url, pin_created_at)
      VALUES (${seed}, ${p.uncat404}, 'Uncataloged 404 Cand', 500, 300, 'ok-site.com', 'https://ok-site.com/8', ${createdAt}::timestamptz);
    `;
    const probeIds = async (retryDays, retryEnabled) => {
      const seen = [];
      await enrichCandidatesWithPinMetrics(seed, {}, null, {
        sql: tx, emptyAnnotationRetryDays: retryDays, emptyAnnotationRetryEnabled: retryEnabled,
        fetchPinsBatchFromPidgets: async (ids) => { seen.push(...ids); return new Map(); },
        fetchPinDetails: async () => null
      });
      return seen.sort();
    };
    const d14 = await probeIds(14, true);
    assert.deepEqual(d14, [p.emptyTs, p.badTs, p.live404, p.live429, p.uncat404], 'Survives empty/malformed deep_dna_checked_at; excludes age5d (<14d) & deleted/archived_404');
    assert.deepEqual(await probeIds(3, false), [p.emptyTs, p.badTs, p.live404, p.live429, p.uncat404], 'emptyAnnotationRetryEnabled=false suppresses 5d retry');
    assert.deepEqual(await probeIds(3, true), [p.emptyTs, p.badTs, p.age5d, p.live404, p.live429, p.uncat404], 'Dynamic emptyAnnotationRetryDays=3 selects 5d pin');

    const archOut = await enrichCandidatesWithPinMetrics(seed, {}, null, {
      sql: tx, emptyAnnotationRetryDays: 14, emptyAnnotationRetryEnabled: true,
      fetchPinsBatchFromPidgets: async () => new Map(),
      fetchPinDetails: async (id) => {
        if (id === p.live404 || id === p.uncat404) return { notFound: true, status: 404, confirmed_deleted: true, is_deleted: true, deleted_status: 'archived_404' };
        if (id === p.live429) return { notFound: false, status: 429, error: 'rate_limited' };
        return null;
      }
    });
    assert.equal(archOut.archived404, 2);
    assert.deepEqual(archOut.archived404PinIds, [p.live404, p.uncat404]);
    const metaRows = await tx`SELECT pin_id, metadata FROM public.universal_master_pins WHERE pin_id = ANY(${[p.live404, p.live429, p.uncat404]}::text[]) ORDER BY pin_id;`;
    assert.equal(metaRows.length, 2, 'S2-1: uncataloged 404 candidate must NOT mint a ghost row in universal_master_pins');
    assert.deepEqual(metaRows.map((r) => r.pin_id), [p.live404, p.live429]);
    assert.deepEqual([metaRows[0].metadata.is_deleted, metaRows[0].metadata.deleted_status], [true, 'archived_404']);
    assert.equal(metaRows[1].metadata.deleted_status ?? null, null, '429 must never stamp archived_404');
    const deadEdges = await tx`SELECT candidate_pin_id FROM public.candidate_graph_nodes WHERE seed_pin_id = ${seed} AND candidate_pin_id = ANY(${[p.live404, p.uncat404]}::text[]);`;
    assert.equal(deadEdges.length, 0, 'S2-1: confirmed 404 candidates must be pruned from candidate_graph_nodes');
    const afterProbe = await probeIds(14, true);
    assert.deepEqual([afterProbe.includes(p.live404), afterProbe.includes(p.uncat404)], [false, false], 'Archived 404 pins permanently excluded on subsequent query');

    const sharded = await loadShardedCandidatesForSeed(tx, { pinId: seed });
    const shardedIds = sharded.map((r) => String(r.candidate_pin_id));
    assert.deepEqual([shardedIds.includes(p.delFlag), shardedIds.includes(p.arch404), shardedIds.includes(p.live404), shardedIds.includes(p.uncat404)], [false, false, false, false], 'loadShardedCandidatesForSeed must exclude confirmed 404/deleted pins from staging');
    const inMemCands = [p.emptyTs, p.delFlag, p.arch404, p.live404, p.uncat404].map((id) => ({ candidate_pin_id: id, title: 'Cand' }));
    pruneArchivedCandidatesInPlace(inMemCands, new Set(archOut.archived404PinIds));
    await reloadPostEnrichmentCandidates(tx, { pinId: seed, allCandidates: inMemCands, fallbackHighSaveTokens: [] });
    assert.deepEqual(inMemCands.map((c) => c.candidate_pin_id), [p.emptyTs], 'prune + reloadPostEnrichmentCandidates must prune confirmed 404/deleted pins in-place');
  });

  // 3. P1-10: Real PG16 + JS 1-to-1 parity across all 85 RESERVED_PINTEREST_HANDLES + preview_/__system_
  await withRolledBackTx(sql, async (tx) => {
    assert.deepEqual([RESERVED_PINTEREST_HANDLES.size, SQL_BLOCKED_CREATOR_HANDLES.length], [85, 66]);
    const candidates = [...RESERVED_PINTEREST_HANDLES, 'preview_bot', '__system_worker', 'studio.decor-1', 'ab', 'craft_maker_99'];
    const validPred = buildValidCreatorHandleWhereSql(tx);
    const pgRows = await tx`
      WITH vh(username) AS (SELECT UNNEST(${candidates}::text[]))
      SELECT vh.username, (${validPred}) AS sql_ok FROM vh;
    `;
    assert.equal(pgRows.length, candidates.length);
    for (const r of pgRows) {
      assert.equal(Boolean(r.sql_ok), isValidCreatorHandle(r.username), `PG16 vs JS mismatch for handle "${r.username}"`);
    }
  });

  // 4. P1-11 & P2-10: Steady-state rollup refreshed_at > 55m advance & pin-less domain 0 needs_rollup
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createTestWs(tx, 'pg16-rem-dom-ws');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Dom Folder', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('steady rollup kw', 'steady-rollup-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    const pinDom = '995200000000000001';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count, is_hydrated) VALUES (${pinDom}, 'Dom Pin', 'steady-rollup-site.com', FALSE, 250, TRUE);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kw.id}, ${pinDom}, 1, FALSE);`;
    await tx`
      INSERT INTO public.domain_facts (domain, ad_network, ads_txt_status, lookup_status, age_status, age_days, domain_created_at, whois_checked_at, ads_checked_at)
      VALUES
        ('steady-rollup-site.com', 'mediavine', 'verified', 'resolved', 'resolved', 800, NOW() - INTERVAL '800 days', NOW(), NOW()),
        ('pinned-pinless.com', 'raptive', 'verified', 'resolved', 'resolved', 900, NOW() - INTERVAL '900 days', NOW(), NOW()),
        ('watchlist-pinless.com', 'ezoic', 'verified', 'resolved', 'resolved', 700, NOW() - INTERVAL '700 days', NOW(), NOW());
    `;
    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id });
    await tx`UPDATE public.domain_intelligence_rollup SET refreshed_at = NOW() - INTERVAL '65 minutes' WHERE workspace_id = ${ws.id} AND domain = 'steady-rollup-site.com';`;
    const [beforeRow] = await tx`SELECT refreshed_at FROM public.domain_intelligence_rollup WHERE workspace_id = ${ws.id} AND domain = 'steady-rollup-site.com';`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, true);
    assert.equal(await checkPinBackedRollupDue(tx, { workspaceId: ws.id }), true);

    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id });
    const [afterRow] = await tx`SELECT refreshed_at FROM public.domain_intelligence_rollup WHERE workspace_id = ${ws.id} AND domain = 'steady-rollup-site.com';`;
    assert.ok(new Date(afterRow.refreshed_at).getTime() > new Date(beforeRow.refreshed_at).getTime() + 50 * 60_000, 'P1-11: refreshed_at must advance when >55m old with unchanged metrics');

    // P2-10: Pin-less folder_pinned_domains & workspace_watchlist(entity_type='domain') report 0 needs_rollup
    await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws.id}, 'pinned-pinless.com');`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'domain', 'watchlist-pinless.com');`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, false, 'P2-10: pin-less domains must not trigger probeDomainsDue');
    assert.equal(await checkPinBackedRollupDue(tx, { workspaceId: ws.id }), false, 'P2-10: pin-less domains must report 0 needs_rollup in domain-enrich Stage 0');
  });

  // 5. P1-12, P2-08, P2-11 (Entities): PG16 slug parity, 5-surface topic purity & 2,500-row <10ms SLA
  await sql`VACUUM public.universal_master_pins, public.keyword_serp_positions, public.keyword_expansions, public.trends_cache;`;
  await withRolledBackTx(sql, async (tx) => {
    const terms = ['Caf&#233;', 'Caf&#xE9; D&#xe9;cor', 'Mother&amp;#39;s Day', 'Caf&amp;#233;', 'Caf&#38;#233;', 'Bad &#55296; Surrogate', 'Overflow &#999999999; Entity', 'Clean ASCII Term'];
    const strExpr = interestSlugPgExprSql(tx, 't.raw_term');
    const fragExpr = interestSlugPgExprSql(tx, tx`t.raw_term`);
    const slugRows = await tx`SELECT t.raw_term, ${strExpr} AS s_str, ${fragExpr} AS s_frag FROM UNNEST(${terms}::text[]) AS t(raw_term);`;
    const byTerm = Object.fromEntries(slugRows.map((r) => [r.raw_term, r]));
    assert.deepEqual([byTerm['Caf&#233;'].s_str, byTerm['Caf&#xE9; D&#xe9;cor'].s_str, byTerm['Mother&amp;#39;s Day'].s_str, byTerm['Caf&amp;#233;'].s_str], ['cafe', 'cafe-decor', 'mother-39-s-day', 'caf-233']);
    for (const raw of terms) {
      const expected = slugifyInterestTerm(raw);
      assert.deepEqual([byTerm[raw].s_str, byTerm[raw].s_frag], [expected, expected], `PG16 entity slug mismatch for ${raw}`);
    }

    // P2-08: 0 workspace_creator_tracked_pins bleed in probeTaxonomyDue; ungrouped keyword_expansions & campaign_tracked_pins drained
    const wsTop = await createTestWs(tx, 'pg16-rem-topic-ws', { taxonomy_refresh_days: 7, taxonomy_min_annotation_pins: 1 });
    const [cp] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('topic_bleed_creator', 50000, 90000, NOW()) RETURNING id;`;
    const pBleed = '995300000000000001';
    const pCtp = '995300000000000002';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, is_repin, save_count, is_hydrated, visual_annotations)
      VALUES
        (${pBleed}, 'Bleed Pin', FALSE, 400, TRUE, ${jsonbParam(tx, ['Creator Bleed Only Tag'])}),
        (${pCtp}, 'CTP Pin', FALSE, 400, TRUE, ${jsonbParam(tx, ['Campaign Tracked Only Tag'])});
    `;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsTop.id}, 'creator', 'topic_bleed_creator');`;
    await tx`INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, is_active) VALUES (${wsTop.id}, ${cp.id}, ${pBleed}, TRUE);`;
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: wsTop.id })).has_due, false, 'P2-08: 0 workspace_creator_tracked_pins bleed in probeTaxonomyDue');
    assert.equal((await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: wsTop.id, triggerSource: 'fanout' })).globalDueCount, 0);

    await tx`INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_term, expanded_term, source_type) VALUES (${wsTop.id}, NULL, 'decor', 'ungrouped expansion alpha', 'seo_related_interest');`;
    const scopesExp = await resolveHarvestScopes(tx, { mode: 'workspace_sync', workspaceId: wsTop.id });
    assert.ok(scopesExp.scopes.some((s) => s.kind === 'workspace_standalone'));
    assert.deepEqual((await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: wsTop.id, triggerSource: 'fanout' })).shardDue.map((x) => x.slug), ['ungrouped-expansion-alpha']);

    const [fCtp] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('CTP Only Camp', ${wsTop.id}, 'default') RETURNING id;`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${fCtp.id}, ${wsTop.id}, ${pCtp}, 'newborn', TRUE);`;
    const ctpColl = await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: wsTop.id, triggerSource: 'fanout' });
    assert.ok(ctpColl.shardDue.some((x) => x.slug === 'campaign-tracked-only-tag'), 'campaign_tracked_pins drained by resolveHarvestScopes');

    // P1-12: Multi-thousand-row (2,500 pins x 3 tags + 500 expansions) PG16 probeTaxonomyDue < 10.0 ms EXPLAIN SLA
    const wsPerf = await createTestWs(tx, 'pg16-rem-perf-ws', { taxonomy_refresh_days: 7, taxonomy_annotation_cooldown_days: 60, taxonomy_min_annotation_pins: 1 });
    const [fPerf] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Perf Folder', ${wsPerf.id}, 'default') RETURNING id;`;
    const [kwPerf] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('perf bulk query', 'perf-bulk-query') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsPerf.id}, ${kwPerf.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fPerf.id}, ${wsPerf.id}, ${kwPerf.id}, TRUE);`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, is_repin, save_count, is_hydrated, visual_annotations)
      SELECT ('99540000000' || LPAD(g::text, 7, '0')), 'Perf Pin ' || g, FALSE, 200, TRUE,
             jsonb_build_array('Perf Tag A ' || (g % 20), 'Perf Tag B ' || (g % 20), 'Perf Tag C ' || (g % 20))
      FROM generate_series(1, 2500) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      SELECT ${wsPerf.id}, ${kwPerf.id}, ('99540000000' || LPAD(g::text, 7, '0')), g, FALSE
      FROM generate_series(1, 2500) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_keyword_id, seed_term, expanded_term, source_type)
      SELECT ${wsPerf.id}, ${fPerf.id}, ${kwPerf.id}, 'perf bulk query', 'perf expansion term ' || (g % 25), 'seo_related_interest'
      FROM generate_series(1, 500) AS g
      ON CONFLICT DO NOTHING;
    `;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      SELECT 'interest_taxonomy', 'US', k, ${jsonbParam(tx, { mapped: true, interest_id: '777' })}, NOW() + INTERVAL '100 years', NOW()
      FROM (
        SELECT 'perf-bulk-query' AS k
        UNION ALL SELECT 'perf-tag-a-' || g FROM generate_series(0, 19) g
        UNION ALL SELECT 'perf-tag-b-' || g FROM generate_series(0, 19) g
        UNION ALL SELECT 'perf-tag-c-' || g FROM generate_series(0, 19) g
        UNION ALL SELECT 'perf-expansion-term-' || g FROM generate_series(0, 24) g
      ) keys
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET updated_at = NOW();
    `;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.keyword_expansions, public.trends_cache;`;
    await probeTaxonomyDue(tx, { workspaceId: wsPerf.id });
    const capPerf = [];
    const perfRes = await probeTaxonomyDue(createExplainRecorder(tx, capPerf), { workspaceId: wsPerf.id });
    assert.equal(perfRes.has_due, false);
    const baseline10kMs = await measureBaseline10kMs(tx);
    const cpuScale = (process.env.CI === 'true' || baseline10kMs <= 2.0) ? 1.0 : Math.max(1.0, baseline10kMs / 1.25);
    const maxPerfMs = 10.0 * cpuScale;
    for (let i = 0; i < capPerf.length; i += 1) {
      const { strings, values } = capPerf[i];
      const head = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\n${strings[0]}`;
      const expTpl = Object.assign([head, ...strings.slice(1)], { raw: [head, ...strings.raw.slice(1)] });
      await tx(expTpl, ...values);
      let bestMs = Infinity;
      let bestRoot = null;
      for (let r = 0; r < 3; r += 1) {
        const planRows = await tx(expTpl, ...values);
        const root = planRows?.[0]?.['QUERY PLAN']?.[0];
        assert.ok(root, `Multi-thousand-row probeTaxonomyDue[${i}] must produce EXPLAIN JSON`);
        assert.equal(root.JIT, undefined, `Multi-thousand-row probeTaxonomyDue[${i}] must contain 0 JIT blocks`);
        const ms = Number(root['Execution Time'] ?? 999);
        if (ms < bestMs) { bestMs = ms; bestRoot = root; }
      }
      assert.ok(bestRoot?.Plan, `Multi-thousand-row probeTaxonomyDue[${i}] must produce query Plan`);
      assert.ok(bestMs < maxPerfMs, `Multi-thousand-row probeTaxonomyDue[${i}] exceeded ${maxPerfMs.toFixed(2)}ms SLA (baseline10k=${baseline10kMs.toFixed(2)}ms): ${bestMs.toFixed(3)}ms`);
    }
  });

  // 6. P1-13, P1-14, P2-14: Real PG16 Day-1 Crossover workspace anchoring (+921/d vs null) & >=10,000,001 suppression
  await withRolledBackTx(sql, async (tx) => {
    _resetCacheEpochsForTest();
    const ws = await createTestWs(tx, 'pg16-rem-vel-ws');
    const [fOld] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Old Camp', ${ws.id}, 'default') RETURNING id;`;
    const [fNew] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('New Day1 Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('crossover anchor kw', 'crossover-anchor-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fOld.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const p = { existingWs: '995500000000000001', trueDay1: '995500000000000002', ceilExact: '995500000000000003', ceilOver: '995500000000000004' };
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, is_repin, save_count, repin_count, is_hydrated,
        daily_save_velocity, delta_saves_24h, gains_7d, first_discovered_at, last_scraped_at
      )
      VALUES
        (${p.existingWs}, 'Existing WS Pin', FALSE, 1921, 300, TRUE, 921, 921, 1500, NOW() - INTERVAL '10 days', NOW()),
        (${p.trueDay1}, 'True Day1 WS Pin', FALSE, 800, 120, TRUE, 600, 600, 600, NOW() - INTERVAL '10 days', NOW()),
        (${p.ceilExact}, 'Ceiling 10000001', FALSE, 10000001, 10000500, TRUE, 5000, 5000, 5000, NOW() - INTERVAL '15 days', NOW()),
        (${p.ceilOver}, 'Ceiling 10500000', FALSE, 10500000, 10502000, TRUE, 5000, 5000, 5000, NOW() - INTERVAL '15 days', NOW());
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated)
      VALUES
        (${p.existingWs}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '1 day')::date, 1000, 200, TRUE),
        (${p.existingWs}, (NOW() AT TIME ZONE 'UTC')::date, 1921, 300, TRUE),
        (${p.trueDay1}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '1 day')::date, 200, 50, TRUE),
        (${p.trueDay1}, (NOW() AT TIME ZONE 'UTC')::date, 800, 120, TRUE),
        (${p.ceilExact}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '7 days')::date, 9995001, 10000001, TRUE),
        (${p.ceilExact}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '1 day')::date, 9999001, 10000100, TRUE),
        (${p.ceilExact}, (NOW() AT TIME ZONE 'UTC')::date, 10000001, 10000500, TRUE),
        (${p.ceilOver}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '7 days')::date, 10495000, 10500000, TRUE),
        (${p.ceilOver}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '1 day')::date, 10499000, 10501000, TRUE),
        (${p.ceilOver}, (NOW() AT TIME ZONE 'UTC')::date, 10500000, 10502000, TRUE);
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES (${ws.id}, ${kw.id}, ${p.existingWs}, 1, FALSE, NOW() - INTERVAL '5 days');`;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at)
      VALUES
        (${fNew.id}, ${ws.id}, ${p.existingWs}, 'newborn', TRUE, NOW()),
        (${fNew.id}, ${ws.id}, ${p.trueDay1}, 'newborn', TRUE, NOW()),
        (${fNew.id}, ${ws.id}, ${p.ceilExact}, 'newborn', TRUE, NOW() - INTERVAL '10 days'),
        (${fNew.id}, ${ws.id}, ${p.ceilOver}, 'newborn', TRUE, NOW() - INTERVAL '10 days');
    `;

    const winByPin = Object.fromEntries((await queryAnchoredPinWindowMetrics(tx, fNew.id, ws.id)).map((r) => [r.pin_id, r]));
    assert.equal(Number(winByPin[p.existingWs]?.ws_daily_save_velocity), 921, 'P1-13: already-tracked workspace pin retains +921/d on Day-1 in new campaign');
    assert.deepEqual(
      [winByPin[p.trueDay1]?.ws_daily_save_velocity ?? null, winByPin[p.trueDay1]?.ws_delta_saves_24h ?? null, winByPin[p.trueDay1]?.ws_gains_3d ?? null, winByPin[p.trueDay1]?.repins_3d ?? null],
      [null, null, null, null],
      'P1-13: genuinely Day-1 workspace pin stays strictly null across 24h and 3d windows'
    );
    assert.deepEqual([Number(winByPin[p.ceilExact].ws_daily_save_velocity), Number(winByPin[p.ceilExact].ws_delta_saves_24h), Number(winByPin[p.ceilExact].ws_gains_3d), Number(winByPin[p.ceilExact].repins_3d)], [0, 0, 0, 0]);
    assert.deepEqual([Number(winByPin[p.ceilOver].ws_daily_save_velocity), Number(winByPin[p.ceilOver].ws_delta_saves_24h), Number(winByPin[p.ceilOver].ws_gains_3d), Number(winByPin[p.ceilOver].repins_3d)], [0, 0, 0, 0]);

    const aggByPin = Object.fromEntries((await queryAggregatedFolderPins(tx, fNew.id, ws.id)).map((r) => [r.pin_id, r]));
    assert.deepEqual([Number(aggByPin[p.ceilExact].daily_save_velocity), Number(aggByPin[p.ceilExact].delta_saves_24h), Number(aggByPin[p.ceilOver].daily_save_velocity), Number(aggByPin[p.ceilOver].delta_saves_24h)], [0, 0, 0, 0]);
    assert.equal(aggByPin[p.trueDay1]?.daily_save_velocity ?? null, null);

    const crossover = await calculateFolderCrossover(tx, fNew.id, { refresh: true, workspaceId: ws.id });
    const crossByPin = Object.fromEntries(crossover.all_pins.map((r) => [r.pin_id, r]));
    assert.equal(crossByPin[p.existingWs]?.daily_save_velocity, 921);
    assert.deepEqual([crossByPin[p.trueDay1]?.daily_save_velocity, crossByPin[p.trueDay1]?.delta_saves_24h, crossByPin[p.trueDay1]?.gains_3d, crossByPin[p.trueDay1]?.repins_gains_3d], [null, null, null, null]);
    assert.deepEqual([
      crossByPin[p.ceilExact].daily_save_velocity, crossByPin[p.ceilExact].delta_saves_24h, crossByPin[p.ceilExact].gains_3d, crossByPin[p.ceilExact].repins_gains_3d,
      crossByPin[p.ceilOver].daily_save_velocity, crossByPin[p.ceilOver].delta_saves_24h, crossByPin[p.ceilOver].gains_3d, crossByPin[p.ceilOver].repins_gains_3d
    ], [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual([crossover.summary.multi_window_gains['24h'].saves, crossover.summary.multi_window_gains['3d'].saves], [921, 0], 'Summary 24h/3d totals must exclude Day-1 & 10M+ phantom gains');

    const ctpByPin = Object.fromEntries((await listCampaignTrackedPins(tx, { folderId: fNew.id, workspaceId: ws.id })).map((r) => [r.pin_id, r]));
    assert.deepEqual([Number(ctpByPin[p.ceilExact].gains_7d), Number(ctpByPin[p.ceilOver].gains_7d)], [0, 0], 'P2-14: listCampaignTrackedPins suppresses ump.save_count>=10000001 gains_7d=5000 to 0');
    _resetCacheEpochsForTest();
  });
}
