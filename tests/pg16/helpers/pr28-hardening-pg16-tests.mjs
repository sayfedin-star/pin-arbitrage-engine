/**
 * tests/pg16/helpers/pr28-hardening-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #28 Pre-Batch-3 Hardening (`<= 490 NL`):
 *  1. Exercises `executeFourTableGuestPromotionSql` (via `promoteUnresolvedGuestPinsBatch` and direct call)
 *     against real PG16, proving every modifying-CTE `ORDER BY ... FOR UPDATE [OF ...] [SKIP LOCKED]`
 *     clause compiles, plans cleanly, displaces Slot-R occupants without `23505`, promotes both live
 *     `ksgu` + stranded `sig:` history rows, and backfills `ksdh.image_signature`, `kpph.resolved_pin_id`,
 *     and `kspp.pin_id`.
 *  2. Real 2-session concurrent `FOR UPDATE SKIP LOCKED` proof: Session 1 locks `ksgu` + `ksdh` rows
 *     while Session 2 runs `promoteUnresolvedGuestPinsBatch` with `0` lock timeout (`55P03`) and `0` deadlock (`40P01`).
 *  3. Real PG16 Two-Phase `persistSerpTransaction`: pre-tx `insertMissingOnly: true` (`ON CONFLICT DO NOTHING`)
 *     + single `SET CONSTRAINTS DEFERRED` + `SAVEPOINT serp_guest_promo` isolation on active `tx`
 *     + pure UUID crawl-lease release + `markWorkItemsFailed` typed JSONB persistence.
 */

import assert from 'node:assert/strict';

import { createSqlClient, runInRetryableTx } from '../../../src/db/client.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../../../src/modules/pins/batch-writer-joins.mjs';
import { executeFourTableGuestPromotionSql } from '../../../src/modules/pins/batch-writer-promotion-sql.mjs';
import { persistSerpTransaction } from '../../../src/modules/keywords/serp-crawler-post.mjs';
import { seedRunWorkItems, markWorkItemsFailed } from '../../../src/modules/newborn/work-items-repo.mjs';

const SIG_A = 'aaaa1111bbbb2222cccc3333dddd4444';
const SIG_B = 'bbbb2222cccc3333dddd4444eeee5555';
const SIG_C = 'cccc3333dddd4444eeee5555ffff6666';
const SIG_D = 'dddd4444eeee5555ffff666600001111';
const LEASE_UUID_1 = '11111111-2222-4333-8444-555555555501';
const LEASE_UUID_2 = '11111111-2222-4333-8444-555555555502';

async function createIsolatedWorkspace(sql, slug) {
  const [ws] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 PR28 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await sql`INSERT INTO public.workspace_settings (workspace_id, capture_promoted_ads) VALUES (${ws.id}, TRUE);`;
  return Number(ws.id);
}

