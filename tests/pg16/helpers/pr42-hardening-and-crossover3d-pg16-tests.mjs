/**
 * tests/pg16/helpers/pr42-hardening-and-crossover3d-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #42 (`<= 490 NL`, 0 `node:fs`):
 *  Pillar 1: 2-session `persistSerpTransaction` vs `promoteUnresolvedGuestPinsBatch` (0 40P01/55P03),
 *            `upsertSerpPositionsBatch` `ksgu->ksp` displacement & PK-join retention deletes (0 `ctid`).
 *  Pillar 2: Cookie SSOT Zone-A `HTTP 403` cooldown persistence + failover & DB `'valid'` `s.expired` recovery.
 *  Pillar 3: Phase 1B Pass 1 skinny manifest (same-day UTC skip, `--force`, `idx_ctp_active_mod20` EXPLAIN)
 *            & Pass 2 chunk hydration preserving `ump.description`.
 *  Pillar 4: `0 DDL` lock (7 migrations `001..007`, 45/0/4/4), 3 dead `mod20` indexes dropped,
 *            `idx_ctp_active_mod20` kept & repeat `runPostMigrationDataHygiene` executes 0 DDL.
 *  Pillar 5: Campaign Crossover `3d` Option 4A (`fast_gains_3d`/`fast_repins_3d`, campaign-wide 3d KPIs,
 *            WS1===WSN Day-1 isolation, `10M+`/hydration-jump -> `0`, 0 `pins_daily_metrics` scans on `24h`/`all`).
 */

import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam, runInRetryableTx } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { runPostMigrationDataHygiene } from '../../../scripts/lib/migrate-data-hygiene.mjs';
import { deleteKeywordSerpDailyHistoryBatch } from '../../../scripts/lib/retention-pruner-queries.mjs';
import { deleteExpiredTrendsCacheBatch, deleteExpiredUnmappedTaxonomyBatch } from '../../../scripts/lib/retention-pruner-class-a-queries.mjs';
import { fetchCampaignTrackedPinsForWorker } from '../../../scripts/lib/keyword-velocity-pools.mjs';
import { hydratePhase1BChunkPins } from '../../../scripts/lib/keyword-velocity-hydrate.mjs';
import { persistSerpTransaction } from '../../../src/modules/keywords/serp-crawler-post.mjs';
import { promoteUnresolvedGuestPinsBatch, upsertSerpPositionsBatch } from '../../../src/modules/pins/batch-writer-joins.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { addWorkspaceCookie, loadWorkspaceCookiePool } from '../../../src/modules/workspaces/cookie-pool.mjs';
import { persistVaultCookieValidSql } from '../../../src/modules/workspaces/auth-session-sql.mjs';
import { createShardCookiePoolSession } from '../../../src/modules/workspaces/cookie-pool-session.mjs';
import { queryAggregatedFolderPins } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT, analyzeExplainPlan, createExplainRecorder } from './pg16-bench-utils.mjs';

const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ROLLBACK_SENTINEL = new Error('__pg16_pr42_rollback__');
const SIG_LOCK = '42424242aaaa1111bbbb2222cccc3333';
const SIG_DISP = '42424242dddd4444eeee5555ffff6666';

async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); }
  catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}

