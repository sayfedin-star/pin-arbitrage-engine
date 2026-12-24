/**
 * tests/pg16/helpers/wave2-track-b-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Proof Suite for Wave 2 Track B (`<= 490 NL`, 0 node:fs, 0 public IPs):
 *  1. Zero Dual-SERP rank collisions (intra-table `ksp`, intra-table `ksgu`, cross-table
 *     `ksp` vs `ksgu`, ignored-pin rank vacation, incomplete-lane protection, `upsertSerpPositionsBatch`,
 *     and `promoteUnresolvedGuestPinsBatch` atomic Slot-R occupant displacement).
 *  2. Deliberate commit-time duplicate rank injection under `DEFERRED` failing with `SQLSTATE 23505`.
 *  3. `F-12`: Monotonic `seen_in_auth`/`seen_in_guest` (`slot === null` safe) + `1h` HOT no-op
 *     (`ctid` & `pg_stat_get_xact_tuples_updated` unchanged on repeat upsert within 1h).
 *  4. `keyword_serp_daily_history` HOT no-op on identical re-upsert (`ctid` & `n_tup_upd` unchanged).
 *  5. `flushToUnifiedPostgres` + `buildUnifiedSyncList` cross-keyword isolation (`skipSerpUpsert: true`
 *     + exact `(pin_id, keyword_id)` `crawled_at` update).
 */

import assert from 'node:assert/strict';

import { persistSerpTransaction } from '../../../src/modules/keywords/serp-crawler-post.mjs';
import { persistSerpPromotedPinsTx } from '../../../src/modules/keywords/serp-promoted-store.mjs';
import { upsertSerpPositionsBatch, promoteUnresolvedGuestPinsBatch, upsertSerpDailyHistoryBatch } from '../../../src/modules/pins/batch-writer-joins.mjs';
import { buildUnifiedSyncList } from '../../../scripts/lib/keyword-velocity-guard.mjs';
import { flushToUnifiedPostgres } from '../../../scripts/lib/keyword-velocity-flush.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave2_track_b_rollback__');
const SIG_1 = '1111aaaa2222bbbb3333cccc4444dddd';
const SIG_2 = '2222bbbb3333cccc4444dddd5555eeee';
const SIG_3 = '3333cccc4444dddd5555eeee6666ffff';
const SIG_4 = '4444dddd5555eeee6666ffff77770000';
const LEASE_TOK = '00000000-0000-4000-8000-00000000b001';

async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); }
  catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}

