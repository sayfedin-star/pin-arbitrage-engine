/**
 * tests/pg16/helpers/phase1-seam1-concurrency-pg16-tests.mjs
 *
 * Real PostgreSQL 16.16 2-Session Concurrency & 9-FK Preservation Suite for Seam 1 (`< 410 LOC`):
 *  1. [P0] S1-1: Real 2-session `READ COMMITTED` / EvalPlanQual snapshot `S1` race (both without
 *     and with `UPDATE tracked_keywords`) — proves upfront `FOR UPDATE` prevents `ON DELETE CASCADE`
 *     destruction of sibling WS2's committed `workspace_keywords` and `keyword_folder_items`.
 *  2. [P0] S1-2: Same-workspace concurrent intake rollback (same-folder, cross-folder & crawled)
 *     preserves committed peer `batchB` rows, `is_active`, and Stage-0 `intake_batches` lookup.
 *  3. [P0] S1-3: Canonical `reapUnreferencedTrackedKeywordsTx` preserves ALL 9 referencing FK child
 *     tables (`workspace_keywords`, `keyword_folder_items`, `keyword_serp_positions`,
 *     `keyword_serp_guest_unresolved`, `keyword_serp_promoted_pins`, `keyword_ignored_pins`,
 *     `workspace_newborn_pins`, `keyword_expansions.seed_keyword_id`, `keyword_expansions.tracked_keyword_id`)
 *     while reaping genuinely unreferenced `tracked_keywords`.
 *  4. [P1] S1-4 & [P2] S5-5: Pre-existing paused keyword overlapping rollback preserves winner `batchA`
 *     metadata & `is_active = TRUE`, real 2-session `racedExistingWkIds` cleanup, surgical
 *     `rollbackIntakeBatchMetadata`, and fatal PG SQLSTATE (`42703`) rethrow.
 */

import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam } from '../../../src/db/client.mjs';
import { batchRegisterKeywords } from '../../../src/modules/keywords/keyword-batch-registration.mjs';
import {
  rollbackSurgicalIntakeBatch,
  rollbackIntakeBatchMetadata,
  markFailedNewbornRun
} from '../../../src/modules/keywords/intake-rollback.mjs';
import { reapUnreferencedTrackedKeywordsTx } from '../../../src/modules/workspaces/tracked-keyword-reaper.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkDeferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

async function createWsAndFolder(sql, slug, folderName) {
  const [ws] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`Seam1 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.workspace_settings (workspace_id, extraction_targets, pin_graph_rules)
    VALUES (${ws.id}, '{}'::jsonb, '{}'::jsonb)
    ON CONFLICT (workspace_id) DO NOTHING;
  `;
  const [folder] = await sql`
    INSERT INTO public.keyword_folders (workspace_id, name)
    VALUES (${ws.id}, ${folderName})
    RETURNING id;
  `;
  return { wsId: Number(ws.id), folderId: Number(folder.id) };
}