async function createIsolatedWs(tx, slug) {
  const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PG16 PR42 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;`;
  await tx`INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days) VALUES (${ws.id}, TRUE, 95);`;
  return Number(ws.id);
}

function explainCaptured(tx, entry) {
  assert.ok(entry && Array.isArray(entry.strings), 'explainCaptured: missing captured SQL query');
  const head = `EXPLAIN (FORMAT JSON)\n${entry.strings[0]}`;
  const tpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
  return tx(tpl, ...entry.values);
}

function findPlanNodes(planRows, predicate) {
  const first = Array.isArray(planRows) ? planRows[0] : planRows;
  const root = Array.isArray(first?.['QUERY PLAN']) ? first['QUERY PLAN'][0]?.Plan : first?.Plan;
  assert.ok(root, 'Expected valid PG16 EXPLAIN (FORMAT JSON) Plan root');
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (predicate(n)) out.push(n);
    if (Array.isArray(n.Plans)) for (const c of n.Plans) walk(c);
  };
  walk(root);
  return out;
}

function subtreeHasRelation(node, relName) {
  if (!node || typeof node !== 'object') return false;
  if (node['Relation Name'] === relName) return true;
  return Array.isArray(node.Plans) && node.Plans.some((c) => subtreeHasRelation(c, relName));
}

async function provePillar1DeadlockAndPkRetention(sql, databaseUrl) {
  const suffix = Date.now().toString(36);
  const wsId = await createIsolatedWs(sql, `p1-dl-${suffix}`);
  const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr42 deadlock kw ${suffix}`}, ${`pr42-deadlock-kw-${suffix}`}) RETURNING id, keyword;`;
  const [pExist, pProm, pOther, pSlotNew] = ['999842000000000001', '999842000000000002', '999842000000000003', '999842000000000004'];
  const allPins = [pExist, pProm, pOther, pSlotNew];
  const s1 = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-pr42-s1' });
  const s2 = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-pr42-s2' });

  try {
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsId}, ${kw.id}, TRUE);`;
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, image_signature, save_count, is_hydrated, pin_status) VALUES
        (${pExist}, 'PR42 Existing', NULL, 200, TRUE, 'live'), (${pProm}, 'PR42 Promoted', ${SIG_LOCK}, 500, TRUE, 'live'),
        (${pOther}, 'PR42 Auth Peer', NULL, 150, TRUE, 'live'), (${pSlotNew}, 'PR42 Slot New', NULL, 180, TRUE, 'live')
      ON CONFLICT (pin_id) DO UPDATE SET image_signature = EXCLUDED.image_signature, save_count = EXCLUDED.save_count, is_hydrated = TRUE, pin_status = 'live';
    `;

    // 1a. Live 2-session racing rounds: Session 1 persistSerpTransaction vs Session 2 promoteUnresolvedGuestPinsBatch
    for (let round = 0; round < 5; round++) {
      await sql`DELETE FROM public.keyword_serp_positions WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id};`;
      await sql`DELETE FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id};`;
      await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) VALUES (${wsId}, ${kw.id}, ${pExist}, 1, 1, FALSE);`;
      await sql`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced) VALUES (${wsId}, ${kw.id}, ${SIG_LOCK}, 2, FALSE);`;

      const nowIso = new Date().toISOString();
      const [r1, r2] = await Promise.all([
        persistSerpTransaction(s1, {
          kid: kw.id, effectiveWorkspaceId: wsId, keywordRow: { id: kw.id, keyword: kw.keyword },
          preparedPins: [
            { pin_id: pExist, title: 'PR42 Existing', save_count: 200 + round, is_hydrated: true },
            { pin_id: pOther, title: 'PR42 Auth Peer', save_count: 150 + round, is_hydrated: true }
          ],
          hubSerpPayload: [{ pin_id: pExist, rank_position: 1, crawled_at: nowIso }, { pin_id: pOther, rank_position: 2, crawled_at: nowIso }],
          authPassRan: true, guestPassRan: true, minRequiredForEviction: 1, guestMinRequiredForEviction: 1,
          resolvedGuestPins: [{ pin_id: pExist, guest_rank_position: 1 }],
          unresolvedGuestPins: [{ image_signature: SIG_LOCK, guest_rank_position: 2, title: 'Unresolved Guest' }],
          newbornCaptureEnabled: false, lastCrawledAtVal: nowIso, lastAuthCrawledAtVal: nowIso, lastGuestCrawledAtVal: nowIso
        }),
        runInRetryableTx(s2, (tx) => promoteUnresolvedGuestPinsBatch(tx, [{ pin_id: pProm, image_signature: SIG_LOCK, save_count: 500, is_hydrated: true }]))
      ]);
      assert.ok(r1 && typeof r1 === 'object', `Round ${round}: Session 1 persistSerpTransaction must succeed without 40P01/55P03`);
      assert.ok(Array.isArray(r2), `Round ${round}: Session 2 promoteUnresolvedGuestPinsBatch must succeed without 40P01/55P03`);
    }

    // 1b. Deterministic lock-overlap proof: S1 holds ksgu->ksp lock while S2 SKIP LOCKED returns 0 immediately (0 40P01 / 0 55P03)
    await sql`DELETE FROM public.keyword_serp_positions WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id};`;
    await sql`DELETE FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id};`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) VALUES (${wsId}, ${kw.id}, ${pExist}, 1, 2, FALSE);`;
    await sql`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced) VALUES (${wsId}, ${kw.id}, ${SIG_LOCK}, 3, FALSE);`;
    let releaseLock;
    const lockHeld = new Promise((res) => { releaseLock = res; });
    let s1Ready;
    const waitS1 = new Promise((res) => { s1Ready = res; });
    const s1Hold = s1.begin(async (tx) => {
      await tx`SELECT image_signature FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id} ORDER BY image_signature ASC FOR UPDATE;`;
      await tx`SELECT pin_id FROM public.keyword_serp_positions WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id} ORDER BY pin_id ASC FOR UPDATE;`;
      s1Ready();
      await lockHeld;
    });
    await waitS1;
    const skippedPromo = await runInRetryableTx(s2, (tx) => promoteUnresolvedGuestPinsBatch(tx, [{ pin_id: pProm, image_signature: SIG_LOCK, save_count: 500, is_hydrated: true }]));
    assert.equal(skippedPromo.length, 0, 'Session 2 FOR UPDATE SKIP LOCKED must skip ksgu locked by Session 1 with 0 deadlock / 0 lock timeout');
    releaseLock();
    await s1Hold;
    const afterUnlockPromo = await runInRetryableTx(s2, (tx) => promoteUnresolvedGuestPinsBatch(tx, [{ pin_id: pProm, image_signature: SIG_LOCK, save_count: 500, is_hydrated: true }]));
    assert.equal(afterUnlockPromo.length, 1, 'After Session 1 commits, Session 2 promotes SIG_LOCK cleanly');

    // 1c. upsertSerpPositionsBatch ksgu -> ksp displacement without 23505 / 40P01
    await sql`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, is_displaced) VALUES (${wsId}, ${kw.id}, ${SIG_DISP}, 5, FALSE);`;
    await runInRetryableTx(sql, (tx) => upsertSerpPositionsBatch(tx, [{
      workspace_id: wsId, keyword_id: kw.id, pin_id: pSlotNew, rank_position: 1, guest_rank_position: 5, is_displaced: false
    }]));
    const [dispKsgu] = await sql`SELECT guest_rank_position, is_displaced FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wsId} AND keyword_id = ${kw.id} AND image_signature = ${SIG_DISP};`;
    assert.deepEqual([dispKsgu.guest_rank_position, dispKsgu.is_displaced], [null, true], 'upsertSerpPositionsBatch must displace colliding ksgu slot before ksp upsert');
  } finally {
    await s1.end({ timeout: 5 });
    await s2.end({ timeout: 5 });
    await sql`DELETE FROM public.workspaces WHERE id = ${wsId};`;
    await sql`DELETE FROM public.tracked_keywords WHERE id = ${kw.id};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${allPins}::text[]);`;
  }

  // 1d. PK-join retention deletes (0 ctid) on keyword_serp_daily_history, trends_cache & pinterest_interest_taxonomy
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createIsolatedWs(tx, `p1-ret-${suffix}`);
    const [kwR] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr42 ret kw ${suffix}`}, ${`pr42-ret-kw-${suffix}`}) RETURNING id;`;
    await tx`
      INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank)
      VALUES
        (${wid}, ${kwR.id}, (NOW() AT TIME ZONE 'UTC')::date - 120, '999842100000000001', '999842100000000001', 1),
        (${wid}, ${kwR.id}, (NOW() AT TIME ZONE 'UTC')::date - 10, '999842100000000002', '999842100000000002', 2);
    `;
    const delKsdh = await deleteKeywordSerpDailyHistoryBatch(tx, { workspaceId: wid, retentionDays: 95, lim: 100 });
    assert.equal(delKsdh.length, 1);
    const remKsdh = await tx`SELECT entity_key FROM public.keyword_serp_daily_history WHERE workspace_id = ${wid};`;
    assert.deepEqual(remKsdh.map((r) => r.entity_key), ['999842100000000002']);

    const tcExpKey = `pr42_exp_${suffix}`;
    const tcLiveKey = `pr42_live_${suffix}`;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at)
      VALUES
        ('pr42_test', 'US', ${tcExpKey}, ${jsonbParam(tx, { ok: 1 })}, NOW() - INTERVAL '2 days'),
        ('pr42_test', 'US', ${tcLiveKey}, ${jsonbParam(tx, { ok: 2 })}, NOW() + INTERVAL '2 days');
    `;
    const delTc = await deleteExpiredTrendsCacheBatch(tx, { lim: 500 });
    assert.ok(delTc.length >= 1);
    const remTc = await tx`SELECT filter_key FROM public.trends_cache WHERE cache_kind = 'pr42_test' ORDER BY filter_key ASC;`;
    assert.deepEqual(remTc.map((r) => r.filter_key), [tcLiveKey]);

    const slugExp = `pr42-unmapped-exp-${suffix}`;
    const slugMappedExp = `pr42-mapped-exp-${suffix}`;
    const slugUnmappedLive = `pr42-unmapped-live-${suffix}`;
    await tx`
      INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at)
      VALUES
        ('US', ${slugExp}, FALSE, NULL, NOW() - INTERVAL '2 days'),
        ('US', ${slugMappedExp}, TRUE, '999842111', NOW() - INTERVAL '2 days'),
        ('US', ${slugUnmappedLive}, FALSE, NULL, NOW() + INTERVAL '2 days');
    `;
    const delTax = await deleteExpiredUnmappedTaxonomyBatch(tx, { lim: 500 });
    assert.ok(delTax.some((r) => r.slug === slugExp));
    const remTax = await tx`SELECT slug FROM public.pinterest_interest_taxonomy WHERE slug = ANY(${[slugExp, slugMappedExp, slugUnmappedLive]}::text[]) ORDER BY slug ASC;`;
    assert.deepEqual(remTax.map((r) => r.slug), [slugMappedExp, slugUnmappedLive].sort());
  });
}