async function createWs(sqlOrTx, slug) {
  const [ws] = await sqlOrTx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PG16 W2B ${slug}`}, ${slug}, 'layers', FALSE) RETURNING id;`;
  await sqlOrTx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

async function assertCommit23505(sql, label, expectedConstraint, mutFn) {
  await assert.rejects(
    () => sql.begin(async (tx) => {
      await tx`SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;`;
      await mutFn(tx);
    }),
    (err) => String(err?.code || '') === '23505' && (!(err?.constraint_name || err?.constraint) || String(err?.constraint_name || err?.constraint) === expectedConstraint),
    `${label}: expected SQLSTATE 23505 (${expectedConstraint})`
  );
}

async function proveDualSerpCollisionImmunityAndPromotion(sql) {
  const ws = await createWs(sql, 'w2b-dual-serp-commit');
  const [kw] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('w2b ceramic planter', 'w2b-ceramic-planter')
    RETURNING id, keyword;
  `;
  const [pIgn, pOccDual, pOccGuest, pNewA, pNewB, pPromo1, pPromo2, pBatch] = [
    '998900000000000001', '998900000000000002', '998900000000000003', '998900000000000004',
    '998900000000000005', '998900000000000006', '998900000000000007', '998900000000000008'
  ];
  const allPins = [pIgn, pOccDual, pOccGuest, pNewA, pNewB, pPromo1, pPromo2, pBatch];
  try {
    await sql`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, crawl_lease_token, crawl_lease_until)
      VALUES (${ws.id}, ${kw.id}, TRUE, ${LEASE_TOK}::uuid, NOW() + INTERVAL '5 minutes');
    `;
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, image_signature, save_count, is_hydrated)
      VALUES
        (${pIgn}, 'Ignored Prior', NULL, 200, TRUE),
        (${pOccDual}, 'Dual Slot Occupant', NULL, 400, TRUE),
        (${pOccGuest}, 'Guest-Only Occupant', NULL, 300, TRUE),
        (${pNewA}, 'New Auth/Guest A', ${SIG_1}, 500, TRUE),
        (${pNewB}, 'New Auth/Guest B', ${SIG_2}, 450, TRUE),
        (${pPromo1}, 'Promoted Pin 1', ${SIG_3}, 600, TRUE),
        (${pPromo2}, 'Promoted Pin 2', ${SIG_4}, 650, TRUE),
        (${pBatch}, 'Batch Displacer', NULL, 700, TRUE);
    `;
    // Seed an ignored pin holding Auth #1 & Guest #1 (historically caused 23505 on commit!) + ksgu at #3
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced)
      VALUES
        (${ws.id}, ${kw.id}, ${pIgn}, 1, 1, FALSE),
        (${ws.id}, ${kw.id}, ${pOccDual}, 2, 2, FALSE),
        (${ws.id}, ${kw.id}, ${pOccGuest}, NULL, 5, FALSE);
    `;
    await sql`
      INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id)
      VALUES (${ws.id}, ${kw.id}, ${pIgn});
    `;
    await sql`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced)
      VALUES (${ws.id}, ${kw.id}, ${SIG_1}, 3, FALSE);
    `;

    // 1A. Real COMMIT persistSerpTransaction with duplicate Auth #1, resolved-beats-unresolved SIG_1 & rank collision, and ignored pin vacation
    const nowIso = new Date().toISOString();
    await persistSerpTransaction(sql, {
      kid: kw.id, effectiveWorkspaceId: ws.id, keywordRow: kw,
      authPassRan: true, guestPassRan: true,
      minRequiredForEviction: 1, guestMinRequiredForEviction: 1,
      preparedPins: [
        { pin_id: pNewA, rank_position: 1, image_signature: SIG_1, save_count: 500, was_live_scraped: true, is_hydrated: true },
        { pin_id: pNewB, rank_position: 1, image_signature: SIG_2, save_count: 450, was_live_scraped: true, is_hydrated: true }
      ],
      hubSerpPayload: [
        { pin_id: pNewA, rank_position: 1, prev_rank_position: 1, crawled_at: nowIso },
        { pin_id: pNewB, rank_position: 1, prev_rank_position: 1, crawled_at: nowIso }
      ],
      resolvedGuestPins: [
        { pin_id: pNewA, guest_rank_position: 1, image_signature: SIG_1 },
        { pin_id: pNewB, guest_rank_position: 1, image_signature: SIG_2 }
      ],
      unresolvedGuestPins: [
        { image_signature: SIG_1, guest_rank_position: 4, title: 'Must drop (resolved sig wins)' },
        { image_signature: SIG_2, guest_rank_position: 1, title: 'Must drop (rank 1 claimed)' },
        { image_signature: SIG_3, guest_rank_position: 2, title: 'Valid unresolved #2' }
      ],
      lastCrawledAtVal: nowIso, lastAuthCrawledAtVal: nowIso, lastGuestCrawledAtVal: nowIso,
      newbornCaptureEnabled: false, skipLeaseRelease: true, effectiveToken: LEASE_TOK
    });

    const [ignRow] = await sql`
      SELECT rank_position, guest_rank_position, is_displaced
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pIgn};
    `;
    assert.deepEqual([ignRow.rank_position, ignRow.guest_rank_position, ignRow.is_displaced], [null, null, true], 'Ignored pin must vacate both Auth & Guest slots');

    const [crossOverlap] = await sql`
      SELECT COUNT(*)::int AS cnt
      FROM public.keyword_serp_positions ksp
      JOIN public.keyword_serp_guest_unresolved ksgu
        ON ksgu.workspace_id = ksp.workspace_id
       AND ksgu.keyword_id = ksp.keyword_id
       AND ksgu.guest_rank_position = ksp.guest_rank_position
      WHERE ksp.workspace_id = ${ws.id} AND ksp.keyword_id = ${kw.id}
        AND ksp.guest_rank_position IS NOT NULL AND ksgu.guest_rank_position IS NOT NULL;
    `;
    assert.equal(crossOverlap.cnt, 0, '0 cross-table ksp vs ksgu active guest_rank_position collisions');

    // 1B. Incomplete crawl skips SERP writes without 23505 while still committing cleanly
    await persistSerpTransaction(sql, {
      kid: kw.id, effectiveWorkspaceId: ws.id, keywordRow: kw,
      authPassRan: true, guestPassRan: true,
      isSuspectedIncompleteCrawl: true, minRequiredForEviction: 5,
      guestIncomplete: true, guestMinRequiredForEviction: 5,
      preparedPins: [{ pin_id: pNewB, rank_position: 1, save_count: 460, was_live_scraped: true, is_hydrated: true }],
      hubSerpPayload: [{ pin_id: pNewB, rank_position: 1, crawled_at: nowIso }],
      resolvedGuestPins: [{ pin_id: pNewB, guest_rank_position: 1 }],
      newbornCaptureEnabled: false, skipLeaseRelease: true, effectiveToken: LEASE_TOK
    });
    const [activeAuthAfterInc] = await sql`
      SELECT pin_id, rank_position FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND rank_position IS NOT NULL;
    `;
    assert.deepEqual([activeAuthAfterInc.pin_id, activeAuthAfterInc.rank_position], [pNewA, 1], 'Incomplete crawl must leave prior Auth SERP intact');

    // 1C. promoteUnresolvedGuestPinsBatch Slot-R occupant displacement (both Dual & Guest-only occupants!)
    await sql`
      UPDATE public.keyword_serp_positions
      SET rank_position = 4, guest_rank_position = 2, is_displaced = FALSE, displaced_date = NULL
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pOccDual};
    `;
    await sql`
      UPDATE public.keyword_serp_positions
      SET rank_position = NULL, guest_rank_position = 5, is_displaced = FALSE, displaced_date = NULL
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pOccGuest};
    `;
    await sql`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced)
      VALUES (${ws.id}, ${kw.id}, ${SIG_4}, 5, FALSE)
      ON CONFLICT (workspace_id, keyword_id, image_signature) DO UPDATE
        SET guest_rank_position = 5, is_displaced = FALSE, displaced_date = NULL;
    `;

    await sql.begin(async (tx) => {
      const promoted = await promoteUnresolvedGuestPinsBatch(tx, [
        { pin_id: pPromo1, image_signature: SIG_3, save_count: 600, is_hydrated: true },
        { pin_id: pPromo2, image_signature: SIG_4, save_count: 650, is_hydrated: true }
      ]);
      assert.equal(promoted.length, 2, 'Both unresolved rows must promote cleanly despite occupied ksp slots #2 and #5');
    });

    const promoCheck = await sql`
      SELECT pin_id, rank_position, guest_rank_position, last_known_guest_rank, is_displaced, serp_presence
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id}
        AND pin_id = ANY(${[pOccDual, pOccGuest, pPromo1, pPromo2]}::text[])
      ORDER BY pin_id ASC;
    `;
    const byPid = new Map(promoCheck.map((r) => [r.pin_id, r]));
    assert.deepEqual([byPid.get(pPromo1).guest_rank_position, byPid.get(pPromo1).is_displaced], [2, false]);
    assert.deepEqual([byPid.get(pPromo2).guest_rank_position, byPid.get(pPromo2).is_displaced], [5, false]);
    assert.deepEqual([byPid.get(pOccDual).rank_position, byPid.get(pOccDual).guest_rank_position, byPid.get(pOccDual).last_known_guest_rank, byPid.get(pOccDual).is_displaced], [4, null, 2, false], 'Dual occupant keeps Auth slot');
    assert.deepEqual([byPid.get(pOccGuest).rank_position, byPid.get(pOccGuest).guest_rank_position, byPid.get(pOccGuest).last_known_guest_rank, byPid.get(pOccGuest).is_displaced, byPid.get(pOccGuest).serp_presence], [null, null, 5, false, 'grace'], 'Guest-only occupant vacates slot into 2-day grace');

    // 1D. upsertSerpPositionsBatch displaces non-batch ksp Auth occupant + ksgu Guest occupant & deduplicates intra-batch tie
    await sql`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced)
      VALUES (${ws.id}, ${kw.id}, ${SIG_2}, 7, FALSE)
      ON CONFLICT (workspace_id, keyword_id, image_signature) DO UPDATE
        SET guest_rank_position = 7, is_displaced = FALSE, displaced_date = NULL;
    `;
    await sql.begin(async (tx) => {
      await upsertSerpPositionsBatch(tx, [
        { workspace_id: ws.id, keyword_id: kw.id, pin_id: pBatch, rank_position: 1, guest_rank_position: 7, was_live_scraped: true },
        { workspace_id: ws.id, keyword_id: kw.id, pin_id: pNewB, rank_position: 1, guest_rank_position: 7, was_live_scraped: true }
      ]);
    });
    const [ksguVacated] = await sql`
      SELECT guest_rank_position, last_known_guest_rank, is_displaced, guest_last_miss_date
      FROM public.keyword_serp_guest_unresolved
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND image_signature = ${SIG_2};
    `;
    assert.deepEqual([ksguVacated.guest_rank_position, ksguVacated.last_known_guest_rank, ksguVacated.is_displaced, Boolean(ksguVacated.guest_last_miss_date)], [null, 7, false, true]);
    const batchCheck = await sql`
      SELECT pin_id, rank_position, guest_rank_position, is_displaced
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id IN (${pNewA}, ${pNewB}, ${pBatch})
      ORDER BY pin_id ASC;
    `;
    const byBatchPid = new Map(batchCheck.map((r) => [r.pin_id, r]));
    assert.deepEqual([byBatchPid.get(pNewB).rank_position, byBatchPid.get(pNewB).guest_rank_position], [1, 7]);
    assert.deepEqual([byBatchPid.get(pNewA).rank_position, byBatchPid.get(pNewA).guest_rank_position], [null, 1]);
    assert.deepEqual([byBatchPid.get(pBatch).rank_position, byBatchPid.get(pBatch).guest_rank_position, byBatchPid.get(pBatch).is_displaced], [null, null, true]);

    // 1E. ON CONFLICT in-batch guest slot vacation: raw_displaced occupant + guest_rn > 1 fallback collision commit cleanly (0 23505)
    await sql.begin(async (tx) => {
      await upsertSerpPositionsBatch(tx, [
        { workspace_id: ws.id, keyword_id: kw.id, pin_id: pNewB, is_displaced: true, was_live_scraped: true },
        { workspace_id: ws.id, keyword_id: kw.id, pin_id: pOccGuest, guest_rank_position: 7, was_live_scraped: true }
      ]);
    });
    const vacDisp = await sql`
      SELECT pin_id, rank_position, guest_rank_position, last_known_guest_rank, is_displaced
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id IN (${pNewB}, ${pOccGuest});
    `;
    const byVacDisp = new Map(vacDisp.map((r) => [r.pin_id, r]));
    assert.deepEqual([byVacDisp.get(pNewB).rank_position, byVacDisp.get(pNewB).guest_rank_position, byVacDisp.get(pNewB).last_known_guest_rank, byVacDisp.get(pNewB).is_displaced], [null, null, 7, true]);
    assert.deepEqual([byVacDisp.get(pOccGuest).rank_position, byVacDisp.get(pOccGuest).guest_rank_position, byVacDisp.get(pOccGuest).is_displaced], [null, 7, false]);

    await sql.begin(async (tx) => {
      await upsertSerpPositionsBatch(tx, [
        { workspace_id: ws.id, keyword_id: kw.id, pin_id: pPromo1, rank_position: 11, guest_rank_position: null, was_live_scraped: true },
        { workspace_id: ws.id, keyword_id: kw.id, pin_id: pPromo2, rank_position: 12, guest_rank_position: 2, was_live_scraped: true },
        { workspace_id: ws.id, keyword_id: kw.id, pin_id: pBatch, rank_position: 13, guest_rank_position: 5, was_live_scraped: true }
      ]);
    });
    const vacRn = await sql`
      SELECT pin_id, rank_position, guest_rank_position, last_known_guest_rank, is_displaced
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id IN (${pPromo1}, ${pPromo2}, ${pBatch});
    `;
    const byVacRn = new Map(vacRn.map((r) => [r.pin_id, r]));
    assert.deepEqual([byVacRn.get(pPromo1).rank_position, byVacRn.get(pPromo1).guest_rank_position, byVacRn.get(pPromo1).is_displaced], [11, 2, false]);
    assert.deepEqual([byVacRn.get(pPromo2).rank_position, byVacRn.get(pPromo2).guest_rank_position, byVacRn.get(pPromo2).last_known_guest_rank, byVacRn.get(pPromo2).is_displaced], [12, null, 5, false]);
    assert.deepEqual([byVacRn.get(pBatch).rank_position, byVacRn.get(pBatch).guest_rank_position, byVacRn.get(pBatch).is_displaced], [13, 5, false]);

    // 2. Deliberate commit-time duplicate rank injection fails closed with SQLSTATE 23505 across all 3 constraints
    await sql`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced)
      VALUES (${ws.id}, ${kw.id}, ${SIG_3}, 9, FALSE), (${ws.id}, ${kw.id}, ${SIG_4}, 10, FALSE)
      ON CONFLICT (workspace_id, keyword_id, image_signature) DO UPDATE
        SET guest_rank_position = EXCLUDED.guest_rank_position, is_displaced = FALSE, displaced_date = NULL;
    `;
    await assertCommit23505(sql, 'Deliberate Auth dup', 'uq_ksp_auth_rank', (tx) => tx`
      UPDATE public.keyword_serp_positions SET rank_position = 4, is_displaced = FALSE, displaced_date = NULL
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pBatch};
    `);
    await assertCommit23505(sql, 'Deliberate Guest dup', 'uq_ksp_guest_rank', (tx) => tx`
      UPDATE public.keyword_serp_positions SET guest_rank_position = 2, is_displaced = FALSE, displaced_date = NULL
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pPromo2};
    `);
    await assertCommit23505(sql, 'Deliberate ksgu dup', 'uq_ksgu_guest_rank', (tx) => tx`
      UPDATE public.keyword_serp_guest_unresolved SET guest_rank_position = 9, is_displaced = FALSE, displaced_date = NULL
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND image_signature = ${SIG_4};
    `);
  } finally {
    await sql`DELETE FROM public.workspaces WHERE id = ${ws.id};`;
    await sql`DELETE FROM public.tracked_keywords WHERE id = ${kw.id};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${allPins}::text[]);`;
  }
}

async function proveF12PromotedAndDailyHistoryHotNoOps(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'w2b-hot-f12');
    const [kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES ('w2b linen apron', 'w2b-linen-apron')
      RETURNING id;
    `;
    const adPin = '998910000000000001';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, save_count, is_hydrated) VALUES (${adPin}, 'Promo Apron', 250, TRUE);`;

    // 3. F-12: Initial Auth-only promoted upsert -> repeat within 1h is true HOT no-op (ctid & xact n_tup_upd unchanged)
    await persistSerpPromotedPinsTx(tx, {
      workspaceId: ws.id, keywordId: kw.id,
      authPromoted: [{ pin_id: adPin, slot: 2, advertiser_name: 'Linen Co', title: 'Organic Apron', domain: 'linenco.example', destination_url: 'https://linenco.example/a' }]
    });
    const [row1] = await tx`
      SELECT ctid::text AS ctid, metadata, ad_seen_count, last_seen_at,
             pg_stat_get_xact_tuples_updated('public.keyword_serp_promoted_pins'::regclass)::bigint AS xact_upd
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND ad_identity_key = ${adPin};
    `;
    assert.deepEqual([row1.metadata.seen_in_auth, row1.metadata.seen_in_guest], [true, false]);

    await persistSerpPromotedPinsTx(tx, {
      workspaceId: ws.id, keywordId: kw.id,
      authPromoted: [{ pin_id: adPin, slot: 2, advertiser_name: 'Linen Co', title: 'Organic Apron', domain: 'linenco.example', destination_url: 'https://linenco.example/a' }]
    });
    const [row2] = await tx`
      SELECT ctid::text AS ctid, metadata,
             pg_stat_get_xact_tuples_updated('public.keyword_serp_promoted_pins'::regclass)::bigint AS xact_upd
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND ad_identity_key = ${adPin};
    `;
    assert.equal(row2.ctid, row1.ctid, 'F-12 repeat within 1h must leave ctid unchanged');
    assert.equal(Number(row2.xact_upd), Number(row1.xact_upd), 'F-12 repeat within 1h must incur 0 tuple updates');

    // Guest-only pass with slot=null monotonically ORs seen_in_guest=true while preserving seen_in_auth=true
    await persistSerpPromotedPinsTx(tx, {
      workspaceId: ws.id, keywordId: kw.id,
      guestPromoted: [{ pin_id: adPin, slot: null, advertiser_name: 'Linen Co', title: 'Organic Apron' }]
    });
    const [row3] = await tx`
      SELECT ctid::text AS ctid, metadata,
             pg_stat_get_xact_tuples_updated('public.keyword_serp_promoted_pins'::regclass)::bigint AS xact_upd
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND ad_identity_key = ${adPin};
    `;
    assert.deepEqual([row3.metadata.seen_in_auth, row3.metadata.seen_in_guest], [true, true], 'Monotonic OR must keep seen_in_auth=true and set seen_in_guest=true even when slot=null');

    // Subsequent Auth-only repeat within 1h must preserve seen_in_guest=true AND incur 0 tuple updates
    await persistSerpPromotedPinsTx(tx, {
      workspaceId: ws.id, keywordId: kw.id,
      authPromoted: [{ pin_id: adPin, slot: 2, advertiser_name: 'Linen Co', title: 'Organic Apron' }]
    });
    const [row4] = await tx`
      SELECT ctid::text AS ctid, metadata,
             pg_stat_get_xact_tuples_updated('public.keyword_serp_promoted_pins'::regclass)::bigint AS xact_upd
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND ad_identity_key = ${adPin};
    `;
    assert.deepEqual([row4.metadata.seen_in_auth, row4.metadata.seen_in_guest], [true, true]);
    assert.equal(row4.ctid, row3.ctid);
    assert.equal(Number(row4.xact_upd), Number(row3.xact_upd));

    // Wave 1 Option A: same-UTC-day re-sighting never churns; prior-UTC-day rollover increments ad_seen_count
    await tx`
      UPDATE public.keyword_serp_promoted_pins
      SET last_seen_at = NOW() - INTERVAL '25 hours'
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND ad_identity_key = ${adPin};
    `;
    const [beforeRollover] = await tx`
      SELECT ctid::text AS ctid, last_seen_at, ad_seen_count
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND ad_identity_key = ${adPin};
    `;
    await persistSerpPromotedPinsTx(tx, {
      workspaceId: ws.id, keywordId: kw.id,
      authPromoted: [{ pin_id: adPin, slot: 2, advertiser_name: 'Linen Co', title: 'Organic Apron' }]
    });
    const [afterRollover] = await tx`
      SELECT ctid::text AS ctid, last_seen_at, ad_seen_count
      FROM public.keyword_serp_promoted_pins
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND ad_identity_key = ${adPin};
    `;
    assert.notEqual(afterRollover.ctid, beforeRollover.ctid, 'Prior UTC day sighting must roll over ad_seen_count');
    assert.equal(Number(afterRollover.ad_seen_count), Number(beforeRollover.ad_seen_count) + 1);
    assert.ok(new Date(afterRollover.last_seen_at).getTime() > new Date(beforeRollover.last_seen_at).getTime());

    // 4. keyword_serp_daily_history HOT no-op on identical re-upsert
    const todayUtc = new Date().toISOString().slice(0, 10);
    await upsertSerpDailyHistoryBatch(tx, [
      { workspace_id: ws.id, keyword_id: kw.id, recorded_date: todayUtc, pin_id: adPin, image_signature: SIG_1, auth_rank: 2, guest_rank: 3 }
    ]);
    const [h1] = await tx`
      SELECT ctid::text AS ctid, auth_rank, guest_rank,
             pg_stat_get_xact_tuples_updated('public.keyword_serp_daily_history'::regclass)::bigint AS xact_upd
      FROM public.keyword_serp_daily_history
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND recorded_date = ${todayUtc}::date AND entity_key = ${adPin};
    `;
    await upsertSerpDailyHistoryBatch(tx, [
      { workspace_id: ws.id, keyword_id: kw.id, recorded_date: todayUtc, pin_id: adPin, image_signature: SIG_1, auth_rank: 5, guest_rank: 6 }
    ]);
    const [h2] = await tx`
      SELECT ctid::text AS ctid, auth_rank, guest_rank,
             pg_stat_get_xact_tuples_updated('public.keyword_serp_daily_history'::regclass)::bigint AS xact_upd
      FROM public.keyword_serp_daily_history
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND recorded_date = ${todayUtc}::date AND entity_key = ${adPin};
    `;
    assert.equal(h2.ctid, h1.ctid, 'Identical/worse daily_history re-upsert must leave ctid unchanged');
    assert.equal(Number(h2.xact_upd), Number(h1.xact_upd), 'Identical/worse daily_history re-upsert must incur 0 tuple updates');
    assert.deepEqual([Number(h2.auth_rank), Number(h2.guest_rank)], [2, 3]);

    // Better rank updates cleanly
    await upsertSerpDailyHistoryBatch(tx, [
      { workspace_id: ws.id, keyword_id: kw.id, recorded_date: todayUtc, pin_id: adPin, image_signature: SIG_1, auth_rank: 1, guest_rank: 3 }
    ]);
    const [h3] = await tx`
      SELECT auth_rank, guest_rank FROM public.keyword_serp_daily_history
      WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND recorded_date = ${todayUtc}::date AND entity_key = ${adPin};
    `;
    assert.deepEqual([Number(h3.auth_rank), Number(h3.guest_rank)], [1, 3]);
  });
}

async function proveMultiKeywordVelocityFlushIsolation(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'w2b-vel-flush');
    const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w2b vel kw1', 'w2b-vel-kw1') RETURNING id;`;
    const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w2b vel kw2', 'w2b-vel-kw2') RETURNING id;`;
    const [kw3] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w2b vel kw3', 'w2b-vel-kw3') RETURNING id;`;
    const sharedPin = '998920000000000001';
    const oldTs = '2026-10-01T00:00:00.000Z';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, created_at_pinterest, visual_annotations)
      VALUES (${sharedPin}, 'Multi KW Pin', 400, 40, TRUE, '2026-09-01T00:00:00.000Z', '["Ceramic"]'::jsonb);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced, crawled_at)
      VALUES
        (${ws.id}, ${kw1.id}, ${sharedPin}, 1, NULL, FALSE, ${oldTs}::timestamptz),
        (${ws.id}, ${kw2.id}, ${sharedPin}, NULL, 4, FALSE, ${oldTs}::timestamptz),
        (${ws.id}, ${kw3.id}, ${sharedPin}, 9, NULL, FALSE, ${oldTs}::timestamptz);
    `;
    const syncList = buildUnifiedSyncList(
      [{
        pin_id: sharedPin, keyword_id: kw1.id, rank_position: 1, guest_rank_position: null, is_displaced: false,
        folder_positions: [
          { keyword_id: kw1.id, rank_position: 1, guest_rank_position: null, last_known_rank: 1, last_known_guest_rank: null, is_displaced: false },
          { keyword_id: kw2.id, rank_position: null, guest_rank_position: 4, last_known_rank: null, last_known_guest_rank: 4, is_displaced: false }
        ]
      }],
      [{ pin_id: sharedPin, keyword_id: kw1.id, rank_position: 1, save_count: 450, repin_count: 45, is_hydrated: true, was_live_scraped: true, from_hydration_cache: false }]
    );
    await flushToUnifiedPostgres(
      syncList,
      { is_global_fleet: true, is_synthetic_context: true, all_keyword_ids: [kw1.id, kw2.id, kw3.id], workspace_id: ws.id, id: null },
      null,
      { sql: tx, workspaceId: ws.id }
    );
    const rows = await tx`
      SELECT keyword_id, rank_position, guest_rank_position, crawled_at
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws.id} AND pin_id = ${sharedPin}
      ORDER BY keyword_id ASC;
    `;
    const byKw = new Map(rows.map((r) => [Number(r.keyword_id), r]));
    assert.deepEqual([byKw.get(kw1.id).rank_position, byKw.get(kw1.id).guest_rank_position], [1, null]);
    assert.deepEqual([byKw.get(kw2.id).rank_position, byKw.get(kw2.id).guest_rank_position], [null, 4], 'KW2 must remain Guest-only #4 with zero Auth contamination');
    assert.ok(new Date(byKw.get(kw1.id).crawled_at).getTime() > Date.parse(oldTs));
    assert.ok(new Date(byKw.get(kw2.id).crawled_at).getTime() > Date.parse(oldTs));
    assert.equal(new Date(byKw.get(kw3.id).crawled_at).getTime(), Date.parse(oldTs), 'Untargeted KW3 crawled_at must remain untouched');
  });
}

export async function runWave2TrackBPg16Tests(sql) {
  await proveDualSerpCollisionImmunityAndPromotion(sql);
  await proveF12PromotedAndDailyHistoryHotNoOps(sql);
  await proveMultiKeywordVelocityFlushIsolation(sql);
}
