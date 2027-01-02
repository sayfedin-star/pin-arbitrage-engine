/**
 * tests/pg16/helpers/pr04-hydration-upsert-filters-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Companion for PR-04 (`<= 485 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  - Shared `withRolledBackTx`, `createIsolatedWs`, and PG16 `EXPLAIN (FORMAT JSON)` tree utilities.
 *  - Invariant 5: `V-03` `stageFilter='DORMANT'` (hydrated `0` velocity included; `NULL` velocity &
 *    `archived_404` excluded) + `V-17` `loadPinRelatedPinsContext(..., { minSaves: 0, minRepins: 0 })`
 *    (excludes unhydrated `NULL`, keeps hydrated `0`).
 *  - Invariant 6: `V-05`/`V-06`/`V-07`/`V-08`/`P2 #9` 3-state hydration, `ingestPinsBatch` +
 *    `upsertMasterCatalogNonDestructiveTx` `ON CONFLICT` `WHERE` parity (`reaction_count` `NULL -> 0`,
 *    `'unhydrated_stub' -> 'pinterest_platform'`), `flushToUnifiedPostgres` C8 `hydration_attempted_utc`
 *    race guard, and `countDueVelocityPins` / `buildPhase1BDuePinPredicateSql` `>= targetUtcDate` skip.
 */

import assert from 'node:assert/strict';

import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { upsertMasterCatalogNonDestructiveTx } from '../../../src/modules/pins/catalog-hydration.mjs';
import { loadPinRelatedPinsContext } from '../../../src/modules/pins/dossier-related.mjs';
import { listCompetitorAccountPins } from '../../../src/modules/creators/creator-pins-list.mjs';
import { flushToUnifiedPostgres } from '../../../scripts/lib/keyword-velocity-flush.mjs';
import {
  buildPhase1BDuePinPredicateSql,
  countDueVelocityPins
} from '../../../scripts/lib/keyword-velocity-due-sql.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr04_rollback__');

export async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

export async function createIsolatedWs(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 PR04 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`
    INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days)
    VALUES (${ws.id}, TRUE, 95);
  `;
  return Number(ws.id);
}

export function explainCaptured(tx, entry) {
  assert.ok(entry && Array.isArray(entry.strings), 'explainCaptured: missing captured SQL query');
  const head = `EXPLAIN (FORMAT JSON)\n${entry.strings[0]}`;
  const tpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
  return tx(tpl, ...entry.values);
}

export function findPlanNodes(planInput, predicate) {
  const first = Array.isArray(planInput) ? planInput[0] : planInput;
  const root = Array.isArray(first?.['QUERY PLAN']) ? first['QUERY PLAN'][0]?.Plan : (first?.Plan || first);
  assert.ok(root && typeof root === 'object', 'Expected valid PG16 EXPLAIN (FORMAT JSON) Plan node');
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (predicate(n)) out.push(n);
    if (Array.isArray(n.Plans)) for (const c of n.Plans) walk(c);
  };
  walk(root);
  return out;
}

export function subtreeHasRelation(node, relationName) {
  return findPlanNodes(node, (n) => n['Relation Name'] === relationName).length > 0;
}