async function provePillar2CookieSsot403AndRecovery(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createIsolatedWs(tx, `p2-cookie-${Date.now().toString(36)}`);
    const env = { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX };
    await addWorkspaceCookie(tx, wid, '_pinterest_sess=pr42_cookie_one_123456; _auth=1', { label: 'Cookie #1', env });
    await addWorkspaceCookie(tx, wid, '_pinterest_sess=pr42_cookie_two_654321; _auth=1', { label: 'Cookie #2', env });
    await tx`UPDATE public.workspace_cookie_pool SET cookie_health = 'valid' WHERE workspace_id = ${wid};`;
    const pool = await loadWorkspaceCookiePool(tx, wid, { env });
    assert.equal(pool.cookies.length, 2);

    const session = createShardCookiePoolSession({ sql: tx, workspaceId: wid, cookies: pool.cookies, shardIndex: 0, guardTtlMs: 1000 });
    const attemptedIds = [];
    const fo = await session.runWithCookieFailover(async (sel) => {
      attemptedIds.push(sel.cookieId);
      if (attemptedIds.length === 1) {
        const cd = await sel.authHooks.onAuthCooldown({ status: 403, url: 'https://www.pinterest.com/resource/BaseSearchResource/get/' });
        assert.equal(cd.triggered, true, 'Non-exempt Zone-A HTTP 403 without Retry-After must trigger cooldown immediately');
        assert.equal(cd.persisted, true, 'Zone-A HTTP 403 cooldown must persist to workspace_cookie_pool');
        return { failover: true, status: 403 };
      }
      await sel.authHooks.onAuthSuccess();
      return { failover: false, status: 200 };
    });
    assert.deepEqual([fo.ok, fo.attempts, attemptedIds.length], [true, 2, 2], 'HTTP 403 must immediately fail over to Cookie #2');
    assert.notEqual(attemptedIds[0], attemptedIds[1]);

    const firstId = attemptedIds[0];
    const [dbCd] = await tx`SELECT auth_cooldown_until > NOW() AS is_cooling FROM public.workspace_cookie_pool WHERE id = ${firstId};`;
    assert.equal(dbCd.is_cooling, true, 'workspace_cookie_pool.auth_cooldown_until must be persisted in PG16 after Zone-A 403');

    // Sticky s.expired: delayed peer-shard 200 OK must NOT overwrite 'expired', stale cookie_checked_at must NOT resurrect, strictly fresher probe DOES recover
    const slot1 = session.getSlotById(firstId);
    const hooks1 = session.getPrimaryAuthHooks();
    assert.equal(hooks1.getState().cookieId, firstId);
    await hooks1.onAuthExpired({ reason: 'HTTP 401 session expired' });
    assert.equal(slot1.expired, true);
    await persistVaultCookieValidSql(tx, wid, firstId);
    const [dbExp] = await tx`SELECT cookie_health FROM public.workspace_cookie_pool WHERE id = ${firstId};`;
    assert.equal(dbExp.cookie_health, 'expired', 'Ambient peer-shard 200 OK must NEVER overwrite expired cookie back to valid');

    await tx`UPDATE public.workspace_cookie_pool SET cookie_health = 'valid', cookie_checked_at = NOW() - INTERVAL '5 seconds', auth_cooldown_until = NULL, is_enabled = TRUE WHERE id = ${firstId};`;
    await session.refreshPoolHealth({ force: true, nowMs: Date.now() + 2000 });
    assert.equal(slot1.expired, true, 'Stale cookie_checked_at <= expiredDbCheckedAtMs must NEVER resurrect locally expired cookie');

    await tx`UPDATE public.workspace_cookie_pool SET cookie_health = 'valid', cookie_checked_at = NOW() + INTERVAL '2 seconds', auth_cooldown_until = NULL, is_enabled = TRUE WHERE id = ${firstId};`;
    await session.refreshPoolHealth({ force: true, nowMs: Date.now() + 3000 });
    assert.deepEqual([slot1.expired, slot1.cooldownUntilMs, session.hasEligibleSlot()], [false, 0, true], 'Strictly fresher operator probe must clear sticky s.expired & stale cooldown');
    const reselected = await session.selectActiveCookie({ nowMs: Date.now() + 4000 });
    assert.equal(reselected.ok, true);
    assert.equal(reselected.cookieId, firstId, 'Recovered primary Cookie #1 must immediately restore auth traffic');
  });
}

