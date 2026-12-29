/**
 * tests/pg16/helpers/wave1-redteam-remediations-pg16-tests.mjs
 *
 * Live PG16 Regression Suite for Wave 1 Red-Team Remediations (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. [P0] Campaign Overview `'grace'` parity end-to-end (`calculateFolderCrossover` + lean wire + `can_remove_tracked=false`).
 *  2. [P1] Cross-workspace pin deletion isolation (`deletePinAtomicallyInWorkspace` preserves WS2 `keyword_serp_promoted_pins`).
 *  3. [P1] Domain Dossier `'grace'` end-to-end (`getDomainDeepDossier` keeps `'grace'` out of Vault / `displaced_slots`).
 *  4. [P2] Dual-track indefinite `'grace'` stall prevention (`evictAbsentSerpSideTx` promotes stale opposite track on D-2).
 *  5. [P2] `buildPromotedHasDossierSql` workspace membership parity (`listFolderPromotedPins` ignores orphaned `ksp` rows).
 */

import assert from 'node:assert/strict';

import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { deletePinAtomicallyInWorkspace } from '../../../src/routes/pins-helpers.mjs';
import { getDomainDeepDossier } from '../../../src/modules/domains/dossier-blueprint-service.mjs';
import { evictAbsentSerpSideTx } from '../../../src/modules/keywords/serp-eviction-ssot.mjs';
import { listFolderPromotedPins } from '../../../src/modules/keywords/serp-promoted-store.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave1_remed_rollback__');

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

async function createWs(db, slug, { capturePromotedAds = false } = {}) {
  const [ws] = await db`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`W1R ${slug}`}, ${slug}, 'zap', FALSE)
    RETURNING id;
  `;
  await db`
    INSERT INTO public.workspace_settings (workspace_id, capture_promoted_ads)
    VALUES (${ws.id}, ${Boolean(capturePromotedAds)});
  `;
  return Number(ws.id);
}

