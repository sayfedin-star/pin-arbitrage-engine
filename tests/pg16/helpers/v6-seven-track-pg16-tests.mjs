/**
 * tests/pg16/helpers/v6-seven-track-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof for the V6 7-Track Overhaul (< 450 LOC):
 *  1. Zero-DDL lock (38 public base tables, canonical V6 migrations).
 *  2. Track 2: Display-parity `ROUND(..., 1)` numeric domain filters (`minSaves`, `minVelocity`,
 *     AND/OR logic, `-1` sentinel exclusion, legacy presets) across fast rollup & CTE paths.
 *  3. Track 4: Watchlist Zero-DDL watched-domain bridge (verified website + `ws_domain_owners` +
 *     indexed pinned URLs with 0% cross-WS bleed), short-circuited 3-tier Activity recency
 *     (`profile` -> `boards` -> `indexed_pins`), and workspace-scoped bulk mutations + orphan reaping.
 *  4. Track 7: 3-case uncapped `> 10,000,001` retention SQL across `competitor_profiles` &
 *     `competitor_history_snapshots` (Case C uncapped, Case A clamp retention/zeroing, Case B drop)
 *     plus `boards_desc` / `audience_desc` `listCompetitors` ordering.
 *  5. Track 5: 20-shard modulo-20 planners across Creators, Domains (WHOIS + ads.txt), and Taxonomy.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { createWorkspace } from '../../../src/modules/workspaces/context.mjs';
import {
  listDomainsIntelligenceFast
} from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildWhoisDueWhereFrag,
  buildAdsDueWhereFrag
} from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import { sqlFrag, execComposedSql } from '../../../src/lib/sql-fragments.mjs';
import {
  listWatchlist,
  bulkUpdateWatchlistItems,
  removeWatchlistItemsBulk
} from '../../../src/modules/workspaces/watchlist-service.mjs';
import {
  upsertTrackedCompetitorProfileSql,
  upsertSyncedCompetitorProfileSql
} from '../../../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { listCompetitors } from '../../../src/modules/creators/competitors-crud.mjs';
import {
  MAX_CREATOR_METRICS_SHARDS,
  computeCreatorMetricsShardCount,
  collectDueCreatorMetricsUsernames,
  loadDueCreatorMetricsTargets,
  upsertCreatorProfileMetricsBatch
} from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import {
  MAX_DOMAIN_SHARDS,
  computeDomainShardCount,
  parseDomainEnrichArgs,
  runDomainEnrichPlan
} from '../../../scripts/domain-enrich.mjs';
import { MAX_TAXONOMY_SHARDS, computeDynamicShardPlan } from '../../../scripts/lib/taxonomy-manifest-planner.mjs';
import { collectShardedGlobalDueTerms } from '../../../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_v6_seven_track_rollback__');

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

function makeMetricsRecord(username, reach, dReach24, dReach7, views, dViews24, dViews7, pins, boards) {
  return {
    username, display_name: username, avatar_url: null, bio: null, website_url: null,
    monthly_reach: reach, delta_reach_24h: dReach24, reach_delta_7d: dReach7,
    profile_views: views, delta_views_24h: dViews24, views_delta_7d: dViews7,
    total_pins: pins, delta_pins_24h: 0, pins_delta_7d: 0,
    total_boards: boards, delta_boards_24h: 0, boards_delta_7d: 0,
    follower_count: 50000, following_count: 10, profile_status: 'active',
    meta_update: {}, snap_meta: { delta_reach_24h: dReach24 }
  };
}

function makeSyncedPayload(cleanUsername, reach, dReach24, views, dViews24, boards) {
  return {
    cleanUsername, displayName: cleanUsername, avatarUrl: null, decodedBio: null, decodedWebsite: null,
    monthlyReach: reach, deltaReach24h: dReach24, reachDelta7d: dReach24,
    profileViews: views, deltaViews24h: dViews24, viewsDelta7d: dViews24,
    totalPins: 800, deltaPins24h: 0, pinsDelta7d: 0,
    totalBoards: boards, deltaBoards24h: 0, boardsDelta7d: 0,
    followers: 40000, following: 5, profileStatus: 'active', metaUpdate: {}, forceRefresh: true
  };
}

async function testTrack2DomainNumericFilters(tx) {
  const ws = await createWorkspace(tx, { name: 'PG16 Track2 Domains', icon: 'globe' });
  invalidateWorkspaceCaches(ws.id);

  const rollupRows = [
    ['parity-roundup.com', 1200, 4.96, 80],
    ['parity-below.com', 5000, 4.94, 90],
    ['parity-day1.com', 9000, -1, 95],
    ['parity-high.com', 800, 12.4, 85]
  ];
  for (const [domain, saves, vel, vis] of rollupRows) {
    await tx`
      INSERT INTO public.domain_intelligence_rollup (
        workspace_id, domain, total_pins, unique_urls, active_serp_pins,
        top10_pins, visibility_score, total_saves, daily_saves_velocity, avg_velocity, refreshed_at
      ) VALUES (${ws.id}, ${domain}, 5, 3, 5, 2, ${vis}, ${saves}, ${vel}, ${vel}, NOW());
    `;
  }

  const velOnly = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, minVelocity: 5, allowBackgroundRefresh: false });
  assert.deepEqual(velOnly.domains.map((d) => d.domain).sort(), ['parity-high.com', 'parity-roundup.com']);

  const comboAnd = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, minSaves: 1000, minVelocity: 5, logicMode: 'and', allowBackgroundRefresh: false });
  assert.deepEqual(comboAnd.domains.map((d) => d.domain), ['parity-roundup.com']);

  const comboOr = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, minSaves: 4000, minVelocity: 10, logicMode: 'or', allowBackgroundRefresh: false });
  assert.deepEqual(comboOr.domains.map((d) => d.domain).sort(), ['parity-below.com', 'parity-day1.com', 'parity-high.com']);
  assert.equal(comboOr.domains.find((d) => d.domain === 'parity-day1.com')?.daily_saves_velocity, null);

  const legacyPreset = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, savesFilter: 'ge_5k', allowBackgroundRefresh: false });
  assert.deepEqual(legacyPreset.domains.map((d) => d.domain).sort(), ['parity-below.com', 'parity-day1.com']);

  const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pg16 track2 cte term', 'pg16-track2-cte-term') RETURNING id;`;
  await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
  await tx`
    INSERT INTO public.universal_master_pins (pin_id, title, domain, clean_domain, destination_url, save_count)
    VALUES ('998877665501', 'CTE Pin', 'cte-domain.com', 'cte-domain.com', 'https://cte-domain.com/p1', 1500);
  `;
  await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kw.id}, '998877665501', 2, FALSE);`;
  const cteRes = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, minSaves: 1000, pillar: 'serp', allowBackgroundRefresh: false });
  assert.deepEqual(cteRes.domains.map((d) => d.domain), ['cte-domain.com']);
}

async function testTrack4WatchlistBridgeActivityAndBulk(tx) {
  const wsA = await createWorkspace(tx, { name: 'PG16 Track4 WSA', icon: 'eye' });
  const wsB = await createWorkspace(tx, { name: 'PG16 Track4 WSB', icon: 'eye' });
  invalidateWorkspaceCaches(wsA.id);
  invalidateWorkspaceCaches(wsB.id);

  for (const dom of ['alpha-shop.com', 'beta-blog.com', 'gamma-pins.com']) {
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsA.id}, 'domain', ${dom});`;
  }
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsB.id}, 'domain', 'wsb-only.com');`;

  const twoDaysAgoIso = new Date(Date.now() - 2 * 86400 * 1000).toISOString();
  const [cMeta] = await tx`
    INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, delta_reach_24h, last_pin_at, metadata)
    VALUES ('wl_t1_meta', 'Meta Creator', 'https://alpha-shop.com/', 60234500, 125000, ${twoDaysAgoIso}::timestamptz, ${jsonbParam(tx, { domain_verified: true })})
    RETURNING id;
  `;
  const [cBoard] = await tx`INSERT INTO public.competitor_profiles (username, display_name, metadata) VALUES ('wl_t2_board', 'Board Creator', '{}'::jsonb) RETURNING id;`;
  await tx`INSERT INTO public.competitor_boards (competitor_id, board_id, name, last_pinned_at) VALUES (${cBoard.id}, 'b-t2-1', 'Seasonal', NOW() - INTERVAL '15 days');`;
  await tx`
    INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at)
    VALUES ('ws_domain_owners', 'GL', ${String(wsA.id)}, ${jsonbParam(tx, { by_creator: { wl_t2_board: ['beta-blog.com'] } })}, NOW() + INTERVAL '1 hour')
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at;
  `;
  await tx`INSERT INTO public.competitor_profiles (username, display_name, metadata) VALUES ('wl_t3_pin', 'Pin Creator', '{}'::jsonb);`;
  await tx`
    INSERT INTO public.universal_master_pins (pin_id, creator_username, title, domain, clean_domain, created_at_pinterest)
    VALUES ('998877665511', 'wl_t3_pin', 'Gamma Pin', 'www.gamma-pins.com', 'www.gamma-pins.com', NOW() - INTERVAL '60 days');
  `;
  await tx`
    INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage)
    VALUES (${wsA.id}, '998877665511', 'discovered');
  `;
  await tx`
    INSERT INTO public.competitor_profiles (username, display_name, website_url, metadata)
    VALUES ('wl_wsb_leak', 'WSB Creator', 'https://wsb-only.com/', ${jsonbParam(tx, { domain_verified: true })});
  `;

  const [itemMeta] = await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, notes) VALUES (${wsA.id}, 'creator', 'wl_t1_meta', 'metrics_only', 'Core rival #tier1') RETURNING id;`;
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode) VALUES (${wsA.id}, 'creator', 'wl_t2_board', 'metrics_only');`;
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode) VALUES (${wsA.id}, 'creator', 'wl_t3_pin', 'metrics_only');`;
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode) VALUES (${wsA.id}, 'creator', 'wl_wsb_leak', 'metrics_only');`;
  const [wsBCreatorItem] = await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, notes) VALUES (${wsB.id}, 'creator', 'wl_wsb_leak', 'metrics_only', 'WSB private') RETURNING id;`;
  await tx`INSERT INTO public.cluster_seeds (pin_id, label) VALUES ('998877665599', 'orphan seed');`;
  const [wsAPinItem] = await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsA.id}, 'pin', '998877665599') RETURNING id;`;

  const listA = await listWatchlist(tx, { workspaceId: wsA.id });
  const byKeyA = new Map(listA.items.filter((i) => i.entity_type === 'creator').map((i) => [i.entity_key, i]));

  assert.deepEqual(byKeyA.get('wl_t1_meta')?.linked_watched_domains, ['alpha-shop.com']);
  assert.equal(byKeyA.get('wl_t1_meta')?.creator_last_pin_source, 'profile');
  assert.equal(byKeyA.get('wl_t1_meta')?.creator_activity_bucket, 'active_7d');
  assert.equal(byKeyA.get('wl_t1_meta')?.creator_monthly_reach, 60234500);
  assert.equal(byKeyA.get('wl_t1_meta')?.creator_delta_reach_24h, 125000);

  assert.deepEqual(byKeyA.get('wl_t2_board')?.linked_watched_domains, ['beta-blog.com']);
  assert.equal(byKeyA.get('wl_t2_board')?.creator_last_pin_source, 'boards');
  assert.equal(byKeyA.get('wl_t2_board')?.creator_activity_bucket, 'recent_30d');

  assert.deepEqual(byKeyA.get('wl_t3_pin')?.linked_watched_domains, ['gamma-pins.com']);
  assert.equal(byKeyA.get('wl_t3_pin')?.creator_last_pin_source, 'indexed_pins');
  assert.equal(byKeyA.get('wl_t3_pin')?.creator_activity_bucket, 'stale_90d');
  assert.deepEqual(byKeyA.get('wl_wsb_leak')?.linked_watched_domains, []);

  const listB = await listWatchlist(tx, { workspaceId: wsB.id });
  assert.deepEqual(listB.items.find((i) => i.entity_type === 'creator' && i.entity_key === 'wl_wsb_leak')?.linked_watched_domains, ['wsb-only.com']);

  const bulkUp = await bulkUpdateWatchlistItems(tx, {
    workspaceId: wsA.id, ids: [Number(itemMeta.id), Number(wsBCreatorItem.id)],
    sweepMode: 'full_sweep', addTag: 'Q4-Target'
  });
  assert.equal(bulkUp.updated_count, 1);
  assert.equal(bulkUp.items[0].sweep_mode, 'full_sweep');
  assert.equal(bulkUp.items[0].should_dispatch_full_sweep, true);
  assert.ok(bulkUp.items[0].tags.includes('q4-target'));

  const bulkDel = await removeWatchlistItemsBulk(tx, {
    workspaceId: wsA.id, ids: [Number(itemMeta.id), Number(wsAPinItem.id), Number(wsBCreatorItem.id)]
  });
  assert.equal(bulkDel.removed_count, 2);
  const [reapedSeed] = await tx`SELECT pin_id FROM public.cluster_seeds WHERE pin_id = '998877665599';`;
  assert.equal(reapedSeed, undefined);
  const [reapedCreator] = await tx`SELECT id FROM public.competitor_profiles WHERE id = ${cMeta.id};`;
  assert.equal(reapedCreator, undefined);
  const [wsbRow] = await tx`SELECT sweep_mode, notes FROM public.workspace_watchlist WHERE id = ${wsBCreatorItem.id};`;
  assert.equal(wsbRow?.sweep_mode, 'metrics_only');
  assert.equal(wsbRow?.notes, 'WSB private');
}

async function testTrack7UncappedSqlRetentionAndSort(tx) {
  const ws = await createWorkspace(tx, { name: 'PG16 Track7 Uncapped', icon: 'users' });
  const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Track7 Folder', ${ws.id}, 'default') RETURNING id;`;

  // Case C: Uncapped > 10,000,001 persists in profiles & snapshots with signed delta
  await upsertCreatorProfileMetricsBatch(tx, [
    makeMetricsRecord('uncapped_hero', 60234500, 420000, 900000, 45000000, 180000, 500000, 1200, 142)
  ], { forceRefresh: true });
  const [afterC] = await tx`SELECT id, monthly_reach, delta_reach_24h, profile_views FROM public.competitor_profiles WHERE username = 'uncapped_hero';`;
  assert.equal(Number(afterC.monthly_reach), 60234500);
  assert.equal(Number(afterC.delta_reach_24h), 420000);
  const [snapC] = await tx`SELECT monthly_reach, profile_views FROM public.competitor_history_snapshots WHERE competitor_id = ${afterC.id};`;
  assert.equal(Number(snapC.monthly_reach), 60234500);

  // Case A: Clamp sentinel (10,000,000 / 10,000,001) retains >10,000,001 and zeroes deltas
  await upsertCreatorProfileMetricsBatch(tx, [
    makeMetricsRecord('uncapped_hero', 10000000, 99999, 88888, 10000001, 77777, 66666, 1205, 142)
  ], { forceRefresh: true });
  const [afterA] = await tx`SELECT monthly_reach, delta_reach_24h, reach_delta_7d, profile_views, delta_views_24h FROM public.competitor_profiles WHERE id = ${afterC.id};`;
  assert.equal(Number(afterA.monthly_reach), 60234500);
  assert.equal(Number(afterA.delta_reach_24h), 0);
  assert.equal(Number(afterA.reach_delta_7d), 0);
  assert.equal(Number(afterA.profile_views), 45000000);
  assert.equal(Number(afterA.delta_views_24h), 0);
  const [snapA] = await tx`SELECT monthly_reach FROM public.competitor_history_snapshots WHERE competitor_id = ${afterC.id};`;
  assert.equal(Number(snapA.monthly_reach), 60234500);

  const trackedClamp = await upsertTrackedCompetitorProfileSql(tx, {
    cleanUsername: 'uncapped_hero', insertDisplayName: 'Uncapped Hero', explicitDisplayName: '',
    boundReach: 10000000, boundViews: 10000001, hasSyncedTelemetry: true,
    insertMetaPayload: {}, metaPatch: {}, forceTrackRefresh: true
  });
  assert.equal(Number(trackedClamp.monthly_reach), 60234500);

  // Case A on sub-10M creator stores 10,000,001 sentinel & zeroes deltas
  await upsertSyncedCompetitorProfileSql(tx, makeSyncedPayload('sub10m_clamped', 8500000, 10000, 7200000, 5000, 188));
  const clampedRow = await upsertSyncedCompetitorProfileSql(tx, makeSyncedPayload('sub10m_clamped', 10000000, 1500000, 10000000, 2800000, 188));
  assert.equal(Number(clampedRow.monthly_reach), 10000001);
  assert.equal(Number(clampedRow.delta_reach_24h), 0);

  // Case B: Authentic sub-10M drop (< 10,000,000) updates down immediately
  const droppedHero = await upsertSyncedCompetitorProfileSql(tx, makeSyncedPayload('uncapped_hero', 9200000, -150000, 8100000, -90000, 142));
  assert.equal(Number(droppedHero.monthly_reach), 9200000);

  const uncappedTop = await upsertSyncedCompetitorProfileSql(tx, makeSyncedPayload('uncapped_giant', 72000000, 310000, 55000000, 120000, 24));
  for (const cid of [afterC.id, clampedRow.id, uncappedTop.id]) {
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES (${folder.id}, ${ws.id}, ${cid}, TRUE, 'manual');`;
  }

  const byBoards = await listCompetitors(tx, { workspaceId: ws.id, folderId: folder.id, sort: 'boards_desc' });
  assert.deepEqual(byBoards.map((c) => c.username), ['sub10m_clamped', 'uncapped_hero', 'uncapped_giant']);

  const byAudience = await listCompetitors(tx, { workspaceId: ws.id, folderId: folder.id, sort: 'audience_desc' });
  assert.deepEqual(byAudience.map((c) => c.username), ['uncapped_giant', 'sub10m_clamped', 'uncapped_hero']);
  assert.equal(byAudience[0].delta_reach_24h, 310000);
  assert.equal(byAudience[1].delta_reach_24h, 0);
}

async function testTrack5Modulo20ShardPlanners(tx) {
  assert.equal(MAX_CREATOR_METRICS_SHARDS, 20);
  assert.equal(MAX_DOMAIN_SHARDS, 20);
  assert.equal(MAX_TAXONOMY_SHARDS, 20);
  assert.deepEqual(
    [0, -1, Number.NaN, null, 1, 8, 25, 200, 201, 400, 1800, 4000, 5757].map((n) => computeCreatorMetricsShardCount(n)),
    [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 9, 20, 20]
  );
  assert.deepEqual(
    [0, -1, Number.NaN, null, 1, 8, 25, 75, 76, 150, 600, 900, 1500].map((n) => computeDomainShardCount(n)),
    [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 8, 12, 20]
  );
  assert.equal(computeDynamicShardPlan(2000, { triggerSource: 'fanout' }).shardCount, 6);

  const ws = await createWorkspace(tx, { name: 'PG16 Track5 Mod20', icon: 'cpu' });
  const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Mod20 Folder', ${ws.id}, 'default') RETURNING id;`;

  const expectedCreators = new Set();
  const expectedDomains = new Set();
  const expectedTerms = new Set();

  for (let i = 1; i <= 25; i++) {
    const handle = `mod20creator${i}`;
    const domain = `mod20-site-${i}.com`;
    const slug = `mod20-tax-term-${i}`;
    expectedCreators.add(handle);
    expectedDomains.add(domain);
    expectedTerms.add(slug);
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode) VALUES (${ws.id}, 'creator', ${handle}, 'metrics_only');`;
    await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws.id}, ${domain});`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mod20 tax term ${i}`}, ${slug}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;
  }

  const dueCreatorsCount = (await collectDueCreatorMetricsUsernames(tx, { workspaceId: ws.id })).length;
  assert.deepEqual([dueCreatorsCount, computeCreatorMetricsShardCount(dueCreatorsCount)], [25, 1]);

  const domPlan25 = await runDomainEnrichPlan(tx, parseDomainEnrichArgs(['--plan', '--mode=all', `--workspace-id=${ws.id}`], {}));
  assert.deepEqual([domPlan25.hasWork, domPlan25.dueCount, domPlan25.shardCount, domPlan25.shards.length], [true, 25, 1, 1]);

  const domPlanCap8 = await runDomainEnrichPlan(tx, parseDomainEnrichArgs(['--plan', '--mode=all', `--workspace-id=${ws.id}`, '--max-limit=8'], {}));
  assert.deepEqual([domPlanCap8.hasWork, domPlanCap8.dueCount, domPlanCap8.shardCount, domPlanCap8.shards.length], [true, 8, 1, 1]);

  const assertExactPartition = async (label, expectedSet, loadShard) => {
    const seen = new Set();
    let nonEmpty = 0;
    for (let idx = 0; idx < 20; idx++) {
      const keys = await loadShard(idx);
      if (keys.length > 0) nonEmpty++;
      for (const k of keys) {
        assert.equal(seen.has(k), false, `Duplicate ${label} key "${k}" across modulo-20 shards`);
        seen.add(k);
      }
    }
    assert.deepEqual(Array.from(seen).sort(), Array.from(expectedSet).sort(), `${label} modulo-20 union must equal expected set`);
    assert.ok(nonEmpty >= 5, `${label} must spread across modulo-20 shards (got ${nonEmpty})`);
  };

  await assertExactPartition('creators', expectedCreators, async (idx) => (
    (await loadDueCreatorMetricsTargets(tx, { workspaceId: ws.id, workerIndex: idx, workerTotal: 20 })).map((r) => r.username)
  ));

  const scopeCte = buildWorkspaceExternalDomainsCteSql(ws.id);
  for (const [label, buildWhere] of [['domain-whois', buildWhoisDueWhereFrag], ['domain-ads', buildAdsDueWhereFrag]]) {
    await assertExactPartition(label, expectedDomains, async (idx) => {
      const tail = sqlFrag`
        SELECT sed.domain FROM scoped_external_domains sed
        LEFT JOIN domain_facts df ON df.domain = sed.domain
        WHERE ${buildWhere({ workerIndex: idx, workerTotal: 20 })};
      `;
      return (await execComposedSql(tx, ['', ' ', ''], scopeCte, tail)).map((r) => r.domain);
    });
  }

  await assertExactPartition('taxonomy', expectedTerms, async (idx) => (
    (await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: ws.id, workerIndex: idx, workerTotal: 20 })).shardDue.map((e) => e.slug)
  ));
}

export async function runV6SevenTrackPg16Tests(sql) {
  const [counts] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS table_count,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migration_count;
  `;
  assert.equal(Number(counts.table_count), EXPECTED_V6_BASE_TABLE_COUNT, `Batch 2 schema lock: strictly ${EXPECTED_V6_BASE_TABLE_COUNT} public tables`);
  assert.equal(Number(counts.migration_count), CANONICAL_V6_MIGRATIONS.length, `Zero-DDL invariant: strictly ${CANONICAL_V6_MIGRATIONS.length} locked migrations`);

  await withRolledBackTx(sql, testTrack2DomainNumericFilters);
  await withRolledBackTx(sql, testTrack4WatchlistBridgeActivityAndBulk);
  await withRolledBackTx(sql, testTrack7UncappedSqlRetentionAndSort);
  await withRolledBackTx(sql, testTrack5Modulo20ShardPlanners);
}