async function provePillar3Phase1BSkinnyAndHydrate(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWs(tx, `p3-p1b-${suffix}`);
    const [f] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'PR42 P1B Camp', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr42 p1b kw ${suffix}`}, ${`pr42-p1b-kw-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f.id}, ${wid}, ${kw.id}, TRUE);`;

    const [pSat, pUnh, pMiss, pStale] = ['999842300000000001', '999842300000000002', '999842300000000003', '999842300000000004'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, description, save_count, repin_count, is_hydrated, creation_method, created_at_pinterest, last_scraped_at, visual_annotations, pin_status) VALUES
        (${pSat}, 'Satisfied Today', 'SAT DESC', 150, 12, TRUE, 'pidgets', NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(tx, [{ name: 'oak' }])}, 'live'),
        (${pUnh}, 'Unhydrated Stub', 'UNH DESC', 10, 1, FALSE, 'unhydrated_stub', NOW() - INTERVAL '10 days', NOW(), '[]'::jsonb, 'live'),
        (${pMiss}, 'Missing DNA', 'MISS DESC', NULL, NULL, TRUE, 'pidgets', NULL, NOW(), '[]'::jsonb, 'live'),
        (${pStale}, 'Stale Hydrated', 'SACRED ORIGINAL DESCRIPTION', 200, 20, TRUE, 'pidgets', NOW() - INTERVAL '20 days', NOW() - INTERVAL '2 days', ${jsonbParam(tx, [{ name: 'pine' }])}, 'live');
    `;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${f.id}, ${wid}, ${pSat}, 'search', TRUE), (${f.id}, ${wid}, ${pUnh}, 'search', TRUE), (${f.id}, ${wid}, ${pMiss}, 'search', TRUE), (${f.id}, ${wid}, ${pStale}, 'search', TRUE);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, ${pStale}, 1, FALSE);`;

    // Pass 1 skinny manifest: excludes satisfied same-day pin, keeps unhydrated/missing-DNA/stale
    const dueRows = await fetchCampaignTrackedPinsForWorker(tx, { workspaceId: wid, folderId: f.id, workerIndex: 0, workerTotal: 1, force: false, forceDeep: false });
    assert.deepEqual(dueRows.map((r) => r.pin_id).sort(), [pMiss, pStale, pUnh].sort());
    for (const r of dueRows) {
      for (const wideCol of ['description', 'metadata', 'visual_annotations', 'alt_text', 'folder_positions']) {
        assert.equal(Object.prototype.hasOwnProperty.call(r, wideCol), false, `Pass 1 skinny row must omit ${wideCol}`);
      }
    }

    // --force bypasses same-day UTC skip
    const forcedRows = await fetchCampaignTrackedPinsForWorker(tx, { workspaceId: wid, folderId: f.id, workerIndex: 0, workerTotal: 1, force: true, forceDeep: false });
    assert.deepEqual(forcedRows.map((r) => r.pin_id).sort(), [pMiss, pSat, pStale, pUnh].sort());

    // EXPLAIN (FORMAT JSON) proving live idx_ctp_active_mod20 engages on 20-shard fetchCampaignTrackedPinsForWorker
    await tx`
      WITH fill AS (
        INSERT INTO public.universal_master_pins (pin_id, title, is_hydrated, last_scraped_at, pin_status)
        SELECT '9998423999000' || lpad(g::text, 5, '0'), 'Fill ' || g::text, FALSE, NOW() - INTERVAL '2 days', 'live'
        FROM generate_series(1, 240) AS g RETURNING pin_id
      )
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active)
      SELECT ${f.id}::int, ${wid}::int, pin_id, 'search', TRUE FROM fill;
    `;
    await tx`ANALYZE public.campaign_tracked_pins, public.universal_master_pins;`;
    const captured = [];
    const recTx = createExplainRecorder(tx, captured);
    await fetchCampaignTrackedPinsForWorker(recTx, { workspaceId: wid, folderId: f.id, workerIndex: 0, workerTotal: 20, force: false });
    assert.equal(captured.length, 1);
    await tx`SET LOCAL enable_seqscan = off;`;
    const ctpPlan = await explainCaptured(tx, captured[0]);
    await tx`SET LOCAL enable_seqscan = on;`;
    const ctpAnalysis = analyzeExplainPlan(ctpPlan);
    assert.ok(ctpAnalysis.indexNames.includes('idx_ctp_active_mod20'), `Expected idx_ctp_active_mod20 in EXPLAIN, got [${ctpAnalysis.indexNames.join(', ')}]`);

    // Pass 2 PK hydration drops ump.description and preserves existing PG16 description on upsert
    const hydrated = await hydratePhase1BChunkPins(tx, dueRows, { workspaceId: wid, folderId: f.id, includeSerpKeywordIds: true });
    const hStale = hydrated.find((p) => p.pin_id === pStale);
    assert.ok(hStale, 'Expected hydrated pStale');
    assert.equal(Object.prototype.hasOwnProperty.call(hStale, 'description'), false, 'Pass 2 hydratePhase1BChunkPins must omit ump.description');
    assert.deepEqual(hStale.folder_positions.map((fp) => fp.keyword_id), [Number(kw.id)]);
    await ingestPinsBatch(tx, [{ ...hStale, save_count: 255, description: '' }], { workspaceId: wid, skipSerpUpsert: true });
    const [afterUpsert] = await tx`SELECT description, save_count FROM public.universal_master_pins WHERE pin_id = ${pStale};`;
    assert.deepEqual([afterUpsert.description, Number(afterUpsert.save_count)], ['SACRED ORIGINAL DESCRIPTION', 255]);
  });
}

async function provePillar4ZeroDdlAndDeadMod20(sql) {
  const forcePass = await runMigrations({ sqlClient: sql, force: true });
  const noopPass = await runMigrations({ sqlClient: sql });
  const expectedMigCount = CANONICAL_V6_MIGRATIONS.length;
  assert.deepEqual([forcePass.applied, noopPass.applied, expectedMigCount], [expectedMigCount, 0, expectedMigCount]);

  const [inv] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e')) AS funcs,
      (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
      to_regclass('public.idx_cgn_seed_mod20') AS dead_seed,
      to_regclass('public.idx_cgn_candidate_mod20') AS dead_cand,
      to_regclass('public.idx_cpgs_queued_mod20') AS dead_cpgs,
      to_regclass('public.idx_ctp_active_mod20') AS live_ctp;
  `;
  assert.deepEqual([inv.tables, inv.matviews, inv.funcs, inv.triggers, inv.migrations], [EXPECTED_V6_BASE_TABLE_COUNT, 0, 4, 4, expectedMigCount]);
  assert.deepEqual([inv.dead_seed, inv.dead_cand, inv.dead_cpgs], [null, null, null], 'All 3 dead mod20 indexes must be dropped');
  assert.ok(inv.live_ctp, 'Live idx_ctp_active_mod20 MUST be preserved');

  const recorded = [];
  const recSql = createExplainRecorder(sql, recorded);
  const hyg = await runPostMigrationDataHygiene(recSql);
  assert.deepEqual(hyg.droppedDeadIndexes, []);
  const ddlHits = recorded.filter((q) => /\bDROP\s+INDEX\b|\bALTER\s+TABLE\b|\bCREATE\s+/i.test(q.strings.join(' ')));
  assert.equal(ddlHits.length, 0, 'Repeat runPostMigrationDataHygiene must execute 0 DDL statements');
  // Prove active-tx fallback cleanly drops a recreated dead index inside a rolled-back transaction (non-concurrent fallback)
  await withRolledBackTx(sql, async (tx) => {
    await tx`CREATE INDEX idx_cpgs_queued_mod20 ON public.campaign_pin_graph_seeds (seed_pin_id);`;
    const txHyg = await runPostMigrationDataHygiene(tx);
    assert.deepEqual(txHyg.droppedDeadIndexes, ['public.idx_cpgs_queued_mod20']);
    const [gone] = await tx`SELECT to_regclass('public.idx_cpgs_queued_mod20') AS idx;`;
    assert.equal(gone.idx, null);
  });
}