function addUtcDays(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

async function proveOverviewGraceParityEndToEnd(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `ovg-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const [folder] = await tx`
        INSERT INTO public.keyword_folders (workspace_id, name, project_id)
        VALUES (${wid}, 'W1R Overview Grace Camp', 'default')
        RETURNING id;
      `;
      const [kw] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
        VALUES (${`w1r oak desk ${suf}`}, ${`w1r-oak-desk-${suf}`})
        RETURNING id, keyword;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kw.id}, TRUE);`;

      const pGrace = '991201000000000001';
      const pDisp = '991201000000000002';
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, save_count, repin_count, daily_save_velocity, is_hydrated, pin_status, last_scraped_at) VALUES
          (${pGrace}, 'Grace Tracked Overview Pin', 'oak.example', 'oak.example', 700, 70, 15, TRUE, 'live', NOW()),
          (${pDisp}, 'Displaced Tracked Overview Pin', 'oak.example', 'oak.example', 300, 30, 2, TRUE, 'live', NOW());
      `;
      const [gIns] = await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, missed_auth_days, auth_last_miss_date, is_displaced)
        VALUES (${wid}, ${kw.id}, ${pGrace}, NULL, NULL, 5, 1, CURRENT_DATE, FALSE)
        RETURNING serp_presence;
      `;
      assert.equal(gIns.serp_presence, 'grace');

      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, missed_auth_days, auth_last_miss_date, is_displaced, displaced_date)
        VALUES (${wid}, ${kw.id}, ${pDisp}, NULL, NULL, 9, 2, CURRENT_DATE, TRUE, NOW());
      `;
      // Both pins are also in campaign_tracked_pins so can_remove_tracked would flip true if grace ranking were dropped
      await tx`
        INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES
          (${folder.id}, ${wid}, ${pGrace}, 'newborn', TRUE),
          (${folder.id}, ${wid}, ${pDisp}, 'newborn', TRUE);
      `;

      const ov = await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, page: 1, pageSize: 10 });
      const gracePin = ov.all_pins.find((p) => p.pin_id === pGrace);
      const dispPin = ov.all_pins.find((p) => p.pin_id === pDisp);
      assert.ok(gracePin && dispPin, 'Overview must return both grace and displaced pins');
      assert.equal(gracePin.rankings.length, 1);
      assert.deepEqual(
        [gracePin.rankings[0].serp_presence, gracePin.rankings[0].last_known_rank, Boolean(gracePin.rankings[0].is_displaced)],
        ['grace', 5, false]
      );
      assert.deepEqual(
        [gracePin.min_rank, gracePin.overlap_count, gracePin.has_active_rank, Boolean(gracePin.can_remove_tracked)],
        [5, 1, true, false]
      );
      assert.deepEqual(
        [Boolean(dispPin.has_active_rank), dispPin.has_vault_rank, dispPin.can_remove_tracked],
        [false, true, true]
      );

      const activeOnly = await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, scope: 'active_only', page: 1, pageSize: 10 });
      assert.deepEqual(activeOnly.all_pins.map((p) => p.pin_id), [pGrace]);
      const vaultOnly = await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, scope: 'vault_only', page: 1, pageSize: 10 });
      assert.deepEqual(vaultOnly.all_pins.map((p) => p.pin_id), [pDisp]);
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function proveCrossWorkspacePinDeletionIsolation(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const ws1 = await createWs(tx, `del-ws1-${suf}`, { capturePromotedAds: false });
    const ws2 = await createWs(tx, `del-ws2-${suf}`, { capturePromotedAds: true });
    invalidateWorkspaceCaches(ws1);
    invalidateWorkspaceCaches(ws2);
    try {
      const [kw1, kw2] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
          (${`w1r del kw1 ${suf}`}, ${`w1r-del-kw1-${suf}`}),
          (${`w1r del kw2 ${suf}`}, ${`w1r-del-kw2-${suf}`})
        RETURNING id;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1}, ${kw1.id}, TRUE), (${ws2}, ${kw2.id}, TRUE);`;

      const pShared = '991202000000000001';
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status) VALUES (${pShared}, 'Shared Promoted Pin', 'brand.example', 550, TRUE, 'live');`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced) VALUES (${ws1}, ${kw1.id}, ${pShared}, 2, 2, FALSE);`;
      await tx`
        INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, best_slot, is_active_latest, advertiser_name, title) VALUES
          (${ws1}, ${kw1.id}, ${pShared}, ${pShared}, 1, TRUE, 'WS1 Brand', 'WS1 Ad'),
          (${ws2}, ${kw2.id}, ${pShared}, ${pShared}, 2, TRUE, 'WS2 Brand', 'WS2 Protected Ad');
      `;

      const delRes = await deletePinAtomicallyInWorkspace(tx, pShared, ws1);
      assert.equal(delRes.isSoleOwner, false, 'WS2 promoted-pin reference must block sole-owner UMP purge');

      const [counts] = await tx`
        SELECT
          (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE pin_id = ${pShared}) AS ump_cnt,
          (SELECT COUNT(*)::int FROM public.keyword_serp_positions WHERE workspace_id = ${ws1} AND pin_id = ${pShared}) AS ws1_ksp,
          (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws1} AND pin_id = ${pShared}) AS ws1_prom,
          (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws2} AND pin_id = ${pShared}) AS ws2_prom;
      `;
      assert.deepEqual([counts.ump_cnt, counts.ws1_ksp, counts.ws1_prom, counts.ws2_prom], [1, 0, 0, 1]);

      const [ws2Row] = await tx`
        SELECT pin_id, advertiser_name, title
        FROM public.keyword_serp_promoted_pins
        WHERE workspace_id = ${ws2} AND keyword_id = ${kw2.id} AND ad_identity_key = ${pShared};
      `;
      assert.deepEqual([ws2Row.pin_id, ws2Row.advertiser_name, ws2Row.title], [pShared, 'WS2 Brand', 'WS2 Protected Ad']);
    } finally {
      invalidateWorkspaceCaches(ws1);
      invalidateWorkspaceCaches(ws2);
    }
  });
}

