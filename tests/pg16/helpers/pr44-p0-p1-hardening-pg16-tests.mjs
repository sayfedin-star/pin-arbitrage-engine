/**
 * tests/pg16/helpers/pr44-p0-p1-hardening-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Regression Proof Suite for PR #44 Red-Team Closures (`<= 490 NL`, 0 `node:fs`):
 *  (1) P0-1 Option B True Nullable `3d` Delta SSOT:
 *      - Migration 009 drops `DEFAULT 0` on `competitor_profiles.{delta_reach_3d,delta_views_3d}`,
 *        resets un-baselined `0`-defaulted aged rows to `NULL` (even on `--force` replays), and
 *        preserves authentic baselined flat-`0` rows with a `recorded_date <= today - 3` snapshot.
 *      - `loadCreatorHistoryBaselinesBatch` & `loadCompetitorHistoryBaselines` omit `<3d` `earliest` fallback.
 *      - All 4 profile writers (`upsertCreatorProfileMetricsBatch`, `flushCreatorProfilesChunk`,
 *        `upsertSyncedCompetitorProfileSql`, `persistCompetitorSyncArtifacts`) persist `NULL` on `<3d`
 *        (including `10M+` clamp creators) and authentic `0` on baselined flat-`0`.
 *      - Overview `3d` audience gains excludes aged unsynced `NULL` creators while counting baselined `0`.
 *  (2) P1-1..P1-3 & P2-1 Split-Cache & Degraded-Refresh Hardening on Real PG16:
 *      - Delimiter-collision immunity across `crossoverViewCache` keys (`|`, `,`).
 *      - Concurrent invalidation mid-SQL rejected by `crossoverSummaryCache.set(..., { ttlMs, epochSnapshot })`.
 *      - Degraded `refresh=true` evicts stale `crossoverViewCache` & clears `folderForceRefreshCooldown`.
 *      - `pinId`-only invalidation (`scopes: ['pins']`) bumps `folders_ws` & evicts WS1 Overview caches cleanly.
 */

import assert from 'node:assert/strict';

import { runMigrations } from '../../../scripts/migrate.mjs';
import { buildCreatorProfileMetricRecord } from '../../../src/modules/creators/creator-profile-metric-builder.mjs';
import {
  loadCreatorHistoryBaselinesBatch,
  upsertCreatorProfileMetricsBatch
} from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { flushCreatorProfilesChunk } from '../../../scripts/lib/creator-velocity-profile-flush.mjs';
import {
  loadCompetitorHistoryBaselines,
  computeCompetitorProfileMetrics
} from '../../../src/modules/creators/competitors-profile-sync-helpers.mjs';
import { upsertSyncedCompetitorProfileSql } from '../../../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { persistCompetitorSyncArtifacts } from '../../../src/modules/creators/competitors-sync-persist.mjs';
import {
  buildFolderCacheKey,
  crossoverSummaryCache,
  folderForceRefreshCooldown,
  invalidateFolderCache,
  invalidateWorkspaceCaches
} from '../../../src/lib/cache-registry.mjs';
import { PINTEREST_CEILING_VALUE } from '../../../src/core/pinterest/pin-metrics.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { parseCrossoverQueryOptions } from '../../../src/modules/keywords/folders-crossover-query.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr44_p0p1_rollback__');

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

