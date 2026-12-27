/**
 * tests/pg16/helpers/wave1-serp-overview-promoted-pg16-tests.mjs
 *
 * Comprehensive Live PG16 Integration Proof Suite for Wave 1 (`<= 490 NL`, 0 `node:fs`):
 *  1. Migration 011 fresh + `--force` replay (`12` migrations), `pit -> tracked_keywords` backfill
 *     (`mapped=TRUE` non-clobbering & `mapped=FALSE`), `'grace'` generated column, constraints & default FALSE.
 *  2. 2-UTC-Day Dual-SERP Hysteresis (same-day slot vacate `missed=0` + unpoisoned `prev_rank_position`,
 *     Day D+1 `missed=1` `'grace'` + Zero-Limbo parity across all 6 surfaces incl. `ksgu -> ksp` promotion
 *     without `23514`, Day D+2 `missed=2` Vault + opposite-side hold guard, 404/410 & ignored bypass, `ksgu`).
 *  3. Stage 0 Dispatch Freshness Guard (`fetchActiveSerpKeywords` & `dispatchFolderPinPartitionMode`).
 *  4. Taxonomy SSOT (`finalizeTaxonomyHarvest` noop, Stage-0 hydrator, `listKeywords` & `getKeywordSERPComparison`).
 *  5. Campaign Overview Plan C parity + warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` (0 correlated SubPlans
 *     in `top_creators_agg` / `creator_kw_counts`, late materialization strictly after `LIMIT`/`paged_pins`).
 *  6. Promoted Ads Toggle, `POST /api/workspaces/retention/clear-promoted` reclamation + non-blocking
 *     post-commit `VACUUM (ANALYZE)`, sibling WS isolation, decoupled velocity/dossier, Option A & 0 1h churn.
 */

import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { evictAbsentSerpSideTx, evictAbsentGuestUnresolvedTx, tombstoneDisplacedPinsTx } from '../../../src/modules/keywords/serp-eviction-ssot.mjs';
import { persistSerpTransaction } from '../../../src/modules/keywords/serp-crawler-post.mjs';
import { persistSerpPromotedPinsTx, listFolderPromotedPins } from '../../../src/modules/keywords/serp-promoted-store.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../../../src/modules/pins/batch-writer-joins.mjs';
import { buildCampaignPinMembershipUnionSql } from '../../../src/modules/workspaces/campaign-scope-sql.mjs';
import { queryWorkspaceAnchoredActiveSerpPins } from '../../../src/modules/keywords/serp-dossier-queries.mjs';
import { consolidateFolderCluster } from '../../../scripts/lib/keyword-fleet-consolidate-modes.mjs';
import { removeCampaignTrackedPin } from '../../../src/modules/keywords/campaign-tracking-dismiss.mjs';
import { fetchCreatorPinsFacetsAndTotals } from '../../../src/modules/creators/creator-pins-list-facets.mjs';
import { syncPinAcrossAllFourPillars } from '../../../src/modules/pins/four-pillar-sync.mjs';
import { queryAutocompletePins } from '../../../src/modules/search/autocomplete-queries.mjs';
import { normalizeAutocompleteQuery } from '../../../src/modules/search/autocomplete-service.mjs';
import { fetchActiveSerpKeywords } from '../../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { dispatchFolderPinPartitionMode } from '../../../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { finalizeTaxonomyHarvest } from '../../../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { hydrateStage0TaxonomyBatch } from '../../../src/modules/newborn/stage0-taxonomy-hydrator.mjs';
import { listKeywords, getKeywordSERPComparison } from '../../../src/modules/keywords/serp-dossier-service.mjs';
import { queryAggregatedFolderPins } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../../../src/modules/workspaces/workspace-velocity-sql.mjs';
import { makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';
import { measurePg16CpuScale, createExplainRecorder, runWarmedCapturedExplain, assertExplainPerfLock } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave1_rollback__');
async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); }
  catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}
