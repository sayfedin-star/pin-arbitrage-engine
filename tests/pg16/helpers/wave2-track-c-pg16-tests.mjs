/**
 * tests/pg16/helpers/wave2-track-c-pg16-tests.mjs
 *
 * Dedicated Wave 2 Track C Real PostgreSQL 16 Integration Suite (<= 490 NL, 0 node:fs):
 *  1. R2-5 + R2-S1-P1-04: Retention pruner real-SQL verification (keyword_serp_daily_history,
 *     keyword_popular_pins_history preserving latest per (kw, country), stale suggested/dismissed
 *     keyword_expansions preserving queued_newborn/tracked_keyword, 14d displaced ksgu,
 *     partial/partial_rate_limited newborn_runs AFTER batch-nullifying wnp.last_run_id,
 *     expired unmapped pinterest_interest_taxonomy, AND WS1 + WS2 Day-1 PDM anchor preservation).
 *  2. P0-7: is_paused = TRUE exclusion in creator-profile-metrics-queries (even on forceAll=true)
 *     and fanout-due-probes (including wctp branches).
 *  3. P0-5/P0-6: Option B+ rule-evaluator & cluster-intel-campaign campaign_dismissed_pins exclusion
 *     without workspace_newborn_pins.stage='discarded' or campaign_tracked_pins.is_active=FALSE bleed.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { planSeedDedupAndReuse } from '../../../src/modules/related-pins/rule-evaluator.mjs';
import { probeCreatorsDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import {
  collectDueCreatorMetricsUsernames,
  loadDueCreatorMetricsTargets
} from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { recordCampaignRelatedPins } from '../../../scripts/lib/cluster-intel-campaign.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave2_track_c_rollback__');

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

async function createWs(tx, slug, pinGraphRules = {}) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`W2C ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`
    INSERT INTO public.workspace_settings (workspace_id, pin_graph_rules)
    VALUES (${ws.id}, ${jsonbParam(tx, pinGraphRules)});
  `;
  return ws;
}

async function verifyRetentionAndWsAnchors(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 'w2c-ret-ws1');
    const ws2 = await createWs(tx, 'w2c-ret-ws2');
    const [f2] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W2C Ret Camp', ${ws2.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w2c oak stool', 'w2c-oak-stool') RETURNING id;`;
    const sharedPin = '998300000000000001';
    const nbPinA = '998300000000000002';
    const nbPinOrphan = '998300000000000003';
    const nbPinFresh = '998300000000000004';
    for (const pid of [sharedPin, nbPinA, nbPinOrphan, nbPinFresh]) {
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, pin_status, first_discovered_pillar)
        VALUES (${pid}, ${`Pin ${pid}`}, 'live', 'serp');
      `;
    }

    // WS1 admits sharedPin at -150d; WS2 admits sharedPin at -120d
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at)
      VALUES (${ws1.id}, ${kw.id}, ${sharedPin}, 1, NOW() - INTERVAL '150 days');
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at)
      VALUES (${f2.id}, ${ws2.id}, ${sharedPin}, 'search', TRUE, NOW() - INTERVAL '120 days');
    `;

    // 5 PDM rows: -150d (WS1/global anchor KEEP), -135d (DEL), -118d (WS2 Day-1 anchor KEEP), -105d (DEL), -10d (recent KEEP)
    for (const [daysAgo, saves] of [[150, 100], [135, 150], [118, 220], [105, 290], [10, 500]]) {
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count)
        VALUES (${sharedPin}, ((NOW() AT TIME ZONE 'UTC')::date - ${daysAgo}::int), ${saves});
      `;
    }

    // keyword_serp_daily_history (-120d DEL, -10d KEEP)
    await tx`
      INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank)
      VALUES
        (${ws1.id}, ${kw.id}, ((NOW() AT TIME ZONE 'UTC')::date - 120), ${sharedPin}, ${sharedPin}, 1),
        (${ws1.id}, ${kw.id}, ((NOW() AT TIME ZONE 'UTC')::date - 10), ${sharedPin}, ${sharedPin}, 1);
    `;

    // keyword_popular_pins_history: 3 dates each so global MIN + MAX survive while middle >95d row deletes
    const sig1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const sig2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const sig3 = 'cccccccccccccccccccccccccccccccc';
    await tx`
      INSERT INTO public.keyword_popular_pins_history (keyword_id, country, recorded_date, slot_rank, image_signature, image_url)
      VALUES
        (${kw.id}, 'US', ((NOW() AT TIME ZONE 'UTC')::date - 150), 1, ${sig1}, 'https://i.pinimg.com/736x/a/1.jpg'),
        (${kw.id}, 'US', ((NOW() AT TIME ZONE 'UTC')::date - 125), 1, ${sig3}, 'https://i.pinimg.com/736x/a/mid.jpg'),
        (${kw.id}, 'US', ((NOW() AT TIME ZONE 'UTC')::date - 110), 1, ${sig2}, 'https://i.pinimg.com/736x/a/2.jpg'),
        (${kw.id}, 'GB', ((NOW() AT TIME ZONE 'UTC')::date - 150), 1, ${sig1}, 'https://i.pinimg.com/736x/b/1.jpg'),
        (${kw.id}, 'GB', ((NOW() AT TIME ZONE 'UTC')::date - 125), 1, ${sig3}, 'https://i.pinimg.com/736x/b/mid.jpg'),
        (${kw.id}, 'GB', ((NOW() AT TIME ZONE 'UTC')::date - 5), 1, ${sig2}, 'https://i.pinimg.com/736x/b/2.jpg');
    `;

    // keyword_expansions: stale suggested & dismissed (>95d) DEL; stale queued_newborn, tracked_keyword & fresh suggested KEEP
    for (const [term, status, daysAgo] of [
      ['w2c stale sug', 'suggested', 110],
      ['w2c stale dism', 'dismissed', 110],
      ['w2c stale qnb', 'queued_newborn', 110],
      ['w2c stale trk', 'tracked_keyword', 110],
      ['w2c fresh sug', 'suggested', 5]
    ]) {
      await tx`
        INSERT INTO public.keyword_expansions (workspace_id, seed_term, expanded_term, source_type, routing_status, discovered_at, updated_at)
        VALUES (${ws1.id}, 'w2c oak', ${term}, 'typeahead', ${status}, NOW() - (${daysAgo}::int * INTERVAL '1 day'), NOW() - (${daysAgo}::int * INTERVAL '1 day'));
      `;
    }

    // Displaced keyword_serp_guest_unresolved: -110d DEL (under ws retention_days=95), -7d KEEP
    await tx`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, last_known_guest_rank, is_displaced, displaced_date, last_seen_at)
      VALUES
        (${ws1.id}, ${kw.id}, ${sig1}, 3, TRUE, NOW() - INTERVAL '110 days', NOW() - INTERVAL '110 days'),
        (${ws1.id}, ${kw.id}, ${sig2}, 4, TRUE, NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days');
    `;

    // newborn_runs: old partial & partial_rate_limited (>95d) DEL after nullifying wnp.last_run_id; fresh completed & old running KEEP
    const [nrPartial] = await tx`
      INSERT INTO public.newborn_runs (workspace_id, status, started_at)
      VALUES (${ws1.id}, 'partial', NOW() - INTERVAL '110 days') RETURNING id;
    `;
    const [nrPrl] = await tx`
      INSERT INTO public.newborn_runs (workspace_id, status, started_at)
      VALUES (${ws1.id}, 'partial_rate_limited', NOW() - INTERVAL '110 days') RETURNING id;
    `;
    const [nrFresh] = await tx`
      INSERT INTO public.newborn_runs (workspace_id, status, shards_total, shards_completed, started_at)
      VALUES (${ws1.id}, 'completed', 1, 1, NOW() - INTERVAL '5 days') RETURNING id;
    `;
    const [nrRunning] = await tx`
      INSERT INTO public.newborn_runs (workspace_id, status, started_at)
      VALUES (${ws1.id}, 'running', NOW() - INTERVAL '110 days') RETURNING id;
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, first_run_id, last_run_id)
      VALUES
        (${ws1.id}, ${nbPinA}, 'discovered', ${nrPartial.id}, ${nrPartial.id}),
        (${ws1.id}, ${nbPinOrphan}, 'discovered', NULL, 999999999),
        (${ws1.id}, ${nbPinFresh}, 'discovered', ${nrFresh.id}, ${nrFresh.id});
    `;

    // pinterest_interest_taxonomy: expired unmapped DEL (Class A); expired mapped & future unmapped KEEP
    await tx`
      INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at)
      VALUES
        ('US', 'w2c-exp-unmapped', FALSE, NULL, NOW() - INTERVAL '2 days'),
        ('US', 'w2c-exp-mapped', TRUE, '987654', NOW() - INTERVAL '2 days'),
        ('US', 'w2c-fresh-unmapped', FALSE, NULL, NOW() + INTERVAL '20 days');
    `;

    // Pass 1: Default retention_enabled=FALSE -> Class A cleans expired unmapped taxonomy, 0 Class B/C rows deleted
    const offSummary = await runTelemetryRetentionPruner(tx, { batchSize: 100, maxBatchesPerTable: 5 });
    assert.deepEqual([offSummary.enabled_workspace_count, offSummary.pins_daily_metrics, offSummary.keyword_serp_daily_history], [0, 0, 0]);
    const [pdmOffCnt] = await tx`SELECT COUNT(*)::int AS c FROM public.pins_daily_metrics WHERE pin_id = ${sharedPin};`;
    assert.equal(pdmOffCnt.c, 5, 'Default retention_enabled=FALSE must preserve 100% of Class C PDM rows');
    const pitRemain = await tx`SELECT slug FROM public.pinterest_interest_taxonomy WHERE slug LIKE 'w2c-%' ORDER BY slug ASC;`;
    assert.deepEqual(pitRemain.map((r) => r.slug), ['w2c-exp-mapped', 'w2c-fresh-unmapped'], 'Class A expired unmapped taxonomy still cleaned under default OFF');

    // Pass 2: Opt-in ws1 ONLY (ws2 remains FALSE) -> Class C sharedPin untouched (multi-WS protection), ws1 Class B pruned
    await tx`UPDATE public.workspace_settings SET retention_enabled = TRUE, retention_days = 95 WHERE workspace_id = ${ws1.id};`;
    const ws1OnlySum = await runTelemetryRetentionPruner(tx, { batchSize: 100, maxBatchesPerTable: 5 });
    const [pdmSharedProtected] = await tx`SELECT COUNT(*)::int AS c FROM public.pins_daily_metrics WHERE pin_id = ${sharedPin};`;
    assert.equal(pdmSharedProtected.c, 5, 'Shared Class C pin must stay 100% intact while any owning workspace has retention_enabled=FALSE');
    assert.ok(ws1OnlySum.workspace_newborn_pins_last_run_nullified >= 2 && ws1OnlySum.newborn_runs >= 2);

    // Pass 3: Opt-in ws2 as well -> Class C sharedPin & kpph prune cleanly while keeping global MIN/MAX + WS Day-1 anchors
    await tx`UPDATE public.workspace_settings SET retention_enabled = TRUE, retention_days = 95 WHERE workspace_id = ${ws2.id};`;
    await runTelemetryRetentionPruner(tx, { batchSize: 100, maxBatchesPerTable: 5 });

    // Verify WS1 + WS2 Day-1 PDM anchors preserved while mid-history rows deleted
    const pdmRemain = await tx`
      SELECT ((NOW() AT TIME ZONE 'UTC')::date - recorded_date)::int AS days_ago
      FROM public.pins_daily_metrics
      WHERE pin_id = ${sharedPin}
      ORDER BY days_ago DESC;
    `;
    assert.deepEqual(pdmRemain.map((r) => r.days_ago), [150, 118, 10], 'PDM must keep WS1 (-150d), WS2 (-118d), and recent (-10d) rows');

    const ksdhRemain = await tx`SELECT COUNT(*)::int AS c FROM public.keyword_serp_daily_history WHERE workspace_id = ${ws1.id} AND keyword_id = ${kw.id};`;
    assert.equal(ksdhRemain[0].c, 1);

    const kpphRemain = await tx`
      SELECT country, ((NOW() AT TIME ZONE 'UTC')::date - recorded_date)::int AS days_ago
      FROM public.keyword_popular_pins_history
      WHERE keyword_id = ${kw.id}
      ORDER BY country ASC, days_ago DESC;
    `;
    assert.deepEqual(kpphRemain.map((r) => [r.country.trim(), r.days_ago]), [['GB', 150], ['GB', 5], ['US', 150], ['US', 110]]);

    const keRemain = await tx`
      SELECT expanded_term FROM public.keyword_expansions
      WHERE workspace_id = ${ws1.id} ORDER BY expanded_term ASC;
    `;
    assert.deepEqual(keRemain.map((r) => r.expanded_term), ['w2c fresh sug', 'w2c stale qnb', 'w2c stale trk']);

    const ksguRemain = await tx`
      SELECT image_signature FROM public.keyword_serp_guest_unresolved
      WHERE workspace_id = ${ws1.id} AND keyword_id = ${kw.id};
    `;
    assert.deepEqual(ksguRemain.map((r) => r.image_signature), [sig2]);

    const nrRemain = await tx`
      SELECT id FROM public.newborn_runs
      WHERE id = ANY(${[nrPartial.id, nrPrl.id, nrFresh.id, nrRunning.id]}::bigint[])
      ORDER BY id ASC;
    `;
    assert.deepEqual(nrRemain.map((r) => Number(r.id)), [Number(nrFresh.id), Number(nrRunning.id)].sort((a, b) => a - b));

    const wnpRows = await tx`
      SELECT pin_id, last_run_id FROM public.workspace_newborn_pins
      WHERE workspace_id = ${ws1.id} ORDER BY pin_id ASC;
    `;
    assert.deepEqual(
      wnpRows.map((r) => [r.pin_id, r.last_run_id === null ? null : Number(r.last_run_id)]),
      [[nbPinA, null], [nbPinOrphan, null], [nbPinFresh, Number(nrFresh.id)]]
    );
  });
}

async function verifyPausedExclusionOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wsPausedOnly = await createWs(tx, 'w2c-paused-only');
    const [cpPaused] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status)
      VALUES ('w2c_paused_wl', 'Paused Creator', 'active') RETURNING id;
    `;
    const pausedPin = '998300000000000051';
    const pausedWlPin = '998300000000000052';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, first_discovered_pillar)
      VALUES
        (${pausedPin}, 'Paused Tracked Pin', 'w2c_paused_wl', 'live', 'creator'),
        (${pausedWlPin}, 'Paused Watchlist Pin', 'w2c_paused_pin_creator', 'live', 'serp');
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, is_paused)
      VALUES
        (${wsPausedOnly.id}, 'creator', 'w2c_paused_wl', TRUE),
        (${wsPausedOnly.id}, 'pin', ${pausedWlPin}, TRUE);
    `;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, is_active)
      VALUES (${wsPausedOnly.id}, ${cpPaused.id}, ${pausedPin}, TRUE);
    `;

    assert.equal((await collectDueCreatorMetricsUsernames(tx, { workspaceId: wsPausedOnly.id, forceAll: true })).length, 0);
    assert.deepEqual(await loadDueCreatorMetricsTargets(tx, { workspaceId: wsPausedOnly.id, forceAll: true }), []);
    assert.equal((await probeCreatorsDue(tx, { workspaceId: wsPausedOnly.id })).has_due, false);

    // Adding one unpaused creator makes ONLY that active creator due
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, is_paused)
      VALUES (${wsPausedOnly.id}, 'creator', 'w2c_active_wl', FALSE);
    `;
    const loaded = await loadDueCreatorMetricsTargets(tx, { workspaceId: wsPausedOnly.id, forceAll: true });
    assert.deepEqual(loaded.map((r) => r.username), ['w2c_active_wl']);
    assert.equal((await probeCreatorsDue(tx, { workspaceId: wsPausedOnly.id })).has_due, true);
  });
}

async function verifyOptionBDismissedExclusionOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'w2c-optb-ws', { min_saves: 10, min_repins: 10, max_pin_age_days: 365, seed_dedup_days: 14 });
    const [folderA] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W2C OptB A', ${ws.id}, 'default') RETURNING id;`;
    const [folderB] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W2C OptB B', ${ws.id}, 'default') RETURNING id;`;
    const [seedPin, pinDismissed, pinNbDiscarded, pinLive] = [
      '998300000000000100', '998300000000000101', '998300000000000102', '998300000000000103'
    ];
    for (const pid of [seedPin, pinDismissed, pinNbDiscarded, pinLive]) {
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, created_at_pinterest, pin_status, first_discovered_pillar)
        VALUES (${pid}, ${`OptB ${pid}`}, 500, 80, NOW() - INTERVAL '5 days', 'live', 'related');
      `;
    }
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${seedPin}, 'Seed OptB', NOW());`;
    await tx`
      INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at)
      VALUES (${folderB.id}, ${ws.id}, ${seedPin}, 'manual', 'crawled', NOW());
    `;
    for (const cand of [pinDismissed, pinNbDiscarded, pinLive]) {
      await tx`
        INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, pin_created_at, provenance_engine)
        VALUES (${seedPin}, ${cand}, ${`Cand ${cand}`}, 500, 80, NOW() - INTERVAL '5 days', 'P2P_SEO_PURE');
      `;
    }
    // Dismiss ONLY pinDismissed in folderA; mark pinNbDiscarded as newborn-discarded + inactive ctp (must NOT block Option B+!)
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${ws.id}, ${folderA.id}, ${pinDismissed});`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage) VALUES (${ws.id}, ${pinNbDiscarded}, 'discarded');`;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active)
      VALUES (${folderA.id}, ${ws.id}, ${pinNbDiscarded}, 'related', FALSE);
    `;

    const plan = await planSeedDedupAndReuse(tx, {
      workspaceId: ws.id, folderId: folderA.id, seedPins: [seedPin],
      rules: { min_saves: 10, min_repins: 10, max_pin_age_days: 365 }, linkReusedToCampaign: true
    });
    assert.ok(plan.fresh_seeds_to_reuse.length === 1);
    const activeAfterReuse = await tx`
      SELECT pin_id FROM public.campaign_tracked_pins
      WHERE workspace_id = ${ws.id} AND folder_id = ${folderA.id} AND is_active = TRUE
      ORDER BY pin_id ASC;
    `;
    assert.deepEqual(activeAfterReuse.map((r) => r.pin_id), [pinNbDiscarded, pinLive], 'rule-evaluator must exclude campaign_dismissed_pins only');

    // Verify recordCampaignRelatedPins enforces the same campaign_dismissed_pins-only exclusion
    await tx`DELETE FROM public.campaign_tracked_pins WHERE workspace_id = ${ws.id} AND folder_id = ${folderA.id};`;
    const recRes = await recordCampaignRelatedPins(tx, {
      folderId: folderA.id, workspaceId: ws.id, seedPinId: seedPin,
      candidates: [pinDismissed, pinNbDiscarded, pinLive].map((pid) => ({
        candidate_pin_id: pid, saves: 500, repins: 80, pin_created_at: new Date().toISOString()
      })),
      rules: { min_saves: 10, min_repins: 10, max_pin_age_days: 365 }
    });
    assert.equal(recRes.tracked, 2);
    const activeAfterRec = await tx`
      SELECT pin_id FROM public.campaign_tracked_pins
      WHERE workspace_id = ${ws.id} AND folder_id = ${folderA.id} AND is_active = TRUE
      ORDER BY pin_id ASC;
    `;
    assert.deepEqual(activeAfterRec.map((r) => r.pin_id), [pinNbDiscarded, pinLive]);
  });
}

export async function runWave2TrackCPg16Tests(sql) {
  await verifyRetentionAndWsAnchors(sql);
  await verifyPausedExclusionOnPg16(sql);
  await verifyOptionBDismissedExclusionOnPg16(sql);
}