async function proveDomainDossierGraceEndToEnd(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `domg-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const dom = `w1r-grace-${suf}.com`;
      const [kwMix, kwGraceOnly] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
          (${`w1r dom mix ${suf}`}, ${`w1r-dom-mix-${suf}`}),
          (${`w1r dom grace ${suf}`}, ${`w1r-dom-grace-${suf}`})
        RETURNING id;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kwMix.id}, TRUE), (${wid}, ${kwGraceOnly.id}, TRUE);`;

      const pGrace = '991203000000000001';
      const pDisp = '991203000000000002';
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, pin_status) VALUES
          (${pGrace}, 'Domain Grace Pin', ${dom}, ${dom}, ${`https://${dom}/grace-guide`}, 640, TRUE, 'live'),
          (${pDisp}, 'Domain Displaced Pin', ${dom}, ${dom}, ${`https://${dom}/old-guide`}, 280, TRUE, 'live');
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, missed_auth_days, auth_last_miss_date, is_displaced, displaced_date) VALUES
          (${wid}, ${kwMix.id}, ${pGrace}, NULL, NULL, 6, 1, CURRENT_DATE, FALSE, NULL),
          (${wid}, ${kwGraceOnly.id}, ${pGrace}, NULL, NULL, 6, 1, CURRENT_DATE, FALSE, NULL),
          (${wid}, ${kwMix.id}, ${pDisp}, NULL, NULL, 9, 2, CURRENT_DATE, TRUE, NOW());
      `;

      const dossier = await getDomainDeepDossier(tx, dom, { workspaceId: wid, fastPath: true });
      const dGrace = dossier.ranked_pins.find((p) => p.pin_id === pGrace);
      const dDisp = dossier.ranked_pins.find((p) => p.pin_id === pDisp);
      assert.ok(dGrace && dDisp);
      assert.deepEqual(
        [dGrace.is_grace, dGrace.is_displaced, dGrace.serp_presence, dGrace.best_rank, dGrace.best_grace_rank, dGrace.best_vault_rank],
        [true, false, 'grace', null, 6, null]
      );
      assert.deepEqual([dDisp.is_grace, dDisp.is_displaced, dDisp.best_vault_rank], [false, true, 9]);

      const mMix = dossier.keyword_monopoly.find((k) => Number(k.keyword_id) === Number(kwMix.id));
      const mGraceOnly = dossier.keyword_monopoly.find((k) => Number(k.keyword_id) === Number(kwGraceOnly.id));
      assert.deepEqual([mMix.active_slots, mMix.grace_slots, mMix.displaced_slots, mMix.grace_ranks, mMix.vault_ranks], [0, 1, 1, [6], [9]]);
      assert.deepEqual([mGraceOnly.active_slots, mGraceOnly.grace_slots, mGraceOnly.displaced_slots, mGraceOnly.best_vault_rank, mGraceOnly.vault_ranks], [0, 1, 0, null, []]);
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function proveDualTrackGraceStallPrevention(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `stall-${suf}`);
    const [kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES (${`w1r stall ${suf}`}, ${`w1r-stall-${suf}`})
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;

    const pStale = '991204000000000001';
    const pRecent = '991204000000000002';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status) VALUES
        (${pStale}, 'Stopped Auth Dual Pin', 'stall.example', 500, TRUE, 'live'),
        (${pRecent}, 'Recent Auth Hold Pin', 'stall.example', 500, TRUE, 'live');
    `;
    const day0 = (await tx`SELECT (NOW() AT TIME ZONE 'UTC')::date::text AS d;`)[0].d;
    const dayMinus1 = addUtcDays(day0, -1);
    const dayMinus2 = addUtcDays(day0, -2);

    // Seed pStale seen on Auth & Guest on D-2; pRecent seen on Auth on D-1 (still within 1-day hold on D)
    await tx`
      INSERT INTO public.keyword_serp_positions (
        workspace_id, keyword_id, pin_id,
        rank_position, last_known_rank, auth_last_seen_at, missed_auth_days,
        guest_rank_position, last_known_guest_rank, guest_last_seen_at, missed_guest_days, is_displaced
      ) VALUES
        (${wid}, ${kw.id}, ${pStale}, 4, 4, (${dayMinus2}::date + TIME '12:00') AT TIME ZONE 'UTC', 0, 5, 5, (${dayMinus2}::date + TIME '12:00') AT TIME ZONE 'UTC', 0, FALSE),
        (${wid}, ${kw.id}, ${pRecent}, NULL, 6, (${dayMinus1}::date + TIME '12:00') AT TIME ZONE 'UTC', 1, 7, 7, (${dayMinus2}::date + TIME '12:00') AT TIME ZONE 'UTC', 0, FALSE);
    `;

    // D-1: Auth misses on pStale -> missed_auth_days=1, rank_position=NULL, and Auth then stops crawling
    await evictAbsentSerpSideTx(tx, { side: 'auth', workspaceId: wid, keywordId: kw.id, activePinIds: [], todayUtcIso: dayMinus1 });
    const [afterAuthD1] = await tx`
      SELECT rank_position, missed_auth_days, is_displaced, serp_presence
      FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pStale};
    `;
    assert.deepEqual([afterAuthD1.rank_position, afterAuthD1.missed_auth_days, afterAuthD1.is_displaced, afterAuthD1.serp_presence], [null, 1, false, 'guest_only']);

    // D-1: Guest misses -> both pins stay 'grace' (is_displaced=FALSE, missed_guest_days=1)
    await evictAbsentSerpSideTx(tx, { side: 'guest', workspaceId: wid, keywordId: kw.id, activePinIds: [], todayUtcIso: dayMinus1 });
    const [afterGuestD1] = await tx`
      SELECT guest_rank_position, missed_auth_days, missed_guest_days, is_displaced, serp_presence
      FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pStale};
    `;
    assert.deepEqual([afterGuestD1.guest_rank_position, afterGuestD1.missed_auth_days, afterGuestD1.missed_guest_days, afterGuestD1.is_displaced, afterGuestD1.serp_presence], [null, 1, 1, false, 'grace']);

    // D: Guest misses (#2) while Auth stopped at D-2 -> pStale promotes to displaced (no indefinite stall!),
    // while pRecent (auth_last_seen_at = D-1) stays in 'grace' preserving Day D+1 hold semantics!
    await evictAbsentSerpSideTx(tx, { side: 'guest', workspaceId: wid, keywordId: kw.id, activePinIds: [], todayUtcIso: day0 });
    const afterGuestD0 = await tx`
      SELECT pin_id, missed_auth_days, missed_guest_days, is_displaced, serp_presence, vacuum_opportunity_score
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ANY(${[pStale, pRecent]}::text[])
      ORDER BY pin_id ASC;
    `;
    assert.deepEqual(
      [afterGuestD0[0].pin_id, afterGuestD0[0].missed_guest_days, afterGuestD0[0].is_displaced, afterGuestD0[0].serp_presence, Number(afterGuestD0[0].vacuum_opportunity_score) >= 10],
      [pStale, 2, true, 'displaced', true]
    );
    assert.deepEqual(
      [afterGuestD0[1].pin_id, afterGuestD0[1].missed_guest_days, afterGuestD0[1].is_displaced, afterGuestD0[1].serp_presence],
      [pRecent, 2, false, 'grace']
    );
  });
}

