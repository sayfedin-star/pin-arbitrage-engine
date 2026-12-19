/**
 * tests/pg16/helpers/wave3-track-d-pg16-tests.mjs
 *
 * Wave 3 Track D Real PostgreSQL 16 Integration Suite (<= 490 NL, 0 node:fs):
 *  1. End-to-end PG16 `trackRelatedPinCandidatesBatch` (`251` pins: 1 seed + 250 candidates):
 *     - Persists all 250 `campaign_tracked_pins` + `universal_master_pins` atomically in PG16
 *     - Advances WS-A cache epoch strictly `1x` (down from `251x`), evicting all 251 pins & `fMain`
 *       while preserving sibling campaign `fSib`, unrelated WS-A pin dossiers, and WS-B caches
 *  2. End-to-end PG16 `bulkDismissCampaignTrackedPins` & `promoteNewbornCandidates`:
 *     - Strictly `1x` L3 batched invalidation via `workspace-invalidation.mjs`, Dual-ID narrowed
 *     - Verifies non-canonical `api:overview` edge eviction without widening `folders_ws`/`pins_ws`
 *  3. End-to-end PG16 `hydrateRelatedPinCandidatesPidgets`, `recheckPinAnnotationsZeroCookie`,
 *     `executePostCrawlFanout`, and Two-Tier Cache Epoch isolation under 2,000+ dynamic churn bumps
 *     against live `fetchUniversalPinDossier` cache entries
 */

import assert from 'node:assert/strict';

import {
  bumpWorkspaceScopeEpoch,
  getWorkspaceScopeEpoch,
  _getCacheEpochTierStatsForTest,
  _resetCacheEpochsForTest
} from '../../../src/lib/cache-epochs.mjs';
import {
  crossoverCache,
  scopedTaxonomyCache,
  discoverCountsCache,
  folderDetailCache,
  pulseMemoryCache,
  pinDossierCache,
  domainIntelligenceCache,
  foldersListCache,
  invalidateWorkspaceCaches
} from '../../../src/lib/cache-registry.mjs';
import { getCachedOrFetch, invalidateEdgeCache } from '../../../src/http/security-and-response.mjs';
import { trackRelatedPinCandidatesBatch } from '../../../src/modules/pins/related-pin-tracker.mjs';
import { hydrateRelatedPinCandidatesPidgets } from '../../../src/modules/pins/related-pin-hydrator.mjs';
import { recheckPinAnnotationsZeroCookie } from '../../../src/modules/pins/annotations-recheck.mjs';
import { fetchUniversalPinDossier } from '../../../src/modules/pins/dossier-reader.mjs';
import { bulkDismissCampaignTrackedPins } from '../../../src/modules/workspaces/campaign-tracking-dismiss.mjs';
import { promoteNewbornCandidates } from '../../../src/modules/newborn/promotions.mjs';
import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../../../src/modules/fanout/post-crawl-fanout.mjs';
import { runModularKeywordIntake } from '../../../src/modules/keywords/intake-orchestrator.mjs';
import { rollbackSurgicalIntakeBatch } from '../../../src/modules/keywords/intake-rollback.mjs';
import { linkEligibleSerpCreatorsToFoldersSql } from '../../../src/modules/keywords/folders-creators-discovery.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave3_track_d_rollback__');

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