async function createIsolatedWs(db, slug) {
  const [ws] = await db`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PR44H ${slug}`}, ${slug}, 'zap', FALSE)
    RETURNING id;
  `;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

function createDeferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function wrapSqlProxy(baseSql, interceptor) {
  return new Proxy(baseSql, {
    apply(target, thisArg, args) {
      return interceptor(target, thisArg, args);
    }
  });
}

async function proveP01TrueNullable3dDeltasPg16(sql) {
  const suffix = Date.now().toString(36);
  const uAgedUnbaselined = `pr44_p01_aged_unb_${suffix}`;
  const uBaselinedFlat0 = `pr44_p01_base_flat0_${suffix}`;
  const seededIds = [];
  try {
    // 1. Seed pre-Migration-009-style 0-defaulted aged un-baselined row + authentic baselined flat-0 row
    const [rUnb, rBase] = await sql`
      INSERT INTO public.competitor_profiles (
        username, display_name, monthly_reach, profile_views,
        delta_reach_24h, delta_views_24h, delta_reach_3d, delta_views_3d,
        last_synced_at, created_at, profile_status
      ) VALUES
        (${uAgedUnbaselined}, 'Aged Unbaselined', 150000, 300000, 0, 0, 0, 0, NULL, NOW() - INTERVAL '10 days', 'active'),
        (${uBaselinedFlat0}, 'Baselined Flat 0', 120000, 220000, 0, 0, 0, 0, NOW(), NOW() - INTERVAL '10 days', 'active')
      RETURNING id;
    `;
    seededIds.push(Number(rUnb.id), Number(rBase.id));
    await sql`
      INSERT INTO public.competitor_history_snapshots (
        competitor_id, recorded_date, monthly_reach, profile_views, total_pins, total_boards
      ) VALUES (${rBase.id}, (NOW() AT TIME ZONE 'UTC')::date - 3, 120000, 220000, 50, 5);
    `;

    // Replay Migration 009 (--force x2 + noop)
    await runMigrations({ sqlClient: sql, force: true });
    await runMigrations({ sqlClient: sql, force: true });
    const noop = await runMigrations({ sqlClient: sql });
    assert.equal(noop.applied, 0);

    const cols = await sql`
      SELECT column_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'competitor_profiles'
        AND column_name IN ('delta_reach_3d', 'delta_views_3d')
      ORDER BY column_name ASC;
    `;
    assert.deepEqual(
      cols.map((c) => [c.column_name, c.is_nullable, c.column_default]),
      [['delta_reach_3d', 'YES', null], ['delta_views_3d', 'YES', null]],
      'Migration 009 must leave delta_reach_3d & delta_views_3d nullable with NULL default'
    );

    const afterMig = await sql`
      SELECT username, delta_reach_3d, delta_views_3d
      FROM public.competitor_profiles
      WHERE id = ANY(${seededIds}::int[]);
    `;
    const byU = Object.fromEntries(afterMig.map((r) => [r.username, r]));
    assert.deepEqual([byU[uAgedUnbaselined].delta_reach_3d, byU[uAgedUnbaselined].delta_views_3d], [null, null], 'Un-baselined 0-defaulted aged row must reset to NULL');
    assert.deepEqual([Number(byU[uBaselinedFlat0].delta_reach_3d), Number(byU[uBaselinedFlat0].delta_views_3d)], [0, 0], 'Authentic baselined flat-0 row must remain 0');
  } finally {
    if (seededIds.length > 0) {
      await sql`DELETE FROM public.competitor_history_snapshots WHERE competitor_id = ANY(${seededIds}::int[]);`.catch(() => {});
      await sql`DELETE FROM public.competitor_profiles WHERE id = ANY(${seededIds}::int[]);`.catch(() => {});
    }
  }

  // 2. Writers, baseline loaders (no <3d earliest fallback), and Overview 3d reader inside rolled-back tx
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createIsolatedWs(tx, `p01-${suffix}`);
    invalidateWorkspaceCaches(ws);
    try {
      const [cpDay1, cpCeilDay1, cpDay4Flat, cpDay4Grow] = await tx`
        INSERT INTO public.competitor_profiles (
          username, display_name, monthly_reach, profile_views, last_synced_at, created_at, profile_status
        ) VALUES
          ('p01_day1_only', 'Day1 Only', 100000, 200000, NULL, NOW() - INTERVAL '8 days', 'active'),
          ('p01_ceil_day1', 'Ceil Day1', ${PINTEREST_CEILING_VALUE}, ${PINTEREST_CEILING_VALUE}, NULL, NOW() - INTERVAL '8 days', 'active'),
          ('p01_day4_flat', 'Day4 Flat0', 80000, 160000, NOW(), NOW() - INTERVAL '8 days', 'active'),
          ('p01_day4_grow', 'Day4 Grow', 200000, 400000, NOW(), NOW() - INTERVAL '8 days', 'active')
        RETURNING id, username;
      `;
      // cpDay1 & cpCeilDay1 have ONLY a 1-day-old snapshot (<3d); cpDay4Flat & cpDay4Grow have a 3-day-old snapshot
      await tx`
        INSERT INTO public.competitor_history_snapshots (
          competitor_id, recorded_date, monthly_reach, profile_views, total_pins, total_boards
        ) VALUES
          (${cpDay1.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 90000, 180000, 20, 2),
          (${cpCeilDay1.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, ${PINTEREST_CEILING_VALUE}, ${PINTEREST_CEILING_VALUE}, 30, 3),
          (${cpDay4Flat.id}, (NOW() AT TIME ZONE 'UTC')::date - 3, 80000, 160000, 40, 4),
          (${cpDay4Grow.id}, (NOW() AT TIME ZONE 'UTC')::date - 3, 188000, 380000, 50, 5);
      `;

      // Both batch and single baseline loaders must return baseline3d === null for <3d creators (zero earliest fallback)
      const batchHist = await loadCreatorHistoryBaselinesBatch(tx, [cpDay1.id, cpDay4Flat.id, cpDay4Grow.id]);
      assert.ok(batchHist.get(cpDay1.id).prior24h, 'cpDay1 must still have prior24h');
      assert.equal(batchHist.get(cpDay1.id).baseline3d, null, 'loadCreatorHistoryBaselinesBatch must return null baseline3d when only <3d snapshot exists');
      assert.equal(Number(batchHist.get(cpDay4Flat.id).baseline3d?.monthly_reach), 80000);

      const singleHistDay1 = await loadCompetitorHistoryBaselines(tx, cpDay1.id);
      assert.ok(singleHistDay1.prior24h);
      assert.equal(singleHistDay1.baseline3d, null, 'loadCompetitorHistoryBaselines must return null baseline3d when only <3d snapshot exists');
      const singleHistDay4 = await loadCompetitorHistoryBaselines(tx, cpDay4Grow.id);
      assert.equal(Number(singleHistDay4.baseline3d?.monthly_reach), 188000);

      // Writer 1 & 2: buildCreatorProfileMetricRecord + upsertCreatorProfileMetricsBatch (sub-10M <3d, 10M+ <3d, baselined flat-0)
      const builtDay1 = buildCreatorProfileMetricRecord(
        { id: cpDay1.id, username: 'p01_day1_only', monthly_reach: 90000, profile_views: 180000 },
        { ok: true, monthly_reach: 100000, profile_views: 200000, total_pins: 22, total_boards: 2 },
        batchHist.get(cpDay1.id)
      );
      const builtCeilDay1 = buildCreatorProfileMetricRecord(
        { id: cpCeilDay1.id, username: 'p01_ceil_day1', monthly_reach: PINTEREST_CEILING_VALUE, profile_views: PINTEREST_CEILING_VALUE },
        { ok: true, monthly_reach: PINTEREST_CEILING_VALUE, profile_views: PINTEREST_CEILING_VALUE, total_pins: 31, total_boards: 3 },
        { prior24h: { monthly_reach: PINTEREST_CEILING_VALUE, profile_views: PINTEREST_CEILING_VALUE }, baseline3d: null, baseline7d: null }
      );
      const builtFlat = buildCreatorProfileMetricRecord(
        { id: cpDay4Flat.id, username: 'p01_day4_flat', monthly_reach: 80000, profile_views: 160000 },
        { ok: true, monthly_reach: 80000, profile_views: 160000, total_pins: 40, total_boards: 4 },
        batchHist.get(cpDay4Flat.id)
      );
      assert.deepEqual([builtDay1.record.delta_reach_3d, builtDay1.record.delta_views_3d], [null, null]);
      assert.deepEqual([builtCeilDay1.record.delta_reach_3d, builtCeilDay1.record.delta_views_3d], [null, null]);
      assert.deepEqual([builtFlat.record.delta_reach_3d, builtFlat.record.delta_views_3d], [0, 0]);
      await upsertCreatorProfileMetricsBatch(tx, [builtDay1.record, builtCeilDay1.record, builtFlat.record], { forceRefresh: true });

      // Writer 3: flushCreatorProfilesChunk preserves NULL for un-baselined and writes authentic 12000 for baselined grow
      await flushCreatorProfilesChunk(tx, [
        { competitor_id: cpDay1.id, ...builtDay1.record },
        {
          competitor_id: cpDay4Grow.id,
          username: 'p01_day4_grow',
          display_name: 'Day4 Grow',
          monthly_reach: 200000,
          profile_views: 400000,
          delta_reach_24h: 4000,
          delta_reach_3d: 12000,
          reach_delta_7d: 20000,
          delta_views_24h: 8000,
          delta_views_3d: 20000,
          views_delta_7d: 30000,
          total_pins: 50,
          delta_pins_24h: 1,
          pins_delta_7d: 3,
          total_boards: 5,
          delta_boards_24h: 0,
          boards_delta_7d: 0,
          follower_count: 1000,
          following_count: 50,
          profile_status: 'active',
          meta_update: {}
        }
      ]);

      // Writer 4: computeCompetitorProfileMetrics + upsertSyncedCompetitorProfileSql + persistCompetitorSyncArtifacts
      const syncNoBase = computeCompetitorProfileMetrics({
        res: { monthly_reach: 100000, profile_views: 200000, total_pins: 22, total_boards: 2 },
        rawReach: 100000, rawViews: 200000,
        existingProfile: { monthly_reach: 90000, profile_views: 180000 },
        cleanUsername: 'p01_day1_only',
        prior24h: singleHistDay1.prior24h, baseline3d: null, baseline7d: null
      });
      assert.deepEqual([syncNoBase.deltaReach3d, syncNoBase.deltaViews3d], [null, null]);
      const upSynced = await upsertSyncedCompetitorProfileSql(tx, {
        cleanUsername: 'p01_day1_only', displayName: 'Day1 Only', avatarUrl: null, decodedBio: null, decodedWebsite: null,
        monthlyReach: 100000, deltaReach24h: 10000, deltaReach3d: syncNoBase.deltaReach3d, reachDelta7d: 0,
        profileViews: 200000, deltaViews24h: 20000, deltaViews3d: syncNoBase.deltaViews3d, viewsDelta7d: 0,
        totalPins: 22, deltaPins24h: 2, pinsDelta7d: 0, totalBoards: 2, deltaBoards24h: 0, boardsDelta7d: 0,
        followers: 100, following: 10, metaUpdate: {}, forceRefresh: true
      });
      assert.deepEqual([upSynced.delta_reach_3d, upSynced.delta_views_3d], [null, null]);
      await persistCompetitorSyncArtifacts(tx, { updated: upSynced, isPulseOnly: true, deltas: syncNoBase });

      const persisted = await tx`
        SELECT username, delta_reach_3d, delta_views_3d
        FROM public.competitor_profiles
        WHERE id = ANY(${[cpDay1.id, cpCeilDay1.id, cpDay4Flat.id, cpDay4Grow.id]}::int[]);
      `;
      const pMap = Object.fromEntries(persisted.map((r) => [r.username, r]));
      assert.deepEqual([pMap.p01_day1_only.delta_reach_3d, pMap.p01_day1_only.delta_views_3d], [null, null]);
      assert.deepEqual([pMap.p01_ceil_day1.delta_reach_3d, pMap.p01_ceil_day1.delta_views_3d], [null, null]);
      assert.deepEqual([Number(pMap.p01_day4_flat.delta_reach_3d), Number(pMap.p01_day4_flat.delta_views_3d)], [0, 0]);
      assert.deepEqual([Number(pMap.p01_day4_grow.delta_reach_3d), Number(pMap.p01_day4_grow.delta_views_3d)], [12000, 20000]);

      // Overview 3d reader: aged unsynced/un-baselined NULL creators NEVER inflate matched_3d_creators_count or flip null -> 0
      const [fOnlyNull] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws}, 'P01 Null Only', 'default') RETURNING id;`;
      const [fMixed] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws}, 'P01 Mixed', 'default') RETURNING id;`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`p01 kw ${suffix}`}, ${`p01-kw-${suffix}`}) RETURNING id;`;
      const pId = `9944200${String(ws).padStart(11, '0')}`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fOnlyNull.id}, ${ws}, ${kw.id}, TRUE), (${fMixed.id}, ${ws}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, save_count, pin_status, is_hydrated) VALUES (${pId}, 'P01 Pin', 'p01_day1_only', 100, 'live', TRUE);`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws}, ${kw.id}, ${pId}, 1, FALSE);`;
      await tx`
        INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active)
        VALUES
          (${fOnlyNull.id}, ${ws}, ${cpDay1.id}, TRUE),
          (${fOnlyNull.id}, ${ws}, ${cpCeilDay1.id}, TRUE),
          (${fMixed.id}, ${ws}, ${cpDay1.id}, TRUE),
          (${fMixed.id}, ${ws}, ${cpDay4Flat.id}, TRUE),
          (${fMixed.id}, ${ws}, ${cpDay4Grow.id}, TRUE);
      `;

      const ovNull = await calculateFolderCrossover(tx, fOnlyNull.id, { workspaceId: ws, window: '3d', refresh: true });
      assert.equal(ovNull.summary.competitor_audience_gains['3d'], null, 'Un-baselined aged creators must keep 3d audience gains null');
      assert.equal(ovNull.summary.competitor_audience_gains.matched_3d_creators_count, 0);

      const ovMixed = await calculateFolderCrossover(tx, fMixed.id, { workspaceId: ws, window: '3d', refresh: true });
      assert.equal(ovMixed.summary.competitor_audience_gains['3d'], 12000);
      assert.equal(ovMixed.summary.competitor_audience_gains.matched_3d_creators_count, 2, 'Only authentic baselined flat-0 + growing creators count toward matched_3d_creators_count');
    } finally {
      invalidateWorkspaceCaches(ws);
    }
  });
}

