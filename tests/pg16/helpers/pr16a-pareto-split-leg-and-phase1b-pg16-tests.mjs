/**
 * tests/pg16/helpers/pr16a-pareto-split-leg-and-phase1b-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-16A (`<= 480/490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) Split-Leg Phase 1A lifecycle (`WS_K1` cooling -> recovered cookie vs `WS_GUEST` 0 cookies):
 *      pool separation (`2` vs `20`), `claimPhase1AKeywordLeaseBatch` (`0` SubPlans EXPLAIN + `1.00x`
 *      `guest_fallback`), `0` `widgets.pinterest.com` calls, `'auth_only'` (`skipGuestPass=true`)
 *      preservation of Guest organic/unresolved/promoted (`seen_in_guest: true`), `last_crawl_summary.guest_*`,
 *      and `last_guest_crawled_at` while deactivating stale Auth-only ads & passing Stage 8 telemetry.
 *  (2) `phase1b_work_batches` atomic prior-run incomplete cleanup + `collectPhase1BWorkBatchOrphans` +
 *      `collectPhase1BTelemetry` `github_run_id` fencing + `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)`
 *      proving SARGable index usage (`idx_p1b_wb_workspace_created` / `idx_p1b_wb_created_at`).
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../../../src/lib/secret-crypto.mjs';
import { crawlKeywordSERP } from '../../../src/modules/keywords/serp-crawler.mjs';
import { resolvePhase1ACookieAwareCap } from '../../../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { loadPhase1AWorkStealingWorkspaces } from '../../../scripts/lib/keyword-velocity-pools.mjs';
import { claimPhase1AKeywordLeaseBatch } from '../../../scripts/lib/keyword-velocity-lease-queue.mjs';
import { saveDailyPulseManifestSnapshot, recordDailyPulsePhase1AAuthDeferrals } from '../../../scripts/lib/keyword-fleet-manifest.mjs';
import { evaluatePhase1AResumeCore } from '../../../scripts/lib/keyword-fleet-phase1a-resume.mjs';
import { ensurePhase1BWorkBatchesSeeded, claimNextPhase1BWorkBatch, completePhase1BWorkBatch } from '../../../scripts/lib/phase1b-work-batches-sql.mjs';
import { collectPhase1AAuthTelemetry, collectPhase1BTelemetry, collectPhase1BWorkBatchOrphans } from '../../../scripts/lib/overnight-digest-queries.mjs';
import { analyzeExplainPlan, createExplainRecorder } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr16a_rollback__');
const RAW_COOKIE = '_pinterest_sess=pr16aPg16Cookie_4455667788; _auth=1';
const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function withMockFetch(fnFetch, body) {
  const orig = globalThis.fetch;
  globalThis.fetch = fnFetch;
  try { return await body(); } finally { globalThis.fetch = orig; }
}

const okJsonResp = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });

function makePin(pinId, sigTail, { e1 = false, promoted = false, creator = 'pg16_creator' } = {}) {
  const sig = `ccddeeff00112233445566778899${String(sigTail).padStart(4, '0')}`;
  return {
    type: 'pin', id: e1 ? `e1_pg16_tok_${sigTail}` : String(pinId), title: `PG16 Pin ${sigTail}`,
    domain: 'pg16-test.example.com', link: `https://pg16-test.example.com/p/${sigTail}`,
    images: { '736x': { url: `https://i.pinimg.com/736x/cc/dd/ee/${sig}.jpg` } },
    aggregated_pin_data: { aggregated_stats: { saves: 200 + Number(sigTail) } }, repin_count: 15,
    pinner: { username: creator }, board: { owner: { username: creator }, slug: 'test-board', name: 'Test Board' },
    ...(promoted ? { is_promoted: true, ad_match_reason: 'promoted', advertiser_name: `Adv ${sigTail}` } : {})
  };
}

async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); }
  catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}

async function runSavepointCapture(tx, spName, fn) {
  const captured = [];
  try {
    await runInSavepoint(tx, spName, async (sp) => { await fn(createExplainRecorder(sp, captured)); throw ROLLBACK_SENTINEL; });
  } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
  return captured;
}

async function runSavepointExplainJson(tx, spName, entry) {
  let planRows = null;
  try {
    await runInSavepoint(tx, spName, async (sp) => {
      const head = `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)\n${entry.strings[0]}`;
      const tpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
      planRows = await sp(tpl, ...entry.values);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
  return analyzeExplainPlan(planRows);
}

async function proveSplitLegLifecycleAndExplainPg16(sql, tag) {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const staleBeforeIso = `${todayUtc}T00:00:00.000Z`;
  const resumeKey = `daily_pulse_phase1a_resume_count:${todayUtc}`;
  const manifestKey = `daily-pulse:keyword_sweep:pr16a:${tag}`;
  const createdWsIds = [], createdKwIds = [], createdPinIds = [];
  const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
  process.env.COOKIE_ENCRYPTION_KEY = TEST_KEY_HEX;

  try {
    const [wsK1Row] = await sql`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PR16A K1 ${tag}`}, ${`${tag}_k1`}, 'zap', FALSE) RETURNING id::int AS id;`;
    const [wsGuestRow] = await sql`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PR16A Guest ${tag}`}, ${`${tag}_guest`}, 'zap', FALSE) RETURNING id::int AS id;`;
    const wsK1 = Number(wsK1Row.id), wsGuest = Number(wsGuestRow.id);
    createdWsIds.push(wsK1, wsGuest);
    await sql`INSERT INTO public.workspace_settings (workspace_id, default_serp_top_n, capture_promoted_ads) VALUES (${wsK1}, 5, TRUE), (${wsGuest}, 5, FALSE);`;

    const encCk = encryptSecret(RAW_COOKIE, { aad: buildWorkspaceCookieAad(wsK1), env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX } });
    const [ckRow] = await sql`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, is_enabled, auth_cooldown_until)
      VALUES (${wsK1}, 'PR16A Primary', ${encCk}, 'valid', TRUE, NOW() + INTERVAL '5 minutes') RETURNING id::int AS id;`;

    const [fK1] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled) VALUES (${wsK1}, ${`F K1 ${tag}`}, TRUE, FALSE, TRUE) RETURNING id::int AS id;`;
    const [fGuest] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled) VALUES (${wsGuest}, ${`F G ${tag}`}, TRUE, FALSE, TRUE) RETURNING id::int AS id;`;

    const kwNames = [`pr16a_k1_a_${tag}`, `pr16a_k1_b_${tag}`, `pr16a_g_a_${tag}`];
    const kwRows = await sql`INSERT INTO public.tracked_keywords (keyword, category) SELECT unnest(${kwNames}::text[]), 'Home' RETURNING id::int AS id, keyword;`;
    const byKw = new Map(kwRows.map((r) => [r.keyword, Number(r.id)]));
    const [kwK1A, kwK1B, kwGA] = kwNames.map((n) => byKw.get(n));
    createdKwIds.push(kwK1A, kwK1B, kwGA);

    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawl_status) VALUES (${wsK1}, ${kwK1A}, TRUE, 'pending'), (${wsK1}, ${kwK1B}, TRUE, 'pending'), (${wsGuest}, ${kwGA}, TRUE, 'pending');`;
    await sql`INSERT INTO public.keyword_folder_items (workspace_id, folder_id, keyword_id, is_active) VALUES (${wsK1}, ${fK1.id}, ${kwK1A}, TRUE), (${wsK1}, ${fK1.id}, ${kwK1B}, TRUE), (${wsGuest}, ${fGuest.id}, ${kwGA}, TRUE);`;

    // 1. Pool separation on real PG16: cooling WS_K1 (1/0) -> cap=2, claimMode='guest_fallback'; WS_GUEST (0/0) -> cap=20, claimMode='guest_only'
    const wsSummaries = await loadPhase1AWorkStealingWorkspaces(sql, { workspaceId: null, totalWorkers: 20, staleBeforeIso });
    const sumK1 = wsSummaries.find((w) => w.workspaceId === wsK1);
    const sumGuest = wsSummaries.find((w) => w.workspaceId === wsGuest);
    assert.deepEqual([sumK1?.enabledCookieCount, sumK1?.healthyCookieCount, sumK1?.claimMode, sumK1?.activeWorkersOnWorkspace], [1, 0, 'guest_fallback', 2]);
    assert.deepEqual([sumGuest?.enabledCookieCount, sumGuest?.healthyCookieCount, sumGuest?.claimMode, sumGuest?.activeWorkersOnWorkspace], [0, 0, 'guest_only', 20]);
    assert.equal(await resolvePhase1ACookieAwareCap(sql, { plannedShards: 20, workspaceId: wsK1, serpKeywordIds: [kwK1A, kwK1B] }), 2);
    assert.equal(await resolvePhase1ACookieAwareCap(sql, { plannedShards: 20, workspaceId: wsGuest, serpKeywordIds: [kwGA] }), 20);

    // 2. EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) on claimPhase1AKeywordLeaseBatch -> 0 SubPlans + LockRows
    await withRolledBackTx(sql, async (tx) => {
      await tx`SET LOCAL jit = off;`;
      const captured = await runSavepointCapture(tx, 'sp_cap_p1a_claim', async (rec) => {
        const claimed = await claimPhase1AKeywordLeaseBatch(rec, {
          workspaceIds: [wsK1], leaseToken: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', batchSize: 12, staleBeforeIso, claimMode: 'guest_fallback'
        });
        assert.equal(claimed.length, 2);
      });
      assert.equal(captured.length, 1);
      const plan = await runSavepointExplainJson(tx, 'sp_exp_p1a_claim', captured[0]);
      assert.equal(plan.subPlanCount, 0, `claimPhase1AKeywordLeaseBatch must have 0 SubPlans, saw ${plan.subPlanCount}`);
      assert.ok(plan.nodeTypes.includes('LockRows'), `Expected LockRows (FOR UPDATE OF wk SKIP LOCKED), saw [${plan.nodeTypes.join(', ')}]`);
    });

    // 3. Pre-seed stale Auth-only promoted ad on kwK1A so post-cooldown 'auth_only' recovery proves deactivation
    const [staleAuthAdKey, guestAdKey, newAuthAdKey] = ['971000000901', '971000000902', '971000000903'];
    await sql`
      INSERT INTO public.keyword_serp_promoted_pins (
        workspace_id, keyword_id, ad_identity_key, pin_id, last_auth_slot, best_slot,
        ad_seen_count, is_active_latest, advertiser_name, ad_match_reason, title, metadata
      ) VALUES (
        ${wsK1}, ${kwK1A}, ${staleAuthAdKey}, ${staleAuthAdKey}, 1, 1, 1, TRUE,
        'Stale Auth Brand', 'promoted', 'Stale Auth Ad', ${jsonbParam(sql, { seen_in_auth: true, seen_in_guest: false })}
      );`;

    // 4. Pass 1 while cooling: claim under 'guest_fallback', crawl 6 numeric + 1 unresolved e1_* + 1 Guest promoted ad
    const tok1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const claimed1 = await claimPhase1AKeywordLeaseBatch(sql, {
      workspaceIds: [wsK1], leaseToken: tok1, batchSize: 12, staleBeforeIso, claimMode: 'guest_fallback'
    });
    assert.deepEqual(claimed1.map((r) => Number(r.keyword_id)).sort((a, b) => a - b), [kwK1A, kwK1B].sort((a, b) => a - b));

    const guestPins = Array.from({ length: 6 }, (_, i) => {
      const pid = `97100001000${i + 1}`;
      createdPinIds.push(pid);
      return makePin(pid, 10 + i);
    });
    const e1Pin = makePin('0', 88, { e1: true, creator: 'pg16_e1_creator' });
    const guestAd = makePin(guestAdKey, 91, { promoted: true });

    let pidgetsRequests = 0, authRequestsInGuestPass = 0;
    await withMockFetch(
      async (url, init) => {
        if (String(url).includes('widgets.pinterest.com')) pidgetsRequests += 1;
        if (init?.headers?.Cookie || init?.headers?.cookie) authRequestsInGuestPass += 1;
        return okJsonResp({ resource_response: { data: { results: [...guestPins, e1Pin, guestAd] }, bookmark: '-end-' } });
      },
      async () => {
        for (const kid of [kwK1A, kwK1B]) {
          const r = await crawlKeywordSERP(sql, kid, {
            workspaceId: wsK1, claimMode: 'guest_fallback', authLeaseMode: 'fleet',
            lease_token: tok1, skip_top_enrich: true, max_serp_pins: 7, force: true
          });
          assert.deepEqual([r.success, r.incomplete, r.mode, r.auth_lease_reason], [true, true, 'guest_only', 'cooldown_active']);
        }
        const gRes = await crawlKeywordSERP(sql, kwGA, {
          workspaceId: wsGuest, cookie: '', claimMode: 'guest_only', authLeaseMode: 'fleet',
          skip_top_enrich: true, max_serp_pins: 5, force: true
        });
        assert.deepEqual([gRes.success, Boolean(gRes.incomplete), gRes.mode], [true, false, 'guest_only']);
      }
    );
    assert.deepEqual([pidgetsRequests, authRequestsInGuestPass], [0, 0], 'Fleet guest_fallback must make 0 widgets.pinterest.com and 0 Auth calls');

    // Pass 2 while STILL cooling -> claimMode='guest_fallback' returns [] (1.00x Guest ceiling)
    const claimedPass2Cooling = await claimPhase1AKeywordLeaseBatch(sql, {
      workspaceIds: [wsK1], leaseToken: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', batchSize: 12, staleBeforeIso, claimMode: 'guest_fallback'
    });
    assert.equal(claimedPass2Cooling.length, 0, 'Pass 2 while still cooling must claim 0 rows under guest_fallback');

    // Manifest auth deferral triggers evaluatePhase1AResumeCore (needs_phase1a_resume=true)
    await saveDailyPulseManifestSnapshot(sql, {
      key: manifestKey, mode: 'keyword_sweep', workspaceId: wsK1,
      serpKeywordIds: [kwK1A, kwK1B], targetUtcDate: todayUtc, triggerSource: 'overnight', scopeKey: `w${wsK1}:global`
    });
    await recordDailyPulsePhase1AAuthDeferrals(sql, { manifestKey, workerIndex: 0, deferredCount: 2 });
    const resumeOut = await evaluatePhase1AResumeCore(sql, {
      env: { STAGE1A_RESULT: 'success', TRIGGER_SOURCE: 'overnight' }, manifestKey, workspaceId: wsK1, todayUtcIso: todayUtc, inDagResume: true
    });
    assert.deepEqual([resumeOut.needs_phase1a_resume, resumeOut.remaining_phase1a_due], [true, 2]);

    const [wkBeforeRec] = await sql`SELECT last_crawl_status, last_guest_crawled_at, last_auth_crawled_at, metadata FROM public.workspace_keywords WHERE workspace_id = ${wsK1} AND keyword_id = ${kwK1A};`;
    assert.equal(wkBeforeRec.last_crawl_status, 'partial');
    assert.ok(wkBeforeRec.last_guest_crawled_at && !wkBeforeRec.last_auth_crawled_at);
    const savedGuestTsMs = new Date(wkBeforeRec.last_guest_crawled_at).getTime();

    // 5. Post-cooldown recovery: clear cooldown -> claimMode='auth_only' (skipGuestPass=true)
    await sql`UPDATE public.workspace_cookie_pool SET auth_cooldown_until = NULL WHERE id = ${ckRow.id};`;
    const tokRec = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const claimedAuth = await claimPhase1AKeywordLeaseBatch(sql, {
      workspaceIds: [wsK1], leaseToken: tokRec, batchSize: 12, staleBeforeIso, claimMode: 'auth_only'
    });
    assert.equal(claimedAuth.length, 2, 'auth_only must claim both partial keywords post-cooldown');

    const authPins = Array.from({ length: 6 }, (_, i) => {
      const pid = `97100002000${i + 1}`;
      createdPinIds.push(pid);
      return makePin(pid, 30 + i);
    });
    const newAuthAd = makePin(newAuthAdKey, 92, { promoted: true });

    let guestCallsOnRecovery = 0;
    await withMockFetch(
      async (_url, init) => {
        if (!(init?.headers?.Cookie || init?.headers?.cookie)) guestCallsOnRecovery += 1;
        return okJsonResp({ resource_response: { data: { results: [...authPins, newAuthAd] }, bookmark: '-end-' } });
      },
      async () => {
        for (const kid of [kwK1A, kwK1B]) {
          const r = await crawlKeywordSERP(sql, kid, {
            workspaceId: wsK1, cookie: RAW_COOKIE, claimMode: 'auth_only', authLeaseMode: 'fleet',
            lease_token: tokRec, skip_top_enrich: true, max_serp_pins: 5, force: true
          });
          assert.deepEqual([r.success, Boolean(r.incomplete), r.mode], [true, false, 'auth_only']);
        }
      }
    );
    assert.equal(guestCallsOnRecovery, 0, 'auth_only recovery must make 0 Guest HTTP requests');

    // Verify all Wave-2 preservation locks in real PG16
    const [wkAfterRec] = await sql`SELECT last_crawl_status, last_guest_crawled_at, last_auth_crawled_at, metadata FROM public.workspace_keywords WHERE workspace_id = ${wsK1} AND keyword_id = ${kwK1A};`;
    assert.equal(wkAfterRec.last_crawl_status, 'ok');
    assert.ok(wkAfterRec.last_auth_crawled_at);
    assert.equal(new Date(wkAfterRec.last_guest_crawled_at).getTime(), savedGuestTsMs, 'last_guest_crawled_at must be preserved byte-for-byte');
    const sumAfter = wkAfterRec.metadata?.last_crawl_summary || {};
    assert.deepEqual(
      [sumAfter.guest_organic_pins, sumAfter.guest_resolved_pins, sumAfter.guest_unresolved_e1_pins, sumAfter.guest_incomplete],
      [7, 6, 1, false]
    );

    const [guestRankCnt] = await sql`SELECT COUNT(*)::int AS cnt FROM public.keyword_serp_positions WHERE workspace_id = ${wsK1} AND keyword_id = ${kwK1A} AND is_displaced = FALSE AND guest_rank_position IS NOT NULL;`;
    const [unresCnt] = await sql`SELECT COUNT(*)::int AS cnt FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wsK1} AND keyword_id = ${kwK1A} AND is_displaced = FALSE;`;
    assert.deepEqual([guestRankCnt.cnt, unresCnt.cnt], [6, 1], 'Guest organic ranks and keyword_serp_guest_unresolved must be preserved');

    const promoRows = await sql`SELECT ad_identity_key, is_active_latest FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${wsK1} AND keyword_id = ${kwK1A};`;
    const promoMap = new Map(promoRows.map((r) => [r.ad_identity_key, r.is_active_latest]));
    assert.deepEqual([promoMap.get(staleAuthAdKey), promoMap.get(guestAdKey), promoMap.get(newAuthAdKey)], [false, true, true]);

    // PR-16B Stage 8 collectPhase1AAuthTelemetry: 0 degraded, 0 uncrawled, 0 stranded leases!
    const telK1 = await collectPhase1AAuthTelemetry(sql, { utcDate: todayUtc, workspaceId: wsK1, warnings: [] });
    assert.deepEqual([telK1.degraded_keywords_today, telK1.uncrawled_keywords_today, telK1.clean_auth_keywords_today, telK1.stranded_leases_count], [0, 0, 2, 0]);
    const telGuest = await collectPhase1AAuthTelemetry(sql, { utcDate: todayUtc, workspaceId: wsGuest, warnings: [] });
    assert.deepEqual([telGuest.uncrawled_keywords_today, telGuest.active_crawled_today, telGuest.cookie_enabled_workspaces], [0, 1, 0]);
  } finally {
    if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
    else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'daily_pulse_manifest' AND country = 'GL' AND filter_key = ${manifestKey};`;
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'daily_pulse_phase1a_resume_count' AND country = 'GL' AND filter_key = ${resumeKey};`;
    if (createdWsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${createdWsIds}::int[]);`;
    if (createdKwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${createdKwIds}::int[]);`;
    if (createdPinIds.length > 0) await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${createdPinIds}::text[]);`;
  }
}

async function provePhase1BWorkBatchCleanupOrphansAndExplainPg16(sql, tag) {
  const createdWsIds = [], createdKwIds = [], createdPinIds = [], createdRunKeys = [], createdManifestKeys = [];
  const todayUtc = new Date().toISOString().slice(0, 10);

  try {
    const [wsARow] = await sql`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PR16A P1B A ${tag}`}, ${`${tag}_p1ba`}, 'zap', FALSE) RETURNING id::int AS id;`;
    const [wsBRow] = await sql`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PR16A P1B B ${tag}`}, ${`${tag}_p1bb`}, 'zap', FALSE) RETURNING id::int AS id;`;
    const wsA = Number(wsARow.id), wsB = Number(wsBRow.id);
    createdWsIds.push(wsA, wsB);
    await sql`INSERT INTO public.workspace_settings (workspace_id) VALUES (${wsA}), (${wsB});`;

    const [fA1] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, velocity_tracking_enabled) VALUES (${wsA}, ${`FA1 ${tag}`}, TRUE, TRUE) RETURNING id::int AS id;`;
    const [fA2] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, velocity_tracking_enabled) VALUES (${wsA}, ${`FA2 ${tag}`}, TRUE, TRUE) RETURNING id::int AS id;`;
    const [kwRow] = await sql`INSERT INTO public.tracked_keywords (keyword, category) VALUES (${`pr16a_p1b_kw_${tag}`}, 'Home') RETURNING id::int AS id;`;
    const kwId = Number(kwRow.id);
    createdKwIds.push(kwId);
    await sql`INSERT INTO public.keyword_folder_items (workspace_id, folder_id, keyword_id, is_active) VALUES (${wsA}, ${fA1.id}, ${kwId}, TRUE);`;

    const duePin = '971000090001';
    createdPinIds.push(duePin);
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, creation_method, created_at_pinterest, last_scraped_at, pin_status)
      VALUES (${duePin}, 'PR16A Due Pin', 100, 10, TRUE, 'pidgets', NOW() - INTERVAL '10 days', NOW() - INTERVAL '3 days', 'live')
      ON CONFLICT (pin_id) DO NOTHING;`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wsA}, ${kwId}, ${duePin}, 1, FALSE);`;

    const [rkOldInc, rkOldDone, rkOtherFolder, rkSiblingLive, rkPass2, rkGlobInc, rkGlobPass2] = [
      `pr16a:oldinc:${tag}`, `pr16a:olddone:${tag}`, `pr16a:otherf:${tag}`, `pr16a:siblive:${tag}`,
      `pr16a:pass2:${tag}`, `pr16a:globinc:${tag}`, `pr16a:globp2:${tag}`
    ];
    createdRunKeys.push(rkOldInc, rkOldDone, rkOtherFolder, rkSiblingLive, rkPass2, rkGlobInc, rkGlobPass2);

    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids, status, created_at)
      VALUES
        (${rkOldInc}, 'folder_pin_partition', ${wsA}, ${fA1.id}, -1, 1, ARRAY[]::text[], 'seeded', NOW() - INTERVAL '10 minutes'),
        (${rkOldInc}, 'folder_pin_partition', ${wsA}, ${fA1.id}, 0, 1, ${[duePin]}::text[], 'pending', NOW() - INTERVAL '10 minutes'),
        (${rkOldDone}, 'folder_pin_partition', ${wsA}, ${fA1.id}, -1, 1, ARRAY[]::text[], 'seeded', NOW() - INTERVAL '15 minutes'),
        (${rkOtherFolder}, 'folder_pin_partition', ${wsA}, ${fA2.id}, 0, 1, ${[duePin]}::text[], 'pending', NOW() - INTERVAL '10 minutes'),
        (${rkGlobInc}, 'keyword_sweep', NULL, NULL, 0, 1, ${[duePin]}::text[], 'pending', NOW() - INTERVAL '10 minutes');`;
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids, status, completed_at, created_at)
      VALUES (${rkOldDone}, 'folder_pin_partition', ${wsA}, ${fA1.id}, 0, 1, ${[duePin]}::text[], 'completed', NOW() - INTERVAL '12 minutes', NOW() - INTERVAL '15 minutes');`;
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids, status, claimed_by, lease_token, claimed_at, lease_until, created_at)
      VALUES (${rkSiblingLive}, 'folder_pin_partition', ${wsB}, NULL, 0, 1, ${[duePin]}::text[], 'claimed', 'w-sib', 'tok-sib-live', NOW(), NOW() + INTERVAL '5 minutes', NOW() - INTERVAL '1 minute');`;

    // 1. Pass-2 re-seed on (wsA, folder_pin_partition, fA1) atomically purges rkOldInc while preserving rkOldDone, rkOtherFolder, rkSiblingLive
    const runStartedIso = new Date().toISOString();
    const seedOut = await ensurePhase1BWorkBatchesSeeded(sql, {
      runKey: rkPass2, hasManifestKey: false, mode: 'folder_pin_partition', workspaceId: wsA, folderId: fA1.id, workerTotal: 1
    });
    assert.deepEqual([seedOut.seeded, seedOut.pinCount, seedOut.batchCount], [true, 1, 1]);

    const survivors = await sql`
      SELECT run_key, COUNT(*)::int AS cnt FROM public.phase1b_work_batches
      WHERE run_key = ANY(${[rkOldInc, rkOldDone, rkOtherFolder, rkSiblingLive, rkPass2]}::text[]) GROUP BY run_key;`;
    const byRk = new Map(survivors.map((r) => [r.run_key, r.cnt]));
    assert.equal(byRk.has(rkOldInc), false, 'Prior-run incomplete batches in same scope must be purged');
    assert.deepEqual([byRk.get(rkOldDone), byRk.get(rkOtherFolder), byRk.get(rkSiblingLive), byRk.get(rkPass2)], [2, 1, 1, 2]);

    // Complete Pass-2 batch -> collectPhase1BWorkBatchOrphans reports current_unfinished_batches = 0 while sibling wsB live batch survives
    const claimed = await claimNextPhase1BWorkBatch(sql, { runKey: rkPass2, claimedBy: 'w0', leaseSeconds: 300 });
    assert.ok(claimed && await completePhase1BWorkBatch(sql, { batchId: claimed.batch_id, leaseToken: claimed.lease_token }));
    const orphA = await collectPhase1BWorkBatchOrphans(sql, { utcDate: todayUtc, workspaceId: wsA, runStartedAt: runStartedIso, warnings: [] });
    assert.equal(orphA.current_unfinished_batches, 0);
    const [sibStillAlive] = await sql`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${rkSiblingLive} AND status = 'claimed';`;
    assert.equal(sibStillAlive.cnt, 1, 'Concurrent live-leased run in sibling workspace must survive untouched');

    // Stage 8 collectPhase1BTelemetry run_id parity on real PG16
    const [mkOld, mkCur] = [`pr16a:manold:${tag}`, `pr16a:mancur:${tag}`];
    createdManifestKeys.push(mkOld, mkCur);
    await saveDailyPulseManifestSnapshot(sql, {
      key: mkOld, mode: 'keyword_sweep', workspaceId: wsA, targetUtcDate: todayUtc, triggerSource: 'overnight', scopeKey: `w${wsA}:global`, githubRunId: 'pr16a_prior_run'
    });
    await sql`UPDATE public.trends_cache SET payload = payload || '{"transient_deferred_count": 333}'::jsonb WHERE cache_kind = 'daily_pulse_manifest' AND country = 'GL' AND filter_key = ${mkOld};`;
    await saveDailyPulseManifestSnapshot(sql, {
      key: mkCur, mode: 'keyword_sweep', workspaceId: wsA, targetUtcDate: todayUtc, triggerSource: 'overnight', scopeKey: `w${wsA}:global`, githubRunId: 'pr16a_curr_run'
    });
    const telP1B = await collectPhase1BTelemetry(sql, {
      utcDate: todayUtc, workspaceId: wsA, githubRunId: 'pr16a_curr_run', env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' }, warnings: []
    });
    assert.deepEqual([telP1B.manifest_count, telP1B.pidgets_deferred], [1, 0]);

    // 2. EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) on scoped & global prior-run DELETEs inside rolled-back tx
    await withRolledBackTx(sql, async (tx) => {
      await tx`
        INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids, status, created_at)
        SELECT ${`pr16a:bg:${tag}`}, 'keyword_sweep', CASE WHEN g < 20 THEN ${wsA}::int ELSE NULL::int END, NULL, g, 1::smallint,
               ARRAY['971000099001']::text[], 'pending', NOW() - INTERVAL '5 minutes'
        FROM generate_series(0, 79) AS g;`;
      await tx`ANALYZE public.phase1b_work_batches;`;
      await tx`SET LOCAL jit = off;`;
      await tx`SET LOCAL enable_seqscan = OFF;`;

      const capScoped = await runSavepointCapture(tx, 'sp_cap_del_scoped', (rec) => ensurePhase1BWorkBatchesSeeded(rec, {
        runKey: `pr16a:exp-sc:${tag}`, hasManifestKey: false, mode: 'keyword_sweep', workspaceId: wsA, folderId: null, workerTotal: 1
      }));
      const scopedDel = capScoped.find((c) => /DELETE\s+FROM\s+public\.phase1b_work_batches\s+wb/i.test(c.strings.join(' ')));
      assert.ok(scopedDel, 'Expected scoped DELETE captured from ensurePhase1BWorkBatchesSeeded');
      const scopedPlan = await runSavepointExplainJson(tx, 'sp_exp_del_scoped', scopedDel);
      assert.equal(scopedPlan.seqScanRelations.includes('phase1b_work_batches'), false);
      assert.ok(scopedPlan.indexNames.includes('idx_p1b_wb_workspace_created'), `Expected idx_p1b_wb_workspace_created, saw [${scopedPlan.indexNames.join(', ')}]`);

      const capGlobal = await runSavepointCapture(tx, 'sp_cap_del_global', (rec) => ensurePhase1BWorkBatchesSeeded(rec, {
        runKey: rkGlobPass2, hasManifestKey: false, mode: 'keyword_sweep', workspaceId: null, folderId: null, workerTotal: 1
      }));
      const globalDel = capGlobal.find((c) => /DELETE\s+FROM\s+public\.phase1b_work_batches\s+wb/i.test(c.strings.join(' ')));
      assert.ok(globalDel, 'Expected global DELETE captured from ensurePhase1BWorkBatchesSeeded');
      const globalPlan = await runSavepointExplainJson(tx, 'sp_exp_del_global', globalDel);
      assert.equal(globalPlan.seqScanRelations.includes('phase1b_work_batches'), false);
      assert.ok(
        globalPlan.indexNames.includes('idx_p1b_wb_workspace_created') || globalPlan.indexNames.includes('idx_p1b_wb_created_at'),
        `Expected idx_p1b_wb_workspace_created or idx_p1b_wb_created_at, saw [${globalPlan.indexNames.join(', ')}]`
      );
    });
  } finally {
    if (createdRunKeys.length > 0) await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ANY(${createdRunKeys}::text[]);`;
    if (createdManifestKeys.length > 0) await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'daily_pulse_manifest' AND country = 'GL' AND filter_key = ANY(${createdManifestKeys}::text[]);`;
    if (createdWsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${createdWsIds}::int[]);`;
    if (createdKwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${createdKwIds}::int[]);`;
    if (createdPinIds.length > 0) await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${createdPinIds}::text[]);`;
  }
}

export async function runPr16aParetoSplitLegAndPhase1bPg16Tests(sql) {
  const tag = `pr16a_${Date.now()}`;
  await proveSplitLegLifecycleAndExplainPg16(sql, tag);
  await provePhase1BWorkBatchCleanupOrphansAndExplainPg16(sql, tag);
}
