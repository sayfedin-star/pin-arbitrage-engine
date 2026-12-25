/**
 * tests/pg16/helpers/wave2-campaign-ssot-pg16-tests.mjs
 *
 * Live PostgreSQL 16 Integration & Warmed EXPLAIN Proof Suite for Wave 2
 * (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. `monopoly_domain_count` L0 SSOT parity with `folders-read-counters-sql.mjs` (`domain_count`):
 *     excludes `pinterest.co.uk`, `i.pinimg.com`, linkless rows, blocked TLDs (`.example`), and
 *     deduplicates `www.<host>` vs `<host>` identically on live PG16.
 *  2. `seed_counts` via `buildCampaignUnifiedSeedCountsCteSql(..., { folderPinsCteName: 'folder_pins' })`
 *     matches `listCampaignPinGraphSeeds` & `queryFolderOverviewAuxCounts` 1:1 on live PG16, with
 *     warmed EXPLAIN proving single `keyword_serp_positions` scan and `<= 15 ms` on `querySingleFolderWithCounts`.
 *  3. Campaign Overview Plan C warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` proving `0` pre-LIMIT
 *     `pins_daily_metrics` scans on `24h`/`all`, `0` correlated SubPlans in `campaign_summary`/`top_creators_agg`,
 *     and identical O(1) summary math across 4-pin (single-page) and 50-pin (multi-page) campaigns.
 */

import assert from 'node:assert/strict';

import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { buildCampaignSummaryCtesSql } from '../../../src/modules/keywords/folders-crossover-page-sql.mjs';
import { queryAggregatedFolderPins, queryFolderOverviewAuxCounts } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { querySingleFolderWithCounts } from '../../../src/modules/keywords/folders-read-sql.mjs';
import { listCampaignPinGraphSeeds } from '../../../src/modules/workspaces/pin-graph-seeds-service.mjs';
import {
  measurePg16CpuScale,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave2_ssot_rollback__');
async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); }
  catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}
