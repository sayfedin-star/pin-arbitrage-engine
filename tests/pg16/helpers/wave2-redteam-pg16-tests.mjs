/**
 * tests/pg16/helpers/wave2-redteam-pg16-tests.mjs
 *
 * Live PostgreSQL 16 Regression Proof Suite for Wave 2 Red-Team Audit Remediations
 * (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. [P1 #1] Dismissed `displaced_vault` crawled seed exclusion + Active SERP (`is_displaced = FALSE`)
 *     auto-resurrection + active-but-dismissed `campaign_tracked_pins` exclusion 1:1 across
 *     `listCampaignPinGraphSeeds` (Mode A), `queryFolderOverviewAuxCounts` (Mode A), and `querySingleFolderWithCounts` (Mode B).
 *  2. [P1 #1] Unfoldered (`folder_id IS NULL`) crawled newborn pins matched ONLY via
 *     `crossover_blueprint.primary_keyword` or `newborn_runs`/`newborn_run_candidates` (`seed_query`/`matched_queries`)
 *     included 1:1 across Mode A & Mode B.
 *  3. [P2 #3 & #5] Multi-workspace (`WS1` vs `WS2`) fail-closed isolation across
 *     `querySingleFolderWithCounts`, `calculateFolderCrossover`, `queryFolderOverviewAuxCounts`,
 *     `listCampaignPinGraphSeeds`, and direct Mode B `buildCampaignUnifiedSeedCountsCteSql` folder-only predicates.
 *  4. [P2 #5] Empty 0-pin campaign, all-linkless/internal 0-eligible-domain campaign, and `'grace'` pin
 *     live PG16 wire/count parity (`active_pins_count`, `serp_presence: 'grace'`, `last_known_rank: 6`, `has_active_rank: true`).
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { queryFolderOverviewAuxCounts } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { querySingleFolderWithCounts } from '../../../src/modules/keywords/folders-read-sql.mjs';
import { listCampaignPinGraphSeeds } from '../../../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { buildCampaignUnifiedSeedCountsCteSql } from '../../../src/modules/workspaces/seed-ownership-sql.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave2_redteam_rollback__');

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

async function createWs(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`W2R ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function proveDismissedVaultAndAutoResurrectionSeedParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `w2r-dism-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const [folder] = await tx`
        INSERT INTO public.keyword_folders (workspace_id, name, project_id)
        VALUES (${wid}, 'W2R Seed Dismissal Parity', 'default')
        RETURNING id;
      `;
      const [kw] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
        VALUES (${`w2r dism kw ${suf}`}, ${`w2r-dism-kw-${suf}`})
        RETURNING id;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kw.id}, TRUE);`;

      const p = {
        vaultDismissed: '992101000000000001',
        vaultKept: '992101000000000002',
        activeResurrected: '992101000000000003',
        trackedDismissed: '992101000000000004',
        trackedKept: '992101000000000005'
      };
      const allIds = Object.values(p);
      for (const [label, pid] of Object.entries(p)) {
        await tx`
          INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status)
          VALUES (${pid}, ${`W2R ${label}`}, 'dismshop.com', 250, TRUE, 'live');
        `;
      }
      await tx`
        INSERT INTO public.cluster_seeds (pin_id, last_crawled_at)
        SELECT id, NOW() - INTERVAL '1 day' FROM UNNEST(${allIds}::text[]) AS t(id);
      `;

      // Displaced vault pins (1 dismissed, 1 kept) + active SERP pin (ALSO dismissed -> must auto-resurrect!)
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at) VALUES
          (${wid}, ${kw.id}, ${p.vaultDismissed}, NULL, 4, TRUE, NOW() - INTERVAL '4 days'),
          (${wid}, ${kw.id}, ${p.vaultKept}, NULL, 5, TRUE, NOW() - INTERVAL '4 days'),
          (${wid}, ${kw.id}, ${p.activeResurrected}, 1, 1, FALSE, NOW() - INTERVAL '4 days');
      `;
      // Active campaign_tracked_pins (1 dismissed -> must be excluded, 1 kept)
      await tx`
        INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at) VALUES
          (${folder.id}, ${wid}, ${p.trackedDismissed}, 'related', TRUE, NOW() - INTERVAL '2 days'),
          (${folder.id}, ${wid}, ${p.trackedKept}, 'related', TRUE, NOW() - INTERVAL '2 days');
      `;
      // Dismiss vaultDismissed, activeResurrected (active SERP overrides!), and trackedDismissed
      await tx`
        INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES
          (${wid}, ${folder.id}, ${p.vaultDismissed}),
          (${wid}, ${folder.id}, ${p.activeResurrected}),
          (${wid}, ${folder.id}, ${p.trackedDismissed});
      `;

      const [listedSeeds, auxCounts, singleFolder] = await Promise.all([
        listCampaignPinGraphSeeds(tx, { folderId: folder.id, workspaceId: wid }),
        queryFolderOverviewAuxCounts(tx, folder.id, wid),
        querySingleFolderWithCounts(tx, { fid: folder.id, wid })
      ]);

      const expectedIds = [p.vaultKept, p.activeResurrected, p.trackedKept].sort();
      const actualIds = listedSeeds.map((s) => s.seed_pin_id).sort();
      assert.deepEqual(actualIds, expectedIds, 'Mode A must exclude dismissed displaced_vault & dismissed tracked pins while auto-resurrecting active SERP');
      assert.equal(actualIds.includes(p.vaultDismissed), false);
      assert.equal(actualIds.includes(p.trackedDismissed), false);
      assert.equal(actualIds.includes(p.activeResurrected), true);
      assert.equal(Number(auxCounts.pin_graph_seeds_count), 3, 'queryFolderOverviewAuxCounts must match Mode A count (3)');
      assert.equal(Number(singleFolder.pin_graph_seeds_count), 3, 'querySingleFolderWithCounts (Mode B) must match Mode A count (3)');
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function proveUnfolderedNewbornBlueprintAndRunProvenanceSeedParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `w2r-nbprov-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const kwText = `w2r linen sofa ${suf}`;
      const [folder] = await tx`
        INSERT INTO public.keyword_folders (workspace_id, name, project_id)
        VALUES (${wid}, 'W2R Unfoldered Newborn Provenance', 'default')
        RETURNING id;
      `;
      const [kw] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
        VALUES (${kwText}, ${`w2r-linen-sofa-${suf}`})
        RETURNING id;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kw.id}, TRUE);`;

      const p = {
        nbBlueprint: '992102000000000001',
        nbRunSeed: '992102000000000002',
        nbRunMatched: '992102000000000003',
        nbUnrelated: '992102000000000004',
        nbBlueprintDismissed: '992102000000000005'
      };
      const allIds = Object.values(p);
      for (const [label, pid] of Object.entries(p)) {
        await tx`
          INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status)
          VALUES (${pid}, ${`W2R NB ${label}`}, 'nbprov.com', 180, TRUE, 'live');
        `;
      }
      await tx`
        INSERT INTO public.cluster_seeds (pin_id, last_crawled_at)
        SELECT id, NOW() - INTERVAL '1 day' FROM UNNEST(${allIds}::text[]) AS t(id);
      `;

      // Unfoldered (folder_id IS NULL) newborn rows with NULL source_keyword_id and non-matching seed_query
      await tx`
        INSERT INTO public.workspace_newborn_pins (
          workspace_id, folder_id, pin_id, source_keyword_id, seed_query, stage, qualified, crossover_blueprint, first_seen_at
        ) VALUES
          (${wid}, NULL, ${p.nbBlueprint}, NULL, 'unrelated seed a', 'discovered', TRUE, ${jsonbParam(tx, { primary_keyword: kwText })}, NOW() - INTERVAL '2 days'),
          (${wid}, NULL, ${p.nbRunSeed}, NULL, 'unrelated seed b', 'discovered', TRUE, ${jsonbParam(tx, {})}, NOW() - INTERVAL '2 days'),
          (${wid}, NULL, ${p.nbRunMatched}, NULL, 'unrelated seed c', 'discovered', TRUE, ${jsonbParam(tx, {})}, NOW() - INTERVAL '2 days'),
          (${wid}, NULL, ${p.nbUnrelated}, NULL, 'totally other kw', 'discovered', TRUE, ${jsonbParam(tx, { primary_keyword: 'totally other kw' })}, NOW() - INTERVAL '2 days'),
          (${wid}, NULL, ${p.nbBlueprintDismissed}, NULL, 'unrelated seed d', 'discovered', TRUE, ${jsonbParam(tx, { primary_keyword: kwText })}, NOW() - INTERVAL '2 days');
      `;
      await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wid}, ${folder.id}, ${p.nbBlueprintDismissed});`;

      // Newborn run + run candidates linking p.nbRunSeed (via seed_query) and p.nbRunMatched (via matched_queries)
      const [run] = await tx`
        INSERT INTO public.newborn_runs (workspace_id, folder_id, run_type, status, shards_total, shards_completed)
        VALUES (${wid}, NULL, 'discovery', 'completed', 1, 1)
        RETURNING id;
      `;
      await tx`
        INSERT INTO public.newborn_run_candidates (run_id, workspace_id, pin_id, seed_query, matched_queries, qualified_in_run) VALUES
          (${run.id}, ${wid}, ${p.nbRunSeed}, ${kwText}, ${jsonbParam(tx, [])}, TRUE),
          (${run.id}, ${wid}, ${p.nbRunMatched}, 'other run seed', ${jsonbParam(tx, [kwText])}, TRUE);
      `;

      const [listedSeeds, auxCounts, singleFolder] = await Promise.all([
        listCampaignPinGraphSeeds(tx, { folderId: folder.id, workspaceId: wid }),
        queryFolderOverviewAuxCounts(tx, folder.id, wid),
        querySingleFolderWithCounts(tx, { fid: folder.id, wid })
      ]);

      const expectedIds = [p.nbBlueprint, p.nbRunSeed, p.nbRunMatched].sort();
      assert.deepEqual(
        listedSeeds.map((s) => s.seed_pin_id).sort(),
        expectedIds,
        'Unfoldered blueprint & run-provenance crawled newborn pins must match 1:1 and exclude unrelated/dismissed pins'
      );
      assert.equal(Number(auxCounts.pin_graph_seeds_count), 3, 'queryFolderOverviewAuxCounts must include all 3 unfoldered provenance seeds');
      assert.equal(Number(singleFolder.pin_graph_seeds_count), 3, 'querySingleFolderWithCounts (Mode B) must match Mode A 1:1 for blueprint & run provenance');
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function proveMultiWorkspaceFailClosedIsolation(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid1 = await createWs(tx, `w2r-iso1-${suf}`);
    const wid2 = await createWs(tx, `w2r-iso2-${suf}`);
    invalidateWorkspaceCaches(wid1);
    invalidateWorkspaceCaches(wid2);
    try {
      const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid1}, 'WS1 Isolated Camp', 'default') RETURNING id;`;
      const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid2}, 'WS2 Isolated Camp', 'default') RETURNING id;`;
      const [kw1, kw2] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
          (${`w2r iso1 ${suf}`}, ${`w2r-iso1-${suf}`}),
          (${`w2r iso2 ${suf}`}, ${`w2r-iso2-${suf}`})
        RETURNING id;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid1}, ${kw1.id}, TRUE), (${wid2}, ${kw2.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${wid1}, ${kw1.id}, TRUE), (${f2.id}, ${wid2}, ${kw2.id}, TRUE);`;

      const pShared = '992103000000000001';
      const pWs1Only = '992103000000000002';
      const pWs2Only = '992103000000000003';
      const pWs2Tracked = '992103000000000004';
      const pWs2Manual = '992103000000000005';
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, domain, destination_url, is_linkless, save_count, is_hydrated, pin_status, last_scraped_at) VALUES
          (${pShared}, 'Shared Pin', 'shared-studio.com', 'https://shared-studio.com/p', FALSE, 400, TRUE, 'live', NOW()),
          (${pWs1Only}, 'WS1 Pin', 'ws1-craft.com', 'https://ws1-craft.com/p', FALSE, 300, TRUE, 'live', NOW()),
          (${pWs2Only}, 'WS2 Pin', 'ws2-atelier.org', 'https://ws2-atelier.org/p', FALSE, 500, TRUE, 'live', NOW()),
          (${pWs2Tracked}, 'WS2 Tracked Pin', 'ws2-tracked.net', 'https://ws2-tracked.net/p', FALSE, 220, TRUE, 'live', NOW()),
          (${pWs2Manual}, 'WS2 Manual Pin', 'ws2-manual.io', 'https://ws2-manual.io/p', FALSE, 150, TRUE, 'live', NOW());
      `;
      await tx`
        INSERT INTO public.cluster_seeds (pin_id, last_crawled_at)
        SELECT id, NOW() - INTERVAL '1 day' FROM UNNEST(${[pShared, pWs1Only, pWs2Only, pWs2Tracked]}::text[]) AS t(id);
      `;

      // WS1 owns pShared + pWs1Only (2 domains: shared-studio.com, ws1-craft.com; 2 crawled seeds)
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at) VALUES
          (${wid1}, ${kw1.id}, ${pShared}, 1, 1, FALSE, NOW() - INTERVAL '5 days'),
          (${wid1}, ${kw1.id}, ${pWs1Only}, 2, 2, FALSE, NOW() - INTERVAL '5 days');
      `;
      // WS2 owns pShared (displaced & dismissed in WS2 ONLY!) + pWs2Only + pWs2Tracked + pWs2Manual
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at) VALUES
          (${wid2}, ${kw2.id}, ${pShared}, NULL, 3, TRUE, NOW() - INTERVAL '5 days'),
          (${wid2}, ${kw2.id}, ${pWs2Only}, 1, 1, FALSE, NOW() - INTERVAL '5 days');
      `;
      await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${wid2}, ${f2.id}, ${pShared});`;
      await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${f2.id}, ${wid2}, ${pWs2Tracked}, 'related', TRUE);`;
      await tx`INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status) VALUES (${f2.id}, ${wid2}, ${pWs2Manual}, 'manual', 'queued');`;

      const [h1, ov1, aux1, seeds1, h2, ov2, aux2, seeds2] = await Promise.all([
        querySingleFolderWithCounts(tx, { fid: f1.id, wid: wid1 }),
        calculateFolderCrossover(tx, f1.id, { workspaceId: wid1, refresh: true }),
        queryFolderOverviewAuxCounts(tx, f1.id, wid1),
        listCampaignPinGraphSeeds(tx, { folderId: f1.id, workspaceId: wid1 }),
        querySingleFolderWithCounts(tx, { fid: f2.id, wid: wid2 }),
        calculateFolderCrossover(tx, f2.id, { workspaceId: wid2, refresh: true }),
        queryFolderOverviewAuxCounts(tx, f2.id, wid2),
        listCampaignPinGraphSeeds(tx, { folderId: f2.id, workspaceId: wid2 })
      ]);

      // WS1 assertions: 2 domains, 2 pins, 2 seeds (pShared unaffected by WS2 dismissal!)
      assert.deepEqual(
        [Number(h1.domain_count), Number(ov1.summary.monopoly_domain_count), Number(h1.unique_pins_count), Number(ov1.summary.total_unique_pins), Number(h1.pin_graph_seeds_count), Number(aux1.pin_graph_seeds_count)],
        [2, 2, 2, 2, 2, 2]
      );
      assert.deepEqual(seeds1.map((s) => s.seed_pin_id).sort(), [pShared, pWs1Only].sort());
      assert.deepEqual(ov1.all_pins.map((x) => x.pin_id).sort(), [pShared, pWs1Only].sort());

      // WS2 assertions: pShared dismissed from displaced_vault -> 2 pins (pWs2Only + pWs2Tracked), 2 domains (ws2-atelier.org, ws2-tracked.net), 3 seeds (pWs2Only + pWs2Tracked + pWs2Manual)
      assert.deepEqual(
        [Number(h2.domain_count), Number(ov2.summary.monopoly_domain_count), Number(h2.unique_pins_count), Number(ov2.summary.total_unique_pins), Number(h2.pin_graph_seeds_count), Number(aux2.pin_graph_seeds_count)],
        [2, 2, 2, 2, 3, 3]
      );
      assert.deepEqual(seeds2.map((s) => s.seed_pin_id).sort(), [pWs2Manual, pWs2Only, pWs2Tracked].sort());
      assert.deepEqual(ov2.all_pins.map((x) => x.pin_id).sort(), [pWs2Only, pWs2Tracked].sort());

      // Cross-workspace folder probe fails closed (WS1 cannot read WS2's folder/seeds even via folder-only predicate in Mode B)
      const [crossH, crossAux, directModeB] = await Promise.all([
        querySingleFolderWithCounts(tx, { fid: f2.id, wid: wid1 }),
        queryFolderOverviewAuxCounts(tx, f2.id, wid1),
        tx`
          WITH scoped_folders AS (SELECT ${f2.id}::int AS id),
          folder_pins AS (SELECT NULL::int AS folder_id, NULL::text AS pin_id, FALSE AS has_non_related WHERE FALSE),
          ${buildCampaignUnifiedSeedCountsCteSql(tx, wid1, {
            foldersCteName: 'scoped_folders',
            cteName: 'seed_counts',
            folderPinsCteName: 'folder_pins',
            cpgsWhereSql: tx`s.folder_id = ${f2.id}`,
            ctpWhereSql: tx`ct.folder_id = ${f2.id}`
          })}
          SELECT * FROM seed_counts;
        `
      ]);
      assert.equal(crossH, null, 'WS1 querySingleFolderWithCounts(f2) must return null');
      await assert.rejects(
        () => listCampaignPinGraphSeeds(tx, { folderId: f2.id, workspaceId: wid1 }),
        (err) => Number(err?.status) === 404,
        'WS1 listCampaignPinGraphSeeds(f2) must reject with 404'
      );
      assert.equal(Number(crossAux.pin_graph_seeds_count), 0, 'WS1 queryFolderOverviewAuxCounts(f2) must return 0');
      assert.equal(directModeB.length, 0, 'Mode B with folder-only predicate for WS2 folder must return 0 rows under WS1');
    } finally {
      invalidateWorkspaceCaches(wid1);
      invalidateWorkspaceCaches(wid2);
    }
  });
}

async function proveEmptyLinklessAndGraceCampaignInvariants(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `w2r-edge-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const [fEmpty, fLinkless, fGrace] = await tx`
        INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES
          (${wid}, 'W2R Empty Camp', 'default'),
          (${wid}, 'W2R Linkless Camp', 'default'),
          (${wid}, 'W2R Grace Camp', 'default')
        RETURNING id;
      `;
      const [kwLinkless, kwGrace] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
          (${`w2r linkless ${suf}`}, ${`w2r-linkless-${suf}`}),
          (${`w2r grace ${suf}`}, ${`w2r-grace-${suf}`})
        RETURNING id;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kwLinkless.id}, TRUE), (${wid}, ${kwGrace.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fLinkless.id}, ${wid}, ${kwLinkless.id}, TRUE), (${fGrace.id}, ${wid}, ${kwGrace.id}, TRUE);`;

      // 4a. Empty 0-pin campaign
      const [emptyH, emptyOv, emptyAux, emptySeeds] = await Promise.all([
        querySingleFolderWithCounts(tx, { fid: fEmpty.id, wid }),
        calculateFolderCrossover(tx, fEmpty.id, { workspaceId: wid, refresh: true }),
        queryFolderOverviewAuxCounts(tx, fEmpty.id, wid),
        listCampaignPinGraphSeeds(tx, { folderId: fEmpty.id, workspaceId: wid })
      ]);
      assert.deepEqual(
        [
          Number(emptyOv.summary.monopoly_domain_count), Number(emptyH.domain_count),
          Number(emptyH.pin_graph_seeds_count), Number(emptyAux.pin_graph_seeds_count), emptySeeds.length,
          Number(emptyOv.summary.total_unique_pins), emptyOv.all_pins.length
        ],
        [0, 0, 0, 0, 0, 0, 0],
        'Empty 0-pin campaign must return zero domain, seed, and pin counts'
      );

      // 4b. All-linkless / Pinterest-internal / blocked-TLD campaign -> 0 eligible domains
      const linklessSpecs = [
        ['992104000000000001', 'Uploaded by user', null, true],
        ['992104000000000002', 'pinterest.co.uk', 'https://pinterest.co.uk/pin/1', false],
        ['992104000000000003', 'i.pinimg.com', 'https://i.pinimg.com/736x/a.jpg', false],
        ['992104000000000004', 'pin.it', 'https://pin.it/abc', false],
        ['992104000000000005', 'localhost', null, true],
        ['992104000000000006', 'blocked-host.example', 'https://blocked-host.example/x', false]
      ];
      for (let i = 0; i < linklessSpecs.length; i++) {
        const [pid, dom, dest, isLinkless] = linklessSpecs[i];
        await tx`
          INSERT INTO public.universal_master_pins (pin_id, title, domain, destination_url, is_linkless, save_count, is_hydrated, pin_status, last_scraped_at)
          VALUES (${pid}, ${`W2R Linkless ${i + 1}`}, ${dom}, ${dest}, ${isLinkless}, 120, TRUE, 'live', NOW());
        `;
        await tx`
          INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
          VALUES (${wid}, ${kwLinkless.id}, ${pid}, ${i + 1}, ${i + 1}, FALSE, NOW() - INTERVAL '3 days');
        `;
      }
      const [llH, llOv] = await Promise.all([
        querySingleFolderWithCounts(tx, { fid: fLinkless.id, wid }),
        calculateFolderCrossover(tx, fLinkless.id, { workspaceId: wid, refresh: true })
      ]);
      assert.deepEqual(
        [Number(llOv.summary.monopoly_domain_count), Number(llH.domain_count), Number(llOv.summary.total_unique_pins)],
        [0, 0, linklessSpecs.length],
        'All-linkless/internal campaign must report 0 monopoly_domain_count and 0 domain_count'
      );

      // 4c. 'grace' pin live PG16 verification
      const pGrace = '992104000000000099';
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, domain, destination_url, is_linkless, save_count, is_hydrated, pin_status, last_scraped_at)
        VALUES (${pGrace}, 'W2R Grace Holding Pin', 'grace-brand.com', 'https://grace-brand.com/p', FALSE, 610, TRUE, 'live', NOW());
      `;
      const [gRow] = await tx`
        INSERT INTO public.keyword_serp_positions (
          workspace_id, keyword_id, pin_id,
          rank_position, guest_rank_position, last_known_rank,
          missed_auth_days, auth_last_miss_date, is_displaced, first_seen_at
        ) VALUES (${wid}, ${kwGrace.id}, ${pGrace}, NULL, NULL, 6, 1, CURRENT_DATE, FALSE, NOW() - INTERVAL '4 days')
        RETURNING serp_presence;
      `;
      assert.equal(gRow.serp_presence, 'grace', 'PG16 generated column must classify holding pin as grace');

      const [grH, grOv, grActive] = await Promise.all([
        querySingleFolderWithCounts(tx, { fid: fGrace.id, wid }),
        calculateFolderCrossover(tx, fGrace.id, { workspaceId: wid, refresh: true }),
        calculateFolderCrossover(tx, fGrace.id, { workspaceId: wid, refresh: true, scope: 'active_only' })
      ]);
      assert.deepEqual(
        [Number(grH.active_pins_count), Number(grH.vault_pins_count), Number(grOv.summary.active_pins_count), Number(grOv.summary.vault_pins_count)],
        [1, 0, 1, 0],
        'Grace pin must be counted in active_pins_count (and 0 vault_pins_count) across header & overview'
      );
      const wirePin = grOv.all_pins.find((x) => x.pin_id === pGrace);
      assert.ok(wirePin, 'Grace pin must appear in crossover all_pins wire');
      assert.equal(wirePin.has_active_rank, true, 'Grace pin wire must have has_active_rank === true');
      assert.equal(wirePin.rankings.length, 1);
      assert.deepEqual(
        [wirePin.rankings[0].serp_presence, wirePin.rankings[0].last_known_rank, Boolean(wirePin.rankings[0].is_displaced)],
        ['grace', 6, false],
        'Grace pin wire must retain serp_presence: grace and last_known_rank: 6'
      );
      assert.deepEqual(grActive.all_pins.map((x) => x.pin_id), [pGrace], 'scope=active_only must include grace pin');
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

export async function runWave2RedteamPg16Tests(sql) {
  await proveDismissedVaultAndAutoResurrectionSeedParity(sql);
  await proveUnfolderedNewbornBlueprintAndRunProvenanceSeedParity(sql);
  await proveMultiWorkspaceFailClosedIsolation(sql);
  await proveEmptyLinklessAndGraceCampaignInvariants(sql);
}
