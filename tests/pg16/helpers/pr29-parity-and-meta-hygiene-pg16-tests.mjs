/**
 * tests/pg16/helpers/pr29-parity-and-meta-hygiene-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #29 (`<= 490 NL`, 0 `node:fs`):
 *  1. Campaign Header vs Room Taxonomy 1-to-1 Parity:
 *     - Seeds annotated SERP + tombstoned annotated + tracked-only + related pins, tracked keywords,
 *       direct folder_id + seed_keyword_id + dismissed keyword_expansions, and include_related=false folder.
 *     - Proves `getFolder().header_counts.taxonomy_terms_count === getScopedTaxonomyIntelligence().telemetry.campaign_total_unique_slugs`
 *       and `evaluateCampaignHeaderRoomParity().pass === true` on real PG16.
 *     - Proves dismissing an expansion via `routeKeywordExpansions` updates both counts in lockstep.
 *  2. Zero Forbidden Keys in `workspace_newborn_pins.metadata` + Idempotent Post-Migration Hygiene:
 *     - Proves `upsertStagedCandidatesBatch` writes 0 forbidden keys to `wnp.metadata` while preserving `ump.root_pin_id`.
 *     - Proves conflict upsert self-heals legacy rows containing `metadata.root_pin_id` / `board_url` / `save_count`.
 *     - Proves `listNewbornCandidates` passes `evaluateZeroSelfRefPins` even on pre-cleaned legacy rows.
 *     - Proves `runPostMigrationDataHygiene` strips legacy forbidden keys + bumps synced `folder_summary_stats`
 *       once and is strictly a 0-row no-op on immediate repeat execution.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { getFolder } from '../../../src/modules/keywords/folders-read.mjs';
import { refreshFolderSummaryStats } from '../../../src/modules/keywords/folder-summary-stats.mjs';
import { getScopedTaxonomyIntelligence } from '../../../src/modules/keywords/scoped-taxonomy-engine.mjs';
import { routeKeywordExpansions } from '../../../src/modules/keywords/expansion-engine.mjs';
import { upsertStagedCandidatesBatch } from '../../../src/modules/newborn/harvester-db.mjs';
import { listNewbornCandidates } from '../../../src/modules/newborn/queries-candidates.mjs';
import { runPostMigrationDataHygiene } from '../../../scripts/lib/migrate-data-hygiene.mjs';
import {
  evaluateCampaignHeaderRoomParity,
  evaluateZeroSelfRefPins
} from '../../../scripts/lib/verify-live-v6-parity.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr29_rollback__');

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

async function createIsolatedWorkspace(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 PR29 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function proveCampaignTaxonomyHeaderRoomParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createIsolatedWorkspace(tx, `pr29-tax-${Date.now().toString(36)}`);
    invalidateWorkspaceCaches(wid);

    const [folderMain] = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id, metadata)
      VALUES (${wid}, 'PR29 Parity Camp', 'default', ${jsonbParam(tx, { taxonomy_scope_include_related: true })})
      RETURNING id;
    `;
    const [folderNoRel] = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id, metadata)
      VALUES (${wid}, 'PR29 NoRel Camp', 'default', ${jsonbParam(tx, { taxonomy_scope_include_related: false })})
      RETURNING id;
    `;
    const fid = Number(folderMain.id);
    const fidNoRel = Number(folderNoRel.id);

    const kwRows = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES
        ('pr29 protein bowl', 'pr29-protein-bowl'),
        ('pr29 meal prep', 'pr29-meal-prep')
      ON CONFLICT (canonical_keyword) DO UPDATE SET keyword = EXCLUDED.keyword
      RETURNING id, keyword;
    `;
    const kw1Id = Number(kwRows.find((r) => r.keyword === 'pr29 protein bowl').id);
    const kw2Id = Number(kwRows.find((r) => r.keyword === 'pr29 meal prep').id);

    for (const kid of [kw1Id, kw2Id]) {
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kid}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fid}, ${wid}, ${kid}, TRUE);`;
    }
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fidNoRel}, ${wid}, ${kw1Id}, TRUE);`;

    const pActive = '999829000000000001';
    const pTomb = '999829000000000002';
    const pTrackedOnly = '999829000000000003';
    const pRelated = '999829000000000004';

    // Expected slugs in folderMain (include_related=true):
    // Annotations (len>=2): 'pr29-protein-bowl' (overlaps kw1), 'chicken-bowl' ({label}), 'macro-friendly' ({term}), 'tombstone-tag' (tombstoned), 'related-tag' (related)
    //   Ignored: 'x' (1-char annotation), 'tracked-only-tag' (tracked-only surface excluded from taxonomy)
    // Keywords: 'pr29-protein-bowl' (deduped), 'pr29-meal-prep'
    // Expansions: 'direct-folder-pivot' (folder_id=fid), 'seed-linked-pivot' (folder_id=NULL, seed_keyword_id=kw2Id)
    //   Ignored: 'dismissed-pivot' (routing_status='dismissed')
    // Total unique slugs for folderMain = 8!
    // Total unique slugs for folderNoRel (kw1 only, include_related=false, pActive+pTomb only, no direct expansions):
    //   'pr29-protein-bowl', 'chicken-bowl', 'macro-friendly', 'tombstone-tag' = 4!
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, is_hydrated, is_linkless, pin_status, deleted_at, visual_annotations, metadata)
      VALUES
        (${pActive}, 'Active Pin', 250, TRUE, TRUE, 'live', NULL, ${jsonbParam(tx, ['pr29 protein bowl', 'x', { label: 'Chicken Bowl' }, { term: 'Macro Friendly' }])}, '{}'::jsonb),
        (${pTomb}, 'Tombstone Pin', 120, TRUE, TRUE, 'archived_404', NOW(), ${jsonbParam(tx, [{ name: 'Tombstone Tag' }])}, ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })}),
        (${pTrackedOnly}, 'Tracked Only Pin', 90, TRUE, TRUE, 'live', NULL, ${jsonbParam(tx, ['Tracked Only Tag'])}, '{}'::jsonb),
        (${pRelated}, 'Related Graph Pin', 300, TRUE, TRUE, 'live', NULL, ${jsonbParam(tx, ['Related Tag'])}, '{}'::jsonb);
    `;

    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      VALUES
        (${wid}, ${kw1Id}, ${pActive}, 1, FALSE),
        (${wid}, ${kw1Id}, ${pTomb}, 2, FALSE);
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (workspace_id, folder_id, pin_id, source_type, is_active)
      VALUES (${wid}, ${fid}, ${pTrackedOnly}, 'search', TRUE);
    `;
    await tx`
      INSERT INTO public.cluster_seeds (pin_id, last_crawled_at)
      VALUES (${pActive}, NOW())
      ON CONFLICT (pin_id) DO UPDATE SET last_crawled_at = NOW();
    `;
    await tx`
      INSERT INTO public.campaign_pin_graph_seeds (workspace_id, folder_id, seed_pin_id, status, last_crawled_at)
      VALUES
        (${wid}, ${fid}, ${pActive}, 'crawled', NOW()),
        (${wid}, ${fidNoRel}, ${pActive}, 'crawled', NOW());
    `;
    await tx`
      INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves)
      VALUES (${pActive}, ${pRelated}, 'Related Graph Pin', 300)
      ON CONFLICT (seed_pin_id, candidate_pin_id) DO UPDATE SET saves = 300;
    `;

    const insertedExps = await tx`
      INSERT INTO public.keyword_expansions (
        workspace_id, folder_id, seed_keyword_id, seed_term, expanded_term, interest_slug, display_label, source_type, country, routing_status
      ) VALUES
        (${wid}, ${fid}, NULL, 'pr29 protein bowl', 'direct folder pivot', 'direct-folder-pivot', 'Direct Folder Pivot', 'serp_capsule', 'US', 'suggested'),
        (${wid}, NULL, ${kw2Id}, 'pr29 meal prep', 'seed linked pivot', 'seed-linked-pivot', 'Seed Linked Pivot', 'typeahead', 'US', 'suggested'),
        (${wid}, ${fid}, ${kw1Id}, 'pr29 protein bowl', 'dismissed pivot', 'dismissed-pivot', 'Dismissed Pivot', 'serp_capsule', 'US', 'dismissed')
      RETURNING id, expanded_term;
    `;
    const directExpId = Number(insertedExps.find((e) => e.expanded_term === 'direct folder pivot').id);

    await refreshFolderSummaryStats(tx, wid, [fid, fidNoRel]);
    const folderDetail = await getFolder(tx, fid, { workspaceId: wid, bypassCache: true });
    const taxPayload = await getScopedTaxonomyIntelligence(tx, { scope: 'campaign', folderId: fid, workspaceId: wid, surface: 'all', refresh: true });
    assert.equal(folderDetail.header_counts.taxonomy_terms_count, 8, 'Header count must match exact 3-source union (8)');
    assert.equal(taxPayload.telemetry.campaign_total_unique_slugs, 8, 'Taxonomy room must return 8 unique slugs');
    const parity = evaluateCampaignHeaderRoomParity({
      folderPayload: { folder: folderDetail },
      rooms: { taxonomy: taxPayload }
    });
    assert.equal(parity.pass, true, `Header vs Room parity failed: ${parity.detail}`);

    // Verify include_related=false campaign parity
    const folderNoRelDetail = await getFolder(tx, fidNoRel, { workspaceId: wid, bypassCache: true });
    const taxNoRelPayload = await getScopedTaxonomyIntelligence(tx, { scope: 'campaign', folderId: fidNoRel, workspaceId: wid, surface: 'all', refresh: true });
    assert.equal(folderNoRelDetail.header_counts.taxonomy_terms_count, 4, 'include_related=false header must exclude related-only tags');
    assert.equal(taxNoRelPayload.telemetry.campaign_total_unique_slugs, 4);
    assert.equal(
      evaluateCampaignHeaderRoomParity({ folderPayload: { folder: folderNoRelDetail }, rooms: { taxonomy: taxNoRelPayload } }).pass,
      true
    );

    // Dismiss 1 active expansion via routeKeywordExpansions -> BOTH header & room drop 8 -> 7 in lockstep
    const dismissRes = await routeKeywordExpansions(tx, {
      workspaceId: wid,
      expansionIds: [directExpId],
      routingStatus: 'dismissed'
    });
    assert.equal(dismissRes.updated_count, 1);

    await refreshFolderSummaryStats(tx, wid, [fid]);
    const folderAfter = await getFolder(tx, fid, { workspaceId: wid, bypassCache: true });
    const taxAfter = await getScopedTaxonomyIntelligence(tx, { scope: 'campaign', folderId: fid, workspaceId: wid, surface: 'all', refresh: true });
    assert.equal(folderAfter.header_counts.taxonomy_terms_count, 7, 'Header count must drop to 7 after expansion dismissal');
    assert.equal(taxAfter.telemetry.campaign_total_unique_slugs, 7, 'Room count must drop to 7 after expansion dismissal');
  });
}

async function proveNewbornMetadataHygieneAndPostMigrationCleanup(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createIsolatedWorkspace(tx, `pr29-wnp-${Date.now().toString(36)}`);
    invalidateWorkspaceCaches(wid);
    const [folder] = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id)
      VALUES (${wid}, 'PR29 Newborn Camp', 'default')
      RETURNING id;
    `;
    const fid = Number(folder.id);

    const rootPid = '999829000000000099';
    const childPid1 = '999829000000000101';
    const childPid2 = '999829000000000102';

    // 1. Fresh upsertStagedCandidatesBatch writes 0 forbidden keys to wnp.metadata while preserving ump.root_pin_id
    const upRes = await upsertStagedCandidatesBatch(tx, [
      {
        pin_id: childPid1,
        title: 'Fresh Newborn Pin 1',
        save_count: 180,
        repin_count: 55,
        root_pin_id: rootPid,
        canonical_pin_id: rootPid,
        is_repin: true,
        is_hydrated: true,
        root_age_verified: true,
        seed_query: 'pr29 newborn',
        golden_score: 91,
        is_golden_pin: true,
        metadata: { root_pin_id: rootPid, board_url: 'https://www.pinterest.com/u/b/', save_count: 180 }
      },
      {
        pin_id: childPid2,
        title: 'Fresh Newborn Pin 2',
        save_count: 160,
        repin_count: 40,
        seed_query: 'pr29 newborn',
        golden_score: 85,
        is_golden_pin: true
      }
    ], { workspaceId: wid, folderId: fid });
    assert.equal(upRes.upserted, 2);

    const [umpRow] = await tx`SELECT root_pin_id FROM public.universal_master_pins WHERE pin_id = ${childPid1};`;
    assert.equal(umpRow.root_pin_id, rootPid, 'Canonical universal_master_pins.root_pin_id must be preserved');

    const [wnpClean] = await tx`
      SELECT metadata ? 'root_pin_id' AS has_root, metadata ? 'board_url' AS has_burl, metadata ? 'save_count' AS has_saves
      FROM public.workspace_newborn_pins
      WHERE workspace_id = ${wid} AND pin_id = ${childPid1};
    `;
    assert.deepEqual([wnpClean.has_root, wnpClean.has_burl, wnpClean.has_saves], [false, false, false]);

    // 2. Simulate legacy polluted rows in DB -> wire API STILL passes evaluateZeroSelfRefPins (0 forbiddenMetaKeys)
    await tx`
      UPDATE public.workspace_newborn_pins
      SET metadata = metadata || ${jsonbParam(tx, { root_pin_id: rootPid, board_url: 'https://www.pinterest.com/u/b/', save_count: 180 })}
      WHERE workspace_id = ${wid} AND pin_id IN (${childPid1}, ${childPid2});
    `;
    const listRes = await listNewbornCandidates(tx, { workspace_id: wid, folder_id: fid, stage: 'discovered', limit: 10 });
    assert.equal(listRes.candidates.length, 2);
    const wireEval = evaluateZeroSelfRefPins(listRes);
    assert.equal(wireEval.pass, true, `Wire response must strip legacy forbidden keys: ${wireEval.detail}`);

    // 3. Conflict upsert self-heals childPid1 in PG16 directly
    await upsertStagedCandidatesBatch(tx, [{
      pin_id: childPid1,
      title: 'Fresh Newborn Pin 1',
      save_count: 195,
      repin_count: 60,
      root_pin_id: rootPid,
      is_repin: true,
      is_hydrated: true,
      seed_query: 'pr29 newborn',
      golden_score: 92,
      is_golden_pin: true
    }], { workspaceId: wid, folderId: fid });

    const [healed1] = await tx`
      SELECT metadata ?| ARRAY['root_pin_id','board_url','save_count']::text[] AS has_bad
      FROM public.workspace_newborn_pins
      WHERE workspace_id = ${wid} AND pin_id = ${childPid1};
    `;
    assert.equal(healed1.has_bad, false, 'ON CONFLICT upsert must self-heal legacy forbidden metadata keys');

    // 4. Seed synced folder_summary_stats row + keep childPid2 polluted -> runPostMigrationDataHygiene cleans & bumps once, then no-ops!
    await tx`
      INSERT INTO public.folder_summary_stats (workspace_id, folder_id, taxonomy_terms_count, dirty_version, synced_version)
      VALUES (${wid}, ${fid}, 1, 10, 10)
      ON CONFLICT (workspace_id, folder_id) DO UPDATE SET
        taxonomy_terms_count = 1, dirty_version = 10, synced_version = 10;
    `;
    const pass1 = await runPostMigrationDataHygiene(tx);
    assert.ok(pass1.strippedWnpRows >= 1, 'Pass 1 hygiene must strip legacy polluted wnp row');
    assert.ok(pass1.dirtiedFolders >= 1, 'Pass 1 hygiene must bump synced folder_summary_stats');

    const [afterPass1Wnp] = await tx`
      SELECT metadata ?| ARRAY['root_pin_id','board_url','save_count']::text[] AS has_bad
      FROM public.workspace_newborn_pins
      WHERE workspace_id = ${wid} AND pin_id = ${childPid2};
    `;
    assert.equal(afterPass1Wnp.has_bad, false, 'Post-migration hygiene must strip legacy forbidden keys from DB');

    const [afterPass1Fss] = await tx`
      SELECT dirty_version::int AS dv, synced_version::int AS sv
      FROM public.folder_summary_stats
      WHERE workspace_id = ${wid} AND folder_id = ${fid};
    `;
    assert.deepEqual([afterPass1Fss.dv, afterPass1Fss.sv], [11, 10]);

    // Immediate 2nd pass must be strictly a 0-row no-op for both tables
    const pass2 = await runPostMigrationDataHygiene(tx);
    assert.equal(pass2.strippedWnpRows, 0, 'Pass 2 hygiene must strip 0 wnp rows');
    assert.equal(pass2.dirtiedFolders, 0, 'Pass 2 hygiene must bump 0 already-dirty folder_summary_stats rows');
    const [afterPass2Fss] = await tx`
      SELECT dirty_version::int AS dv, synced_version::int AS sv
      FROM public.folder_summary_stats
      WHERE workspace_id = ${wid} AND folder_id = ${fid};
    `;
    assert.deepEqual([afterPass2Fss.dv, afterPass2Fss.sv], [11, 10]);
  });
}

export async function runPr29ParityAndMetaHygienePg16Tests(sql) {
  await proveCampaignTaxonomyHeaderRoomParity(sql);
  await proveNewbornMetadataHygieneAndPostMigrationCleanup(sql);
}