async function proveFourTablePromotionAndSkipLocked(sql, databaseUrl) {
  const wsId = await createIsolatedWorkspace(sql, `pr28-promo-${Date.now().toString(36)}`);
  const [kw1] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('pr28 linen sofa', 'pr28-linen-sofa')
    ON CONFLICT (canonical_keyword) DO UPDATE SET keyword = EXCLUDED.keyword
    RETURNING id, keyword;
  `;
  const [kw2] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('pr28 walnut credenza', 'pr28-walnut-credenza')
    ON CONFLICT (canonical_keyword) DO UPDATE SET keyword = EXCLUDED.keyword
    RETURNING id, keyword;
  `;

  const pOcc = '999828000000000001';
  const pA = '999828000000000002';
  const pB = '999828000000000003';
  const pC = '999828000000000004';
  const pD = '999828000000000005';
  const allPins = [pOcc, pA, pB, pC, pD];
  const todayUtc = new Date().toISOString().slice(0, 10);
  const sqlPeer = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-pr28-peer' });

  try {
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, image_signature, save_count, is_hydrated, pin_status)
      VALUES
        (${pOcc}, 'Slot-2 Occupant', NULL, 120, TRUE, 'live'),
        (${pA}, 'Promoted Pin A', ${SIG_A}, 950, TRUE, 'live'),
        (${pB}, 'Stranded Pin B', ${SIG_B}, 850, TRUE, 'live'),
        (${pC}, 'Concurrent Lock Pin C', ${SIG_C}, 750, TRUE, 'live'),
        (${pD}, 'Stranded Lock Pin D', ${SIG_D}, 700, TRUE, 'live')
      ON CONFLICT (pin_id) DO UPDATE SET
        image_signature = EXCLUDED.image_signature,
        save_count = EXCLUDED.save_count,
        is_hydrated = TRUE,
        pin_status = 'live';
    `;

    // Seed Slot-2 occupant on ksp + unresolved SIG_A at guest rank 2 + SIG_C at guest rank 4
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced)
      VALUES (${wsId}, ${kw1.id}, ${pOcc}, NULL, 2, FALSE);
    `;
    await sql`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced)
      VALUES
        (${wsId}, ${kw1.id}, ${SIG_A}, 2, FALSE),
        (${wsId}, ${kw2.id}, ${SIG_C}, 4, FALSE);
    `;

    // Seed ksdh: (1) live sig:SIG_A, (2) stranded sig:SIG_B (no ksgu row!), (3) numeric pA missing image_signature, (4) sig:SIG_C, (5) stranded sig:SIG_D for 2-session SKIP LOCKED
    await sql`
      INSERT INTO public.keyword_serp_daily_history (
        workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank
      ) VALUES
        (${wsId}, ${kw1.id}, ${todayUtc}::date, ${`sig:${SIG_A}`}, NULL, ${SIG_A}, NULL, 2),
        (${wsId}, ${kw1.id}, ${todayUtc}::date, ${`sig:${SIG_B}`}, NULL, ${SIG_B}, NULL, 6),
        (${wsId}, ${kw2.id}, ${todayUtc}::date, ${pA}, ${pA}, NULL, 3, NULL),
        (${wsId}, ${kw2.id}, ${todayUtc}::date, ${`sig:${SIG_C}`}, NULL, ${SIG_C}, NULL, 4),
        (${wsId}, ${kw2.id}, ${todayUtc}::date, ${`sig:${SIG_D}`}, NULL, ${SIG_D}, NULL, 7);
    `;

    // Seed kpph (resolved_pin_id IS NULL) & kspp (pin_id IS NULL) for SIG_A
    await sql`
      INSERT INTO public.keyword_popular_pins_history (keyword_id, country, recorded_date, slot_rank, image_signature, image_url, resolved_pin_id)
      VALUES (${kw1.id}, 'US', ${todayUtc}::date, 1, ${SIG_A}, 'https://i.pinimg.com/736x/aa/aa/11/a.jpg', NULL)
      ON CONFLICT (keyword_id, country, recorded_date, slot_rank) DO UPDATE SET
        image_signature = EXCLUDED.image_signature, resolved_pin_id = NULL;
    `;
    await sql`
      INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, image_signature, ad_seen_count, is_active_latest)
      VALUES (${wsId}, ${kw1.id}, ${`sig:${SIG_A}`}, NULL, ${SIG_A}, 1, TRUE);
    `;

    // 1. Run real PG16 4-table promotion via runInRetryableTx (exercises ALL 5 modifying-CTE FOR UPDATE / SKIP LOCKED clauses)
    const promoted = await runInRetryableTx(sql, (tx) => promoteUnresolvedGuestPinsBatch(tx, [
      { pin_id: pA, image_signature: SIG_A, save_count: 950, is_hydrated: true },
      { pin_id: pB, image_signature: SIG_B, save_count: 850, is_hydrated: true }
    ]));
    assert.equal(promoted.length, 1, 'Expected 1 ksgu row deleted & promoted for SIG_A');
    assert.equal(promoted[0].image_signature, SIG_A);

    // Verify (1a) occupant pOcc cleanly vacates slot into 2-day grace & pA holds guest slot 2
    const kspRows = await sql`
      SELECT pin_id, guest_rank_position, last_known_guest_rank, is_displaced, serp_presence
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${wsId} AND keyword_id = ${kw1.id}
      ORDER BY pin_id ASC;
    `;
    const occAfter = kspRows.find((r) => r.pin_id === pOcc);
    const pAAfter = kspRows.find((r) => r.pin_id === pA);
    assert.deepEqual([occAfter.guest_rank_position, occAfter.last_known_guest_rank, occAfter.is_displaced, occAfter.serp_presence], [null, 2, false, 'grace']);
    assert.deepEqual([pAAfter.guest_rank_position, pAAfter.is_displaced], [2, false]);

    // Verify (1b) ksgu cleared for SIG_A
    const ksguRem = await sql`
      SELECT image_signature FROM public.keyword_serp_guest_unresolved
      WHERE workspace_id = ${wsId} AND image_signature = ${SIG_A};
    `;
    assert.equal(ksguRem.length, 0, 'SIG_A must be deleted from keyword_serp_guest_unresolved');

    // Verify (1c) ksdh promoted both live SIG_A and stranded SIG_B AND backfilled missing image_signature on kw2/pA
    const ksdhRows = await sql`
      SELECT keyword_id, entity_key, pin_id, image_signature, guest_rank
      FROM public.keyword_serp_daily_history
      WHERE workspace_id = ${wsId} AND recorded_date = ${todayUtc}::date
      ORDER BY keyword_id ASC, entity_key ASC;
    `;
    assert.equal(ksdhRows.some((r) => r.entity_key === `sig:${SIG_A}` || r.entity_key === `sig:${SIG_B}`), false, 'sig: history rows must be replaced by bare numeric pin_id');
    assert.equal(ksdhRows.find((r) => r.keyword_id === kw1.id && r.entity_key === pA)?.guest_rank, 2);
    assert.equal(ksdhRows.find((r) => r.keyword_id === kw1.id && r.entity_key === pB)?.guest_rank, 6);
    assert.equal(ksdhRows.find((r) => r.keyword_id === kw2.id && r.entity_key === pA)?.image_signature, SIG_A, 'backfill_daily_history_sig must populate NULL image_signature');

    // Verify (1d) kpph & kspp backfilled deterministically
    const [kpphAfter] = await sql`
      SELECT resolved_pin_id FROM public.keyword_popular_pins_history
      WHERE keyword_id = ${kw1.id} AND country = 'US' AND recorded_date = ${todayUtc}::date AND slot_rank = 1;
    `;
    assert.equal(kpphAfter.resolved_pin_id, pA, 'backfill_popular_pins must set resolved_pin_id');
    const [ksppAfter] = await sql`
      SELECT pin_id FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${wsId} AND keyword_id = ${kw1.id} AND ad_identity_key = ${`sig:${SIG_A}`};
    `;
    assert.equal(ksppAfter.pin_id, pA, 'backfill_promoted_pins must set pin_id');

    // 2. Real 2-session concurrent FOR UPDATE SKIP LOCKED proof on ksgu (SIG_C) + stranded ksdh (SIG_D) (0 lock timeout, 0 deadlock)
    let releaseLock;
    const lockReleased = new Promise((resolve) => { releaseLock = resolve; });
    let lockAcquired;
    const lockedReady = new Promise((resolve) => { lockAcquired = resolve; });

    const holderTask = sqlPeer.begin(async (txHold) => {
      await txHold`
        SELECT 1 FROM public.keyword_serp_guest_unresolved
        WHERE workspace_id = ${wsId} AND keyword_id = ${kw2.id} AND image_signature = ${SIG_C}
        FOR UPDATE;
      `;
      await txHold`
        SELECT 1 FROM public.keyword_serp_daily_history
        WHERE workspace_id = ${wsId} AND keyword_id = ${kw2.id}
          AND entity_key = ANY(${[`sig:${SIG_C}`, `sig:${SIG_D}`]}::text[])
        FOR UPDATE;
      `;
      lockAcquired();
      await lockReleased;
    });

    await lockedReady;
    const t0 = Date.now();
    try {
      // Session 2 exercises BOTH promoteUnresolvedGuestPinsBatch (ksgu SKIP LOCKED) & direct executeFourTableGuestPromotionSql (stranded ksdh FOR UPDATE OF h SKIP LOCKED)
      const skippedPromo = await runInRetryableTx(sql, async (tx) => {
        await tx`SET LOCAL lock_timeout = '1500ms';`;
        return await promoteUnresolvedGuestPinsBatch(tx, [
          { pin_id: pC, image_signature: SIG_C, save_count: 750, is_hydrated: true },
          { pin_id: pD, image_signature: SIG_D, save_count: 700, is_hydrated: true }
        ]);
      });
      const skippedDirect = await runInRetryableTx(sql, async (tx) => {
        await tx`SET LOCAL lock_timeout = '1500ms';`;
        return await executeFourTableGuestPromotionSql(tx, {
          lockedKeys: [],
          deduped: [{ image_signature: SIG_D, pin_id: pD, clean_domain: null, creator_username: null, destination_url: null, save_count: 700, is_hydrated: true }],
          imageSigs: [SIG_D]
        });
      });
      assert.deepEqual([skippedPromo.length, skippedDirect.length], [0, 0], 'Locked ksgu & stranded ksdh rows must be skipped cleanly by FOR UPDATE SKIP LOCKED');
      assert.ok(Date.now() - t0 < 1200, 'SKIP LOCKED must return immediately without waiting for lock_timeout');
    } finally {
      releaseLock();
      await holderTask;
    }

    // After holder releases lock, promotion succeeds cleanly on both SIG_C (ksgu) and SIG_D (stranded ksdh)
    const afterRelease = await runInRetryableTx(sql, (tx) => promoteUnresolvedGuestPinsBatch(tx, [
      { pin_id: pC, image_signature: SIG_C, save_count: 750, is_hydrated: true },
      { pin_id: pD, image_signature: SIG_D, save_count: 700, is_hydrated: true }
    ]));
    assert.equal(afterRelease.length, 1);
    assert.equal(afterRelease[0].image_signature, SIG_C);
    const [sigDPromoted] = await sql`
      SELECT entity_key, pin_id, guest_rank FROM public.keyword_serp_daily_history
      WHERE workspace_id = ${wsId} AND keyword_id = ${kw2.id} AND entity_key = ${pD};
    `;
    assert.deepEqual([sigDPromoted?.entity_key, sigDPromoted?.pin_id, sigDPromoted?.guest_rank], [pD, pD, 7]);
  } finally {
    await sqlPeer.end({ timeout: 5 }).catch(() => {});
    await sql`DELETE FROM public.keyword_popular_pins_history WHERE keyword_id = ANY(${[kw1.id, kw2.id]}::int[]);`;
    await sql`DELETE FROM public.workspaces WHERE id = ${wsId};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${allPins}::text[]);`;
  }
}