async function proveV03DormantAndV17RelatedMinSavesZero(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = `${Date.now().toString(36)}v03`;
    const ws = await createIsolatedWs(tx, `pr04-v03-${suf}`);
    const uname = `pr04_dorm_${suf}`;
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws}, 'PR04 V03 Camp', 'default') RETURNING id;`;
    const [comp] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at)
      VALUES (${uname}, 'Dormant Creator', 80000, 160000, NOW()) RETURNING id;
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused, created_at)
      VALUES (${ws}, 'creator', ${uname}, 'full_sweep', FALSE, NOW() - INTERVAL '10 days');
    `;
    await tx`
      INSERT INTO public.competitor_boards (competitor_id, board_id, name, pin_count)
      VALUES (${comp.id}, ${`b_${suf}`}, 'Dormant Board', 3);
    `;

    const [pHyd0, pNullVel, p404, pSeed, pRelNull, pRelZero] = [
      '999804050000000001', '999804050000000002', '999804050000000003',
      '999804050000000004', '999804050000000005', '999804050000000006'
    ];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, creator_username, save_count, repin_count,
        daily_save_velocity, delta_saves_24h, is_hydrated,
        first_discovered_at, last_scraped_at, created_at_pinterest, pin_status, deleted_at
      ) VALUES
        (${pHyd0}, 'Dormant Zero Vel', ${uname}, 100, 10, 0, 0, TRUE, NOW() - INTERVAL '10 days', NOW(), NOW() - INTERVAL '30 days', 'live', NULL),
        (${pNullVel}, 'Unmeasured Day1 Vel', ${uname}, 100, 10, NULL, NULL, TRUE, NOW(), NOW(), NOW() - INTERVAL '30 days', 'live', NULL),
        (${p404}, 'Deleted 404 Pin', ${uname}, 100, 10, 0, 0, TRUE, NOW() - INTERVAL '10 days', NOW(), NOW() - INTERVAL '30 days', 'archived_404', NOW()),
        (${pSeed}, 'Related Seed Pin', ${uname}, 400, 40, 10, 10, TRUE, NOW() - INTERVAL '10 days', NOW(), NOW() - INTERVAL '30 days', 'live', NULL),
        (${pRelNull}, 'Related Unhyd Null', NULL, NULL, NULL, NULL, NULL, FALSE, NOW() - INTERVAL '2 days', NULL, NULL, 'live', NULL),
        (${pRelZero}, 'Related Hyd Zero', NULL, 0, 0, NULL, NULL, TRUE, NOW() - INTERVAL '2 days', NOW(), NOW() - INTERVAL '5 days', 'live', NULL);
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES
        (${pHyd0}, (NOW() AT TIME ZONE 'UTC')::date - 1, 100, 10, TRUE),
        (${pHyd0}, (NOW() AT TIME ZONE 'UTC')::date, 100, 10, TRUE),
        (${pNullVel}, (NOW() AT TIME ZONE 'UTC')::date, 100, 10, TRUE);
    `;
    await tx`
      INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at) VALUES
        (${comp.id}, ${`b_${suf}`}, ${pHyd0}, NOW() - INTERVAL '10 days'),
        (${comp.id}, ${`b_${suf}`}, ${pNullVel}, NOW()),
        (${comp.id}, ${`b_${suf}`}, ${p404}, NOW() - INTERVAL '10 days');
    `;

    // V-03: stage='DORMANT' includes hydrated 0-velocity live pin and EXCLUDES NULL-velocity & archived_404
    const dormant = await listCompetitorAccountPins(tx, comp.id, {
      workspaceId: ws, stage: 'DORMANT', hasFullSweep: true, page: 1, limit: 20
    });
    assert.deepEqual(
      dormant.pins.map((p) => p.pin_id),
      [pHyd0],
      'V-03: stageFilter=DORMANT must include hydrated velocity=0 active pin and exclude NULL velocity & archived_404'
    );

    // V-17: loadPinRelatedPinsContext(minSaves=0, minRepins=0) excludes NULL saves/repins while keeping hydrated 0
    await tx`INSERT INTO public.cluster_seeds (pin_id, last_crawled_at) VALUES (${pSeed}, NOW()) ON CONFLICT (pin_id) DO UPDATE SET last_crawled_at = NOW();`;
    await tx`INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, status, last_crawled_at) VALUES (${folder.id}, ${ws}, ${pSeed}, 'crawled', NOW());`;
    await tx`
      INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, extracted_at) VALUES
        (${pSeed}, ${pRelNull}, 'Related Unhyd Null', NULL, NULL, NOW()),
        (${pSeed}, ${pRelZero}, 'Related Hyd Zero', 0, 0, NOW());
    `;
    const rel = await loadPinRelatedPinsContext(tx, pSeed, {
      workspaceId: ws, minSaves: 0, minRepins: 0, limit: 20
    });
    assert.deepEqual(
      rel.nodes.map((n) => n.pin_id),
      [pRelZero],
      'V-17: minSaves=0 & minRepins=0 must exclude save_count IS NULL pins and retain explicitly hydrated 0 pins'
    );
  });
}

async function proveV05ToV08P29HydrationUpsertAndC8Stamping(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = `${Date.now().toString(36)}v05`;
    const ws = await createIsolatedWs(tx, `pr04-v05-${suf}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws}, 'PR04 V05 Camp', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr04 v05 kw ${suf}`}, ${`pr04-v05-kw-${suf}`}) RETURNING id;`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws}, ${kw.id}, TRUE);`;

    const [pStub, pPos, pHyd0, pCat, pStampStub, pAlreadyHyd] = [
      '999804060000000001', '999804060000000002', '999804060000000003',
      '999804060000000004', '999804060000000005', '999804060000000006'
    ];

    // 1. Unhydrated stub stays is_hydrated=FALSE, save_count=NULL, 0 PDM rows; never overwrites hydrated positive saves
    await ingestPinsBatch(tx, [
      { pin_id: pStub, title: 'Raw Stub', save_count: 0, is_hydrated: false, has_explicit_saves: false },
      { pin_id: pPos, title: 'Positive Hyd', save_count: 250, repin_count: 30, is_hydrated: true, has_explicit_saves: true }
    ], { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true });
    await ingestPinsBatch(tx, [
      { pin_id: pPos, title: 'Raw Stub Overwrite', save_count: null, is_hydrated: false, has_explicit_saves: false }
    ], { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true });

    const [stubRow] = await tx`SELECT save_count, is_hydrated FROM public.universal_master_pins WHERE pin_id = ${pStub};`;
    const [stubPdm] = await tx`SELECT COUNT(*)::int AS cnt FROM public.pins_daily_metrics WHERE pin_id = ${pStub};`;
    const [posRow] = await tx`SELECT save_count, is_hydrated FROM public.universal_master_pins WHERE pin_id = ${pPos};`;
    assert.deepEqual([stubRow.save_count, stubRow.is_hydrated, stubPdm.cnt], [null, false, 0], 'V-06: unhydrated stub must remain NULL/FALSE with 0 PDM rows');
    assert.deepEqual([Number(posRow.save_count), posRow.is_hydrated], [250, true], 'V-05: unhydrated stub must never overwrite positive saves');

    // 2. Hydrated 0 promotes is_hydrated=TRUE, save_count=0, preserves reaction_count=NULL, and proves both ON CONFLICT WHERE clauses independently
    await ingestPinsBatch(tx, [{
      pin_id: pHyd0, title: 'Hydrated Zero Pin', save_count: 0, repin_count: 0,
      reaction_count: null, is_hydrated: true, has_explicit_saves: true, creation_method: 'unhydrated_stub'
    }], { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true });
    const [h0Before] = await tx`SELECT save_count, is_hydrated, reaction_count, creation_method FROM public.universal_master_pins WHERE pin_id = ${pHyd0};`;
    assert.deepEqual([Number(h0Before.save_count), h0Before.is_hydrated, h0Before.reaction_count, h0Before.creation_method], [0, true, null, 'pinterest_platform']);

    // Prove reaction_count NULL -> 0 ON CONFLICT WHERE clause independently (last_scraped_at is fresh < 15m)
    await ingestPinsBatch(tx, [{
      pin_id: pHyd0, title: 'Hydrated Zero Pin', save_count: 0, repin_count: 0,
      reaction_count: 0, is_hydrated: true, has_explicit_saves: true, creation_method: 'pinterest_platform'
    }], { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true });
    const [h0AfterReact] = await tx`SELECT reaction_count FROM public.universal_master_pins WHERE pin_id = ${pHyd0};`;
    assert.equal(Number(h0AfterReact.reaction_count), 0, 'V-07: ON CONFLICT WHERE must allow reaction_count NULL->0');

    // Prove unhydrated_stub -> pinterest_platform ON CONFLICT WHERE clause independently (preserve fresh last_scraped_at)
    await tx`UPDATE public.universal_master_pins SET creation_method = 'unhydrated_stub', last_scraped_at = NOW() WHERE pin_id = ${pHyd0};`;
    await ingestPinsBatch(tx, [{
      pin_id: pHyd0, title: 'Hydrated Zero Pin', save_count: 0, repin_count: 0,
      reaction_count: 0, is_hydrated: true, has_explicit_saves: true, creation_method: 'pinterest_platform'
    }], { pillar: 'keyword', inTransaction: true, skipSerpUpsert: true });
    const [h0AfterMethod] = await tx`SELECT creation_method FROM public.universal_master_pins WHERE pin_id = ${pHyd0};`;
    assert.equal(h0AfterMethod.creation_method, 'pinterest_platform', 'V-07: ON CONFLICT WHERE must upgrade unhydrated_stub->pinterest_platform');

    // 3. upsertMasterCatalogNonDestructiveTx: 2 separate calls proving INSERT + ON CONFLICT WHERE parity
    await upsertMasterCatalogNonDestructiveTx(tx, [
      { pin_id: pCat, title: 'Catalog Stub', save_count: null, has_explicit_saves: false, reaction_count: null }
    ], { skipGuestPromotion: true });
    const [catBefore] = await tx`SELECT save_count, is_hydrated FROM public.universal_master_pins WHERE pin_id = ${pCat};`;
    assert.deepEqual([catBefore.save_count, catBefore.is_hydrated], [null, false]);
    await upsertMasterCatalogNonDestructiveTx(tx, [
      { pin_id: pCat, title: 'Catalog Hyd Zero', save_count: 0, has_explicit_saves: true, is_hydrated: true, comment_count: 0, share_count: null }
    ], { skipGuestPromotion: true });
    const [catRow] = await tx`SELECT save_count, is_hydrated, comment_count, share_count, reaction_count FROM public.universal_master_pins WHERE pin_id = ${pCat};`;
    assert.deepEqual([Number(catRow.save_count), catRow.is_hydrated, Number(catRow.comment_count), catRow.share_count, catRow.reaction_count], [0, true, 0, null, null]);

    // 4. V-08 + P2 #9: flushToUnifiedPostgres (stampHydrationAttemptedUtcTx) stamps unhydrated stub without clobbering hydrated pin; due-sql skips >= targetUtcDate
    const nowMs = Date.now();
    const targetUtcDate = new Date(nowMs).toISOString().slice(0, 10);
    const nextUtcDate = new Date(nowMs + 86_400_000).toISOString().slice(0, 10);
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, is_hydrated, pin_status, metadata) VALUES
        (${pStampStub}, 'Unhyd Stamp Target', NULL, FALSE, 'live', '{}'::jsonb),
        (${pAlreadyHyd}, 'Already Hydrated Pin', 120, TRUE, 'live', '{}'::jsonb);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
        (${ws}, ${kw.id}, ${pStampStub}, 1, FALSE, NOW() - INTERVAL '2 days');
    `;
    await flushToUnifiedPostgres([
      { pin_id: pStampStub, save_count: null, has_explicit_saves: false, was_live_scraped: false, extra_meta: { hydration_attempted_utc: targetUtcDate } },
      { pin_id: pAlreadyHyd, save_count: null, has_explicit_saves: false, was_live_scraped: false, extra_meta: { hydration_attempted_utc: targetUtcDate } }
    ], null, null, { sql: tx, workspaceId: ws });

    const [stRow] = await tx`SELECT save_count, is_hydrated, metadata->>'hydration_attempted_utc' AS att FROM public.universal_master_pins WHERE pin_id = ${pStampStub};`;
    const [hyRow] = await tx`SELECT save_count, is_hydrated, metadata->>'hydration_attempted_utc' AS att FROM public.universal_master_pins WHERE pin_id = ${pAlreadyHyd};`;
    assert.deepEqual([stRow.save_count, stRow.is_hydrated, stRow.att], [null, false, targetUtcDate], 'V-08: unhydrated stub must be stamped with targetUtcDate');
    assert.deepEqual([Number(hyRow.save_count), hyRow.is_hydrated, hyRow.att], [120, true, null], 'P2 #9: stampHydrationAttemptedUtcTx must never stamp already-hydrated rows');

    const dueSameDay = await countDueVelocityPins(tx, { workspaceId: ws, folderId: folder.id, todayUtcIso: targetUtcDate, enforceDailyFreshnessCap: true });
    const dueNextDay = await countDueVelocityPins(tx, { workspaceId: ws, folderId: folder.id, todayUtcIso: nextUtcDate, enforceDailyFreshnessCap: true });
    assert.deepEqual([dueSameDay, dueNextDay], [0, 1], 'V-08: countDueVelocityPins must skip stamped stub on >= targetUtcDate and re-admit next day');

    const predSameDay = buildPhase1BDuePinPredicateSql(tx, { alias: 'ump', targetUtcDate, enforceDailyFreshnessCap: true });
    const workerMatchSame = await tx`SELECT ump.pin_id FROM public.universal_master_pins ump WHERE ump.pin_id = ${pStampStub} ${predSameDay};`;
    assert.equal(workerMatchSame.length, 0, 'V-08: buildPhase1BDuePinPredicateSql must skip stamped stub on >= targetUtcDate');
  });
}

export async function runPr04HydrationUpsertFiltersPg16Tests(sql) {
  await proveV03DormantAndV17RelatedMinSavesZero(sql);
  await proveV05ToV08P29HydrationUpsertAndC8Stamping(sql);
}