async function createWs(db, slug) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`W1 ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}
function addUtcDays(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}
function collectPlanDiagnostics(root) {
  const cteNames = new Set();
  const correlatedSubPlans = [];
  const walk = (n, parentCte = null) => {
    if (!n || typeof n !== 'object') return;
    const subName = typeof n['Subplan Name'] === 'string' ? n['Subplan Name'] : null;
    const activeCte = subName && subName.startsWith('CTE ') ? subName : parentCte;
    if (subName && subName.startsWith('CTE ')) cteNames.add(subName);
    if (n['Parent Relationship'] === 'SubPlan' && subName && /^SubPlan \d+/.test(subName)) {
      correlatedSubPlans.push({ parentCte: activeCte, subName, nodeType: n['Node Type'] });
    }
    if (Array.isArray(n.Plans)) for (const c of n.Plans) walk(c, activeCte);
  };
  walk(root);
  return { cteNames: [...cteNames], correlatedSubPlans };
}

async function proveMigration011AndBackfill(sql) {
  assert.ok(CANONICAL_V6_MIGRATIONS.length >= 12);
  const expectedMigs = CANONICAL_V6_MIGRATIONS.length;
  assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '011'), { version: '011', name: 'serp_hysteresis_and_promoted_toggle' });
  const suf = Date.now().toString(36);
  const wid = await createWs(sql, `m011-${suf}`);
  const [kwMapped, kwKeep, kwUnmapped] = [`w1 mapped ${suf}`, `w1 keep ${suf}`, `w1 unmapped ${suf}`];
  const slugs = [kwMapped, kwKeep, kwUnmapped].map((k) => k.replace(/\s+/g, '-'));
  try {
    const [wsRow] = await sql`SELECT capture_promoted_ads FROM public.workspace_settings WHERE workspace_id = ${wid};`;
    assert.equal(wsRow.capture_promoted_ads, false, 'workspace_settings.capture_promoted_ads must default FALSE');

    const [k1, k2, k3] = await sql`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword, interest_id, search_volume, seo_breadcrumbs, taxonomy_checked_at) VALUES
        (${kwMapped}, ${slugs[0]}, NULL, NULL, '[]'::jsonb, NULL),
        (${kwKeep}, ${slugs[1]}, '777001', 99999, ${jsonbParam(sql, [{ name: 'Existing Root' }])}, NULL),
        (${kwUnmapped}, ${slugs[2]}, NULL, NULL, '[]'::jsonb, NULL)
      RETURNING id;
    `;
    await sql`
      INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, name, search_volume, has_explicit_volume, breadcrumbs, updated_at, expires_at) VALUES
        ('US', ${slugs[0]}, TRUE, '888001', 'W1 Mapped', 42000, TRUE, ${jsonbParam(sql, [{ name: 'Home' }, { name: 'Decor' }])}, NOW(), NOW() + INTERVAL '30 days'),
        ('US', ${slugs[1]}, TRUE, '888002', 'W1 Keep', 11111, TRUE, ${jsonbParam(sql, [{ name: 'Other' }])}, NOW(), NOW() + INTERVAL '30 days'),
        ('US', ${slugs[2]}, FALSE, NULL, NULL, NULL, FALSE, '[]'::jsonb, NOW(), NOW() + INTERVAL '30 days');
    `;

    const [f1, f2, noop] = [
      await runMigrations({ sqlClient: sql, force: true }),
      await runMigrations({ sqlClient: sql, force: true }),
      await runMigrations({ sqlClient: sql })
    ];
    assert.deepEqual([f1.applied, f2.applied, noop.applied, noop.skipped], [expectedMigs, expectedMigs, 0, expectedMigs]);

    const afterTk = await sql`
      SELECT id, interest_id, search_volume, seo_breadcrumbs, taxonomy_checked_at
      FROM public.tracked_keywords WHERE id = ANY(${[k1.id, k2.id, k3.id]}::int[]) ORDER BY id ASC;
    `;
    assert.deepEqual([afterTk[0].interest_id, Number(afterTk[0].search_volume), afterTk[0].seo_breadcrumbs.length, Boolean(afterTk[0].taxonomy_checked_at)], ['888001', 42000, 2, true]);
    assert.deepEqual([afterTk[1].interest_id, Number(afterTk[1].search_volume), afterTk[1].seo_breadcrumbs[0].name, Boolean(afterTk[1].taxonomy_checked_at)], ['777001', 99999, 'Existing Root', true]);
    assert.deepEqual([afterTk[2].interest_id, afterTk[2].search_volume, Boolean(afterTk[2].taxonomy_checked_at)], [null, null, true]);

    await withRolledBackTx(sql, async (tx) => {
      const pGrace = '991100000000000001';
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, pin_status) VALUES (${pGrace}, 'Grace Pin', 'live');`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${k1.id}, TRUE);`;
      const [gRow] = await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, missed_auth_days, auth_last_miss_date, is_displaced)
        VALUES (${wid}, ${k1.id}, ${pGrace}, NULL, NULL, 3, 1, CURRENT_DATE, FALSE) RETURNING serp_presence;
      `;
      assert.equal(gRow.serp_presence, 'grace');

      await tx.unsafe('SAVEPOINT sp_bad_active;');
      let err23514 = null;
      try {
        await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) VALUES (${wid}, ${k2.id}, ${pGrace}, NULL, NULL, FALSE);`;
      } catch (e) { err23514 = e; }
      await tx.unsafe('ROLLBACK TO SAVEPOINT sp_bad_active; RELEASE SAVEPOINT sp_bad_active;');
      assert.equal(err23514?.code, '23514');

      await tx.unsafe('SAVEPOINT sp_bad_ksgu;');
      let ksguErr = null;
      try {
        await tx`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, missed_guest_days) VALUES (${wid}, ${k1.id}, ${'f'.repeat(32)}, -1);`;
      } catch (e) { ksguErr = e; }
      await tx.unsafe('ROLLBACK TO SAVEPOINT sp_bad_ksgu; RELEASE SAVEPOINT sp_bad_ksgu;');
      assert.equal(ksguErr?.code, '23514');
    });
  } finally {
    await sql`DELETE FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = ANY(${slugs}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.tracked_keywords WHERE canonical_keyword = ANY(${slugs}::text[]);`.catch(() => {});
    await sql`DELETE FROM public.workspaces WHERE id = ${wid};`.catch(() => {});
    invalidateWorkspaceCaches(wid);
  }
}

async function proveDualSerpHysteresisAndZeroLimboParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `hyst-${suf}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'W1 Hyst Camp', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`w1 hyst kw ${suf}`}, ${`w1-hyst-kw-${suf}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, crawl_lease_token, crawl_lease_until) VALUES (${wid}, ${kw.id}, TRUE, '00000000-0000-4000-8000-000000000211'::uuid, NOW() + INTERVAL '5 minutes');`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kw.id}, TRUE);`;

    const [pAuth, pSwap, pDual, pTomb, pIgn, pPromo] = [
      '991110000000000001', '991110000000000002', '991110000000000003',
      '991110000000000004', '991110000000000005', '991110000000000006'
    ];
    const [sigPromo, sigKsgu] = ['e'.repeat(32), 'd'.repeat(32)];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, save_count, daily_save_velocity, is_hydrated, pin_status, deleted_at, image_signature) VALUES
        (${pAuth}, 'Hyst Auth Pin', 'hyst.example', 'hyst_creator', 500, 12, TRUE, 'live', NULL, ${'1'.repeat(32)}),
        (${pSwap}, 'Hyst Swap Pin', 'hyst.example', NULL, 400, 10, TRUE, 'live', NULL, ${'2'.repeat(32)}),
        (${pDual}, 'Hyst Dual Pin', 'hyst.example', NULL, 450, 11, TRUE, 'live', NULL, ${'3'.repeat(32)}),
        (${pTomb}, 'Hyst Tomb Pin', 'hyst.example', NULL, 300, 5, TRUE, 'archived_404', NOW(), ${'4'.repeat(32)}),
        (${pIgn}, 'Hyst Ign Pin', 'hyst.example', NULL, 300, 5, TRUE, 'live', NULL, ${'5'.repeat(32)}),
        (${pPromo}, 'Hyst Promo Pin', 'hyst.example', NULL, 600, 15, TRUE, 'live', NULL, ${sigPromo});
    `;
    const day0 = (await tx`SELECT (NOW() AT TIME ZONE 'UTC')::date::text AS d;`)[0].d;
    const [day1, day2] = [addUtcDays(day0, 1), addUtcDays(day0, 2)];

    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, prev_rank_position, last_known_rank, auth_last_seen_at, guest_rank_position, last_known_guest_rank, guest_last_seen_at, is_displaced, crawled_at) VALUES
        (${wid}, ${kw.id}, ${pAuth}, 1, 5, 1, NOW(), NULL, NULL, NULL, FALSE, NOW()),
        (${wid}, ${kw.id}, ${pDual}, 2, NULL, 2, NOW(), 2, 2, NOW(), FALSE, NOW()),
        (${wid}, ${kw.id}, ${pTomb}, 3, NULL, 3, NOW(), NULL, NULL, NULL, FALSE, NOW()),
        (${wid}, ${kw.id}, ${pIgn}, 4, NULL, 4, NOW(), NULL, NULL, NULL, FALSE, NOW());
    `;
    await tx`INSERT INTO public.keyword_ignored_pins (workspace_id, keyword_id, pin_id) VALUES (${wid}, ${kw.id}, ${pIgn});`;

    // Same-UTC-day re-upsert of pAuth (rank 1 -> 2) preserves prev_rank_position=5 & instant-bypasses pTomb/pIgn
    await persistSerpTransaction(tx, {
      kid: kw.id, effectiveWorkspaceId: wid, keywordRow: { id: kw.id, keyword: `w1 hyst kw ${suf}` },
      authPassRan: true, guestPassRan: false, skipTopEnrich: true,
      preparedPins: [{ pin_id: pAuth, rank_position: 2, image_signature: '1'.repeat(32) }, { pin_id: pDual, rank_position: 1, image_signature: '3'.repeat(32) }],
      hubSerpPayload: [{ pin_id: pAuth, rank_position: 2 }, { pin_id: pDual, rank_position: 1 }],
      effectiveToken: '00000000-0000-4000-8000-000000000211', newbornCaptureEnabled: false, skipLeaseRelease: true
    });
    const [afterSameUp] = await tx`SELECT rank_position, prev_rank_position, is_displaced FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pAuth};`;
    assert.deepEqual([afterSameUp.rank_position, afterSameUp.prev_rank_position, afterSameUp.is_displaced], [2, 5, false]);

    const bypassRows = await tx`SELECT pin_id, is_displaced, serp_presence FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ANY(${[pTomb, pIgn]}::text[]) ORDER BY pin_id ASC;`;
    assert.deepEqual(bypassRows.map((r) => [r.pin_id, r.is_displaced, r.serp_presence]), [[pTomb, true, 'displaced'], [pIgn, true, 'displaced']]);

    // Day D same-UTC-day miss on pAuth: slot vacated (pSwap claims #2 without 23505), missed=0, grace, prev=5 unpoisoned
    await evictAbsentSerpSideTx(tx, { side: 'auth', workspaceId: wid, keywordId: kw.id, activePinIds: [pDual], todayUtcIso: day0 });
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, auth_last_seen_at, is_displaced) VALUES (${wid}, ${kw.id}, ${pSwap}, 2, 2, NOW(), FALSE);`;
    const [d0Auth] = await tx`SELECT rank_position, last_known_rank, missed_auth_days, serp_presence, is_displaced, prev_rank_position FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pAuth};`;
    assert.deepEqual([d0Auth.rank_position, d0Auth.last_known_rank, d0Auth.missed_auth_days, d0Auth.serp_presence, d0Auth.is_displaced, d0Auth.prev_rank_position], [null, 2, 0, 'grace', false, 5]);

    // Day D+1 miss #1 -> missed_auth_days=1, grace + Zero-Limbo parity across all 6 surfaces
    await evictAbsentSerpSideTx(tx, { side: 'auth', workspaceId: wid, keywordId: kw.id, activePinIds: [pSwap], todayUtcIso: day1 });
    const [d1Auth] = await tx`SELECT missed_auth_days, serp_presence, is_displaced FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pAuth};`;
    assert.deepEqual([d1Auth.missed_auth_days, d1Auth.serp_presence, d1Auth.is_displaced], [1, 'grace', false]);

    const unionSql = buildCampaignPinMembershipUnionSql(tx, { fid: folder.id, wid, surface: 'active_serp' });
    const campRows = await tx`SELECT pin_id, surface_name, serp_presence, displaced_rank FROM (${unionSql}) u WHERE pin_id = ${pAuth};`;
    assert.deepEqual(campRows.map((r) => [r.pin_id, r.surface_name, r.serp_presence, Number(r.displaced_rank)]), [[pAuth, 'active_serp', 'grace', 2]]);
    const dossierActive = await queryWorkspaceAnchoredActiveSerpPins(tx, { wid, kid: kw.id });
    assert.equal(dossierActive.find((r) => r.pin_id === pAuth)?.serp_presence, 'grace');
    const consOut = await consolidateFolderCluster(tx, folder.id, {}, wid);
    assert.ok(consOut.mdReport && consOut.skipped !== true);
    const dismRes = await removeCampaignTrackedPin(tx, { folderId: folder.id, workspaceId: wid, pinId: pAuth });
    assert.equal(dismRes.removed, 0, 'Grace pin must not be prematurely dismissed');
    const acPins = await queryAutocompletePins(tx, { wid, norm: normalizeAutocompleteQuery('Hyst Auth'), lim: 5 });
    assert.equal(acPins.some((r) => r.pin_id === pAuth), true);

    // Creator Studio facets & four-pillar-sync 'grace' parity (active_serp_total=1, vault_serp_total=0)
    const [hystCp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('hyst_creator', 'Hyst Creator', 'active') RETURNING id;`;
    await tx`INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, is_active) VALUES (${wid}, ${hystCp.id}, ${pAuth}, TRUE);`;
    const facets = await fetchCreatorPinsFacetsAndTotals(tx, { numericId: hystCp.id, normCreatorUser: 'hyst_creator', wid });
    assert.deepEqual([facets.unfilteredRow.active_serp_total, facets.unfilteredRow.vault_serp_total], [1, 0]);
    const syncRes = await syncPinAcrossAllFourPillars({ sql: tx, pinId: pAuth, workspaceId: wid, scrapedPin: { id: pAuth, title: 'Hyst Auth Pin', save_count: 540, is_hydrated: true }, fetchUniversalPinDossier: async () => ({ success: true }) });
    assert.equal(syncRes?.success, true);

    // Promote a 'grace' ksgu row into ksp without 23514 crash
    await tx`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, last_known_guest_rank, missed_guest_days, guest_last_miss_date, is_displaced, last_seen_at)
      VALUES (${wid}, ${kw.id}, ${sigPromo}, NULL, 6, 1, ${day1}::date, FALSE, NOW() - INTERVAL '1 day');
    `;
    await promoteUnresolvedGuestPinsBatch(tx, [{ pin_id: pPromo, image_signature: sigPromo }], { constraintsAlreadyDeferred: false });
    const [promoKsp] = await tx`SELECT serp_presence, is_displaced, missed_guest_days, last_known_guest_rank FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pPromo};`;
    assert.deepEqual([promoKsp.serp_presence, promoKsp.is_displaced, promoKsp.missed_guest_days, promoKsp.last_known_guest_rank], ['grace', false, 1, 6]);

    // Day D+2 miss #2 -> pAuth promotes to Vault with vacuum_opportunity_score; pDual waits until opposite Guest side >= 2
    await evictAbsentSerpSideTx(tx, { side: 'auth', workspaceId: wid, keywordId: kw.id, activePinIds: [pSwap], todayUtcIso: day2 });
    const [d2Auth] = await tx`SELECT missed_auth_days, serp_presence, is_displaced, vacuum_opportunity_score FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pAuth};`;
    assert.deepEqual([d2Auth.missed_auth_days, d2Auth.serp_presence, d2Auth.is_displaced, Number(d2Auth.vacuum_opportunity_score) >= 10], [2, 'displaced', true, true]);

    await evictAbsentSerpSideTx(tx, { side: 'guest', workspaceId: wid, keywordId: kw.id, activePinIds: [], todayUtcIso: day1 });
    const [d1Dual] = await tx`SELECT missed_auth_days, missed_guest_days, serp_presence, is_displaced FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pDual};`;
    assert.deepEqual([d1Dual.missed_auth_days, d1Dual.missed_guest_days, d1Dual.serp_presence, d1Dual.is_displaced], [2, 1, 'grace', false]);
    await evictAbsentSerpSideTx(tx, { side: 'guest', workspaceId: wid, keywordId: kw.id, activePinIds: [], todayUtcIso: day2 });
    const [d2Dual] = await tx`SELECT missed_guest_days, serp_presence, is_displaced, vacuum_opportunity_score FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pDual};`;
    assert.deepEqual([d2Dual.missed_guest_days, d2Dual.serp_presence, d2Dual.is_displaced, Number(d2Dual.vacuum_opportunity_score) >= 10], [2, 'displaced', true, true]);

    // 2-day hysteresis on keyword_serp_guest_unresolved + tombstoneDisplacedPinsTx instant bypass on 'grace' pPromo
    await tx`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, last_known_guest_rank, is_displaced, last_seen_at) VALUES (${wid}, ${kw.id}, ${sigKsgu}, 5, 5, FALSE, NOW());`;
    await evictAbsentGuestUnresolvedTx(tx, { workspaceId: wid, keywordId: kw.id, activeUnresolvedSigs: [], todayUtcIso: day0 });
    await evictAbsentGuestUnresolvedTx(tx, { workspaceId: wid, keywordId: kw.id, activeUnresolvedSigs: [], todayUtcIso: day1 });
    const [ksguD1] = await tx`SELECT guest_rank_position, missed_guest_days, is_displaced FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND image_signature = ${sigKsgu};`;
    assert.deepEqual([ksguD1.guest_rank_position, ksguD1.missed_guest_days, ksguD1.is_displaced], [null, 1, false]);
    await evictAbsentGuestUnresolvedTx(tx, { workspaceId: wid, keywordId: kw.id, activeUnresolvedSigs: [], todayUtcIso: day2 });
    const [ksguD2] = await tx`SELECT missed_guest_days, is_displaced FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND image_signature = ${sigKsgu};`;
    assert.deepEqual([ksguD2.missed_guest_days, ksguD2.is_displaced], [2, true]);

    await tx`UPDATE public.universal_master_pins SET pin_status = 'deleted_410', deleted_at = NOW() WHERE pin_id = ${pPromo};`;
    await tombstoneDisplacedPinsTx(tx, { workspaceId: wid, keywordId: kw.id, deletedPinIds: [pPromo] });
    const [tombPromo] = await tx`SELECT is_displaced, serp_presence FROM public.keyword_serp_positions WHERE workspace_id = ${wid} AND keyword_id = ${kw.id} AND pin_id = ${pPromo};`;
    assert.deepEqual([tombPromo.is_displaced, tombPromo.serp_presence], [true, 'displaced']);
  });
}

async function proveFreshnessGuardAndTaxonomySsot(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `fresh-${suf}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'W1 Fresh Camp', 'default') RETURNING id;`;
    const [kOk, kPartial, kPend, kYest] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
        (${`w1 ok ${suf}`}, ${`w1-ok-${suf}`}), (${`w1 partial ${suf}`}, ${`w1-partial-${suf}`}),
        (${`w1 pend ${suf}`}, ${`w1-pend-${suf}`}), (${`w1 yest ${suf}`}, ${`w1-yest-${suf}`})
      RETURNING id, keyword;
    `;
    await tx`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at, last_crawl_status) VALUES
        (${wid}, ${kOk.id}, TRUE, NOW(), 'ok'), (${wid}, ${kPartial.id}, TRUE, NOW(), 'partial'),
        (${wid}, ${kPend.id}, TRUE, NULL, 'pending'), (${wid}, ${kYest.id}, TRUE, NOW() - INTERVAL '2 days', 'ok');
    `;
    await tx`
      INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES
        (${folder.id}, ${wid}, ${kOk.id}, TRUE), (${folder.id}, ${wid}, ${kPartial.id}, TRUE),
        (${folder.id}, ${wid}, ${kPend.id}, TRUE), (${folder.id}, ${wid}, ${kYest.id}, TRUE);
    `;

    const dueNoForce = await fetchActiveSerpKeywords(tx, { workspaceId: wid, forceRefresh: false });
    assert.deepEqual(dueNoForce.map((r) => Number(r.id)).sort((a, b) => a - b), [Number(kPartial.id), Number(kPend.id), Number(kYest.id)].sort((a, b) => a - b));
    assert.equal((await fetchActiveSerpKeywords(tx, { workspaceId: wid, forceRefresh: true })).length, 4);

    const makeCtx = (forceRefresh) => ({
      rawFolderId: String(folder.id), workspaceId: wid, enableSerpHarvest: true, globalFallbackSerpPins: 25,
      intakeBatchId: '', runExpansionEnabled: false, commaKeywords: [], isSweepAll: true, explicitEnvSerpPins: null,
      maxCatalogInspect: 0, forceRefresh, env: {}, stepSummaryPath: '', ciRedact: false,
      emitEmptyOutputs: async () => {}, buildBoundedShardedTasks: () => []
    });
    const fNoForce = await dispatchFolderPinPartitionMode(tx, makeCtx(false));
    assert.deepEqual([fNoForce.manifestPayload.serpKeywordIds.includes(Number(kOk.id)), fNoForce.manifestPayload.serpKeywordIds.length], [false, 3]);
    assert.equal((await dispatchFolderPinPartitionMode(tx, makeCtx(true))).manifestPayload.serpKeywordIds.length, 4);

    await tx`
      INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, name, search_volume, has_explicit_volume, breadcrumbs, updated_at, expires_at) VALUES
        ('US', ${`w1-ok-${suf}`}, TRUE, '991001', 'W1 Ok', 31000, TRUE, ${jsonbParam(tx, [{ name: 'Craft' }, { name: 'W1 Ok' }])}, NOW(), NOW() + INTERVAL '30 days'),
        ('US', ${`w1-partial-${suf}`}, FALSE, NULL, NULL, NULL, FALSE, '[]'::jsonb, NOW(), NOW() + INTERVAL '30 days');
    `;
    const noopRes = await finalizeTaxonomyHarvest(tx, { slugs: [], mode: 'campaign_sync', workspaceId: wid, folderId: folder.id });
    assert.ok(noopRes.keywords_synced >= 2);

    await tx`UPDATE public.tracked_keywords SET interest_id = NULL, search_volume = NULL, taxonomy_checked_at = NULL WHERE id = ${kOk.id};`;
    await hydrateStage0TaxonomyBatch(tx, [kOk.keyword], { country: 'US' });
    const listed = await listKeywords(tx, { workspaceId: wid, folderId: folder.id, bypassCache: true });
    const byId = new Map(listed.map((r) => [Number(r.id), r]));
    assert.deepEqual([byId.get(Number(kOk.id)).taxonomy_status, Number(byId.get(Number(kOk.id)).search_volume)], ['mapped', 31000]);
    assert.deepEqual([byId.get(Number(kPartial.id)).taxonomy_status, byId.get(Number(kPend.id)).taxonomy_status], ['unmapped', 'pending']);

    const compOk = await getKeywordSERPComparison(tx, kOk.id, { workspaceId: wid, forceRefresh: true });
    assert.deepEqual([compOk.keyword.taxonomy_status, compOk.keyword.interest_id, compOk.keyword.search_volume], ['mapped', '991001', 31000]);
  });
}