async function proveTwoPhaseSerpAndWorkItemFailureOnPg16(sql) {
  const wsId = await createIsolatedWorkspace(sql, `pr28-serp-${Date.now().toString(36)}`);
  const [kw] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('pr28 stoneware mug', 'pr28-stoneware-mug')
    ON CONFLICT (canonical_keyword) DO UPDATE SET keyword = EXCLUDED.keyword
    RETURNING id, keyword;
  `;
  const pCached = '999828000000000101';
  const pNewStub = '999828000000000102';
  const testPins = [pCached, pNewStub];
  const nowIso = new Date().toISOString();

  try {
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, image_signature, save_count, is_hydrated, pin_status)
      VALUES (${pCached}, 'Cached Preserved Title', ${SIG_D}, 600, TRUE, 'live')
      ON CONFLICT (pin_id) DO UPDATE SET title = 'Cached Preserved Title', image_signature = ${SIG_D}, save_count = 600, is_hydrated = TRUE, pin_status = 'live';
    `;
    await sql`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, crawl_lease_token, crawl_lease_until)
      VALUES (${wsId}, ${kw.id}, TRUE, ${LEASE_UUID_1}::uuid, NOW() + INTERVAL '15 minutes');
    `;

    // 1. Two-phase persistSerpTransaction: pre-tx insertMissingOnly inserts pNewStub while leaving pCached untouched, releases UUID lease
    await persistSerpTransaction(sql, {
      kid: kw.id,
      effectiveWorkspaceId: wsId,
      keywordRow: kw,
      authPassRan: true,
      guestPassRan: false,
      skipTopEnrich: true,
      minRequiredForEviction: 1,
      masterCacheMap: new Map([[pCached, { is_hydrated: true }]]),
      preparedPins: [
        { pin_id: pCached, rank_position: 1, title: 'Attempted Overwrite', image_signature: SIG_D },
        { pin_id: pNewStub, rank_position: 2, title: 'Fresh Stub Pin', image_signature: SIG_B }
      ],
      hubSerpPayload: [
        { pin_id: pCached, rank_position: 1, crawled_at: nowIso },
        { pin_id: pNewStub, rank_position: 2, crawled_at: nowIso }
      ],
      effectiveToken: LEASE_UUID_1,
      newbornCaptureEnabled: false
    });

    const umpRows = await sql`
      SELECT pin_id, title, is_hydrated FROM public.universal_master_pins
      WHERE pin_id = ANY(${testPins}::text[]) ORDER BY pin_id ASC;
    `;
    assert.equal(umpRows.length, 2, 'Pre-tx insertMissingOnly must insert new stub pNewStub');
    assert.equal(umpRows.find((r) => r.pin_id === pCached)?.title, 'Cached Preserved Title', 'Cached UMP row must not be overwritten on skipTopEnrich');
    const [wkRow] = await sql`
      SELECT crawl_lease_token, crawl_lease_until FROM public.workspace_keywords
      WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id};
    `;
    assert.deepEqual([wkRow.crawl_lease_token, wkRow.crawl_lease_until], [null, null], 'UUID crawl lease must be cleanly released');

    // 2. Active caller tx (`isAlreadyInTx === true`): SAVEPOINT serp_guest_promo keeps outer transaction healthy
    await sql`
      UPDATE public.workspace_keywords
      SET crawl_lease_token = ${LEASE_UUID_2}::uuid, crawl_lease_until = NOW() + INTERVAL '15 minutes'
      WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id};
    `;
    await sql.begin(async (tx) => {
      await persistSerpTransaction(tx, {
        kid: kw.id,
        effectiveWorkspaceId: wsId,
        keywordRow: kw,
        authPassRan: true,
        guestPassRan: false,
        skipTopEnrich: true,
        minRequiredForEviction: 1,
        masterCacheMap: new Map([[pCached, { is_hydrated: true }], [pNewStub, { is_hydrated: false }]]),
        preparedPins: [{ pin_id: pCached, rank_position: 1, image_signature: SIG_D }],
        hubSerpPayload: [{ pin_id: pCached, rank_position: 1, crawled_at: nowIso }],
        effectiveToken: LEASE_UUID_2,
        newbornCaptureEnabled: false
      });
      const [probe] = await tx`SELECT 1 AS ok;`;
      assert.equal(probe.ok, 1, 'Outer transaction must remain healthy after SAVEPOINT Step C');
    });

    // 3. Newborn markWorkItemsFailed persists typed JSONB error metadata on real PG16
    const [run] = await sql`
      INSERT INTO public.newborn_runs (workspace_id, run_type, status, execution_mode)
      VALUES (${wsId}, 'discovery', 'running', 'fleet')
      RETURNING id;
    `;
    await seedRunWorkItems(sql, {
      runId: run.id,
      workspaceId: wsId,
      items: [
        { item_kind: 'pivot', item_key: 'high protein meals 1.6-2.2 g/kg', shard_index: 2, payload: { query: 'high protein meals 1.6-2.2 g/kg' } }
      ]
    });
    const failRes = await markWorkItemsFailed(sql, {
      runId: run.id,
      workspaceId: wsId,
      items: [{ item_kind: 'pivot', item_key: 'high protein meals 1.6-2.2 g/kg', error: 'ByteString header failure' }],
      failedAtIso: '2026-12-21T12:00:00.000Z'
    });
    assert.equal(failRes.updatedCount, 1);
    const [wiRow] = await sql`
      SELECT status, payload FROM public.newborn_run_work_items
      WHERE run_id = ${run.id} AND item_kind = 'pivot';
    `;
    assert.equal(wiRow.status, 'failed');
    assert.equal(wiRow.payload?.last_error, 'ByteString header failure');
    assert.equal(wiRow.payload?.failed_at, '2026-12-21T12:00:00.000Z');
  } finally {
    await sql`DELETE FROM public.workspaces WHERE id = ${wsId};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${testPins}::text[]);`;
  }
}

export async function runPr28HardeningPg16Tests(sql, databaseUrl) {
  await proveFourTablePromotionAndSkipLocked(sql, databaseUrl);
  await proveTwoPhaseSerpAndWorkItemFailureOnPg16(sql);
}