export async function runPhase1Seam1ConcurrencyPg16Tests(sql, DATABASE_URL) {
  const dbUrl = String(DATABASE_URL || process.env.DATABASE_URL || '').trim();
  assert.ok(dbUrl, 'DATABASE_URL is required for real 2-session PG16 concurrency tests');

  const sess1 = createSqlClient(dbUrl, { max: 2, applicationName: 'pae-seam1-s1' });
  const sess2 = createSqlClient(dbUrl, { max: 2, applicationName: 'pae-seam1-s2' });
  const createdWsIds = [];
  const createdKwIds = [];
  const createdPinIds = [];

  try {
    const wsA = await createWsAndFolder(sql, `seam1-ws-a-${Date.now()}`, 'WS-A Camp 1');
    const wsB = await createWsAndFolder(sql, `seam1-ws-b-${Date.now()}`, 'WS-B Camp 1');
    createdWsIds.push(wsA.wsId, wsB.wsId);
    const [folderA2] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name)
      VALUES (${wsA.wsId}, 'WS-A Camp 2') RETURNING id;
    `;
    const folderA2Id = Number(folderA2.id);

    // ========================================================================
    // 1. [P0] S1-1: Real 2-Session PG16 READ COMMITTED / EPQ Cross-WS Race
    //    Variant A (without UPDATE tracked_keywords) & Variant B (with UPDATE)
    // ========================================================================
    for (const withTkUpdate of [false, true]) {
      const kwTerm = `seam1 epq race ${withTkUpdate ? 'upd' : 'noupd'} ${Date.now()}`;
      const batchA = `intake_ws_${wsA.wsId}_epq_a_${withTkUpdate ? '1' : '0'}`;
      const regA = await batchRegisterKeywords(sess1, {
        keywords: [kwTerm],
        workspaceId: wsA.wsId,
        folderId: wsA.folderId,
        intakeBatchId: batchA,
        intakeBatchMeta: { country: 'US', run_expansion: true },
        trackedIntakePatch: { [`intake_ws_${wsA.wsId}`]: { country: 'US', run_expansion: true } }
      });
      const kid = Number(regA[0].id);
      createdKwIds.push(kid);

      const ws2Locked = mkDeferred();
      const ws2Release = mkDeferred();
      let rollbackDoneBeforeWs2Commit = false;

      const ws2TxPromise = sess2.begin(async (tx2) => {
        // WS2 inserts workspace_keywords + keyword_folder_items (acquiring PG FOR KEY SHARE on tk(kid))
        await tx2`
          INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawl_status, first_tracked_at, metadata)
          VALUES (${wsB.wsId}, ${kid}, TRUE, 'pending', NOW(), ${jsonbParam(tx2, { intake_batch_id: 'ws2_live_batch' })});
        `;
        await tx2`
          INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active, added_at)
          VALUES (${wsB.folderId}, ${wsB.wsId}, ${kid}, TRUE, NOW());
        `;
        if (withTkUpdate) {
          await tx2`
            UPDATE public.tracked_keywords
            SET metadata = COALESCE(metadata, '{}'::jsonb) || ${jsonbParam(tx2, { [`intake_ws_${wsB.wsId}`]: { country: 'GB' } })},
                updated_at = NOW()
            WHERE id = ${kid};
          `;
        }
        ws2Locked.resolve();
        await ws2Release.promise;
      });

      await ws2Locked.promise;
      const rollbackPromise = rollbackSurgicalIntakeBatch(sess1, { batchDelta: regA.batchDelta }).then((res) => {
        rollbackDoneBeforeWs2Commit = true;
        return res;
      });

      // Wait briefly to prove Session 1 is genuinely blocked on tracked_keywords FOR UPDATE
      await sleep(100);
      assert.equal(rollbackDoneBeforeWs2Commit, false, `S1-1 (withTkUpdate=${withTkUpdate}): rollback must block on FOR UPDATE while WS2 holds FK lock`);

      ws2Release.resolve();
      await ws2TxPromise;
      const rbRes = await rollbackPromise;
      assert.equal(rbRes.rolled_back, true);

      const [state] = await sql`
        SELECT
          EXISTS (SELECT 1 FROM public.tracked_keywords WHERE id = ${kid}) AS tk_alive,
          EXISTS (SELECT 1 FROM public.workspace_keywords WHERE workspace_id = ${wsB.wsId} AND keyword_id = ${kid}) AS ws2_wk_alive,
          EXISTS (SELECT 1 FROM public.keyword_folder_items WHERE workspace_id = ${wsB.wsId} AND keyword_id = ${kid}) AS ws2_kfi_alive,
          EXISTS (SELECT 1 FROM public.workspace_keywords WHERE workspace_id = ${wsA.wsId} AND keyword_id = ${kid}) AS ws1_wk_alive,
          EXISTS (SELECT 1 FROM public.keyword_folder_items WHERE workspace_id = ${wsA.wsId} AND keyword_id = ${kid}) AS ws1_kfi_alive;
      `;
      assert.deepEqual(
        [state.tk_alive, state.ws2_wk_alive, state.ws2_kfi_alive, state.ws1_wk_alive, state.ws1_kfi_alive],
        [true, true, true, false, false],
        `S1-1 (withTkUpdate=${withTkUpdate}): WS2 committed rows must survive WS1 rollback while WS1 rows roll back cleanly`
      );
    }

    // ========================================================================
    // 2. [P0] S1-2: Same-Workspace Concurrent Intake (Same-Folder, Cross-Folder & Crawled)
    // ========================================================================
    for (const [label, folderB] of [['same_folder', wsA.folderId], ['cross_folder', folderA2Id]]) {
      const term = `seam1 samews ${label} ${Date.now()}`;
      const batchA = `intake_ws_${wsA.wsId}_a_${label}`;
      const batchB = `intake_ws_${wsA.wsId}_b_${label}`;
      const regA = await batchRegisterKeywords(sess1, {
        keywords: [term], workspaceId: wsA.wsId, folderId: wsA.folderId,
        intakeBatchId: batchA, intakeBatchMeta: { country: 'US', run_expansion: true, folder_id: wsA.folderId },
        trackedIntakePatch: { [`intake_ws_${wsA.wsId}`]: { country: 'US', run_expansion: true } }
      });
      const kid = Number(regA[0].id);
      createdKwIds.push(kid);

      await batchRegisterKeywords(sess2, {
        keywords: [term], workspaceId: wsA.wsId, folderId: folderB,
        intakeBatchId: batchB, intakeBatchMeta: { country: 'GB', run_expansion: false, folder_id: folderB },
        trackedIntakePatch: { [`intake_ws_${wsA.wsId}`]: { country: 'GB', run_expansion: false } }
      });

      const rb = await rollbackSurgicalIntakeBatch(sess1, { batchDelta: regA.batchDelta });
      assert.equal(rb.rolled_back, true);

      const [row] = await sql`
        SELECT
          tk.metadata AS tk_meta,
          wk.is_active AS wk_active,
          wk.metadata AS wk_meta,
          EXISTS (SELECT 1 FROM public.keyword_folder_items WHERE folder_id = ${folderB} AND workspace_id = ${wsA.wsId} AND keyword_id = ${kid}) AS kfi_b_alive,
          (SELECT COUNT(*)::int FROM public.workspace_keywords WHERE workspace_id = ${wsA.wsId} AND keyword_id = ${kid}
            AND (metadata->>'intake_batch_id' = ${batchB} OR (metadata->'intake_batches') ? ${batchB})) AS stage0_lookup
        FROM public.tracked_keywords tk
        JOIN public.workspace_keywords wk ON wk.keyword_id = tk.id AND wk.workspace_id = ${wsA.wsId}
        WHERE tk.id = ${kid};
      `;
      assert.ok(row, `S1-2 (${label}): tk & wk must survive peer rollback`);
      assert.deepEqual([row.wk_active, row.kfi_b_alive, row.stage0_lookup], [true, true, 1]);
      assert.equal(row.wk_meta.intake_batch_id, batchB);
      assert.deepEqual(Object.keys(row.wk_meta.intake_batches || {}), [batchB]);
      const tkWsMeta = row.tk_meta[`intake_ws_${wsA.wsId}`];
      assert.equal(tkWsMeta?.intake_batch_id, batchB);
      assert.deepEqual(Object.keys(tkWsMeta?.batches || {}), [batchB]);
    }

    // Crawled guard: if worker stamped last_crawled_at before rollback, wk & kfi must NOT be deleted
    const crawledTerm = `seam1 crawled guard ${Date.now()}`;
    const regCrawled = await batchRegisterKeywords(sess1, {
      keywords: [crawledTerm], workspaceId: wsA.wsId, folderId: wsA.folderId,
      intakeBatchId: `intake_ws_${wsA.wsId}_crawled`, intakeBatchMeta: { country: 'US' }
    });
    const crawledKid = Number(regCrawled[0].id);
    createdKwIds.push(crawledKid);
    await sql`UPDATE public.workspace_keywords SET last_crawled_at = NOW() WHERE workspace_id = ${wsA.wsId} AND keyword_id = ${crawledKid};`;
    await rollbackSurgicalIntakeBatch(sess1, { batchDelta: regCrawled.batchDelta });
    const [crawledCheck] = await sql`
      SELECT
        EXISTS (SELECT 1 FROM public.workspace_keywords WHERE workspace_id = ${wsA.wsId} AND keyword_id = ${crawledKid}) AS wk_alive,
        EXISTS (SELECT 1 FROM public.keyword_folder_items WHERE folder_id = ${wsA.folderId} AND keyword_id = ${crawledKid}) AS kfi_alive;
    `;
    assert.deepEqual([crawledCheck.wk_alive, crawledCheck.kfi_alive], [true, true], 'Crawled keyword must never be deleted by rollback');

    // ========================================================================
    // 3. [P0] S1-3: Canonical 9-FK `reapUnreferencedTrackedKeywordsTx` Preservation
    // ========================================================================
    const seedPinId = `990000${String(Date.now()).slice(-10)}`;
    createdPinIds.push(seedPinId);
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, metadata)
      VALUES (${seedPinId}, 'Seam1 FK Pin', 100, 10, '{}'::jsonb)
      ON CONFLICT (pin_id) DO NOTHING;
    `;
    const fkNames = ['wk', 'kfi', 'ksp', 'ksgu', 'kspp', 'kip', 'wnp', 'ke_seed', 'ke_tracked', 'orphan'];
    const fkKids = {};
    for (const name of fkNames) {
      const [ins] = await sql`
        INSERT INTO public.tracked_keywords (keyword, category)
        VALUES (${`seam1 fk9 ${name} ${Date.now()}`}, 'General')
        RETURNING id;
      `;
      fkKids[name] = Number(ins.id);
      createdKwIds.push(fkKids[name]);
    }
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA.wsId}, ${fkKids.wk}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${wsA.folderId}, ${wsA.wsId}, ${fkKids.kfi}, TRUE);`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position) VALUES (${wsA.wsId}, ${fkKids.ksp}, ${seedPinId}, 1);`;
    await sql`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position) VALUES (${wsA.wsId}, ${fkKids.ksgu}, '0123456789abcdef0123456789abcdef', 1);`;
    await sql`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key) VALUES (${wsA.wsId}, ${fkKids.kspp}, 'ad_seam1_kspp');`;
    await sql`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wsA.wsId}, ${fkKids.kip}, ${seedPinId});`;
    await sql`INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, source_keyword_id, stage) VALUES (${wsA.wsId}, ${seedPinId}, ${fkKids.wnp}, 'discovered');`;
    await sql`INSERT INTO public.keyword_expansions (workspace_id, seed_keyword_id, seed_term, expanded_term, source_type) VALUES (${wsA.wsId}, ${fkKids.ke_seed}, 's', 'exp seed', 'typeahead');`;
    await sql`INSERT INTO public.keyword_expansions (workspace_id, tracked_keyword_id, seed_term, expanded_term, source_type) VALUES (${wsA.wsId}, ${fkKids.ke_tracked}, 's', 'exp tracked', 'typeahead');`;

    const reapedIds = await sql.begin((tx) => reapUnreferencedTrackedKeywordsTx(tx, Object.values(fkKids)));
    assert.deepEqual(reapedIds, [fkKids.orphan], 'S1-3: ONLY genuinely unreferenced tracked_keyword must be reaped');
    const [fkCounts] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM public.tracked_keywords WHERE id = ANY(${Object.values(fkKids)}::int[])) AS tk_alive,
        (SELECT COUNT(*)::int FROM public.keyword_serp_guest_unresolved WHERE keyword_id = ${fkKids.ksgu}) AS ksgu_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE keyword_id = ${fkKids.kspp}) AS kspp_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_ignored_pins WHERE keyword_id = ${fkKids.kip}) AS kip_cnt,
        (SELECT COUNT(*)::int FROM public.workspace_newborn_pins WHERE source_keyword_id = ${fkKids.wnp}) AS wnp_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_expansions WHERE seed_keyword_id = ${fkKids.ke_seed}) AS ke_seed_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_expansions WHERE tracked_keyword_id = ${fkKids.ke_tracked}) AS ke_trk_cnt;
    `;
    assert.deepEqual(
      [fkCounts.tk_alive, fkCounts.ksgu_cnt, fkCounts.kspp_cnt, fkCounts.kip_cnt, fkCounts.wnp_cnt, fkCounts.ke_seed_cnt, fkCounts.ke_trk_cnt],
      [9, 1, 1, 1, 1, 1, 1],
      'S1-3: ALL 9 FK child tables & parent tracked_keywords rows must survive 100%'
    );

    // ========================================================================
    // 4. [P1] S1-4: Overlapping Pre-Existing Paused Keyword + rollbackIntakeBatchMetadata
    // ========================================================================
    const preTerm = `seam1 preexisting paused ${Date.now()}`;
    const [preTk] = await sql`
      INSERT INTO public.tracked_keywords (keyword, category, metadata)
      VALUES (${preTerm}, 'General', '{}'::jsonb) RETURNING id;
    `;
    const preKid = Number(preTk.id);
    createdKwIds.push(preKid);
    await sql`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, metadata)
      VALUES (${wsA.wsId}, ${preKid}, FALSE, '{}'::jsonb);
    `;

    // Simulate overlapping snapshots where BOTH batchA (winner) and batchB (loser) observed prior_is_active=FALSE & no intake_ws metadata
    const winBatch = `intake_ws_${wsA.wsId}_win_a`;
    const loseBatch = `intake_ws_${wsA.wsId}_lose_b`;
    await batchRegisterKeywords(sess1, {
      keywords: [preTerm], workspaceId: wsA.wsId, intakeBatchId: winBatch,
      intakeBatchMeta: { country: 'GB', run_expansion: true },
      trackedIntakePatch: { [`intake_ws_${wsA.wsId}`]: { country: 'GB', run_expansion: true } }
    });
    await batchRegisterKeywords(sess2, {
      keywords: [preTerm], workspaceId: wsA.wsId, intakeBatchId: loseBatch,
      intakeBatchMeta: { country: 'US', run_expansion: false },
      trackedIntakePatch: { [`intake_ws_${wsA.wsId}`]: { country: 'US', run_expansion: false } }
    });
    const staleLoseDelta = {
      batchId: loseBatch,
      workspaceId: wsA.wsId,
      targetFolderId: null,
      newlyInsertedTrackedKeywordIds: [],
      newlyInsertedWorkspaceKeywordIds: [],
      newlyInsertedFolderItemKeywordIds: [],
      priorWorkspaceKeywords: [{ keyword_id: preKid, is_active: false, metadata: {}, prior_batch_keys: [] }],
      priorFolderItems: [],
      priorTrackedKeywords: [{ id: preKid, keyword: preTerm, metadata: {} }]
    };
    await rollbackSurgicalIntakeBatch(sess2, { batchDelta: staleLoseDelta });

    const [preAfter] = await sql`
      SELECT wk.is_active, wk.metadata AS wk_meta, tk.metadata AS tk_meta
      FROM public.workspace_keywords wk
      JOIN public.tracked_keywords tk ON tk.id = wk.keyword_id
      WHERE wk.workspace_id = ${wsA.wsId} AND wk.keyword_id = ${preKid};
    `;
    assert.equal(preAfter.is_active, true, 'S1-4: loser rollback must NOT clobber concurrent winner is_active to FALSE');
    assert.equal(preAfter.wk_meta.intake_batch_id, winBatch);
    assert.deepEqual(Object.keys(preAfter.wk_meta.intake_batches || {}), [winBatch]);
    const preTkWs = preAfter.tk_meta[`intake_ws_${wsA.wsId}`];
    assert.equal(preTkWs?.intake_batch_id, winBatch);
    assert.equal(preTkWs?.country, 'GB');
    assert.deepEqual(Object.keys(preTkWs?.batches || {}), [winBatch]);

    // rollbackIntakeBatchMetadata removes ONLY target batch when sibling batch exists
    const syncLoseBatch = `intake_ws_${wsA.wsId}_sync_lose`;
    await batchRegisterKeywords(sess2, {
      keywords: [preTerm], workspaceId: wsA.wsId, intakeBatchId: syncLoseBatch,
      intakeBatchMeta: { country: 'CA', run_expansion: false },
      trackedIntakePatch: { [`intake_ws_${wsA.wsId}`]: { country: 'CA', run_expansion: false } }
    });
    await rollbackIntakeBatchMetadata(sess2, { workspaceId: wsA.wsId, keywordIds: [preKid], intakeBatchId: syncLoseBatch });
    const [syncAfter] = await sql`
      SELECT wk.metadata AS wk_meta, tk.metadata AS tk_meta
      FROM public.workspace_keywords wk
      JOIN public.tracked_keywords tk ON tk.id = wk.keyword_id
      WHERE wk.workspace_id = ${wsA.wsId} AND wk.keyword_id = ${preKid};
    `;
    assert.equal(syncAfter.wk_meta.intake_batch_id, winBatch);
    assert.deepEqual(Object.keys(syncAfter.wk_meta.intake_batches || {}), [winBatch]);
    assert.equal(syncAfter.tk_meta[`intake_ws_${wsA.wsId}`]?.intake_batch_id, winBatch);
    assert.deepEqual(Object.keys(syncAfter.tk_meta[`intake_ws_${wsA.wsId}`]?.batches || {}), [winBatch]);

    // Real PG16 racedExistingWkIds proof: pre-existing tk with 0 wk -> batchA & batchB both hit batchRegisterKeywords -> batchB rollback strips ONLY batchB
    const raceTerm = `seam1 raced wk ${Date.now()}`;
    const [raceTk] = await sql`INSERT INTO public.tracked_keywords (keyword, category) VALUES (${raceTerm}, 'General') RETURNING id;`;
    const raceKid = Number(raceTk.id);
    createdKwIds.push(raceKid);
    const rBatchA = `intake_ws_${wsA.wsId}_raced_a`;
    const rBatchB = `intake_ws_${wsA.wsId}_raced_b`;
    await batchRegisterKeywords(sess1, { keywords: [raceTerm], workspaceId: wsA.wsId, intakeBatchId: rBatchA, intakeBatchMeta: { country: 'US' } });
    const regRaceB = await batchRegisterKeywords(sess2, { keywords: [raceTerm], workspaceId: wsA.wsId, intakeBatchId: rBatchB, intakeBatchMeta: { country: 'US' } });
    assert.deepEqual(regRaceB.batchDelta.newlyInsertedWorkspaceKeywordIds, []);
    await rollbackSurgicalIntakeBatch(sess2, { batchDelta: regRaceB.batchDelta });
    const [raceAfter] = await sql`SELECT is_active, metadata FROM public.workspace_keywords WHERE workspace_id = ${wsA.wsId} AND keyword_id = ${raceKid};`;
    assert.equal(raceAfter?.is_active, true);
    assert.equal(raceAfter?.metadata?.intake_batch_id, rBatchA);
    assert.deepEqual(Object.keys(raceAfter?.metadata?.intake_batches || {}), [rBatchA]);

    // ========================================================================
    // 5. [P2] S5-5: Fatal PG16 SQLSTATE (42703) propagates cleanly
    // ========================================================================
    const brokenSql = () => sql`SELECT bogus_nonexistent_seam1_col FROM public.newborn_runs LIMIT 1;`;
    await assert.rejects(() => markFailedNewbornRun(brokenSql, { workspaceId: wsA.wsId, newbornRunId: 1 }), (e) => e.code === '42703');
  } finally {
    await Promise.allSettled([sess1.end({ timeout: 3 }), sess2.end({ timeout: 3 })]);
    if (createdWsIds.length > 0) {
      await sql`DELETE FROM public.workspaces WHERE id = ANY(${createdWsIds}::int[]) AND is_default = FALSE;`.catch(() => {});
    }
    if (createdKwIds.length > 0) {
      await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${createdKwIds}::int[]);`.catch(() => {});
    }
    if (createdPinIds.length > 0) {
      await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${createdPinIds}::text[]);`.catch(() => {});
    }
  }
}