async function createWs(tx, slug) {
  const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`W2 ${slug}`}, ${slug}, 'layers', FALSE) RETURNING id;`;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

function collectPlanTreeStats(root) {
  const cteNames = new Set();
  const correlatedSubPlans = [];
  const relationScans = [];
  const walk = (n, parentCte = null) => {
    if (!n || typeof n !== 'object') return;
    const subName = typeof n['Subplan Name'] === 'string' ? n['Subplan Name'] : null;
    const activeCte = subName && subName.startsWith('CTE ') ? subName : parentCte;
    if (subName && subName.startsWith('CTE ')) cteNames.add(subName);
    if (n['Parent Relationship'] === 'SubPlan' && subName && /^SubPlan \d+/.test(subName)) {
      correlatedSubPlans.push({ parentCte: activeCte, subName, nodeType: n['Node Type'] });
    }
    if (typeof n['Relation Name'] === 'string') {
      relationScans.push({
        relation: n['Relation Name'],
        nodeType: n['Node Type'],
        parentCte: activeCte,
        actualLoops: Number(n['Actual Loops'] ?? 0)
      });
    }
    if (Array.isArray(n.Plans)) for (const c of n.Plans) walk(c, activeCte);
  };
  walk(root);
  return { cteNames: [...cteNames], correlatedSubPlans, relationScans };
}

function medianOf(nums) {
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function proveMonopolyDomainCountParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `w2-dom-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      // 1a. Direct SQL evaluation of `eligible_domains_agg` on un-normalized raw strings (independent of UMP trigger)
      const [rawEval] = await tx`
        WITH membership_union AS (
          SELECT NULL::text AS pin_id, NULL::text AS surface_name, NULL::int AS kw_id WHERE FALSE
        ),
        folder_kw_meta AS (
          SELECT NULL::int AS keyword_id, NULL::text AS kw_low WHERE FALSE
        ),
        base_pins AS (
          SELECT * FROM (VALUES
            ('992010000000000001'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'www.artisan-shop.com'::text, FALSE, NULL::text, 'sig1'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE),
            ('992010000000000002'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'artisan-shop.com'::text, FALSE, NULL::text, 'sig2'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE),
            ('992010000000000003'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'craft-bakery.org'::text, FALSE, NULL::text, 'sig3'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE),
            ('992010000000000004'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'pinterest.co.uk'::text, FALSE, NULL::text, 'sig4'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE),
            ('992010000000000005'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'i.pinimg.com'::text, FALSE, NULL::text, 'sig5'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE),
            ('992010000000000006'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'hidden-linkless.com'::text, TRUE, NULL::text, 'sig6'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE),
            ('992010000000000007'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'www.shop.example'::text, FALSE, NULL::text, 'sig7'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE),
            ('992010000000000008'::text, FALSE, FALSE, FALSE, FALSE, ARRAY[]::text[], 0, 'shop.example'::text, FALSE, NULL::text, 'sig8'::text, 100::bigint, 10::bigint, NULL::double precision, NULL::bigint, NULL::bigint, NULL::bigint, NULL::text, FALSE)
          ) AS v(
            pin_id, has_active_rank, has_vault_rank, is_newborn_tracked, is_tracked_pin, tracked_sources,
            active_serp_slots_count, clean_dom_low, is_linkless, clean_creator_low, creative_dedupe_key,
            save_count, repin_count, fast_vel_24h, fast_repins_24h, fast_gains_3d, fast_repins_3d,
            newborn_seed_query, is_deleted
          )
        ),
        ${buildCampaignSummaryCtesSql(tx)}
        SELECT monopoly_domain_count FROM campaign_summary;
      `;
      assert.equal(Number(rawEval.monopoly_domain_count), 2, 'eligible_domains_agg must dedupe www.artisan-shop.com/artisan-shop.com, include craft-bakery.org, and exclude pinterest.co.uk, i.pinimg.com, is_linkless=TRUE & .example');

      // 1b. End-to-end live PG16 table parity: calculateFolderCrossover.summary.monopoly_domain_count === querySingleFolderWithCounts.domain_count
      const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'W2 Domain Parity', 'default') RETURNING id;`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`w2 dom kw ${suf}`}, ${`w2-dom-kw-${suf}`}) RETURNING id;`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kw.id}, TRUE);`;

      const pinSpecs = [
        ['992020000000000001', 'www.artisan-shop.com', 'https://www.artisan-shop.com/p1', false],
        ['992020000000000002', 'artisan-shop.com', 'https://artisan-shop.com/p2', false],
        ['992020000000000003', 'craft-bakery.org', 'https://craft-bakery.org/p3', false],
        ['992020000000000004', 'pinterest.co.uk', 'https://pinterest.co.uk/pin/1', false],
        ['992020000000000005', 'i.pinimg.com', 'https://i.pinimg.com/736x/x.jpg', false],
        ['992020000000000006', 'Uploaded by user', null, true],
        ['992020000000000007', 'www.shop.example', 'https://www.shop.example/a', false],
        ['992020000000000008', 'shop.example', 'https://shop.example/b', false]
      ];
      for (let i = 0; i < pinSpecs.length; i++) {
        const [pid, dom, dest, isLinkless] = pinSpecs[i];
        await tx`
          INSERT INTO public.universal_master_pins (pin_id, title, domain, destination_url, is_linkless, save_count, is_hydrated, pin_status, last_scraped_at)
          VALUES (${pid}, ${`W2 Dom Pin ${i + 1}`}, ${dom}, ${dest}, ${isLinkless}, 200, TRUE, 'live', NOW());
        `;
        await tx`
          INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
          VALUES (${wid}, ${kw.id}, ${pid}, ${i + 1}, FALSE, NOW() - INTERVAL '5 days');
        `;
      }

      const [headerRow, crossover] = await Promise.all([
        querySingleFolderWithCounts(tx, { fid: folder.id, wid }),
        calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true })
      ]);
      assert.equal(Number(headerRow.domain_count), 2, 'folders-read-counters-sql domain_count must equal 2');
      assert.equal(Number(crossover.summary.monopoly_domain_count), Number(headerRow.domain_count), 'monopoly_domain_count must match folders-read-counters-sql domain_count 1:1');
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function proveSeedCountsParityAndSingleKspScanExplain(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `w2-seed-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'W2 Seed Parity', 'default') RETURNING id;`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`w2 seed kw ${suf}`}, ${`w2-seed-kw-${suf}`}) RETURNING id;`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kw.id}, TRUE);`;

      const p = {
        serpCrawled: '992030000000000001',
        serpUncrawled: '992030000000000002',
        serpIgnored: '992030000000000003',
        vaultCrawled: '992030000000000004',
        nbDirectCrawled: '992030000000000005',
        nbDismissed: '992030000000000006',
        nbKwCrawled: '992030000000000007',
        relActiveCrawled: '992030000000000008',
        relInactiveCrawled: '992030000000000009',
        manualQueued: '992030000000000010',
        manualOverlapSerp: '992030000000000011'
      };
      for (const [label, pid] of Object.entries(p)) {
        await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status) VALUES (${pid}, ${`Seed ${label}`}, 'seedshop.com', 300, TRUE, 'live');`;
      }

      // SERP positions (active, ignored, vault, manual overlap)
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at) VALUES
          (${wid}, ${kw.id}, ${p.serpCrawled}, 1, 1, FALSE, NOW() - INTERVAL '4 days'),
          (${wid}, ${kw.id}, ${p.serpUncrawled}, 2, 2, FALSE, NOW() - INTERVAL '4 days'),
          (${wid}, ${kw.id}, ${p.serpIgnored}, 3, 3, FALSE, NOW() - INTERVAL '4 days'),
          (${wid}, ${kw.id}, ${p.vaultCrawled}, NULL, 4, TRUE, NOW() - INTERVAL '4 days'),
          (${wid}, ${kw.id}, ${p.manualOverlapSerp}, 5, 5, FALSE, NOW() - INTERVAL '4 days');
      `;
      await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wid}, ${kw.id}, ${p.serpIgnored});`;

      // Newborn pins (direct, dismissed, keyword-matched)
      await tx`
        INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, source_keyword_id, seed_query, stage, qualified, first_seen_at) VALUES
          (${wid}, ${folder.id}, ${p.nbDirectCrawled}, ${kw.id}, ${`w2 seed kw ${suf}`}, 'discovered', TRUE, NOW() - INTERVAL '3 days'),
          (${wid}, ${folder.id}, ${p.nbDismissed}, ${kw.id}, ${`w2 seed kw ${suf}`}, 'discovered', TRUE, NOW() - INTERVAL '3 days'),
          (${wid}, NULL, ${p.nbKwCrawled}, ${kw.id}, ${`w2 seed kw ${suf}`}, 'discovered', TRUE, NOW() - INTERVAL '3 days');
      `;
      await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wid}, ${folder.id}, ${p.nbDismissed});`;

      // Tracked related pins (active vs inactive)
      await tx`
        INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at) VALUES
          (${folder.id}, ${wid}, ${p.relActiveCrawled}, 'related', TRUE, NOW() - INTERVAL '2 days'),
          (${folder.id}, ${wid}, ${p.relInactiveCrawled}, 'related', FALSE, NOW() - INTERVAL '2 days');
      `;

      // Manual seeds (1 queued-only + 1 overlapping with active crawled SERP pin)
      await tx`
        INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status) VALUES
          (${folder.id}, ${wid}, ${p.manualQueued}, 'manual', 'queued'),
          (${folder.id}, ${wid}, ${p.manualOverlapSerp}, 'manual', 'queued');
      `;

      // Crawled cluster_seeds (excluding manualQueued; serpUncrawled has NULL last_crawled_at)
      const crawledIds = [
        p.serpCrawled, p.serpIgnored, p.vaultCrawled, p.nbDirectCrawled,
        p.nbDismissed, p.nbKwCrawled, p.relActiveCrawled, p.relInactiveCrawled, p.manualOverlapSerp
      ];
      await tx`
        INSERT INTO public.cluster_seeds (pin_id, last_crawled_at)
        SELECT id, NOW() - INTERVAL '1 day' FROM UNNEST(${crawledIds}::text[]) AS t(id);
      `;
      await tx`INSERT INTO public.cluster_seeds (pin_id, last_crawled_at) VALUES (${p.serpUncrawled}, NULL);`;

      await tx`ANALYZE public.keyword_folders, public.keyword_folder_items, public.keyword_serp_positions, public.workspace_newborn_pins, public.campaign_tracked_pins, public.campaign_pin_graph_seeds, public.cluster_seeds, public.universal_master_pins;`;
      await tx`SET LOCAL jit = off;`;

      // Expected deduplicated seeds (7): serpCrawled, vaultCrawled, nbDirectCrawled, nbKwCrawled, relActiveCrawled, manualQueued, manualOverlapSerp
      const [listedSeeds, singleFolder, auxCounts] = await Promise.all([
        listCampaignPinGraphSeeds(tx, { folderId: folder.id, workspaceId: wid }),
        querySingleFolderWithCounts(tx, { fid: folder.id, wid }),
        queryFolderOverviewAuxCounts(tx, folder.id, wid)
      ]);
      assert.equal(listedSeeds.length, 7, `Expected 7 unified seeds, got ${listedSeeds.map((s) => s.seed_pin_id).join(',')}`);
      assert.equal(Number(singleFolder.pin_graph_seeds_count), listedSeeds.length, 'querySingleFolderWithCounts seed_counts must match listCampaignPinGraphSeeds 1:1');
      assert.equal(Number(auxCounts.pin_graph_seeds_count), listedSeeds.length, 'queryFolderOverviewAuxCounts seed_counts must match listCampaignPinGraphSeeds 1:1');

      const { cpuScale } = await measurePg16CpuScale(tx);
      const cap = [];
      await querySingleFolderWithCounts(createExplainRecorder(tx, cap), { fid: folder.id, wid });
      assert.equal(cap.length, 1);
      const exp = await runWarmedCapturedExplain(tx, cap[0], { warmup: 2, samples: 5 });
      assertExplainPerfLock(exp, { label: 'Wave2 querySingleFolderWithCounts', cpuScale, maxBaseMs: 15, maxTempWrittenBlocks: 0 });
      const diag = collectPlanTreeStats(exp.bestPlan.Plan);
      const kspScans = diag.relationScans.filter((s) => s.relation === 'keyword_serp_positions');
      const kspOutsideMembership = kspScans.filter((s) => s.parentCte !== 'CTE _base_scope' && s.parentCte !== 'CTE folder_pins');
      assert.equal(kspOutsideMembership.length, 0, `seed_counts & outer query must perform 0 keyword_serp_positions scans outside membership CTE, saw ${JSON.stringify(kspScans)}`);
      assert.ok(kspScans.length >= 1 && kspScans.length <= 2 && kspScans.every((s) => s.actualLoops === 1), `Expected single-pass active/vault KSP scan (<=2 nodes, actualLoops=1), saw ${JSON.stringify(kspScans)}`);
      console.log(`[WAVE2-PG16-EXPLAIN] querySingleFolderWithCounts: minMs=${exp.minMs.toFixed(3)}ms medianMs=${medianOf(exp.runsMs).toFixed(3)}ms cpuScale=${cpuScale.toFixed(2)} bufs=${exp.analysis.totalSharedBlocks} kspNodes=${kspScans.length} kspOutsideMembership=${kspOutsideMembership.length}`);
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function proveOverviewPlanCExplainAndSmallVsLargeParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `w2-planc-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const [fOld, fSmall, fLarge] = await tx`
        INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES
          (${wid}, 'W2 Old Anchor Camp', 'default'),
          (${wid}, 'W2 Small 4-Pin Camp', 'default'),
          (${wid}, 'W2 Large 50-Pin Camp', 'default')
        RETURNING id;
      `;
      const [kwOld, kwSmall, kwLarge] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
          (${`w2 old kw ${suf}`}, ${`w2-old-kw-${suf}`}),
          (${`w2 small kw ${suf}`}, ${`w2-small-kw-${suf}`}),
          (${`w2 large kw ${suf}`}, ${`w2-large-kw-${suf}`})
        RETURNING id;
      `;
      await tx`
        INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES
          (${wid}, ${kwOld.id}, TRUE), (${wid}, ${kwSmall.id}, TRUE), (${wid}, ${kwLarge.id}, TRUE);
      `;
      await tx`
        INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES
          (${fOld.id}, ${wid}, ${kwOld.id}, TRUE),
          (${fSmall.id}, ${wid}, ${kwSmall.id}, TRUE),
          (${fLarge.id}, ${wid}, ${kwLarge.id}, TRUE);
      `;

      const pShared = '992040000000000001';
      const pMulti = '992040000000000002';
      const pDay1 = '992040000000000003';
      const pCeil = '992040000000000004';
      await tx`
        INSERT INTO public.universal_master_pins (
          pin_id, title, clean_domain, creator_username, save_count, repin_count,
          daily_save_velocity, delta_saves_24h, daily_repin_velocity, delta_repins_24h,
          is_hydrated, pin_status, first_discovered_at, last_scraped_at
        ) VALUES
          (${pShared}, 'Shared Existing WS Pin', 'craftsite.com', 'maker_w2', 1921, 300, 921, 921, 50, 50, TRUE, 'live', NOW() - INTERVAL '10 days', NOW()),
          (${pMulti}, 'Multi-Day Normal Pin', 'craftsite.com', 'maker_w2', 1200, 180, 40, 40, 12, 12, TRUE, 'live', NOW() - INTERVAL '10 days', NOW()),
          (${pDay1}, 'True Day-1 Pin', 'craftsite.com', 'maker_w2', 800, 100, 600, 600, 80, 80, TRUE, 'live', NOW() - INTERVAL '10 days', NOW()),
          (${pCeil}, 'Ceiling 10M+ Pin', 'craftsite.com', 'maker_w2', 10000001, 10000200, 5000, 5000, 500, 500, TRUE, 'live', NOW() - INTERVAL '15 days', NOW());
      `;
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES
          (${pShared}, ((NOW() AT TIME ZONE 'UTC')::date - 4), 700, 150, TRUE),
          (${pShared}, ((NOW() AT TIME ZONE 'UTC')::date - 1), 1000, 250, TRUE),
          (${pShared}, (NOW() AT TIME ZONE 'UTC')::date, 1921, 300, TRUE),
          (${pMulti}, ((NOW() AT TIME ZONE 'UTC')::date - 4), 1050, 140, TRUE),
          (${pMulti}, ((NOW() AT TIME ZONE 'UTC')::date - 1), 1160, 168, TRUE),
          (${pMulti}, (NOW() AT TIME ZONE 'UTC')::date, 1200, 180, TRUE),
          (${pDay1}, ((NOW() AT TIME ZONE 'UTC')::date - 4), 100, 10, TRUE),
          (${pDay1}, ((NOW() AT TIME ZONE 'UTC')::date - 1), 200, 20, TRUE),
          (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date, 800, 100, TRUE),
          (${pCeil}, ((NOW() AT TIME ZONE 'UTC')::date - 4), 9995000, 10000001, TRUE),
          (${pCeil}, ((NOW() AT TIME ZONE 'UTC')::date - 1), 9999000, 10000100, TRUE),
          (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date, 10000001, 10000200, TRUE);
      `;

      // Anchor pShared 5 days ago in fOld so ws_pin_anchors unblocks per-pin velocity=921
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES (${wid}, ${kwOld.id}, ${pShared}, 1, FALSE, NOW() - INTERVAL '5 days');`;

      // Wire the 4 core pins into BOTH fSmall (4 pins total) and fLarge (50 pins total) with identical folder anchor dates
      for (const kwId of [kwSmall.id, kwLarge.id]) {
        await tx`
          INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
            (${wid}, ${kwId}, ${pShared}, 1, FALSE, NOW()),
            (${wid}, ${kwId}, ${pMulti}, 2, FALSE, NOW() - INTERVAL '6 days'),
            (${wid}, ${kwId}, ${pDay1}, 3, FALSE, NOW()),
            (${wid}, ${kwId}, ${pCeil}, 4, FALSE, NOW() - INTERVAL '10 days');
        `;
      }

      // Add 46 extra Day-1 pins to fLarge -> 50 total pins (5 pages at page_size=10)
      const extraIds = Array.from({ length: 46 }, (_, i) => String(992040000000000101n + BigInt(i)));
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, save_count, repin_count, daily_save_velocity, delta_saves_24h, is_hydrated, pin_status, first_discovered_at, last_scraped_at)
        SELECT id, 'Extra Day-1 Pin ' || id, 'extrasite.com', 'maker_extra', 250, 30, 300, 300, TRUE, 'live', NOW() - INTERVAL '10 days', NOW()
        FROM UNNEST(${extraIds}::text[]) AS t(id);
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
        SELECT ${wid}, ${kwLarge.id}, id, (4 + ord)::int, FALSE, NOW()
        FROM UNNEST(${extraIds}::text[]) WITH ORDINALITY AS t(id, ord);
      `;

      await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.pins_daily_metrics, public.keyword_folder_items, public.tracked_keywords;`;
      await tx`SET LOCAL jit = off;`;

      // Identical O(1) summary math across 4-pin single-page and 50-pin multi-page campaigns (24h & 3d)
      const small24 = await calculateFolderCrossover(tx, fSmall.id, { workspaceId: wid, refresh: true, window: '24h', page: 1, pageSize: 10 });
      const large24P1 = await calculateFolderCrossover(tx, fLarge.id, { workspaceId: wid, refresh: true, window: '24h', page: 1, pageSize: 10 });
      const large24P2 = await calculateFolderCrossover(tx, fLarge.id, { workspaceId: wid, window: '24h', page: 2, pageSize: 10 });
      assert.deepEqual([small24.summary.total_unique_pins, large24P1.summary.total_unique_pins, large24P1.pagination.total_pages], [4, 50, 5]);
      assert.deepEqual(small24.summary.multi_window_gains['24h'], { saves: 40, repins: 12, saves_coverage: 2, repins_coverage: 2 });
      assert.deepEqual(small24.summary.multi_window_gains['24h'], large24P1.summary.multi_window_gains['24h'], '4-pin and 50-pin campaigns must produce identical O(1) 24h summary math');
      assert.deepEqual(large24P1.summary.multi_window_gains['24h'], large24P2.summary.multi_window_gains['24h'], 'Page 1 and Page 2 must share identical summary');
      assert.deepEqual(small24.summary.multi_window_gains['3d'], { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 });
      assert.deepEqual(small24.summary.multi_window_gains['3d'], large24P1.summary.multi_window_gains['3d']);
      assert.equal(small24.summary.avg_daily_velocity, 20);
      assert.equal(small24.summary.avg_daily_velocity, large24P1.summary.avg_daily_velocity);
      assert.equal(small24.all_pins.find((x) => x.pin_id === pShared)?.daily_save_velocity, 921, 'Per-pin P1-13 anchored velocity stays intact on row');

      const small3d = await calculateFolderCrossover(tx, fSmall.id, { workspaceId: wid, window: '3d', page: 1, pageSize: 10 });
      const large3d = await calculateFolderCrossover(tx, fLarge.id, { workspaceId: wid, window: '3d', page: 1, pageSize: 10 });
      assert.deepEqual(small3d.summary.multi_window_gains['3d'], { saves: 150, repins: 40, saves_coverage: 2, repins_coverage: 2 });
      assert.deepEqual(small3d.summary.multi_window_gains['3d'], large3d.summary.multi_window_gains['3d'], '4-pin and 50-pin campaigns must produce identical 3d summary math');

      // Warmed EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) on Plan C 24h & all
      const { cpuScale } = await measurePg16CpuScale(tx);
      const preLimitCtes = new Set(['CTE membership_union', 'CTE base_raw', 'CTE base_pins', 'CTE campaign_summary', 'CTE top_creators_agg', 'CTE creator_kw_counts', 'CTE eligible_domains_agg', 'CTE filtered_pins', 'CTE paged_pins']);
      for (const win of ['24h', 'all']) {
        const cap = [];
        await queryAggregatedFolderPins(createExplainRecorder(tx, cap), fLarge.id, wid, {
          queryOpts: { window: win, scope: 'all', sort: 'velocity_desc', page: 1, pageSize: 10, q: '', tags: [], tagMode: 'anchors', domain: '', creator: '' }
        });
        assert.equal(cap.length, 1);
        const exp = await runWarmedCapturedExplain(tx, cap[0], { warmup: 2, samples: 5 });
        assertExplainPerfLock(exp, { label: `Wave2 Plan C Overview (${win})`, cpuScale, maxBaseMs: 30, maxTempWrittenBlocks: 0 });
        const diag = collectPlanTreeStats(exp.bestPlan.Plan);
        assert.equal(diag.cteNames.includes('CTE paged_pins'), true, `Plan C (${win}) must materialize paged_pins LIMIT`);
        assert.equal(diag.cteNames.includes('CTE pin_3d_metrics'), false, `Plan C (${win}) must omit pin_3d_metrics`);
        const preLimitPdmScans = diag.relationScans.filter((s) => s.relation === 'pins_daily_metrics' && s.parentCte !== null && preLimitCtes.has(s.parentCte));
        assert.equal(preLimitPdmScans.length, 0, `Plan C (${win}) must have 0 pre-LIMIT pins_daily_metrics scans, saw ${JSON.stringify(preLimitPdmScans)}`);
        const postLimitPdmScans = diag.relationScans.filter((s) => s.relation === 'pins_daily_metrics' && s.parentCte === null);
        for (const s of postLimitPdmScans) {
          assert.ok(s.actualLoops <= 10, `Post-LIMIT pins_daily_metrics scan must execute <= pageSize (10) loops, saw ${s.actualLoops}`);
        }
        const summarySubPlans = diag.correlatedSubPlans.filter((s) => s.parentCte === 'CTE campaign_summary' || s.parentCte === 'CTE top_creators_agg' || s.parentCte === 'CTE eligible_domains_agg');
        assert.equal(summarySubPlans.length, 0, `Plan C (${win}) campaign_summary/top_creators_agg must have 0 correlated SubPlans, saw ${JSON.stringify(summarySubPlans)}`);
        console.log(`[WAVE2-PG16-EXPLAIN] overview_plan_c_${win}: minMs=${exp.minMs.toFixed(3)}ms medianMs=${medianOf(exp.runsMs).toFixed(3)}ms cpuScale=${cpuScale.toFixed(2)} bufs=${exp.analysis.totalSharedBlocks} preLimitPdm=${preLimitPdmScans.length} postLimitPdmMaxLoops=${Math.max(0, ...postLimitPdmScans.map((s) => s.actualLoops))} summarySubPlans=${summarySubPlans.length}`);
      }
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

export async function runWave2CampaignSsotPg16Tests(sql) {
  await proveMonopolyDomainCountParity(sql);
  await proveSeedCountsParityAndSingleKspScanExplain(sql);
  await proveOverviewPlanCExplainAndSmallVsLargeParity(sql);
}