async function provePillar5Crossover3dOption4a(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const ws1 = await createIsolatedWs(tx, `p5-ws1-${suffix}`);
    const ws2 = await createIsolatedWs(tx, `p5-ws2-${suffix}`);
    invalidateWorkspaceCaches(ws1);
    invalidateWorkspaceCaches(ws2);
    try {
      const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'PR42 WS1 3D', 'default') RETURNING id;`;
      const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws2}, 'PR42 WS2 Day1', 'default') RETURNING id;`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr42 crossover kw ${suffix}`}, ${`pr42-crossover-kw-${suffix}`}) RETURNING id;`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active, added_at) VALUES (${f1.id}, ${ws1}, ${kw.id}, TRUE, NOW() - INTERVAL '5 days'), (${f2.id}, ${ws2}, ${kw.id}, TRUE, NOW());`;

      const [pShared, pTopRepin, pMid, pCeiling, pHydJump, pSparse] = ['999842500000000001', '999842500000000002', '999842500000000003', '999842500000000004', '999842500000000005', '999842500000000006'];
      await tx`INSERT INTO public.domain_facts (domain, age_days, age_years) VALUES ('pr42-baby-shop.com', 180, 0.5) ON CONFLICT (domain) DO UPDATE SET age_days = 180, age_years = 0.5;`;
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, save_count, repin_count, daily_save_velocity, is_hydrated, created_at_pinterest, last_scraped_at, pin_status)
        VALUES
          (${pShared}, 'Shared Top Saves 3D', 'pr42-baby-shop.com', 350, 65, 0, TRUE, NOW() - INTERVAL '40 days', NOW(), 'live'),
          (${pTopRepin}, 'Top Repins 3D', 'pr42-baby-shop.com', 540, 220, 15, TRUE, NOW() - INTERVAL '40 days', NOW(), 'live'),
          (${pMid}, 'Page2 Mid 3D', NULL, 110, 15, 0, TRUE, NOW() - INTERVAL '40 days', NOW(), 'live'),
          (${pCeiling}, 'Ceiling 10M+ Pin', NULL, 10000005, 50, 0, TRUE, NOW() - INTERVAL '40 days', NOW(), 'live'),
          (${pHydJump}, 'Hydration Jump Pin', NULL, 5000, 10, 0, TRUE, NOW() - INTERVAL '180 days', NOW(), 'live'),
          (${pSparse}, 'Sparse 7d-Lookback Pin', NULL, 900, 40, 0, TRUE, NOW() - INTERVAL '40 days', NOW() - INTERVAL '4 days', 'live');
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at, crawled_at)
        VALUES
          (${ws1}, ${kw.id}, ${pShared}, 1, FALSE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pTopRepin}, 2, FALSE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pMid}, 3, FALSE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pCeiling}, 4, FALSE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pHydJump}, 5, FALSE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pSparse}, 6, FALSE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'),
          (${ws2}, ${kw.id}, ${pShared}, 1, FALSE, NOW(), NOW());
      `;
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated)
        VALUES
          (${pShared}, (NOW() AT TIME ZONE 'UTC')::date - 5, 100, 10, TRUE),
          (${pShared}, (NOW() AT TIME ZONE 'UTC')::date - 3, 120, 15, TRUE),
          (${pShared}, (NOW() AT TIME ZONE 'UTC')::date, 350, 65, TRUE),
          (${pTopRepin}, (NOW() AT TIME ZONE 'UTC')::date - 3, 500, 20, TRUE),
          (${pTopRepin}, (NOW() AT TIME ZONE 'UTC')::date, 540, 220, TRUE),
          (${pMid}, (NOW() AT TIME ZONE 'UTC')::date - 3, 100, 5, TRUE),
          (${pMid}, (NOW() AT TIME ZONE 'UTC')::date, 110, 15, TRUE),
          (${pCeiling}, (NOW() AT TIME ZONE 'UTC')::date - 3, 100, 40, TRUE),
          (${pCeiling}, (NOW() AT TIME ZONE 'UTC')::date, 10000005, 40, TRUE),
          (${pHydJump}, (NOW() AT TIME ZONE 'UTC')::date - 3, 0, 10, FALSE),
          (${pHydJump}, (NOW() AT TIME ZONE 'UTC')::date, 5000, 10, TRUE),
          (${pSparse}, (NOW() AT TIME ZONE 'UTC')::date - 7, 500, 20, TRUE),
          (${pSparse}, (NOW() AT TIME ZONE 'UTC')::date - 4, 900, 40, TRUE);
      `;

      const baseOpts = { scope: 'all', page: 1, pageSize: 2, q: '', tags: [], tagMode: 'anchors', domain: '', creator: '', surging24h: false, fresh14d: false, youngDomains: false, linkless: false };
      // Sparse pin (+400 over d-7 -> d-4) ranks #1 via 30-day lookback parity, followed by pShared (+230)
      const rowsSave3d = await queryAggregatedFolderPins(tx, f1.id, ws1, { queryOpts: { ...baseOpts, window: '3d', sort: 'velocity_desc' }, totalKeywords: 1 });
      assert.deepEqual(rowsSave3d.map((r) => r.pin_id), [pSparse, pShared], '30d lookback parity must rank pSparse (+400) before pShared (+230)');
      const sum3d = rowsSave3d[0]._sql_summary;
      assert.deepEqual([Number(sum3d.saves_3d_total), Number(sum3d.repins_3d_total)], [680, 280], 'Campaign-wide 3d KPI must sum across all pages (incl. sparse pin) while suppressing 10M+ & hydration jump to 0');

      const full3d = await calculateFolderCrossover(tx, f1.id, { workspaceId: ws1, refresh: true, window: '3d', sort: 'velocity_desc', page: 1, pageSize: 2 });
      const full24 = await calculateFolderCrossover(tx, f1.id, { workspaceId: ws1, refresh: true, window: '24h', sort: 'velocity_desc', page: 1, pageSize: 2 });
      assert.deepEqual([full3d.summary.multi_window_gains['3d'].saves, full3d.summary.multi_window_gains['3d'].repins], [680, 280]);
      assert.deepEqual(full24.summary.multi_window_gains['3d'], { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 }, 'Multi-page 24h must NOT leak 2-pin page sum into 3d KPI');
      assert.equal(full24.summary.breakout_baby_domains_count, full3d.summary.breakout_baby_domains_count, 'breakout_baby_domains_count must stay strictly window-invariant across 24h & 3d');
      assert.equal(full3d.summary.breakout_baby_domains_count, 1, 'Only pTopRepin (24h vel > 0) qualifies, matching row-level enrichment');

      const rowsRepin3d = await queryAggregatedFolderPins(tx, f1.id, ws1, { queryOpts: { ...baseOpts, window: '3d', sort: 'repins_24h_desc' }, totalKeywords: 1 });
      assert.deepEqual(rowsRepin3d.map((r) => r.pin_id), [pTopRepin, pShared], '3d repins_24h_desc must rank pTopRepin (+200) before pShared (+50)');

      // WS1 === WSN strict Day-1 isolation: pShared admitted today in WS2 gets NULL 3d gains (0% WS1 history bleed)
      const rowsWs2 = await queryAggregatedFolderPins(tx, f2.id, ws2, { queryOpts: { ...baseOpts, window: '3d', sort: 'velocity_desc', pageSize: 10 }, totalKeywords: 1 });
      assert.equal(rowsWs2.length, 1);
      assert.deepEqual([rowsWs2[0]._sql_summary.saves_3d_total, rowsWs2[0]._sql_summary.repins_3d_total], [null, null], 'WS2 Day-1 admission must return NULL 3d gains with 0% leak from WS1 history');

      // EXPLAIN (FORMAT JSON): 0 pins_daily_metrics scans inside CTE base_pins on default window=24h and window=all
      for (const win of ['24h', 'all']) {
        const cap = [];
        const recTx = createExplainRecorder(tx, cap);
        await queryAggregatedFolderPins(recTx, f1.id, ws1, { queryOpts: { ...baseOpts, window: win, sort: 'velocity_desc' }, totalKeywords: 1 });
        assert.equal(cap.length, 1);
        assert.equal(cap[0].strings.join(' ').includes('pin_3d_metrics'), false, `window=${win} SQL must omit pin_3d_metrics CTE completely`);
        const plan = await explainCaptured(tx, cap[0]);
        const baseNodes = findPlanNodes(plan, (n) => n['Subplan Name'] === 'CTE base_pins');
        assert.equal(baseNodes.length, 1, `window=${win} must plan CTE base_pins`);
        assert.equal(subtreeHasRelation(baseNodes[0], 'pins_daily_metrics'), false, `window=${win} CTE base_pins must execute 0 pins_daily_metrics scans`);
      }
      // Positive EXPLAIN proof on window=3d: pins_daily_metrics_pkey serves pin_3d_metrics inside CTE base_pins
      const cap3d = [];
      const rec3d = createExplainRecorder(tx, cap3d);
      await queryAggregatedFolderPins(rec3d, f1.id, ws1, { queryOpts: { ...baseOpts, window: '3d', sort: 'velocity_desc' }, totalKeywords: 1 });
      await tx`SET LOCAL enable_seqscan = off;`;
      const plan3d = await explainCaptured(tx, cap3d[0]);
      await tx`SET LOCAL enable_seqscan = on;`;
      const base3d = findPlanNodes(plan3d, (n) => n['Subplan Name'] === 'CTE base_pins');
      assert.equal(subtreeHasRelation(base3d[0], 'pins_daily_metrics'), true, 'window=3d CTE base_pins must scan pins_daily_metrics via pin_3d_metrics');
      assert.ok(analyzeExplainPlan(plan3d).indexNames.includes('pins_daily_metrics_pkey'), 'window=3d must use pins_daily_metrics_pkey');
    } finally {
      invalidateWorkspaceCaches(ws1);
      invalidateWorkspaceCaches(ws2);
    }
  });
}

export async function runPr42HardeningAndCrossover3dPg16Tests(sql, databaseUrl) {
  await provePillar1DeadlockAndPkRetention(sql, databaseUrl);
  await provePillar2CookieSsot403AndRecovery(sql);
  await provePillar3Phase1BSkinnyAndHydrate(sql);
  await provePillar4ZeroDdlAndDeadMod20(sql);
  await provePillar5Crossover3dOption4a(sql);
}