async function proveOverviewPlanCParityAndExplain(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = Date.now().toString(36);
    const wid = await createWs(tx, `planc-${suf}`);
    invalidateWorkspaceCaches(wid);
    try {
      const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'W1 Plan C Camp', 'default') RETURNING id;`;
      const [kwA, kwB] = await tx`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES
          (${`linen lamp ${suf}`}, ${`linen-lamp-${suf}`}), (${`oak chair ${suf}`}, ${`oak-chair-${suf}`})
        RETURNING id, keyword;
      `;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kwA.id}, TRUE), (${wid}, ${kwB.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wid}, ${kwA.id}, TRUE), (${folder.id}, ${wid}, ${kwB.id}, TRUE);`;

      const [pGrace, pLinkless, pOverlap, pDom] = ['991120000000000001', '991120000000000002', '991120000000000003', '991120000000000004'];
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, is_linkless, creator_username, save_count, repin_count, daily_save_velocity, is_hydrated, pin_status, last_scraped_at) VALUES
          (${pGrace}, 'Grace Rank 1 Pin', 'shop1.example', 'shop1.example', FALSE, 'maker_alpha', 800, 80, 20, TRUE, 'live', NOW()),
          (${pLinkless}, 'Linkless Pin', NULL, '', TRUE, 'maker_beta', 150, 15, 5, TRUE, 'live', NOW()),
          (${pOverlap}, 'Overlap SERP+Newborn Pin', 'shop2.example', 'shop2.example', FALSE, 'maker_alpha', 1200, 120, 40, TRUE, 'live', NOW()),
          (${pDom}, 'Domain Pin', 'shop1.example', 'shop1.example', FALSE, 'maker_alpha', 600, 60, 12, TRUE, 'live', NOW());
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, missed_auth_days, auth_last_miss_date, is_displaced, first_seen_at) VALUES
          (${wid}, ${kwA.id}, ${pGrace}, NULL, 1, 1, CURRENT_DATE, FALSE, NOW() - INTERVAL '12 days'),
          (${wid}, ${kwA.id}, ${pOverlap}, 3, 3, 0, NULL, FALSE, NOW() - INTERVAL '8 days'),
          (${wid}, ${kwB.id}, ${pDom}, 5, 5, 0, NULL, FALSE, NOW() - INTERVAL '3 days'),
          (${wid}, ${kwB.id}, ${pLinkless}, 8, 8, 0, NULL, FALSE, NOW() - INTERVAL '2 days');
      `;
      await tx`
        INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, source_keyword_id, seed_query, stage, qualified, first_seen_at) VALUES
          (${wid}, ${folder.id}, ${pOverlap}, ${kwA.id}, ${kwA.keyword}, 'discovered', TRUE, NOW() - INTERVAL '8 days');
      `;
      await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.workspace_newborn_pins, public.keyword_folder_items, public.tracked_keywords;`;
      await tx`SET LOCAL jit = off;`;

      const { cpuScale } = await measurePg16CpuScale(tx);
      const ov = await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, sort: 'rank_asc', page: 1, pageSize: 10 });
      assert.equal(ov.top_creators.find((c) => c.username === 'maker_alpha')?.keywords_count, 2, 'Overlapping SERP+Newborn kw counts distinctly (2)');
      assert.equal(ov.all_pins[0].pin_id, pGrace, 'rank_asc honors grace last_known_rank=1');
      assert.deepEqual((await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, domain: '__linkless__', page: 1, pageSize: 10 })).all_pins.map((p) => p.pin_id), [pLinkless]);
      assert.deepEqual((await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, domain: 'shop1.example', page: 1, pageSize: 10 })).all_pins.map((p) => p.pin_id).sort(), [pGrace, pDom].sort());
      assert.deepEqual((await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, creator: 'maker_beta', page: 1, pageSize: 10 })).all_pins.map((p) => p.pin_id), [pLinkless]);
      assert.equal((await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, sort: 'linkless_first', page: 1, pageSize: 10 })).all_pins[0].pin_id, pLinkless);
      assert.equal((await calculateFolderCrossover(tx, folder.id, { workspaceId: wid, refresh: true, sort: 'folder_age_desc', page: 1, pageSize: 10 })).all_pins[0].pin_id, pGrace);

      const cap = [];
      await queryAggregatedFolderPins(createExplainRecorder(tx, cap), folder.id, wid, {
        queryOpts: { window: '24h', scope: 'all', sort: 'velocity_desc', page: 1, pageSize: 10, q: '', tags: [], tagMode: 'anchors', domain: '', creator: '' }
      });
      assert.equal(cap.length, 1);
      const exp = await runWarmedCapturedExplain(tx, cap[0], { warmup: 2, samples: 5 });
      assertExplainPerfLock(exp, { label: 'Wave1 Plan C Overview', cpuScale, maxBaseMs: 30 });
      const sortedMs = [...exp.runsMs].sort((a, b) => a - b);
      const medianMs = sortedMs[Math.floor(sortedMs.length / 2)];
      const diag = collectPlanDiagnostics(exp.bestPlan.Plan);
      const creatorSubPlans = diag.correlatedSubPlans.filter((s) => s.parentCte === 'CTE top_creators_agg' || s.parentCte === 'CTE campaign_summary');
      assert.equal(creatorSubPlans.length, 0, `top_creators_agg/campaign_summary must have 0 correlated SubPlans, got ${JSON.stringify(creatorSubPlans)}`);
      assert.equal(diag.cteNames.includes('CTE paged_pins'), true, `Plan C must materialize paged_pins LIMIT before enrichment, got ${JSON.stringify(diag.cteNames)}`);
      console.log(`[WAVE1-PG16-EXPLAIN] overview_plan_c: medianMs=${medianMs.toFixed(3)}ms minMs=${exp.minMs.toFixed(3)}ms cpuScale=${cpuScale.toFixed(2)} bufs=${exp.analysis.totalSharedBlocks} creatorSubPlans=${creatorSubPlans.length} totalSubPlans=${diag.correlatedSubPlans.length} ctes=${diag.cteNames.join(',')}`);
    } finally {
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function provePromotedClearDecouplingAndOptionA(sql) {
  const suf = Date.now().toString(36);
  const [ws1, ws2] = [await createWs(sql, `pr-ws1-${suf}`), await createWs(sql, `pr-ws2-${suf}`)];
  const pinPromOnly = '991130000000000001';
  const createdKwIds = [];
  try {
    const [f1] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'W1 Prom F1', 'default') RETURNING id;`;
    const [f2] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws2}, 'W1 Prom F2', 'default') RETURNING id;`;
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, is_hydrated, pin_status) VALUES (${pinPromOnly}, 'Promoted Only Pin', 'adshop.example', 500, TRUE, 'live');`;

    const kwRows = await sql`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      SELECT ${`w1 prom kw ${suf} `} || LPAD(g::text, 2, '0'), ${`w1-prom-kw-${suf}-`} || LPAD(g::text, 2, '0')
      FROM generate_series(1, 15) AS g RETURNING id, keyword;
    `;
    for (const r of kwRows) createdKwIds.push(Number(r.id));
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) SELECT ${ws1}, id, TRUE FROM UNNEST(${createdKwIds}::int[]) AS t(id);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) SELECT ${f1.id}, ${ws1}, id, TRUE FROM UNNEST(${createdKwIds}::int[]) AS t(id);`;
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws2}, ${createdKwIds[0]}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f2.id}, ${ws2}, ${createdKwIds[0]}, TRUE);`;

    for (let i = 0; i < kwRows.length; i++) {
      await sql`
        INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, best_slot, ad_seen_count, is_active_latest, advertiser_name, title, clean_domain, destination_url)
        VALUES (${ws1}, ${kwRows[i].id}, ${pinPromOnly}, ${pinPromOnly}, 1, ${i === 0 ? 7 : 2}, TRUE, 'AdShop', 'Promo Creative', 'adshop.example', 'https://adshop.example/p?sku=1&utm_source=pin');
      `;
    }
    await persistSerpPromotedPinsTx(sql, {
      workspaceId: ws2, keywordId: createdKwIds[0],
      authPromoted: [{ pin_id: pinPromOnly, slot: 2, advertiser_name: 'WS2 AdShop' }], deactivateUnseen: false
    });
    await sql`INSERT INTO public.folder_summary_stats (workspace_id, folder_id, promoted_ads_count, dirty_version) VALUES (${ws1}, ${f1.id}, 15, 1), (${ws2}, ${f2.id}, 1, 1) ON CONFLICT (workspace_id, folder_id) DO UPDATE SET promoted_ads_count = EXCLUDED.promoted_ads_count;`;

    // 1. Decoupled velocity anchors (0 rows for promoted-only pin)
    const anchorsFrag = buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid: ws1, pinIdsCteName: 't_pins' });
    const ancRows = await sql`WITH t_pins AS (SELECT ${pinPromOnly}::text AS pin_id), ${anchorsFrag} SELECT * FROM ws_pin_anchors;`;
    assert.equal(ancRows.length, 0);

    // 2. Option A hygiene: MAX(ad_seen_count)=7, matched_keywords_count=15, [1:12] wire cap, 15th kw searchable, has_dossier=FALSE
    const listAll = await listFolderPromotedPins(sql, f1.id, { workspaceId: ws1, bypassCache: true });
    assert.equal(listAll.promoted_pins.length, 1);
    const ad = listAll.promoted_pins[0];
    assert.deepEqual([ad.has_dossier, ad.internal_pin_href, ad.ad_seen_count, ad.matched_keywords_count, ad.matched_keywords.length, ad.destination_url], [false, null, 7, 15, 12, 'https://adshop.example/p?sku=1']);
    const listKw15 = await listFolderPromotedPins(sql, f1.id, { workspaceId: ws1, keyword: kwRows[14].keyword, bypassCache: true });
    assert.equal(listKw15.promoted_pins.length, 1);

    // 3. Zero hourly write churn on unchanged same-day sighting (ctid & updated_at unchanged)
    const [beforeUpd] = await sql`SELECT ctid::text AS ctid, updated_at FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws2} AND keyword_id = ${createdKwIds[0]} AND ad_identity_key = ${pinPromOnly};`;
    await persistSerpPromotedPinsTx(sql, {
      workspaceId: ws2, keywordId: createdKwIds[0],
      authPromoted: [{ pin_id: pinPromOnly, slot: 2, advertiser_name: 'WS2 AdShop' }], deactivateUnseen: false
    });
    const [afterUpd] = await sql`SELECT ctid::text AS ctid, updated_at FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws2} AND keyword_id = ${createdKwIds[0]} AND ad_identity_key = ${pinPromOnly};`;
    assert.deepEqual([afterUpd.ctid, new Date(afterUpd.updated_at).getTime()], [beforeUpd.ctid, new Date(beforeUpd.updated_at).getTime()]);

    // 4. POST /api/workspaces/retention/clear-promoted on WS1 (dedicated pool so app.close() leaves shared sql open)
    const [preVer] = await sql`SELECT dirty_version::int AS v FROM public.folder_summary_stats WHERE workspace_id = ${ws1} AND folder_id = ${f1.id};`;
    const routeSql = createSqlClient(process.env.DATABASE_URL);
    const app = makeTestApp({ sql: routeSql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '0' } });
    try {
      const res = await app.inject({ method: 'POST', url: '/api/workspaces/retention/clear-promoted', headers: makeWsHeaders(ws1), payload: {} });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.deepEqual([body.success, body.workspace_id, body.deleted_count, body.folder_stats_reset, body.vacuum_status], [true, ws1, 15, 1, 'completed']);
    } finally {
      await app.close();
      await routeSql.end({ timeout: 5 }).catch(() => {});
    }
    const [postCheck] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws1}) AS ws1_ads,
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws2}) AS ws2_ads,
        (SELECT promoted_ads_count FROM public.folder_summary_stats WHERE workspace_id = ${ws1} AND folder_id = ${f1.id}) AS f1_cnt,
        (SELECT dirty_version::int FROM public.folder_summary_stats WHERE workspace_id = ${ws1} AND folder_id = ${f1.id}) AS f1_ver,
        (SELECT promoted_ads_count FROM public.folder_summary_stats WHERE workspace_id = ${ws2} AND folder_id = ${f2.id}) AS f2_cnt;
    `;
    assert.deepEqual([postCheck.ws1_ads, postCheck.ws2_ads, postCheck.f1_cnt, postCheck.f1_ver > preVer.v, postCheck.f2_cnt], [0, 1, 0, true, 1]);
  } finally {
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ${pinPromOnly};`.catch(() => {});
    if (createdKwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${createdKwIds}::int[]);`.catch(() => {});
    await sql`DELETE FROM public.workspaces WHERE id = ANY(${[ws1, ws2]}::int[]);`.catch(() => {});
    invalidateWorkspaceCaches(ws1);
    invalidateWorkspaceCaches(ws2);
  }
}

export async function runWave1SerpOverviewPromotedPg16Tests(sql) {
  await proveMigration011AndBackfill(sql);
  await proveDualSerpHysteresisAndZeroLimboParity(sql);
  await proveFreshnessGuardAndTaxonomySsot(sql);
  await proveOverviewPlanCParityAndExplain(sql);
  await provePromotedClearDecouplingAndOptionA(sql);
}