async function createTestWs(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`W3TD ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

async function resetAll() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();
  _resetCacheEpochsForTest();
  _resetFanoutBurstWindowForTest();
}

export async function runWave3TrackDPg16Tests(sql) {
  await withRolledBackTx(sql, async (tx) => {
    await resetAll();

    const wsA = await createTestWs(tx, 'w3td-a');
    const wsB = await createTestWs(tx, 'w3td-b');
    const [fMain] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W3TD Camp Main', ${wsA.id}, 'default') RETURNING id;`;
    const [fSib] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W3TD Camp Sib', ${wsA.id}, 'default') RETURNING id;`;
    const [fB] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W3TD Camp B', ${wsB.id}, 'default') RETURNING id;`;
    const [kwA] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w3td cache epoch', 'w3td-cache-epoch') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA.id}, ${kwA.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fMain.id}, ${wsA.id}, ${kwA.id}, TRUE), (${fSib.id}, ${wsA.id}, ${kwA.id}, TRUE);`;

    const seedPinId = '998300000000000001';
    const keepPinId = '998300000000000999';
    const nbPinId = '998300000000000888';
    const candIds = Array.from({ length: 250 }, (_, i) => String(998300000000010001n + BigInt(i)));

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, destination_url, save_count, repin_count, is_hydrated)
      VALUES (${seedPinId}, 'W3TD Seed Pin', 'w3td-site.com', 'https://w3td-site.com/seed', 600, 40, TRUE),
             (${keepPinId}, 'W3TD Keep Pin', 'w3td-site.com', 'https://w3td-site.com/keep', 450, 30, TRUE),
             (${nbPinId}, 'W3TD Newborn Pin', 'w3td-site.com', 'https://w3td-site.com/nb', 320, 22, TRUE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      VALUES (${wsA.id}, ${kwA.id}, ${seedPinId}, 1, FALSE),
             (${wsA.id}, ${kwA.id}, ${keepPinId}, 2, FALSE);
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified, golden_score, seed_query, metadata)
      VALUES (${wsA.id}, ${fMain.id}, ${nbPinId}, 'discovered', TRUE, 88, 'w3td cache epoch', '{}'::jsonb);
    `;
    await tx`
      INSERT INTO public.cluster_seeds (pin_id, last_crawled_at)
      VALUES (${seedPinId}, NOW())
      ON CONFLICT (pin_id) DO UPDATE SET last_crawled_at = NOW();
    `;
    await tx`
      INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, domain, destination_url)
      SELECT ${seedPinId}, cid, 'W3TD Cand ' || cid, 120, 12, 'w3td-cand.com', 'https://w3td-cand.com/' || cid
      FROM UNNEST(${candIds}::text[]) AS cid
      ON CONFLICT (seed_pin_id, candidate_pin_id) DO NOTHING;
    `;

    const seedFolderSiblingCaches = () => {
      crossoverCache.set(`ws:${wsA.id}:folder:${fMain.id}`, { f: 'main' });
      crossoverCache.set(`ws:${wsA.id}:folder:${fSib.id}`, { f: 'sib' });
      crossoverCache.set(`ws:${wsB.id}:folder:${fB.id}`, { f: 'wsB' });
      folderDetailCache.set(`ws:${wsA.id}:folder:${fMain.id}`, { f: 'main' });
      folderDetailCache.set(`ws:${wsA.id}:folder:${fSib.id}`, { f: 'sib' });
      scopedTaxonomyCache.set(`ws:${wsA.id}:folder:${fMain.id}:tax`, { f: 'main' });
      scopedTaxonomyCache.set(`ws:${wsA.id}:folder:${fSib.id}:tax`, { f: 'sib' });
      scopedTaxonomyCache.set(`ws:${wsA.id}:kw:${kwA.id}:tax`, { kw: kwA.id });
      discoverCountsCache.set(`ws:${wsA.id}:discover-counts:${fMain.id}:sql:1`, { f: 'main' });
      discoverCountsCache.set(`ws:${wsA.id}:discover-counts:${fSib.id}:sql:1`, { f: 'sib' });
      pulseMemoryCache.set(`ws:${wsA.id}:pulse:${fMain.id}:24h:0`, { f: 'main' });
      pulseMemoryCache.set(`ws:${wsA.id}:pulse:${fSib.id}:24h:0`, { f: 'sib' });
    };

    // 1. Live PG16 250-candidate batch track (251 pins total -> strictly 1x epoch bump!)
    seedFolderSiblingCaches();
    const keepDossierPre = await fetchUniversalPinDossier({ sql: tx, pinId: keepPinId, workspaceId: wsA.id });
    assert.equal(keepDossierPre.success, true);
    const seedDossierPre = await fetchUniversalPinDossier({ sql: tx, pinId: seedPinId, workspaceId: wsA.id });
    assert.equal(seedDossierPre.success, true);
    pinDossierCache.set(`ws:${wsA.id}:pin:${candIds[0]}:kw:0:r:all:db:1`, { c: 0 });
    pinDossierCache.set(`ws:${wsA.id}:pin:${candIds[249]}:kw:0:r:all:db:1`, { c: 249 });
    pinDossierCache.set(`ws:${wsB.id}:pin:${seedPinId}:kw:0:r:all:db:1`, { ws: 'B' });

    const preTrackAll = getWorkspaceScopeEpoch(wsA.id, 'all');
    const preTrackWsB = getWorkspaceScopeEpoch(wsB.id, 'all');
    const trackRes = await trackRelatedPinCandidatesBatch({
      sql: tx,
      seedPinId,
      candidatePinIds: candIds,
      folderId: fMain.id,
      workspaceId: wsA.id,
      batchHydrateFn: async () => new Map()
    });
    assert.equal(trackRes.success, true);
    assert.equal(trackRes.tracked_pin_ids.length, 250);
    const [ctpCnt] = await tx`
      SELECT COUNT(*)::int AS cnt
      FROM public.campaign_tracked_pins
      WHERE workspace_id = ${wsA.id} AND folder_id = ${fMain.id} AND is_active = TRUE;
    `;
    assert.equal(ctpCnt.cnt, 250, 'All 250 candidates must persist into campaign_tracked_pins');
    assert.equal(getWorkspaceScopeEpoch(wsA.id, 'all') - preTrackAll, 1, 'PG16 251-pin track must advance WS-A epoch strictly 1x');
    assert.equal(getWorkspaceScopeEpoch(wsB.id, 'all'), preTrackWsB, 'WS-B epoch must remain untouched');
    assert.deepEqual([
      getWorkspaceScopeEpoch(wsA.id, `folder_f_${fMain.id}`),
      getWorkspaceScopeEpoch(wsA.id, `pulse_f_${fMain.id}`),
      getWorkspaceScopeEpoch(wsA.id, 'folders_ws'),
      getWorkspaceScopeEpoch(wsA.id, 'newborn_ws'),
      getWorkspaceScopeEpoch(wsA.id, 'pulse_ws'),
      getWorkspaceScopeEpoch(wsA.id, 'pins_ws')
    ], [1, 1, 0, 0, 0, 0]);
    assert.equal(pinDossierCache.get(`ws:${wsA.id}:pin:${candIds[0]}:kw:0:r:all:db:1`), undefined);
    assert.equal(pinDossierCache.get(`ws:${wsA.id}:pin:${candIds[249]}:kw:0:r:all:db:1`), undefined);
    assert.deepEqual(pinDossierCache.get(`ws:${wsB.id}:pin:${seedPinId}:kw:0:r:all:db:1`), { ws: 'B' });
    assert.deepEqual(crossoverCache.get(`ws:${wsA.id}:folder:${fSib.id}`), { f: 'sib' });
    assert.deepEqual(folderDetailCache.get(`ws:${wsA.id}:folder:${fSib.id}`), { f: 'sib' });
    assert.deepEqual(scopedTaxonomyCache.get(`ws:${wsA.id}:folder:${fSib.id}:tax`), { f: 'sib' });
    assert.deepEqual(scopedTaxonomyCache.get(`ws:${wsA.id}:kw:${kwA.id}:tax`), { kw: kwA.id });
    assert.deepEqual(discoverCountsCache.get(`ws:${wsA.id}:discover-counts:${fSib.id}:sql:1`), { f: 'sib' });
    assert.deepEqual(pulseMemoryCache.get(`ws:${wsA.id}:pulse:${fSib.id}:24h:0`), { f: 'sib' });

    // Verify keepPinId dossier remained warm in pinDossierCache!
    const keepKey = Array.from(pinDossierCache.keys()).find((k) => k.startsWith(`ws:${wsA.id}:pin:${keepPinId}:`));
    assert.ok(keepKey && pinDossierCache.get(keepKey)?.pin_id === keepPinId, 'Unrelated keepPinId dossier must survive 251-pin batch invalidation');

    // 2. Live PG16 bulkDismissCampaignTrackedPins -> strictly 1x Dual-ID narrowed invalidation
    seedFolderSiblingCaches();
    const dismissBatch = candIds.slice(0, 5);
    for (const pid of dismissBatch) pinDossierCache.set(`ws:${wsA.id}:pin:${pid}:kw:0:r:all:db:1`, { d: pid });
    const preDismAll = getWorkspaceScopeEpoch(wsA.id, 'all');
    const dismRes = await bulkDismissCampaignTrackedPins(tx, { folderId: fMain.id, workspaceId: wsA.id, pinIds: dismissBatch });
    assert.equal(dismRes.dismissed_count, 5);
    assert.equal(getWorkspaceScopeEpoch(wsA.id, 'all') - preDismAll, 1, 'PG16 bulkDismiss must advance WS-A epoch strictly 1x');
    assert.equal(pinDossierCache.get(`ws:${wsA.id}:pin:${dismissBatch[0]}:kw:0:r:all:db:1`), undefined);
    assert.equal(pinDossierCache.get(`ws:${wsA.id}:pin:${dismissBatch[4]}:kw:0:r:all:db:1`), undefined);
    assert.ok(pinDossierCache.get(keepKey)?.pin_id === keepPinId, 'keepPinId dossier must survive bulkDismiss');
    assert.deepEqual(crossoverCache.get(`ws:${wsA.id}:folder:${fSib.id}`), { f: 'sib' });
    assert.deepEqual(pulseMemoryCache.get(`ws:${wsA.id}:pulse:${fSib.id}:24h:0`), { f: 'sib' });

    // 3. Live PG16 promoteNewbornCandidates -> strictly 1x Dual-ID + non-canonical api:overview eviction
    seedFolderSiblingCaches();
    pinDossierCache.set(`ws:${wsA.id}:pin:${nbPinId}:kw:0:r:all:db:1`, { nb: true });
    let overviewHits = 0;
    await getCachedOrFetch(`ws:${wsA.id}:api:overview`, async () => ({ success: true, v: ++overviewHits }), 60_000, 60_000);
    const prePromoAll = getWorkspaceScopeEpoch(wsA.id, 'all');
    const promoRes = await promoteNewbornCandidates(tx, {
      pinIds: [nbPinId],
      workspaceId: wsA.id,
      destinations: { promote_to_daily_ssot: true, folder_id: fMain.id }
    });
    assert.equal(promoRes.ok, true);
    assert.equal(getWorkspaceScopeEpoch(wsA.id, 'all') - prePromoAll, 1, 'PG16 promoteNewbornCandidates must advance WS-A epoch strictly 1x');
    await getCachedOrFetch(`ws:${wsA.id}:api:overview`, async () => ({ success: true, v: ++overviewHits }), 60_000, 60_000);
    assert.equal(overviewHits, 2, 'promoteNewbornCandidates must evict api:overview edge cache');
    assert.equal(pinDossierCache.get(`ws:${wsA.id}:pin:${nbPinId}:kw:0:r:all:db:1`), undefined);
    assert.ok(pinDossierCache.get(keepKey)?.pin_id === keepPinId);
    assert.deepEqual(crossoverCache.get(`ws:${wsA.id}:folder:${fSib.id}`), { f: 'sib' });

    // 4. Live PG16 hydrator, annotations-recheck, post-crawl-fanout, and Two-Tier churn isolation
    pinDossierCache.set(`ws:${wsA.id}:pin:${seedPinId}:kw:0:r:all:db:1`, { seed: true });
    pinDossierCache.set(`ws:${wsA.id}:pin:${candIds[10]}:kw:0:r:all:db:1`, { c10: true });
    const preHydAll = getWorkspaceScopeEpoch(wsA.id, 'all');
    const hydRes = await hydrateRelatedPinCandidatesPidgets({
      sql: tx,
      seedPinId,
      workspaceId: wsA.id,
      candidatePinIds: [candIds[10]],
      fetchPidgetsFn: async () => new Map([[candIds[10], { save_count: 555, repin_count: 45, title: 'PG16 Hydrated' }]])
    });
    assert.deepEqual([hydRes.ok, hydRes.hydrated_count], [true, 1]);
    assert.equal(getWorkspaceScopeEpoch(wsA.id, 'all') - preHydAll, 1);
    assert.equal(pinDossierCache.get(`ws:${wsA.id}:pin:${candIds[10]}:kw:0:r:all:db:1`), undefined);
    assert.ok(pinDossierCache.get(keepKey)?.pin_id === keepPinId);

    const preAnnAll = getWorkspaceScopeEpoch(wsA.id, 'all');
    const annRes = await recheckPinAnnotationsZeroCookie({
      sql: tx,
      pinId: seedPinId,
      workspaceId: wsA.id,
      fetchPinResourceFn: async () => ({ ok: true, status: 200, pin: { id: seedPinId, visual_annotations: ['Modern Decor'] } })
    });
    assert.equal(annRes.ok, true);
    assert.equal(getWorkspaceScopeEpoch(wsA.id, 'all') - preAnnAll, 1);
    assert.ok(pinDossierCache.get(keepKey)?.pin_id === keepPinId);

    seedFolderSiblingCaches();
    const preFanAll = getWorkspaceScopeEpoch(wsA.id, 'all');
    const fanRes = await executePostCrawlFanout({
      sql: tx, env: {}, workspaceId: wsA.id, folderId: fMain.id, scopes: ['folders'], source: 'pg16_w3_track_d',
      probes: { creators: async () => ({ due: 0 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) }
    });
    assert.equal(fanRes.flushed, true);
    assert.equal(getWorkspaceScopeEpoch(wsA.id, 'all') - preFanAll, 1);
    assert.equal(crossoverCache.get(`ws:${wsA.id}:folder:${fMain.id}`), undefined);
    assert.deepEqual(crossoverCache.get(`ws:${wsA.id}:folder:${fSib.id}`), { f: 'sib' });

    // 5. Two-Tier isolation under 2,000 dynamic bumps against live PG16 cached entries
    domainIntelligenceCache.set(`ws:${wsA.id}:domain:w3td-site.com`, { ok: true });
    foldersListCache.set(`ws:${wsA.id}:list:default`, [{ id: fMain.id }]);
    for (let i = 1; i <= 2000; i += 1) {
      bumpWorkspaceScopeEpoch(wsA.id, [`folder_f_${10000 + i}`, `kw_k_${10000 + i}`, `pulse_f_${10000 + i}`]);
    }
    const tierStats = _getCacheEpochTierStatsForTest(wsA.id);
    assert.equal(tierStats.staticEvictedFloor, 0);
    assert.ok(tierStats.dynamicCount <= tierStats.maxDynamicScopes);
    assert.deepEqual(domainIntelligenceCache.get(`ws:${wsA.id}:domain:w3td-site.com`), { ok: true });
    assert.deepEqual(foldersListCache.get(`ws:${wsA.id}:list:default`), [{ id: fMain.id }]);
    assert.ok(pinDossierCache.get(keepKey)?.pin_id === keepPinId, 'Live PG16 pin dossier must survive 2,000+ dynamic epoch churn bumps');

    // 6. Track B PG16 E2E: atomic create_folder + source_cluster_id, waiting_for_serp -> queued handoff, 0-orphan rollback & set-based creator link
    const [clusterRow] = await tx`
      INSERT INTO public.newborn_keyword_clusters (workspace_id, seed_keyword, country, status)
      VALUES (${wsA.id}, 'pg16 boho lamp', 'US', 'ready') RETURNING id;
    `;
    await tx`
      INSERT INTO public.newborn_cluster_keywords (cluster_id, workspace_id, keyword, normalized_keyword, interest_id)
      VALUES (${clusterRow.id}, ${wsA.id}, 'pg16 boho lamp', 'pg16 boho lamp', '987654321');
    `;
    const ghCalls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => { ghCalls.push(String(url)); return new Response(null, { status: 204 }); };
    try {
      const intakeOut = await runModularKeywordIntake(tx, {
        workspaceId: wsA.id,
        create_folder: { name: 'PG16 Atomic Cluster Camp', serp_top_n: 30 },
        source_cluster_id: clusterRow.id,
        keywords: ['pg16 boho lamp'],
        execution_mode: 'fleet',
        run_serp: true,
        run_expansion: false,
        extract_newborn_pins: true,
        env: { GITHUB_TOKEN: 'ghp_pg16_trackb_tok', GITHUB_REPOSITORY: 'owner/repo' }
      });
      assert.equal(intakeOut.folder_created, true);
      assert.equal(Number(intakeOut.source_cluster_id), Number(clusterRow.id));
      assert.equal(intakeOut.newborn_run?.status, 'waiting_for_serp');
      assert.equal(ghCalls.length, 1);
      assert.match(ghCalls[0], /keyword-intelligence-velocity\.yml/);

      const [createdFolder] = await tx`SELECT id, source_cluster_id FROM public.keyword_folders WHERE id = ${intakeOut.folder_id};`;
      assert.equal(Number(createdFolder?.source_cluster_id), Number(clusterRow.id));
      const [inheritedKw] = await tx`SELECT interest_id FROM public.tracked_keywords WHERE LOWER(keyword) = 'pg16 boho lamp' LIMIT 1;`;
      assert.equal(inheritedKw?.interest_id, '987654321');

      const [waitingRun] = await tx`
        SELECT id, status, chained_after_intake_batch_id FROM public.newborn_runs WHERE id = ${intakeOut.newborn_run.run_id};
      `;
      assert.deepEqual([waitingRun.status, waitingRun.chained_after_intake_batch_id], ['waiting_for_serp', intakeOut.intake_batch_id]);

      // Chained handoff transitions waiting_for_serp -> queued and defers Stage-3 prongs
      const handoffDispatches = [];
      const handoffRes = await executePostCrawlFanout({
        sql: tx,
        env: { GITHUB_TOKEN: 'ghp_pg16_trackb_tok', GITHUB_REPOSITORY: 'owner/repo' },
        workspaceId: wsA.id,
        folderId: intakeOut.folder_id,
        intakeBatchId: intakeOut.intake_batch_id,
        source: 'keyword_fleet',
        dispatchWorkflowFn: async (_e, opts) => { handoffDispatches.push(opts); return { ok: true, status: 204 }; },
        probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 1 }), taxonomy: async () => ({ due: 1 }) }
      });
      assert.equal(handoffRes.deferred_for_chained_newborn, true);
      assert.equal(handoffDispatches.length, 1);
      assert.equal(handoffDispatches[0].workflowFile, 'newborn-hunter.yml');
      const [queuedRun] = await tx`SELECT status FROM public.newborn_runs WHERE id = ${waitingRun.id};`;
      assert.equal(queuedRun.status, 'queued');

      // 0-orphan rollback deletes newly created folder row in PG16
      const [orphanFolder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('PG16 Rollback Folder', ${wsA.id}, 'default') RETURNING id;`;
      await rollbackSurgicalIntakeBatch(tx, {
        batchDelta: {
          workspaceId: wsA.id, folderId: orphanFolder.id, createdFolderId: orphanFolder.id, intakeBatchId: 'intake_ws_rb_1',
          newlyInsertedKeywordIds: [], newlyInsertedWorkspaceKeywordIds: [], newlyInsertedFolderItemKeywordIds: [],
          priorWorkspaceKeywords: [], priorFolderItems: [], priorTrackedKeywords: []
        }
      });
      const [afterRb] = await tx`SELECT COUNT(*)::int AS cnt FROM public.keyword_folders WHERE id = ${orphanFolder.id};`;
      assert.equal(afterRb.cnt, 0, 'rollbackSurgicalIntakeBatch must delete newly created folder (0 orphans)');

      // Set-based linkEligibleSerpCreatorsToFoldersSql links existing alive business creator
      const [cpRow] = await tx`
        INSERT INTO public.competitor_profiles (username, display_name, profile_status)
        VALUES ('pg16_serp_biz', 'PG16 Biz', 'active') RETURNING id;
      `;
      await tx`UPDATE public.universal_master_pins SET creator_username = 'pg16_serp_biz' WHERE pin_id = ${seedPinId};`;
      const linkOut = await linkEligibleSerpCreatorsToFoldersSql(tx, { workspaceId: wsA.id, folderId: fMain.id, keywordIds: [kwA.id] });
      assert.equal(linkOut.linked, 1);
      const [fciRow] = await tx`SELECT source FROM public.folder_competitor_items WHERE folder_id = ${fMain.id} AND competitor_id = ${cpRow.id};`;
      assert.equal(fciRow?.source, 'serp_auto');
    } finally {
      globalThis.fetch = origFetch;
    }

    await resetAll();
  });
}