async function provePromotedHasDossierWorkspaceMembershipParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `hdos-${suf}`, { capturePromotedAds: true });
    invalidateWorkspaceCaches(wid);
    try {
      const [folder] = await tx`
        INSERT INTO public.keyword_folders (workspace_id, name, project_id)
        VALUES (${wid}, 'W1R HasDossier Camp', 'default')
        RETURNING id;
      `;
      const [kwLinked, kwOrphan, kwFolderOnly] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
          (${`w1r linked ${suf}`}, ${`w1r-linked-${suf}`}),
          (${`w1r orphan ${suf}`}, ${`w1r-orphan-${suf}`}),
          (${`w1r folderonly ${suf}`}, ${`w1r-folderonly-${suf}`})
        RETURNING id;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kwLinked.id}, TRUE);`;
      await tx`
        INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES
          (${folder.id}, ${wid}, ${kwLinked.id}, TRUE),
          (${folder.id}, ${wid}, ${kwFolderOnly.id}, TRUE);
      `;

      const [pOrphan, pLinked, pFolderOnly] = ['991205000000000001', '991205000000000002', '991205000000000003'];
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status) VALUES
          (${pOrphan}, 'Orphan KSP Ad Pin', 'ad1.example', 200, TRUE, 'live'),
          (${pLinked}, 'Workspace Linked Ad Pin', 'ad2.example', 300, TRUE, 'live'),
          (${pFolderOnly}, 'Folder Linked Ad Pin', 'ad3.example', 350, TRUE, 'live');
      `;
      // pOrphan has a ksp row on kwOrphan (NOT in workspace_keywords or keyword_folder_items for wid!)
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced) VALUES
          (${wid}, ${kwOrphan.id}, ${pOrphan}, 3, 3, FALSE),
          (${wid}, ${kwLinked.id}, ${pLinked}, 4, 4, FALSE),
          (${wid}, ${kwFolderOnly.id}, ${pFolderOnly}, 5, 5, FALSE);
      `;
      await tx`
        INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, best_slot, is_active_latest, advertiser_name, title) VALUES
          (${wid}, ${kwLinked.id}, ${pOrphan}, ${pOrphan}, 1, TRUE, 'Ad1', 'Orphan Ad'),
          (${wid}, ${kwLinked.id}, ${pLinked}, ${pLinked}, 2, TRUE, 'Ad2', 'Linked Ad'),
          (${wid}, ${kwLinked.id}, ${pFolderOnly}, ${pFolderOnly}, 3, TRUE, 'Ad3', 'Folder Ad');
      `;

      const res = await listFolderPromotedPins(tx, folder.id, { workspaceId: wid, bypassCache: true });
      const byPid = new Map(res.promoted_pins.map((p) => [p.pin_id, p]));
      assert.deepEqual([byPid.get(pOrphan)?.has_dossier, byPid.get(pOrphan)?.internal_pin_href], [false, null]);
      assert.deepEqual([byPid.get(pLinked)?.has_dossier, byPid.get(pLinked)?.internal_pin_href], [true, `/pin/${pLinked}`]);
      assert.deepEqual([byPid.get(pFolderOnly)?.has_dossier, byPid.get(pFolderOnly)?.internal_pin_href], [true, `/pin/${pFolderOnly}`]);
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

export async function runWave1RedteamRemediationsPg16Tests(sql) {
  await proveOverviewGraceParityEndToEnd(sql);
  await proveCrossWorkspacePinDeletionIsolation(sql);
  await proveDomainDossierGraceEndToEnd(sql);
  await proveDualTrackGraceStallPrevention(sql);
  await provePromotedHasDossierWorkspaceMembershipParity(sql);
}