async function proveP1AndP21CacheHardeningPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const ws1 = await createIsolatedWs(tx, `p1-ws1-${suffix}`);
    const ws2 = await createIsolatedWs(tx, `p1-ws2-${suffix}`);
    invalidateWorkspaceCaches(ws1);
    invalidateWorkspaceCaches(ws2);
    try {
      const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'P1 Camp 1', 'default') RETURNING id;`;
      const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws2}, 'P1 Camp 2', 'default') RETURNING id;`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`p1 kw ${suffix}`}, ${`p1-kw-${suffix}`}) RETURNING id;`;
      const [p1, p2, p3] = ['994430000000000001', '994430000000000002', '994430000000000003'];
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1}, ${kw.id}, TRUE), (${ws2}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${ws1}, ${kw.id}, TRUE), (${f2.id}, ${ws2}, ${kw.id}, TRUE);`;
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, is_linkless, save_count, pin_status, is_hydrated)
        VALUES
          (${p1}, 'P1 Pin Alpha', 'alpha.example', 'alpha.example', FALSE, 100, 'live', TRUE),
          (${p2}, 'P1 Pin Linkless', NULL, '', TRUE, 55, 'live', TRUE),
          (${p3}, 'P1 Pin Third', 'beta.example', 'beta.example', FALSE, 250, 'live', TRUE);
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
        VALUES (${ws1}, ${kw.id}, ${p1}, 1, FALSE), (${ws2}, ${kw.id}, ${p1}, 1, FALSE);
      `;

      // P1-1: Unambiguous JSON cacheSuffix prevents all 4 delimiter collisions
      assert.notEqual(
        parseCrossoverQueryOptions({ domain: '__linkless__|c=alice', creator: 'bob' }).cacheSuffix,
        parseCrossoverQueryOptions({ domain: '__linkless__', creator: 'alice|c=bob' }).cacheSuffix
      );
      assert.notEqual(
        parseCrossoverQueryOptions({ tag: ['a,b', 'c'] }).cacheSuffix,
        parseCrossoverQueryOptions({ tag: 'a,b,c' }).cacheSuffix
      );
      assert.notEqual(
        parseCrossoverQueryOptions({ q: 'pizza|t=vegan', tag: ['keto'] }).cacheSuffix,
        parseCrossoverQueryOptions({ q: 'pizza', tag: ['vegan|t=keto'] }).cacheSuffix
      );
      assert.notEqual(
        parseCrossoverQueryOptions({ tag_mode: 'anchors|d=etsy.com', domain: '' }).cacheSuffix,
        parseCrossoverQueryOptions({ tag_mode: 'anchors', domain: 'etsy.com|d=' }).cacheSuffix
      );

      // P1-2: Concurrent invalidation mid-SQL MUST reject stale crossoverSummaryCache write
      const entered = createDeferred();
      const release = createDeferred();
      let pausedOnce = false;
      const racingTx = wrapSqlProxy(tx, (target, thisArg, args) => {
        const qText = Array.isArray(args[0]) ? args[0].join(' ') : '';
        if (!pausedOnce && /FROM combined_pins cp/i.test(qText)) {
          pausedOnce = true;
          return (async () => {
            const rows = await Reflect.apply(target, thisArg, args);
            entered.resolve();
            await release.promise;
            return rows;
          })();
        }
        return Reflect.apply(target, thisArg, args);
      });

      const reqA = calculateFolderCrossover(racingTx, f1.id, { workspaceId: ws1, window: '24h', page: 1, pageSize: 10 });
      await entered.promise;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws1}, ${kw.id}, ${p2}, 2, FALSE);`;
      invalidateFolderCache(f1.id, ws1);
      release.resolve();
      const resA = await reqA;
      assert.equal(resA.summary.total_unique_pins, 1);

      const summaryKey1 = `${buildFolderCacheKey(f1.id, ws1)}:summary:24h`;
      assert.equal(crossoverSummaryCache.get(summaryKey1), undefined, 'P1-2: concurrent invalidation must prevent stale reqA summary from poisoning crossoverSummaryCache');
      const resB = await calculateFolderCrossover(tx, f1.id, { workspaceId: ws1, window: '24h', page: 1, pageSize: 10 });
      assert.equal(resB.summary.total_unique_pins, 2, 'P1-2: post-invalidation reqB must observe fresh 2-pin summary with zero split-brain');

      // P1-3: Degraded refresh=true must evict pre-existing stale crossoverViewCache & clear folderForceRefreshCooldown
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws1}, ${kw.id}, ${p3}, 3, FALSE);`;
      const degradedTx = wrapSqlProxy(tx, (target, thisArg, args) => {
        const qText = Array.isArray(args[0]) ? args[0].join(' ') : '';
        if (/FROM pins_daily_metrics m|pin_baselines AS MATERIALIZED/i.test(qText)) return Promise.reject(new Error('simulated transient timeout'));
        return Reflect.apply(target, thisArg, args);
      });
      const degRes = await calculateFolderCrossover(degradedTx, f1.id, { workspaceId: ws1, window: '24h', page: 1, pageSize: 10, refresh: true });
      assert.equal(degRes.degraded, true);
      assert.equal(folderForceRefreshCooldown.has(buildFolderCacheKey(f1.id, ws1)), false, 'P1-3: degraded refresh=true must release folderForceRefreshCooldown');
      const recovered = await calculateFolderCrossover(tx, f1.id, { workspaceId: ws1, window: '24h', page: 1, pageSize: 10, refresh: false });
      assert.equal(recovered.summary.total_unique_pins, 3, 'P1-3: stale 2-pin view must be evicted on degraded refresh so next read fetches fresh 3 pins');

      // P2-1: pinId-only invalidation (scopes: ['pins']) bumps folders_ws and evicts WS1 Overview caches while keeping WS2 warm
      await calculateFolderCrossover(tx, f2.id, { workspaceId: ws2, window: '24h', page: 1, pageSize: 10 });
      const summaryKey2 = `${buildFolderCacheKey(f2.id, ws2)}:summary:24h`;
      assert.ok(crossoverSummaryCache.get(summaryKey1));
      assert.ok(crossoverSummaryCache.get(summaryKey2));
      invalidateWorkspaceCaches(ws1, { pinId: p1, scopes: ['pins'] });
      assert.equal(crossoverSummaryCache.get(summaryKey1), undefined, 'P2-1: pinId-only invalidation must evict WS1 crossoverSummaryCache via folders_ws');
      assert.ok(crossoverSummaryCache.get(summaryKey2), 'P2-1: WS2 crossoverSummaryCache must stay warm');
    } finally {
      invalidateWorkspaceCaches(ws1);
      invalidateWorkspaceCaches(ws2);
    }
  });
}

export async function runPr44P0P1HardeningPg16Tests(sql) {
  await proveP01TrueNullable3dDeltasPg16(sql);
  await proveP1AndP21CacheHardeningPg16(sql);
}
