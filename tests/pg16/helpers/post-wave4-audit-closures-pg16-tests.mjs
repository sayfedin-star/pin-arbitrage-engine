/**
 * tests/pg16/helpers/post-wave4-audit-closures-pg16-tests.mjs
 *
 * Post-Wave-4 Unified Real-PG16 Behavioral E2E Proof Suite (<= 490 NL):
 *  1. Fleet Sinks (`upsertCreatorProfileMetricsBatch` & `flushCreatorProfilesChunk`) fed real
 *     `buildCreatorProfileMetricRecord()` payloads (ISO, RFC-2822, null, future 2099 rejection,
 *     404 self-heal): GREATEST monotonic `last_pin_at` + ctid HOT no-op preservation
 *  2. Negative SAVEPOINT SQLSTATE 23514 CHECK proofs (`chk_cp_profile_status`,
 *     `chk_cp_404_deleted_sync`, `chk_cp_no_mirror_meta`, `chk_ump_image_sig_hex32`,
 *     `chk_pit_mapped_id`) + positive write-boundary guard proofs on PG16
 *  3. Cross-track E2E proofs (Tracks A, B, C, D, E):
 *     - Guest-only displaced Pin Dossier (`fetchUniversalPinDossier`)
 *     - 14d-vs-95d stranded `sig:` history promotion (`promoteUnresolvedGuestPinsBatch`)
 *     - Promoted Ads single-pass `has_domain_dossier` + `has_creator_studio`
 *     - Popular Pins cross-workspace `has_dossier` isolation
 *     - Personal churn `folder_competitor_items` unlink (app layer + fleet layer)
 *     - Cookie Vault cooldown reset (`saveWorkspaceCookie` + `clearWorkspaceCookie`)
 *     - `match_mode='all'` WS1 vs fresh-workspace symmetry
 *     - Retired `watchlist_pins_auto_related_enabled` wire omission & 400 rejection
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { buildCreatorProfileMetricRecord } from '../../../src/modules/creators/creator-profile-metric-builder.mjs';
import { upsertCreatorProfileMetricsBatch } from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { flushCreatorProfilesChunk } from '../../../scripts/lib/creator-velocity-context.mjs';
import { upsertMasterCatalogNonDestructiveTx } from '../../../src/modules/pins/catalog-hydration.mjs';
import { setInterestTaxonomyCacheEntry } from '../../../src/modules/keywords/trends-cache.mjs';
import { persistSerpPromotedPinsTx, listKeywordPromotedPins, listFolderPromotedPins } from '../../../src/modules/keywords/serp-promoted-store.mjs';
import { enrollCampaignTrackedPinsTx } from '../../../src/modules/keywords/campaign-enrollment.mjs';
import { ensureKeywordRow } from '../../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { fetchUniversalPinDossier } from '../../../src/modules/pins/dossier-reader.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../../../src/modules/pins/batch-writer-joins.mjs';
import { syncPopularPinsHistory, loadKeywordPopularPinsHistory } from '../../../src/modules/keywords/trends-popular-pins.mjs';
import { markExistingCreatorsPersonalChurn } from '../../../src/modules/creators/competitors-seeds-repo.mjs';
import { syncCompetitorProfile } from '../../../src/modules/creators/competitors-profile-sync.mjs';
import { saveWorkspaceCookie, clearWorkspaceCookie } from '../../../src/modules/workspaces/cookie-pool.mjs';
import { flushAuthTelemetryDelta } from '../../../src/modules/workspaces/auth-session-guard.mjs';
import { getWorkspaceSettings, updateWorkspaceSettings } from '../../../src/modules/workspaces/settings-store.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_post_wave4_rollback__');
const TEST_COOKIE_KEY_HEX = 'a'.repeat(64);
const FORBIDDEN_CP_META = ['last_pin_save_time', 'profile_status', 'is_personal_account', 'removed_at'];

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
    VALUES (${`PG16 PW4 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

async function assertSavepoint23514(tx, spName, fn, constraint) {
  await assert.rejects(
    () => runInSavepoint(tx, spName, fn),
    (err) => {
      if (String(err?.code || '') !== '23514') return false;
      const seen = String(err?.constraint_name || err?.constraint || '');
      return !constraint || !seen || seen === constraint;
    },
    `Expected SQLSTATE 23514 (${constraint}) in ${spName}`
  );
}

async function proveFleetSinksMonotonicAndHotNoop(tx) {
  const uBatch = 'pw4_fleet_batch_chef';
  const uFlush = 'pw4_fleet_flush_chef';
  const baseRes = {
    display_name: 'PW4 Fleet Chef', avatar_url: 'https://i.pinimg.com/avatars/pw4.jpg',
    bio: 'Artisan loaves', website_url: 'https://pw4fleet.example.com',
    monthly_reach: 120000, profile_views: 340000, total_pins: 210, total_boards: 14,
    follower_count: 8500, following_count: 90, domain_verified: true
  };
  const isoTs = '2025-12-01T10:00:00Z';
  const rfcTs = 'Tue, 02 Dec 2025 13:21:57 +0000';
  const olderTs = '2025-11-15T00:00:00Z';
  const futureTs = '2099-01-01T00:00:00Z';

  // Seed both rows via real buildCreatorProfileMetricRecord() outputs
  const recB1 = buildCreatorProfileMetricRecord({ username: uBatch }, { ...baseRes, last_pin_save_time: isoTs }).record;
  const recF1 = buildCreatorProfileMetricRecord({ username: uFlush }, { ...baseRes, last_pin_save_time: isoTs }, {}, { mode: 'pulse' }).record;
  assert.equal(await upsertCreatorProfileMetricsBatch(tx, [recB1, recF1]), 2);

  const [bRow1] = await tx`SELECT id, profile_status, deleted_at, last_pin_at, metadata FROM public.competitor_profiles WHERE username = ${uBatch};`;
  const [fRow1] = await tx`SELECT id, profile_status, deleted_at, last_pin_at, metadata FROM public.competitor_profiles WHERE username = ${uFlush};`;
  assert.equal(bRow1.profile_status, 'active');
  assert.equal(bRow1.deleted_at, null);
  assert.equal(new Date(bRow1.last_pin_at).toISOString(), '2025-12-01T10:00:00.000Z');
  for (const k of FORBIDDEN_CP_META) assert.equal(k in bRow1.metadata, false);

  // Advance monotonically to newer RFC-2822 timestamp across BOTH sinks
  const accB = { ...baseRes, username: uBatch, id: bRow1.id };
  const accF = { ...baseRes, username: uFlush, id: fRow1.id };
  const recB2 = buildCreatorProfileMetricRecord(accB, { ...baseRes, last_pin_save_time: rfcTs }).record;
  const recF2 = buildCreatorProfileMetricRecord(accF, { ...baseRes, last_pin_save_time: rfcTs }, {}, { mode: 'pulse' }).record;
  await upsertCreatorProfileMetricsBatch(tx, [recB2]);
  const { username: _u2, ...f2Fields } = recF2;
  await flushCreatorProfilesChunk(tx, [{ competitor_id: fRow1.id, ...f2Fields }]);

  // Backdate 30s inside 15m debounce window and capture ctid for both rows
  await tx`UPDATE public.competitor_profiles SET last_synced_at = NOW() - INTERVAL '30 seconds', updated_at = NOW() - INTERVAL '30 seconds' WHERE id IN (${bRow1.id}, ${fRow1.id});`;
  const snapBoth = async () => tx`
    SELECT username, ctid::text AS ctid, last_pin_at::text AS lp, last_synced_at::text AS ls
    FROM public.competitor_profiles WHERE id IN (${bRow1.id}, ${fRow1.id}) ORDER BY username ASC;
  `;
  const beforeBursts = await snapBoth();
  assert.equal(new Date(beforeBursts[0].lp).toISOString(), '2025-12-02T13:21:57.000Z');
  assert.equal(new Date(beforeBursts[1].lp).toISOString(), '2025-12-02T13:21:57.000Z');

  // Identical, older, null, and future-2099 bursts must ALL preserve ctid (0 tuple rewrites) & max last_pin_at
  for (const rawTs of [rfcTs, olderTs, null, futureTs]) {
    const rb = buildCreatorProfileMetricRecord(accB, { ...baseRes, last_pin_save_time: rawTs }).record;
    const rf = buildCreatorProfileMetricRecord(accF, { ...baseRes, last_pin_save_time: rawTs }, {}, { mode: 'pulse' }).record;
    if (rawTs === futureTs) assert.equal(rb.last_pin_at, null, '2099 future timestamp must be rejected');
    await upsertCreatorProfileMetricsBatch(tx, [rb]);
    const { username: _u, ...rfFields } = rf;
    await flushCreatorProfilesChunk(tx, [{ competitor_id: fRow1.id, ...rfFields }]);
  }
  assert.deepEqual(await snapBoth(), beforeBursts, 'Identical/older/null/future bursts must preserve exact ctid & last_pin_at on BOTH fleet sinks');

  // 404 self-heal on BOTH fleet sinks: clears deleted_at, restores active, writes only http_status+restored_at
  await tx`
    UPDATE public.competitor_profiles
    SET profile_status = 'removed_404', deleted_at = NOW() - INTERVAL '2 days', last_synced_at = NOW() - INTERVAL '30 seconds'
    WHERE id IN (${bRow1.id}, ${fRow1.id});
  `;
  const healB = buildCreatorProfileMetricRecord({ ...accB, profile_status: 'removed_404' }, { ...baseRes, last_pin_save_time: rfcTs }).record;
  const healF = buildCreatorProfileMetricRecord({ ...accF, profile_status: 'removed_404' }, { ...baseRes, last_pin_save_time: rfcTs }, {}, { mode: 'pulse' }).record;
  await upsertCreatorProfileMetricsBatch(tx, [healB]);
  const { username: _uh, ...healFFields } = healF;
  await flushCreatorProfilesChunk(tx, [{ competitor_id: fRow1.id, ...healFFields }]);

  const healedRows = await tx`
    SELECT username, profile_status, deleted_at, metadata FROM public.competitor_profiles WHERE id IN (${bRow1.id}, ${fRow1.id}) ORDER BY username ASC;
  `;
  for (const r of healedRows) {
    assert.equal(r.profile_status, 'active');
    assert.equal(r.deleted_at, null);
    assert.equal(r.metadata.http_status, 200);
    assert.equal(typeof r.metadata.restored_at, 'string');
    for (const k of FORBIDDEN_CP_META) assert.equal(k in r.metadata, false, `Self-healed ${r.username} metadata must omit ${k}`);
  }
}

async function proveNegativeChecksAndWriteGuards(tx) {
  // 1. chk_cp_profile_status
  await assertSavepoint23514(tx, 'sp_chk_cp_status', async (sp) => {
    await sp`INSERT INTO public.competitor_profiles (username, profile_status) VALUES ('pw4_bad_status', '2d ago');`;
  }, 'chk_cp_profile_status');

  // 2. chk_cp_404_deleted_sync
  await assertSavepoint23514(tx, 'sp_chk_cp_404_sync', async (sp) => {
    await sp`INSERT INTO public.competitor_profiles (username, profile_status, deleted_at) VALUES ('pw4_bad_404', 'removed_404', NULL);`;
  }, 'chk_cp_404_deleted_sync');

  // 3. chk_cp_no_mirror_meta (all 4 forbidden mirror keys)
  for (const [idx, badKey] of FORBIDDEN_CP_META.entries()) {
    await assertSavepoint23514(tx, `sp_chk_cp_mirror_${idx}`, async (sp) => {
      await sp`
        INSERT INTO public.competitor_profiles (username, metadata)
        VALUES (${`pw4_mirror_${idx}`}, ${jsonbParam(sp, { [badKey]: 'x' })});
      `;
    }, 'chk_cp_no_mirror_meta');
  }

  // 4. chk_ump_image_sig_hex32
  await assertSavepoint23514(tx, 'sp_chk_ump_sig', async (sp) => {
    await sp`
      INSERT INTO public.universal_master_pins (pin_id, image_signature, clean_domain, is_linkless)
      VALUES ('990000000001', 'NOT_VALID_HEX32', NULL, TRUE);
    `;
  }, 'chk_ump_image_sig_hex32');

  // 5. chk_pit_mapped_id (provide NOT NULL expires_at so PG16 reaches CHECK and raises 23514, not 23502)
  await assertSavepoint23514(tx, 'sp_chk_pit_mapped', async (sp) => {
    await sp`
      INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at)
      VALUES ('US', 'pw4-broken-mapped', TRUE, NULL, NOW() + INTERVAL '7 days');
    `;
  }, 'chk_pit_mapped_id');

  // Positive write-boundary guards succeed cleanly on real PG16 without 23514
  const upperSig = 'ABCDEF0123456789ABCDEF0123456789';
  await upsertMasterCatalogNonDestructiveTx(tx, [
    { pin_id: '990000000011', title: 'Upper Sig Pin', image_signature: upperSig },
    { pin_id: '990000000012', title: 'Invalid Sig Pin', image_signature: 'BAD_SIG' }
  ]);
  const umpRows = await tx`SELECT pin_id, image_signature FROM public.universal_master_pins WHERE pin_id IN ('990000000011', '990000000012') ORDER BY pin_id ASC;`;
  assert.deepEqual(umpRows.map((r) => [r.pin_id, r.image_signature]), [['990000000011', upperSig.toLowerCase()], ['990000000012', null]]);

  await setInterestTaxonomyCacheEntry(tx, 'pw4-guard-unmapped', { mapped: true, interest_id: null });
  const [pitRow] = await tx`SELECT mapped, interest_id FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = 'pw4-guard-unmapped';`;
  assert.deepEqual([pitRow.mapped, pitRow.interest_id], [false, null]);

  const ws = await createWs(tx, 'pw4-guards');
  const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name) VALUES (${ws.id}, 'PW4 Guards') RETURNING id;`;
  const kwRow = await ensureKeywordRow(tx, '  pw4 trimmed keyword  ', 25, ws.id);
  assert.equal(kwRow.keyword, 'pw4 trimmed keyword');
  assert.equal(await ensureKeywordRow(tx, '   ', 25, ws.id), null);

  await enrollCampaignTrackedPinsTx(tx, { folderId: folder.id, workspaceId: ws.id, pinIds: ['990000000011'], sourceType: 'bogus_source' });
  const [ctpRow] = await tx`SELECT source_type FROM public.campaign_tracked_pins WHERE folder_id = ${folder.id} AND pin_id = '990000000011';`;
  assert.equal(ctpRow.source_type, 'newborn');

  await persistSerpPromotedPinsTx(tx, {
    workspaceId: ws.id, keywordId: kwRow.id,
    authPromoted: [{ pin_id: 'not_numeric', image_signature: upperSig.toLowerCase(), slot: 1, title: 'Guarded Ad' }]
  });
  const [adRow] = await tx`SELECT pin_id, image_signature FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws.id} AND keyword_id = ${kwRow.id};`;
  assert.deepEqual([adRow.pin_id, adRow.image_signature], [null, upperSig.toLowerCase()]);
}

async function proveTrackAAndBClosures(tx) {
  const ws1 = await createWs(tx, 'pw4-ab-ws1');
  const ws2 = await createWs(tx, 'pw4-ab-ws2');
  const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name) VALUES (${ws1.id}, 'PW4 AB Campaign') RETURNING id;`;
  const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, category) VALUES ('pw4 sourdough starter', 'Food') RETURNING id, keyword;`;
  await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kw.id}, TRUE), (${ws2.id}, ${kw.id}, TRUE);`;
  await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws1.id}, ${kw.id}, TRUE);`;

  // (A1) Guest-only displaced Pin Dossier
  const guestPinId = '991000000001';
  const guestSig = '11112222333344445555666677778888';
  await tx`
    INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_linkless, image_signature, save_count, pin_status)
    VALUES (${guestPinId}, 'Guest Vault Loaf', 'pw4bake.example.com', FALSE, ${guestSig}, 420, 'live');
  `;
  await tx`
    INSERT INTO public.keyword_serp_positions (
      workspace_id, keyword_id, pin_id, rank_position, guest_rank_position,
      last_known_rank, last_known_guest_rank, best_guest_rank, is_displaced,
      guest_seen_count, guest_first_seen_at, guest_last_seen_at, displaced_date
    ) VALUES (
      ${ws1.id}, ${kw.id}, ${guestPinId}, NULL, NULL,
      NULL, 7, 7, TRUE, 3, NOW() - INTERVAL '5 days', NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 day'
    );
  `;
  const dossier = await fetchUniversalPinDossier({ sql: tx, pinId: guestPinId, workspaceId: ws1.id, bypassCache: true });
  assert.equal(dossier.success, true);
  assert.equal(dossier.dual_serp.best_auth_rank, null, 'Guest-only displaced pin must have null best_auth_rank');
  assert.equal(dossier.dual_serp.best_guest_rank, 7);
  const rk = dossier.dual_serp.ranking_keywords.find((k) => Number(k.keyword_id) === Number(kw.id));
  assert.ok(rk);
  assert.deepEqual([rk.last_known_rank, rk.last_known_guest_rank, rk.displaced_origin], [null, 7, 'guest_only']);

  // (A2) 14d-vs-95d stranded sig: history promotion (45d old row with NO unresolved table entry)
  const promoPinId = '991000000002';
  const promoSig = 'aaaa1111bbbb2222cccc3333dddd4444';
  await tx`
    INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_linkless, image_signature, save_count, pin_status)
    VALUES (${promoPinId}, 'Aged Stranded Pin', NULL, TRUE, ${promoSig}, 150, 'live');
  `;
  await tx`
    INSERT INTO public.keyword_serp_daily_history (
      workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank, recorded_at
    ) VALUES (
      ${ws1.id}, ${kw.id}, (NOW() AT TIME ZONE 'UTC')::date - 45, ${`sig:${promoSig}`}, NULL, ${promoSig}, NULL, 4, NOW() - INTERVAL '45 days'
    );
  `;
  await promoteUnresolvedGuestPinsBatch(tx, [{ pin_id: promoPinId, image_signature: promoSig, save_count: 150, is_hydrated: true }]);
  const histAfter = await tx`
    SELECT entity_key, pin_id, guest_rank FROM public.keyword_serp_daily_history
    WHERE workspace_id = ${ws1.id} AND keyword_id = ${kw.id} AND recorded_date = (NOW() AT TIME ZONE 'UTC')::date - 45;
  `;
  assert.equal(histAfter.length, 1);
  assert.deepEqual([histAfter[0].entity_key, histAfter[0].pin_id, Number(histAfter[0].guest_rank)], [promoPinId, promoPinId, 4]);

  // (B1) Promoted Ads single-pass has_domain_dossier + has_creator_studio
  const [bizCp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('pw4_owned_biz', 'Owned Biz', 'active') RETURNING id;`;
  const [persCp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('pw4_pers_adv', 'Personal Adv', 'personal') RETURNING id;`;
  await tx`
    INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active)
    VALUES (${folder.id}, ${ws1.id}, ${bizCp.id}, TRUE), (${folder.id}, ${ws1.id}, ${persCp.id}, TRUE);
  `;
  await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws1.id}, 'pw4owned.example.com');`;
  await persistSerpPromotedPinsTx(tx, {
    workspaceId: ws1.id, keywordId: kw.id,
    authPromoted: [
      { pin_id: '991000000010', image_signature: '1234567890abcdef1234567890abcdef', slot: 1, title: 'Owned Ad', promoter_username: 'pw4_owned_biz', domain: 'pw4owned.example.com', clean_domain: 'pw4owned.example.com' },
      { pin_id: '991000000011', image_signature: 'fedcba0987654321fedcba0987654321', slot: 2, title: 'External Ad', promoter_username: 'pw4_pers_adv', domain: 'pw4unowned.example.com', clean_domain: 'pw4unowned.example.com' }
    ]
  });
  const folderAds = await listFolderPromotedPins(tx, folder.id, { workspaceId: ws1.id });
  const kwAds = await listKeywordPromotedPins(tx, kw.id, { workspaceId: ws1.id, folderId: folder.id });
  for (const list of [folderAds.promoted_pins, kwAds.promoted_pins]) {
    const ownedAd = list.find((a) => a.promoter_username === 'pw4_owned_biz');
    const extAd = list.find((a) => a.promoter_username === 'pw4_pers_adv');
    assert.deepEqual([ownedAd.has_domain_dossier, ownedAd.has_creator_studio], [true, true]);
    assert.deepEqual([extAd.has_domain_dossier, extAd.has_creator_studio], [false, false]);
  }

  // (B2) Popular Pins cross-workspace has_dossier isolation
  const popPinId = '991000000020';
  const popSig = '55556666777788889999aaaabbbbcccc';
  const popImgUrl = `https://i.pinimg.com/736x/55/55/66/${popSig}.jpg`;
  await tx`
    INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_linkless, image_signature, save_count, pin_status)
    VALUES (${popPinId}, 'WS1 Owned Popular Pin', NULL, TRUE, ${popSig}, 900, 'live');
  `;
  await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws1.id}, 'pin', ${popPinId});`;
  await syncPopularPinsHistory(tx, { keywordId: kw.id, term: kw.keyword, country: 'US', collageImages: [popImgUrl], workspaceId: ws1.id });
  const popWs1 = await loadKeywordPopularPinsHistory(tx, { keywordId: kw.id, country: 'US', term: kw.keyword, workspaceId: ws1.id });
  const popWs2 = await loadKeywordPopularPinsHistory(tx, { keywordId: kw.id, country: 'US', term: kw.keyword, workspaceId: ws2.id });
  assert.deepEqual([popWs1[0].has_dossier, popWs1[0].link], [true, `/pin/${popPinId}`]);
  assert.deepEqual([popWs2[0].has_dossier, popWs2[0].link], [false, `https://www.pinterest.com/pin/${popPinId}/`]);
}

async function proveTrackCDAndEClosures(tx) {
  const ws = await createWs(tx, 'pw4-cde');
  const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name) VALUES (${ws.id}, 'PW4 CDE Campaign') RETURNING id;`;

  // (C+D) Unified 3-strike personal churn unlinks folder_competitor_items across BOTH app layer & fleet layer while keeping tombstone rows
  const [cpApp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('pw4_churn_app', 'App Churn', 'active') RETURNING id;`;
  const [cpFleet] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status, dead_strike_count, dead_strike_last_date) VALUES ('pw4_churn_fleet', 'Fleet Churn', 'active', 2, (NOW() AT TIME ZONE 'UTC')::date - 1) RETURNING id;`;
  await tx`
    INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active)
    VALUES (${folder.id}, ${ws.id}, ${cpApp.id}, TRUE), (${folder.id}, ${ws.id}, ${cpFleet.id}, TRUE);
  `;
  const personalRes = { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 50, total_boards: 4 };
  const appStrike1 = await syncCompetitorProfile(tx, 'pw4_churn_app', '', { fetchUserResource: async () => personalRes });
  assert.deepEqual([appStrike1.strike_recorded, appStrike1.is_personal_account, appStrike1.profile_status, appStrike1.reason], [true, false, 'active', 'DEAD_STRIKE_RECORDED']);
  const [s1Cache] = await tx`SELECT COUNT(*)::int AS cnt FROM public.trends_cache WHERE cache_kind = 'creator_non_business' AND filter_key = 'pw4_churn_app';`;
  assert.equal(s1Cache.cnt, 0, 'App-layer Strike 1 personal probe must write 0 30d trends_cache rows');
  await tx`UPDATE public.competitor_profiles SET dead_strike_count = 2, dead_strike_last_date = (NOW() AT TIME ZONE 'UTC')::date - 1 WHERE id = ${cpApp.id};`;
  const appStrike3 = await syncCompetitorProfile(tx, 'pw4_churn_app', '', { fetchUserResource: async () => personalRes });
  assert.deepEqual([appStrike3.is_personal_account, appStrike3.profile_status, appStrike3.reason], [true, 'personal', 'PERSONAL_ACCOUNT_NOT_ELIGIBLE']);
  const fleetChurnRes = await markExistingCreatorsPersonalChurn(tx, [cpFleet.id]);
  assert.deepEqual([fleetChurnRes.churned_count, fleetChurnRes.unlinked_count, fleetChurnRes.deactivated_pins_count, fleetChurnRes.paused_watchlist_count], [1, 1, 0, 0]);
  const churnedProfiles = await tx`
    SELECT username, profile_status, deleted_at FROM public.competitor_profiles WHERE id IN (${cpApp.id}, ${cpFleet.id}) ORDER BY username ASC;
  `;
  assert.deepEqual(
    churnedProfiles.map((r) => [r.username, r.profile_status, r.deleted_at]),
    [['pw4_churn_app', 'personal', null], ['pw4_churn_fleet', 'personal', null]]
  );
  const remainingLinks = await tx`SELECT id FROM public.folder_competitor_items WHERE competitor_id IN (${cpApp.id}, ${cpFleet.id});`;
  assert.equal(remainingLinks.length, 0, 'Personal churn must unlink folder_competitor_items on both app & fleet paths');

  // (E1) 45-table lock, zero auth_lease_* columns, parallel >1200 telemetry & Cookie Pool cooldown hygiene
  const [tblCnt] = await tx`SELECT COUNT(*)::int AS cnt FROM pg_tables WHERE schemaname = 'public';`;
  assert.equal(Number(tblCnt.cnt), EXPECTED_V6_BASE_TABLE_COUNT, `Expected strictly ${EXPECTED_V6_BASE_TABLE_COUNT} public base tables`);
  const leaseCols = await tx`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'workspace_settings' AND column_name LIKE 'auth_lease_%';
  `;
  assert.equal(leaseCols.length, 0, 'workspace_settings must contain zero auth_lease_* columns');
  const saved = await saveWorkspaceCookie(tx, ws.id, 'csrftoken=pw4test123; _pinterest_sess=abc9876543210', { env: { COOKIE_ENCRYPTION_KEY: TEST_COOKIE_KEY_HEX } });
  const cookieId = saved.cookie?.id;
  assert.ok(cookieId > 0, 'saveWorkspaceCookie must return inserted pool cookie id');
  assert.equal(await flushAuthTelemetryDelta(tx, ws.id, { cookieId, requests: 1250 }), 1250);
  const [telRow] = await tx`SELECT auth_daily_requests FROM public.workspace_cookie_pool WHERE id = ${cookieId};`;
  assert.equal(Number(telRow.auth_daily_requests), 1250, 'Parallel Zone-A daily counter must exceed legacy 1200 cap cleanly');

  await tx`
    UPDATE public.workspace_cookie_pool
    SET auth_cooldown_until = NOW() + INTERVAL '45 minutes'
    WHERE id = ${cookieId};
  `;
  const saved2 = await saveWorkspaceCookie(tx, ws.id, 'csrftoken=pw4test456; _pinterest_sess=xyz1234567890', { env: { COOKIE_ENCRYPTION_KEY: TEST_COOKIE_KEY_HEX } });
  assert.deepEqual([saved2.zone_a_guard.cooldown_until, saved2.zone_a_guard.is_cooling_down, saved2.zone_a_guard.parallel_mode, saved2.zone_a_guard.healthy_count, saved2.zone_a_guard.cooling_count], [null, false, true, 1, 1]);
  assert.equal('daily_cap' in saved2.zone_a_guard || 'lease_active' in saved2.zone_a_guard, false);

  const cleared = await clearWorkspaceCookie(tx, ws.id);
  assert.deepEqual([cleared.zone_a_guard.cooldown_until, cleared.zone_a_guard.is_cooling_down, cleared.zone_a_guard.parallel_mode, cleared.zone_a_guard.pool_size], [null, false, true, 0]);
  assert.equal('daily_cap' in cleared.zone_a_guard || 'lease_active' in cleared.zone_a_guard, false);
  const [afterClear] = await tx`SELECT COUNT(*)::int AS cnt FROM public.workspace_cookie_pool WHERE workspace_id = ${ws.id};`;
  assert.equal(Number(afterClear.cnt), 0);

  // (E2) WS1 === WSN symmetry: 5-key pin_graph_rules, retired micro-knobs absent
  const ws1Settings = await getWorkspaceSettings(tx, 1);
  const freshSettings = await getWorkspaceSettings(tx, ws.id);
  for (const s of [ws1Settings, freshSettings]) {
    assert.deepEqual(Object.keys(s.pin_graph_rules).sort(), ['engine_mode', 'linkless_only', 'max_pin_age_days', 'min_repins', 'min_saves']);
    assert.equal(s.taxonomy_refresh_days, 7);
    assert.equal(s.taxonomy_scope_include_related, true);
    assert.equal('default_capsule_mode' in s || 'taxonomy_annotation_cooldown_days' in s, false);
    assert.equal('taxonomy_daily_harvest_limit' in s || 'taxonomy_interactive_sync_limit' in s, false);
  }

  // (E3) PR-12: retired watchlist_pins_auto_related_enabled omitted from settings & rejected 400
  for (const s of [ws1Settings, freshSettings]) {
    assert.equal('watchlist_pins_auto_related_enabled' in s, false);
  }
  await assert.rejects(
    () => updateWorkspaceSettings(tx, ws.id, { watchlist_pins_auto_related_enabled: true }),
    (err) => err?.status === 400
  );
}

export async function runPostWave4AuditClosuresPg16Tests(sql) {
  await withRolledBackTx(sql, async (tx) => {
    await proveFleetSinksMonotonicAndHotNoop(tx);
    await proveNegativeChecksAndWriteGuards(tx);
    await proveTrackAAndBClosures(tx);
    await proveTrackCDAndEClosures(tx);
  });
}
