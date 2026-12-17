/**
 * tests/pg16/helpers/phase1-seam25-tombstone-pg16-tests.mjs
 *
 * Real PostgreSQL 16.16 Integration Suite for Track 4 (`tombstone-ui`):
 *  - Rule A (S2-1): Uncataloged 404 candidates prune `candidate_graph_nodes` with 0 ghost UMP rows
 *  - Rule B (S2-2/S2-4/S8-9/S9-1): Cataloged 10k-save 404 pins preserve history + null 8 velocities +
 *    displace to Vault (`Was #N`), block non-live un-tombstoning, allow live HTTP 200 resurrection,
 *    exclude tombstones from Active SERP / Tier-2 Guest resolution / Newborn capture
 *  - Rule C (S2-2/S2-5/S2-6/S2-7): Quarantine across Related Pins, Pidgets hydrator, Creator Phase 2
 *    (`forceRefresh: true`), all 3 standalone velocity pools, sole-owner non-full_sweep creator guard,
 *    and `annotations-recheck` 404 tombstoning
 *  - S5-1..S5-4: Real PG16 fatal SQL error (`42703`/`42P01`) propagation
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { persistSerpTransaction } from '../../../src/modules/keywords/serp-crawler-post.mjs';
import { getKeywordSERPComparison } from '../../../src/modules/keywords/serp-dossier-service.mjs';
import { resolveGuestCandidatesWithMultiSignal } from '../../../src/modules/keywords/serp-guest-resolver.mjs';
import { stageSerpNewbornDualCapture } from '../../../src/modules/keywords/serp-newborn-capture.mjs';
import { loadPinRelatedPinsContext } from '../../../src/modules/pins/dossier-related.mjs';
import { hydrateRelatedPinCandidatesPidgets } from '../../../src/modules/pins/related-pin-hydrator.mjs';
import { planSeedDedupAndReuse } from '../../../src/modules/related-pins/rule-evaluator.mjs';
import { assertPinSoleOwnerForDestructiveOp } from '../../../src/modules/workspaces/pin-admission-sql.mjs';
import { recheckPinAnnotationsZeroCookie } from '../../../src/modules/pins/annotations-recheck.mjs';
import { listWatchlist } from '../../../src/modules/workspaces/watchlist-queries.mjs';
import { enrichCandidatesWithPinMetrics } from '../../../scripts/lib/cluster-intel-enrichment.mjs';
import { buildCreatorPhase2FreshnessClause } from '../../../scripts/lib/creator-velocity-velocity.mjs';
import {
  fetchCampaignTrackedPinsForWorker,
  fetchWatchlistPinsForWorker,
  fetchNewbornInboxPinsForWorker
} from '../../../scripts/lib/keyword-velocity-pools.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase1_seam25_rollback__');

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
    VALUES (${`PG16 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

export async function runPhase1Seam25TombstonePg16Tests(sql) {
  // 1. Rule A (S2-1): Uncataloged 404 candidates prune candidate_graph_nodes with 0 ghost UMP inserts
  await withRolledBackTx(sql, async (tx) => {
    const seed = '880100000001';
    const cat404 = '880100000002';
    const uncat404 = '880100000003';
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, save_count, repin_count, daily_save_velocity, gains_5d, gains_7d, is_hydrated, metadata
      ) VALUES
        (${seed}, 'Seed Pin', 1500, 120, 10, 50, 70, TRUE, '{}'::jsonb),
        (${cat404}, 'Cataloged Historical Pin', 10000, 900, 42.5, 250, 380, TRUE, '{}'::jsonb);
    `;
    await tx`
      INSERT INTO public.cluster_seeds (pin_id, label, is_competitor, velocity, last_crawled_at)
      VALUES (${seed}, 'Seed', FALSE, 10, NOW());
    `;
    await tx`
      INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins)
      VALUES
        (${seed}, ${cat404}, 'Cataloged', 10000, 900),
        (${seed}, ${uncat404}, 'Uncataloged Dead', 0, 0);
    `;

    const enr = await enrichCandidatesWithPinMetrics(seed, {}, null, {
      sql: tx,
      fetchPinsBatchFromPidgets: async () => new Map(),
      fetchPinDetails: async (id) => {
        if (id === cat404 || id === uncat404) {
          return { notFound: true, status: 404, confirmed_deleted: true, is_deleted: true, deleted_status: 'archived_404' };
        }
        return null;
      }
    });
    assert.deepEqual(enr.archived404PinIds.sort(), [cat404, uncat404]);

    const ghostRows = await tx`
      SELECT pin_id FROM public.universal_master_pins WHERE pin_id = ${uncat404};
    `;
    assert.equal(ghostRows.length, 0, 'S2-1: uncataloged 404 candidates must mint 0 ghost UMP rows');

    const deadEdges = await tx`
      SELECT candidate_pin_id FROM public.candidate_graph_nodes
      WHERE seed_pin_id = ${seed} AND candidate_pin_id = ANY(${[cat404, uncat404]}::text[]);
    `;
    assert.equal(deadEdges.length, 0, 'S2-1: all confirmed 404 edges pruned from candidate_graph_nodes');

    const [catRow] = await tx`
      SELECT save_count, repin_count, title, daily_save_velocity, gains_5d, gains_7d, metadata
      FROM public.universal_master_pins WHERE pin_id = ${cat404};
    `;
    assert.deepEqual(
      [Number(catRow.save_count), Number(catRow.repin_count), catRow.title, catRow.daily_save_velocity, catRow.gains_5d, catRow.gains_7d, catRow.metadata.is_deleted, catRow.metadata.deleted_status],
      [10000, 900, 'Cataloged Historical Pin', null, null, null, true, 'archived_404']
    );
  });

  // 2. Rule B (S2-2/S2-4/S8-9/S9-1): 10k-save preservation, Vault displacement, non-live block & live 200 resurrection
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'seam25-ruleb');
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword) VALUES ('pg16 seam25 decor') RETURNING id, keyword;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;

    const pinHist = '880200000001';
    const pinGhost = '880200000002';
    const pinLive = '880200000003';
    const pinBadDom = '880200000004';
    const pinIdn = '880200000005';
    const sigDead = 'deadbeef00112233445566778899aabb';

    // S9-1 write canonicalization via ingestPinsBatch
    await ingestPinsBatch(tx, [
      { pin_id: pinBadDom, title: 'Bad Domain', domain: 'my_blog.com', destination_url: '', save_count: 10, was_live_scraped: true },
      { pin_id: pinIdn, title: 'IDN Pin', domain: 'example.xn--p1ai', destination_url: 'https://example.xn--p1ai/x', save_count: 20, was_live_scraped: true }
    ], { pillar: 'keyword' });
    const domRows = await tx`
      SELECT pin_id, clean_domain FROM public.universal_master_pins
      WHERE pin_id = ANY(${[pinBadDom, pinIdn]}::text[]) ORDER BY pin_id;
    `;
    assert.deepEqual(domRows.map((r) => [r.pin_id, r.clean_domain]), [[pinBadDom, null], [pinIdn, 'example.xn--p1ai']]);

    // Seed cataloged 10,000-save pin + historical daily metrics + active Dual-SERP position
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, domain, clean_domain, destination_url, is_linkless, image_url, image_signature,
        visual_annotations, save_count, repin_count, comment_count, share_count, reaction_count,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        gains_5d, gains_7d, gains_10d, gains_15d, is_hydrated, last_scraped_at, metadata
      ) VALUES (
        ${pinHist}, 'Viral Autumn Wreath', 'craft.example.com', 'craft.example.com', 'https://craft.example.com/wreath',
        FALSE, 'https://i.pinimg.com/originals/de/ad/be/deadbeef00112233445566778899aabb.jpg', ${sigDead},
        ${jsonbParam(tx, ['autumn wreath', 'front door'])}, 10000, 850, 44, 19, 120,
        55.5, 12.2, 55, 12, 240, 390, 510, 720, TRUE, NOW() - INTERVAL '2 days', '{}'::jsonb
      ), (
        ${pinLive}, 'Live Wreath', 'craft.example.com', 'craft.example.com', 'https://craft.example.com/live',
        FALSE, 'https://i.pinimg.com/originals/aa/bb/cc/aabbccdd001122334455667788990011.jpg', 'aabbccdd001122334455667788990011',
        ${jsonbParam(tx, ['wreath'])}, 500, 40, 2, 1, 5, 5, 1, 5, 1, 20, 30, 40, 50, TRUE, NOW() - INTERVAL '1 day', '{}'::jsonb
      );
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated)
      VALUES (${pinHist}, CURRENT_DATE - 3, 9800, 820, TRUE), (${pinHist}, CURRENT_DATE - 1, 10000, 850, TRUE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (
        workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced, first_seen_at
      ) VALUES (
        ${ws.id}, ${kw.id}, ${pinHist}, 2, 4, FALSE, NOW() - INTERVAL '5 days'
      );
    `;

    // Persist SERP crawl where pinHist & uncataloged pinGhost return 404, while pinLive stays active
    const nowIso = new Date().toISOString();
    await persistSerpTransaction(tx, {
      kid: kw.id,
      effectiveWorkspaceId: ws.id,
      keywordRow: kw,
      preparedPins: [
        { pin_id: pinHist, is_deleted: true, deleted_status: 'archived_404', save_count: null, repin_count: null, metadata: { is_deleted: true, deleted_status: 'archived_404' } },
        { pin_id: pinGhost, is_deleted: true, deleted_status: 'archived_404', _uncataloged_404: true, save_count: null, metadata: { is_deleted: true, deleted_status: 'archived_404' } },
        { pin_id: pinLive, title: 'Live Wreath', rank_position: 1, save_count: 520, repin_count: 42, was_live_scraped: true, is_hydrated: true, metadata: {} }
      ],
      hubSerpPayload: [
        { pin_id: pinHist, rank_position: 2, crawled_at: nowIso, is_deleted: true, metadata: { is_deleted: true } },
        { pin_id: pinLive, rank_position: 1, crawled_at: nowIso, save_count: 520, metadata: {} }
      ],
      authPassRan: true,
      guestPassRan: true,
      resolvedGuestPins: [
        { pin_id: pinHist, guest_rank_position: 4, is_deleted: true, metadata: { is_deleted: true } },
        { pin_id: pinLive, guest_rank_position: 1, metadata: {} }
      ],
      lastCrawledAtVal: nowIso,
      lastAuthCrawledAtVal: nowIso,
      lastGuestCrawledAtVal: nowIso,
      newbornCaptureEnabled: false,
      effectiveToken: '00000000-0000-4000-8000-000000000001'
    });

    const ghostCheck = await tx`SELECT pin_id FROM public.universal_master_pins WHERE pin_id = ${pinGhost};`;
    assert.equal(ghostCheck.length, 0, 'S2-4: uncataloged SERP 404 pin must NOT mint a ghost UMP row');

    const [histUmp] = await tx`
      SELECT title, clean_domain, destination_url, is_linkless, save_count, repin_count, comment_count, share_count,
             reaction_count, daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
             gains_5d, gains_7d, gains_10d, gains_15d, metadata
      FROM public.universal_master_pins WHERE pin_id = ${pinHist};
    `;
    assert.deepEqual(
      [
        histUmp.title, histUmp.clean_domain, histUmp.is_linkless,
        Number(histUmp.save_count), Number(histUmp.repin_count), Number(histUmp.comment_count),
        Number(histUmp.share_count), Number(histUmp.reaction_count),
        histUmp.daily_save_velocity, histUmp.daily_repin_velocity, histUmp.delta_saves_24h, histUmp.delta_repins_24h,
        histUmp.gains_5d, histUmp.gains_7d, histUmp.gains_10d, histUmp.gains_15d,
        histUmp.metadata.is_deleted, histUmp.metadata.deleted_status
      ],
      [
        'Viral Autumn Wreath', 'craft.example.com', false,
        10000, 850, 44, 19, 120,
        null, null, null, null, null, null, null, null,
        true, 'archived_404'
      ]
    );
    const dmCount = await tx`SELECT COUNT(*)::int AS cnt FROM public.pins_daily_metrics WHERE pin_id = ${pinHist};`;
    assert.equal(dmCount[0].cnt, 2, 'Historical pins_daily_metrics rows must remain 100% preserved');

    const [kspRow] = await tx`
      SELECT is_displaced, rank_position, guest_rank_position, last_known_rank, last_known_guest_rank
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pinHist};
    `;
    assert.deepEqual(
      [kspRow.is_displaced, kspRow.rank_position, kspRow.guest_rank_position, kspRow.last_known_rank, kspRow.last_known_guest_rank],
      [true, null, null, 2, 4],
      'Tombstoned SERP pin must displace cleanly into Displaced Vault preserving Was #N ranks'
    );

    const comp = await getKeywordSERPComparison(tx, kw.id, { workspaceId: ws.id });
    assert.equal(comp.current_pins.some((p) => p.pin_id === pinHist), false, 'Tombstoned pin must never appear on Active SERP');
    const vaultPin = comp.dropped_out_pins.find((p) => p.pin_id === pinHist);
    assert.ok(vaultPin, 'Tombstoned 10k-save pin must stay visible in Displaced Vault');
    assert.deepEqual([vaultPin.is_deleted, vaultPin.save_count, vaultPin.last_known_rank, vaultPin.daily_save_velocity], [true, 10000, 2, null]);

    // Tier-2 Guest signature resolution & Newborn capture must exclude tombstoned UMP row
    const guestRes = await resolveGuestCandidatesWithMultiSignal(tx, {
      workspaceId: ws.id,
      keywordId: kw.id,
      guestCandidates: [{ image_signature: sigDead, guest_rank_position: 3, clean_domain: 'craft.example.com' }]
    });
    assert.equal(guestRes.resolvedGuestPins.length, 0, 'S2-4: Tier-2 Guest resolution must exclude tombstoned pins');
    const nbRes = await stageSerpNewbornDualCapture(tx, {
      workspaceId: ws.id,
      keywordId: kw.id,
      keywordText: kw.keyword,
      pins: [{ pin_id: pinHist, created_at_pinterest: new Date().toISOString(), save_count: 10000, repin_count: 2000, metadata: {} }]
    });
    assert.equal(nbRes.staged_count, 0, 'S2-4: Newborn capture must never enroll a tombstoned UMP pin');

    // S2-2: Non-live batch must NOT un-tombstone or mutate; fresh live HTTP 200 scrape MAY resurrect
    await ingestPinsBatch(tx, [{
      pin_id: pinHist, title: 'Stale Stub Overwrite', save_count: 10100, is_hydrated: true, was_live_scraped: false, metadata: {}
    }], { pillar: 'related' });
    const [stillDead] = await tx`SELECT title, save_count, metadata FROM public.universal_master_pins WHERE pin_id = ${pinHist};`;
    assert.deepEqual([stillDead.title, Number(stillDead.save_count), stillDead.metadata.is_deleted], ['Viral Autumn Wreath', 10000, true]);

    await ingestPinsBatch(tx, [{
      pin_id: pinHist, title: 'Resurrected Live Wreath', save_count: 10500, repin_count: 900, is_hydrated: true, was_live_scraped: true, metadata: {}
    }], { pillar: 'keyword' });
    const [resurrected] = await tx`SELECT save_count, metadata FROM public.universal_master_pins WHERE pin_id = ${pinHist};`;
    assert.deepEqual([Number(resurrected.save_count), resurrected.metadata.is_deleted ?? false], [10500, false]);
  });

  // 3. Rule C (S2-2/S2-5/S2-6): Quarantine across Related Pins, Hydrator, Creator Phase 2 forceRefresh & 3 pools
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'seam25-rulec');
    const [folder] = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, velocity_tracking_enabled)
      VALUES (${ws.id}, 'Rule C Campaign', TRUE) RETURNING id;
    `;
    const seed = '880300000001';
    const deadPin = '880300000002';
    const livePin = '880300000003';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, pin_status, deleted_at, metadata)
      VALUES
        (${seed}, 'Seed C', 900, 80, TRUE, 'live', NULL, '{}'::jsonb),
        (${deadPin}, 'Dead Pool Pin', 5000, 400, TRUE, 'archived_404', NOW(), '{"is_deleted":true,"deleted_status":"archived_404"}'::jsonb),
        (${livePin}, 'Live Pool Pin', 700, 50, TRUE, 'live', NULL, '{}'::jsonb);
    `;
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${seed}, 'Seed C', NOW());`;
    await tx`INSERT INTO public.campaign_pin_graph_seeds (workspace_id, folder_id, seed_pin_id, status, last_crawled_at) VALUES (${ws.id}, ${folder.id}, ${seed}, 'crawled', NOW());`;
    await tx`
      INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins)
      VALUES (${seed}, ${deadPin}, 'Dead', 5000, 400), (${seed}, ${livePin}, 'Live', 700, 50);
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (workspace_id, folder_id, pin_id, source_type, is_active)
      VALUES (${ws.id}, ${folder.id}, ${deadPin}, 'related', TRUE), (${ws.id}, ${folder.id}, ${livePin}, 'related', TRUE);
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, is_paused)
      VALUES (${ws.id}, 'pin', ${deadPin}, FALSE), (${ws.id}, 'pin', ${livePin}, FALSE);
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage)
      VALUES (${ws.id}, ${deadPin}, 'discovered'), (${ws.id}, ${livePin}, 'discovered');
    `;

    const relCtx = await loadPinRelatedPinsContext(tx, seed, { workspaceId: ws.id });
    assert.deepEqual(relCtx.nodes.map((n) => n.pin_id), [livePin], 'dossier-related must exclude tombstoned candidates');

    const dedupPlan = await planSeedDedupAndReuse(tx, { workspaceId: ws.id, folderId: folder.id, seedPins: [{ pin_id: seed }], linkReusedToCampaign: false });
    assert.deepEqual(dedupPlan.reused_edges.map((e) => e.candidate_pin_id), [livePin], 'rule-evaluator 14d reuse must exclude tombstones');

    const pidgetFetched = [];
    await hydrateRelatedPinCandidatesPidgets({
      sql: tx,
      seedPinId: seed,
      workspaceId: ws.id,
      fetchPidgetsFn: async (ids) => { pidgetFetched.push(...ids); return new Map(); }
    });
    assert.deepEqual(pidgetFetched, [livePin], 'S2-6: related-pin-hydrator must never re-scrape tombstoned candidates');

    const forceClause = buildCreatorPhase2FreshnessClause(tx, { forceRefresh: true });
    const forcedCreatorRows = await tx`
      SELECT p.pin_id FROM public.universal_master_pins p
      WHERE p.pin_id = ANY(${[deadPin, livePin]}::text[]) AND ${forceClause}
      ORDER BY p.pin_id;
    `;
    assert.deepEqual(forcedCreatorRows.map((r) => r.pin_id), [livePin], 'S2-5: Creator Phase 2 forceRefresh=true must still exclude tombstones');

    const pool1 = await fetchCampaignTrackedPinsForWorker(tx, { workerIndex: 0, workerTotal: 1, workspaceId: ws.id });
    const pool2 = await fetchWatchlistPinsForWorker(tx, { workerIndex: 0, workerTotal: 1, workspaceId: ws.id });
    const pool3 = await fetchNewbornInboxPinsForWorker(tx, { workerIndex: 0, workerTotal: 1, workspaceId: ws.id });
    assert.deepEqual(pool1.map((r) => r.pin_id), [livePin], 'S2-5: campaign pool excludes tombstones');
    assert.deepEqual(pool2.map((r) => r.pin_id), [livePin], 'S2-5: watchlist pool excludes tombstones');
    assert.deepEqual(pool3.map((r) => r.pin_id), [livePin], 'S2-5: newborn pool excludes tombstones');
  });

  // 4. S2-7 & S5-1..S5-2: Sole-owner non-full_sweep creator guard, annotations-recheck 404 & real PG16 fatal error propagation
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 'seam25-s27-a');
    const ws2 = await createWs(tx, 'seam25-s27-b');
    const sharedPin = '880400000001';
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword) VALUES ('pg16 s27 kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kw.id}, TRUE);`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, daily_save_velocity, gains_5d, is_hydrated, last_scraped_at, metadata)
      VALUES (${sharedPin}, 'Shared Creator Pin', 2500, 18.5, 95, TRUE, NOW() - INTERVAL '3 days', '{}'::jsonb);
    `;
    const [beforeRec] = await tx`SELECT last_scraped_at FROM public.universal_master_pins WHERE pin_id = ${sharedPin};`;
    const [comp] = await tx`INSERT INTO public.competitor_profiles (username) VALUES ('pg16_shared_creator') RETURNING id;`;
    await tx`INSERT INTO public.competitor_boards (competitor_id, board_id, name) VALUES (${comp.id}, 'b_s27_1', 'Board 1');`;
    await tx`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id) VALUES (${comp.id}, 'b_s27_1', ${sharedPin});`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws1.id}, 'pin', ${sharedPin});`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode) VALUES (${ws2.id}, 'creator', 'pg16_shared_creator', 'metrics_only');`;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      VALUES (${ws1.id}, ${kw.id}, ${sharedPin}, 5, FALSE);
    `;

    const sole = await assertPinSoleOwnerForDestructiveOp(tx, sharedPin, ws1.id);
    assert.deepEqual([sole.isSoleOwner, sole.otherWorkspaceCount], [false, 1], 'S2-7: non-full_sweep creator ownership in WS2 must block WS1 sole-owner physical delete');

    const firstDeletedAt = '2026-12-01T12:00:00.000Z';
    await tx`UPDATE public.universal_master_pins SET metadata = ${jsonbParam(tx, { deleted_at: firstDeletedAt })} WHERE pin_id = ${sharedPin};`;
    const rec404 = await recheckPinAnnotationsZeroCookie({
      sql: tx,
      pinId: sharedPin,
      workspaceId: ws1.id,
      fetchPinResourceFn: async () => ({ ok: false, status: 410, confirmed_deleted: true, error: 'Gone' })
    });
    assert.deepEqual([rec404.ok, rec404.status, rec404.is_deleted, rec404.deleted_status], [false, 410, true, 'deleted_410']);
    const [afterRec] = await tx`SELECT save_count, daily_save_velocity, gains_5d, last_scraped_at, metadata FROM public.universal_master_pins WHERE pin_id = ${sharedPin};`;
    assert.deepEqual([Number(afterRec.save_count), afterRec.daily_save_velocity, afterRec.gains_5d, afterRec.metadata.is_deleted, afterRec.metadata.deleted_status, afterRec.metadata.deleted_at], [2500, null, null, true, 'deleted_410', firstDeletedAt]);
    assert.ok(new Date(afterRec.last_scraped_at).getTime() > new Date(beforeRec.last_scraped_at).getTime(), 'Confirmed 404/410 must advance last_scraped_at');
    const [afterKsp] = await tx`SELECT is_displaced, rank_position, last_known_rank FROM public.keyword_serp_positions WHERE workspace_id = ${ws1.id} AND keyword_id = ${kw.id} AND pin_id = ${sharedPin};`;
    assert.deepEqual([afterKsp.is_displaced, afterKsp.rank_position, afterKsp.last_known_rank], [true, null, 5]);

    // Real PG16 42P01 propagation check (S5-1 & S5-2)
    await assert.rejects(
      async () => {
        await tx`SAVEPOINT sp_fatal_pg16;`;
        try {
          await tx`SELECT nonexistent_col_seam25 FROM public.universal_master_pins LIMIT 1;`;
        } catch (pgErr) {
          await tx`ROLLBACK TO SAVEPOINT sp_fatal_pg16;`;
          const errSql = Object.assign(() => Promise.reject(pgErr), { json: tx.json });
          await listWatchlist(errSql, { workspaceId: ws1.id });
        }
      },
      (err) => err?.code === '42703'
    );
  });
}
