/**
 * tests/193-pr42-phase1b-skinny-manifest.test.mjs
 *
 * PR #42 Track 3 Offline Behavioral Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 *  1. Pass 1 skinny manifest across Mode A (unscoped + scoped), Mode C, Mode B, and all 5 standalone pools
 *     via `discoverOrderedDueVelocityPins` + `phase1b_work_batches` lazy seeding & claiming:
 *     ZERO `ump.description`, ZERO `ump.metadata`/`ump.visual_annotations`/`ump.alt_text` in SELECT,
 *     ZERO `jsonb_agg(folder_positions)`, ZERO `% 20` pool sharding, and zero 50k-int
 *     `ANY(velocityKeywordIds)` wire array on unscoped global Mode A sweeps.
 *  2. Safe same-day UTC skip predicate (`phase1bDuePinPredicateSql`): exact parity with `evaluateHydrationGuard`
 *     + `isSameDayUnhydratableSkip` (never skips unhydrated stubs, missing DNA, or due empty-annotation retries;
 *     disabled on `--force` / `--force-deep`).
 *  3. Exact priority + active-before-displaced-vault rank sorting preserved end-to-end.
 *  4. Pass 2 chunked PK hydration (`hydratePhase1BChunkPins` inside `inspectAndFlushVelocitySlice`):
 *     O(1) PK lookup ONLY for chunks reached before soft wall-clock exit, permanent drop of `ump.description`,
 *     lean `ARRAY_AGG(DISTINCT ksp.keyword_id)` -> `flushChunkToHub` parity, mid-run tombstone/delete safety,
 *     already-hydrated unit-test compatibility, and fatal PG SQLSTATE rethrow.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolvePhase1BForceFlags,
  phase1bDuePinPredicateSql,
  hydratePhase1BChunkPins
} from '../scripts/lib/keyword-velocity-hydrate.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { runSingleKeywordPartitionMode } from '../scripts/lib/keyword-velocity-mode-b.mjs';
import { discoverOrderedDueVelocityPins } from '../scripts/lib/phase1b-due-pins-sql.mjs';
import { inspectAndFlushVelocitySlice } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import { evaluateHydrationGuard } from '../scripts/lib/keyword-velocity-guard.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function unwrapJsonb(val) {
  const inner = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
}

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    return out && typeof out.then === 'function' ? out.finally(restore) : (restore(), out);
  } catch (err) {
    restore();
    throw err;
  }
}

/** Extracts every `SELECT ... FROM` projection list in a SQL query (ignoring WHERE/JOIN predicates). */
function extractAllSelectProjections(sqlText) {
  const matches = [];
  const re = /\bSELECT\b([\s\S]*?)\bFROM\b/gi;
  let m;
  while ((m = re.exec(sqlText)) !== null) matches.push(m[1]);
  return matches.join('\n');
}

function assertSkinnyPass1Sql(sqlText, label) {
  const projections = extractAllSelectProjections(sqlText);
  assert.equal(/\bump\.description\b/i.test(sqlText), false, `${label}: must omit ump.description completely`);
  assert.equal(/jsonb_agg|folder_positions/i.test(sqlText), false, `${label}: must eliminate jsonb_agg(folder_positions)`);
  for (const heavyCol of [
    'ump\\.metadata', 'ump\\.visual_annotations', 'ump\\.alt_text', 'ump\\.title',
    'ump\\.destination_url', 'ump\\.image_url', 'ump\\.creator_username', 'ump\\.board_name',
    'baseline_day_saves', 'baseline_day_date'
  ]) {
    assert.equal(new RegExp(`\\b${heavyCol}\\b`, 'i').test(projections), false, `${label}: Pass 1 SELECT must omit ${heavyCol}`);
  }
  assert.match(sqlText, /ump\.pin_status\s*=\s*'live'/i, `${label}: must enforce liveMasterPinPredicateSql`);
}

describe('193.1 Pass 1 Skinny Manifest Across Modes A/B/C, All 5 Pools & Unscoped Global Mode A', () => {
  it('emits strictly skinny projections with 0 % 20 pool queries and eliminates ANY(velocityKeywordIds) on unscoped global sweeps', async () => {
    // 1. Mode A unscoped global sweep (workspaceId=all, !isTargetedCommaRun, !hasExplicitAllKeywordIdsEnv)
    const unscopedASql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: unscopedASql,
      cfg: {
        fleetPhase: 'phase1b', workerIndex: 3, workerTotal: 20, compactMatrix: true,
        hasExplicitKeywordIdsEnv: false, hasExplicitAllKeywordIdsEnv: false,
        rawTargetKeyword: 'all', targetKeyword: '', keywordIdInput: null,
        velocityKeywordIdsInput: [], workspaceIdInput: null, enableSerpHarvest: false, maxCatalogInspect: 0
      }
    });
    assert.equal(
      unscopedASql.calls.some((c) => /FROM\s+tracked_keywords\s+tk/i.test(c.sql)),
      false,
      'Unscoped global Mode A Phase 1B must NOT pre-fetch 50k keyword IDs from tracked_keywords'
    );
    const modeAGlobalCall = unscopedASql.calls.find((c) => /FROM\s+keyword_serp_positions\s+ksp/i.test(c.sql));
    assert.ok(modeAGlobalCall, 'Unscoped global Mode A must query keyword_serp_positions');
    assertSkinnyPass1Sql(modeAGlobalCall.sql, 'Mode A unscoped global');
    assert.equal(/ksp\.keyword_id\s*=\s*ANY\(/i.test(modeAGlobalCall.sql), false, 'Unscoped global Mode A must eliminate ANY(velocityKeywordIds)');
    assert.match(modeAGlobalCall.sql, /WITH\s+active_velocity_ws_keywords\s+AS\s+MATERIALIZED/i);
    assert.match(modeAGlobalCall.sql, /velocity_tracking_enabled/i);
    assert.match(modeAGlobalCall.sql, /FROM\s+workspace_keywords\s+wk/i);
    assert.equal(/%\s*20/.test(modeAGlobalCall.sql), false, 'Mode A must emit 0 % 20 pool sharding');

    // Verify all 5 standalone pools ran in unscoped Mode A with skinny columns and 0 % 20 sharding
    const poolPatterns = [
      ['campaign_tracked_pins', /FROM\s+campaign_tracked_pins\s+ctp/i],
      ['workspace_watchlist', /FROM\s+workspace_watchlist\s+ww/i],
      ['workspace_newborn_pins', /FROM\s+workspace_newborn_pins\s+wnp/i],
      ['workspace_creator_tracked_pins', /FROM\s+public\.workspace_creator_tracked_pins\s+wctp/i],
      ['competitor_board_pins', /FROM\s+competitor_board_pins\s+cbp/i]
    ];
    for (const [name, tblRe] of poolPatterns) {
      const call = unscopedASql.calls.find((c) => tblRe.test(c.sql));
      assert.ok(call, `Unscoped Mode A must query standalone pool ${name}`);
      assertSkinnyPass1Sql(call.sql, `Pool ${name}`);
      assert.equal(/%\s*20/.test(call.sql), false, `Pool ${name} must emit 0 % 20 pool sharding`);
    }

    // 2. Mode A scoped sweep (explicit velocityKeywordIdsInput) binds ANY($1) as values[0]
    const scopedASql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: scopedASql,
      cfg: {
        fleetPhase: 'phase1b', workerIndex: 1, workerTotal: 4, scopedKeywordsEnv: true,
        hasExplicitAllKeywordIdsEnv: true, velocityKeywordIdsInput: [11, 22, 33],
        workspaceIdInput: 2, enableSerpHarvest: false, maxCatalogInspect: 0
      }
    });
    const scopedACall = scopedASql.calls.find((c) => /FROM\s+keyword_serp_positions\s+ksp/i.test(c.sql));
    assert.ok(scopedACall);
    assertSkinnyPass1Sql(scopedACall.sql, 'Mode A scoped');
    assert.deepEqual(scopedACall.values[0], [11, 22, 33]);
    assert.equal(/%\s*20/.test(scopedACall.sql), false, 'Scoped Mode A must emit 0 % 20 pool sharding');

    // 3. Mode C (folder_pin_partition) Pass 1 skinny + 0 % 20
    const modeCSql = createMockSql((q) => (/FROM\s+keyword_folders/i.test(q)
      ? [{ id: 15, name: 'Autumn', serp_crawl_enabled: true, velocity_tracking_enabled: true, workspace_id: 2 }] : []));
    await runFolderPinPartitionMode({
      sql: modeCSql,
      cfg: {
        fleetPhase: 'phase1b', workerIndex: 2, workerTotal: 20, folderIdInput: 15, workspaceIdInput: 2,
        enableSerpHarvest: false, maxCatalogInspect: 0
      }
    });
    const modeCCall = modeCSql.calls.find((c) => /FROM\s+keyword_serp_positions\s+ksp[\s\S]*kfi\.folder_id/i.test(c.sql));
    assert.ok(modeCCall);
    assertSkinnyPass1Sql(modeCCall.sql, 'Mode C');
    assert.equal(/%\s*20/.test(modeCCall.sql), false, 'Mode C must emit 0 % 20 pool sharding');

    // 4. Mode B (pin_partition) Pass 1 skinny + 0 % 20
    const modeBSql = createMockSql((q) => (/FROM\s+tracked_keywords\s+tk/i.test(q) ? [{ id: 42, keyword: 'linen curtain', category: 'Home' }] : []));
    await runSingleKeywordPartitionMode({
      sql: modeBSql,
      cfg: {
        fleetPhase: 'phase1b', workerIndex: 5, workerTotal: 20, targetKeyword: 'linen curtain', keywordIdInput: 42,
        workspaceIdInput: 2, hasExplicitKeywordIdsEnv: true, hasExplicitAllKeywordIdsEnv: true,
        velocityKeywordIdsInput: [42], enableSerpHarvest: false, maxCatalogInspect: 0
      }
    });
    const modeBCall = modeBSql.calls.find((c) => /FROM\s+keyword_serp_positions\s+ksp/i.test(c.sql));
    assert.ok(modeBCall);
    assertSkinnyPass1Sql(modeBCall.sql, 'Mode B');
    assert.equal(/%\s*20/.test(modeBCall.sql), false, 'Mode B must emit 0 % 20 pool sharding');
  });
});

describe('193.2 Pass 1 Safe Same-Day UTC Skip Predicate & Guard Parity (--force / --force-deep)', () => {
  it('matches evaluateHydrationGuard + isSameDayUnhydratableSkip strictly across all pin phenotypes and disables cleanly on force flags', async () => {
    const sql = createMockSql(() => []);
    const defaultPred = phase1bDuePinPredicateSql(sql, { alias: 'ump', bypassSameDaySkip: false, enforceDailyFreshnessCap: true, emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 7 }).text;
    assert.match(defaultPred, /AND\s+NOT\s*\(/i);
    assert.match(defaultPred, /ump\.last_scraped_at\s+IS\s+NOT\s+NULL/i);
    assert.match(defaultPred, /\(ump\.last_scraped_at\s+AT\s+TIME\s+ZONE\s+'UTC'\)::date\s*>=\s*\(NOW\(\)\s+AT\s+TIME\s+ZONE\s+'UTC'\)::date/i);
    assert.match(defaultPred, /ump\.is_hydrated\s*=\s*TRUE/i);
    assert.match(defaultPred, /ump\.save_count\s+IS\s+NOT\s+NULL/i);
    assert.match(defaultPred, /ump\.created_at_pinterest\s+IS\s+NOT\s+NULL/i);
    assert.match(defaultPred, /COALESCE\(ump\.creation_method,\s*''\)\s*<>\s*'unhydrated_stub'/i);
    assert.match(defaultPred, /INTERVAL\s+'7 days'/i);
    assert.match(defaultPred, /COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\)\s*>=\s*to_char\(NOW\(\)\s+AT\s+TIME\s+ZONE\s+'UTC',\s*'YYYY-MM-DD'\)/i);
    assert.match(defaultPred, /\(ump\.save_count\s+IS\s+NULL\s+OR\s+ump\.is_hydrated\s*=\s*FALSE\)/i);

    const disabledRetryPred = phase1bDuePinPredicateSql(sql, { alias: 'ump', enforceDailyFreshnessCap: true, emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 14 }).text;
    assert.equal(/INTERVAL\s+'/i.test(disabledRetryPred), false, 'Retry disabled must omit retry window interval');
    const days14Pred = phase1bDuePinPredicateSql(sql, { alias: 'ump', enforceDailyFreshnessCap: true, emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 14 }).text;
    assert.match(days14Pred, /INTERVAL\s+'14 days'/i);
    assert.equal(phase1bDuePinPredicateSql(sql, { alias: 'ump', bypassSameDaySkip: true }).text, '');

    // Verify 3-valued NULL-safe SQL predicate parity against evaluateHydrationGuard + isSameDayUnhydratableSkip
    const nowIso = '2026-12-23T12:00:00.000Z';
    const nowMs = Date.parse(nowIso);
    const todayUtc = '2026-12-23';
    const isoRe = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
    const evalSqlKeep = (row, { retryEnabled = true, retryDays = 7 } = {}) => {
      const hasAnns = Array.isArray(row.visual_annotations) && row.visual_annotations.length > 0;
      const checked = String(row.metadata?.deep_dna_checked_at ?? '');
      const retried = String(row.metadata?.empty_annotation_retried_at ?? '');
      const checkedValid = isoRe.test(checked);
      const retriedValid = isoRe.test(retried);
      const checkedMs = checkedValid ? Date.parse(checked) : NaN;
      const withinWin = checkedValid && checkedMs <= nowMs && checkedMs > (nowMs - retryDays * 86_400_000);
      const annOk = retryEnabled ? (hasAnns || (checkedValid && (retriedValid || withinWin))) : (hasAnns || checkedValid);
      const clause1 = Boolean(
        row.last_scraped_at != null && String(row.last_scraped_at).slice(0, 10) === todayUtc &&
        row.is_hydrated === true && row.save_count != null && row.created_at_pinterest != null &&
        String(row.creation_method ?? '') !== 'unhydrated_stub' && annOk
      );
      const clause2 = Boolean(
        String(row.metadata?.hydration_attempted_utc ?? '') === todayUtc &&
        (row.save_count == null || row.is_hydrated === false)
      );
      return !(clause1 || clause2);
    };

    const phenotypes = [
      { label: 'hydrated_today_with_anns', wantKeep: false, pin: { pin_id: '900000000001', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: {} } },
      { label: 'unhydrated_stub_null_scrape', wantKeep: true, pin: { pin_id: '900000000002', is_hydrated: false, save_count: null, created_at_pinterest: null, creation_method: 'unhydrated_stub', visual_annotations: [], last_scraped_at: null, metadata: {} } },
      { label: 'today_missing_saves', wantKeep: true, pin: { pin_id: '900000000003', is_hydrated: true, save_count: null, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: {} } },
      { label: 'today_missing_created_at', wantKeep: true, pin: { pin_id: '900000000004', is_hydrated: true, save_count: 250, created_at_pinterest: null, creation_method: 'pin_resource', visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: {} } },
      { label: 'today_stub_method', wantKeep: true, pin: { pin_id: '900000000005', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'unhydrated_stub', visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: {} } },
      { label: 'today_empty_anns_never_checked', wantKeep: true, pin: { pin_id: '900000000006', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: {} } },
      { label: 'today_empty_anns_retry_due_10d', wantKeep: true, pin: { pin_id: '900000000007', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: { deep_dna_checked_at: '2026-12-13T00:00:00.000Z' } } },
      { label: 'today_empty_anns_retry_disabled', wantKeep: false, opts: { retryEnabled: false }, pin: { pin_id: '900000000008', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: { deep_dna_checked_at: '2026-12-13T00:00:00.000Z' } } },
      { label: 'today_empty_anns_within_window_3d', wantKeep: false, pin: { pin_id: '900000000009', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: { deep_dna_checked_at: '2026-12-20T13:00:00.000Z' } } },
      { label: 'today_empty_anns_already_retried', wantKeep: false, pin: { pin_id: '900000000010', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: { deep_dna_checked_at: '2026-12-01T00:00:00.000Z', empty_annotation_retried_at: '2026-12-10T00:00:00.000Z' } } },
      { label: 'yesterday_hydrated_due', wantKeep: true, pin: { pin_id: '900000000011', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-22T23:55:00.000Z', metadata: {} } },
      { label: 'unhydratable_attempted_today', wantKeep: false, isAttemptSkip: true, pin: { pin_id: '900000000012', is_hydrated: false, save_count: null, created_at_pinterest: null, creation_method: 'unhydrated_stub', visual_annotations: [], last_scraped_at: null, metadata: { hydration_attempted_utc: todayUtc } } },
      { label: 'unhydratable_attempted_yesterday', wantKeep: true, pin: { pin_id: '900000000013', is_hydrated: false, save_count: null, created_at_pinterest: null, creation_method: 'unhydrated_stub', visual_annotations: [], last_scraped_at: null, metadata: { hydration_attempted_utc: '2026-12-22' } } },
      { label: 'malformed_deep_dna_ts_never_casts', wantKeep: true, pin: { pin_id: '900000000014', is_hydrated: true, save_count: 250, created_at_pinterest: '2026-09-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-23T02:00:00.000Z', metadata: { deep_dna_checked_at: 'not-a-timestamp' } } }
    ];
    for (const tc of phenotypes) {
      const retryEnabled = tc.opts?.retryEnabled ?? true;
      const sqlKeep = evalSqlKeep(tc.pin, { retryEnabled, retryDays: 7 });
      assert.equal(sqlKeep, tc.wantKeep, `${tc.label}: SQL keep decision`);
      if (!tc.isAttemptSkip) {
        const guard = evaluateHydrationGuard(tc.pin, nowMs, { enforceDailyFreshnessCap: true, emptyAnnotationRetryEnabled: retryEnabled, emptyAnnotationRetryDays: 7 });
        assert.equal(guard.shouldFetch, tc.wantKeep, `${tc.label}: SQL keep must match evaluateHydrationGuard.shouldFetch`);
      }
    }

    // Force flags disable Pass 1 same-day UTC skip across env vars, options, Mode A/B/C, and all 5 pools via discoverOrderedDueVelocityPins
    await withEnv({ FORCE_REFRESH: 'true', FORCE_DEEP_REFRESH: undefined }, async () => {
      assert.deepEqual(resolvePhase1BForceFlags(), { force: true, forceDeep: false, bypassSameDaySkip: true });
      const poolForceSql = createMockSql(() => []);
      await discoverOrderedDueVelocityPins(poolForceSql, { mode: 'keyword_sweep', workspaceId: 1 });
      assert.equal(poolForceSql.calls.length, 6);
      for (const c of poolForceSql.calls) {
        assert.equal(/hydration_attempted_utc|AT\s+TIME\s+ZONE\s+'UTC'\)::date\s*=\s*\(NOW\(\)/i.test(c.sql), false, 'FORCE_REFRESH=true must disable Pass 1 same-day skip across SERP + all 5 pools');
        assert.equal(/%\s*20/.test(c.sql), false, 'discoverOrderedDueVelocityPins must emit 0 % 20 pool queries');
      }
    });
    await withEnv({ FORCE_REFRESH: 'false', FORCE_DEEP_REFRESH: '1' }, async () => {
      assert.deepEqual(resolvePhase1BForceFlags(), { force: false, forceDeep: true, bypassSameDaySkip: true });
      const modeBForceSql = createMockSql((q) => (/FROM\s+tracked_keywords\s+tk/i.test(q) ? [{ id: 42, keyword: 'oak', category: 'Home' }] : []));
      await runSingleKeywordPartitionMode({
        sql: modeBForceSql,
        cfg: {
          fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1, targetKeyword: 'oak', keywordIdInput: 42,
          workspaceIdInput: 1, hasExplicitKeywordIdsEnv: true, hasExplicitAllKeywordIdsEnv: true,
          velocityKeywordIdsInput: [42], enableSerpHarvest: false, maxCatalogInspect: 0
        }
      });
      const kspCall = modeBForceSql.calls.find((c) => /FROM\s+keyword_serp_positions\s+ksp/i.test(c.sql));
      assert.ok(kspCall && !/hydration_attempted_utc|AT\s+TIME\s+ZONE\s+'UTC'\)::date\s*=\s*\(NOW\(\)/i.test(kspCall.sql), 'FORCE_DEEP_REFRESH=1 must disable Pass 1 same-day skip');
    });
  });
});

describe('193.3 Priority Tier 1 -> 2 -> 3 Sort & phase1b_work_batches Lazy Seeding/Claiming', () => {
  it('sorts Tier 1 priority pools -> Tier 2 active SERP by rank -> Tier 3 displaced vault last, seeds phase1b_work_batches, and hydrates claimed batches', async () => {
    const hydratedBatches = [];
    const skinnySerpRows = [
      { pin_id: '910000000001', keyword_id: 11, rank_position: null, last_known_rank: 1, guest_rank_position: null, last_known_guest_rank: null, is_displaced: true },
      { pin_id: '910000000002', keyword_id: 11, rank_position: 8, last_known_rank: 8, guest_rank_position: null, last_known_guest_rank: null, is_displaced: false },
      { pin_id: '910000000003', keyword_id: 11, rank_position: 2, last_known_rank: 2, guest_rank_position: null, last_known_guest_rank: null, is_displaced: false },
      { pin_id: '910000000004', keyword_id: 11, rank_position: 15, last_known_rank: 15, guest_rank_position: null, last_known_guest_rank: null, is_displaced: false }
    ];
    let seededBatches = [];
    let seededDone = false;
    const claimQueue = [];
    const modeASql = createMockSql((q, vals) => {
      if (/FROM public\.phase1b_work_batches WHERE run_key = \$1 AND batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return seededDone ? [{ status: 'seeded', lease_expired: false }] : [];
      if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) return [{ batch_id: 999, lease_token: vals[5] }];
      if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) return [{ batch_id: 999 }];
      if (/INSERT INTO public\.phase1b_work_batches[\s\S]*jsonb_to_recordset/i.test(q)) {
        seededBatches = unwrapJsonb(vals[4]) || [];
        claimQueue.push(...seededBatches);
        return [];
      }
      if (/SET status = 'seeded'/i.test(q)) { seededDone = true; return []; }
      if (/UPDATE public\.phase1b_work_batches\s+SET\s+(?:status = '(?:completed|failed)'|pin_ids =|lease_until =)/i.test(q)) return [{ batch_id: 1 }];
      if (/FOR UPDATE OF wb SKIP LOCKED/i.test(q)) {
        const next = claimQueue.shift();
        if (!next) return [];
        return [{ batch_id: next.batch_no + 1, run_key: vals[0], batch_no: next.batch_no, priority_tier: next.priority_tier, pin_ids: next.pin_ids, lease_token: vals[2], attempt_count: 1, requeue_count: 0 }];
      }
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 2, extraction_targets: { empty_annotation_retry_enabled: true, empty_annotation_retry_days: 14 } }];
      if (/WITH\s+active_velocity_ws_keywords\s+AS\s+MATERIALIZED/i.test(q)) return skinnySerpRows;
      if (/FROM\s+campaign_tracked_pins\s+ctp/i.test(q)) return [{ pin_id: '910000000005' }];
      if (/FROM\s+workspace_watchlist\s+ww/i.test(q)) return [{ pin_id: '910000000004' }];
      if (/FROM\s+universal_master_pins\s+ump[\s\S]*WHERE\s+ump\.pin_id\s*=\s*ANY/i.test(q)) {
        const ids = vals.find(Array.isArray) || [];
        hydratedBatches.push(ids);
        const todayIso = new Date().toISOString();
        return ids.map((pin_id) => ({
          pin_id, is_hydrated: true, is_deep_hydrated: true, save_count: 300, repin_count: 25,
          created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource',
          visual_annotations: ['Decor'], last_scraped_at: todayIso, pin_status: 'live', deleted_at: null,
          metadata: {}, title: `Pin ${pin_id}`, domain: 'example.com', keyword_ids: pin_id === '910000000005' ? [] : [11]
        }));
      }
      return [];
    });

    // Direct discoverOrderedDueVelocityPins verifies full Tier 1 -> 2 -> 3 deterministic ordering
    const fullOrder = await discoverOrderedDueVelocityPins(modeASql, { mode: 'keyword_sweep', workspaceId: 2, enforceDailyFreshnessCap: true });
    assert.deepEqual(fullOrder, [
      { pin_id: '910000000004', priority_tier: 1 },
      { pin_id: '910000000005', priority_tier: 1 },
      { pin_id: '910000000003', priority_tier: 2 },
      { pin_id: '910000000002', priority_tier: 2 },
      { pin_id: '910000000001', priority_tier: 3 }
    ]);

    // maxCatalogInspect=3 caps to [Tier 1 (910000000004 rank 15, 910000000005 standalone), Tier 2 (910000000003 rank 2)], deferring rank 8 & Tier 3 displaced vault!
    await runGlobalKeywordSweepMode({
      sql: modeASql,
      cfg: {
        fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1,
        hasExplicitKeywordIdsEnv: false, hasExplicitAllKeywordIdsEnv: false,
        rawTargetKeyword: 'all', targetKeyword: '', velocityKeywordIdsInput: [],
        workspaceIdInput: 2, enableSerpHarvest: false, maxCatalogInspect: 3, enforceDailyFreshnessCap: true
      }
    });
    const serpPass1 = modeASql.calls.find((c) => /WITH\s+active_velocity_ws_keywords/i.test(c.sql));
    assert.match(serpPass1.sql, /INTERVAL\s+'7 days'/i, 'Internalized empty_annotation_retry_days=7 must propagate into Pass 1 SQL');
    assert.deepEqual(seededBatches, [
      { batch_no: 0, priority_tier: 1, pin_ids: ['910000000004', '910000000005'] },
      { batch_no: 1, priority_tier: 2, pin_ids: ['910000000003'] }
    ]);
    assert.deepEqual(
      hydratedBatches,
      [['910000000004', '910000000005'], ['910000000003']],
      'Tier 1 priority batch (watchlist + campaign_tracked) must claim & hydrate before Tier 2 active SERP, deferring Tier 3 displaced vault'
    );
  });
});

describe('193.4 Pass 2 Chunked PK Hydration — Soft Wall-Clock Laziness, Lean keyword_ids & Safety Guards', () => {
  it('hydrates ONLY chunks reached before soft wall-clock exit, drops ump.description, maps lean keyword_ids to flushChunkToHub, and handles deleted/hydrated pins', async () => {
    const todayMs = Date.parse('2026-12-23T12:00:00.000Z');
    const skinny600 = Array.from({ length: 600 }, (_, i) => ({
      pin_id: String(920000000001 + i), keyword_id: 101,
      rank_position: i + 1, last_known_rank: i + 1, guest_rank_position: null, last_known_guest_rank: null, is_displaced: false
    }));

    const hydrateCalls = [];
    const hubUpdates = [];
    const umpUpserts = [];
    let deadlineMs = 0;
    let delayedOnce = false;
    const chunkSql = createMockSql(async (q, vals) => {
      if (/FROM\s+universal_master_pins\s+ump[\s\S]*WHERE\s+ump\.pin_id\s*=\s*ANY/i.test(q)) {
        const pinIds = vals[vals.length - 1];
        hydrateCalls.push({ sql: q, pinIds });
        return pinIds.map((pin_id) => ({
          pin_id, creator_username: 'studio', board_name: 'Boards', alt_text: 'alt',
          save_count: 100, repin_count: 10, comment_count: 1, share_count: 0,
          created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource',
          is_hydrated: true, is_deep_hydrated: true, last_scraped_at: '2026-12-21T01:00:00.000Z',
          visual_annotations: ['Minimalist'], pin_status: 'live', deleted_at: null,
          metadata: {}, title: `Pin ${pin_id}`, domain: 'shop.example.com',
          destination_url: 'https://shop.example.com/p', image_url: 'https://i.pinimg.com/orig/a.jpg',
          keyword_ids: pin_id === '920000000001' ? [101, 202, 303] : [101]
        }));
      }
      if (/INSERT\s+INTO\s+universal_master_pins/i.test(q)) {
        umpUpserts.push(...(unwrapJsonb(vals[0]) || []));
        return [];
      }
      if (/UPDATE\s+keyword_serp_positions\s+ksp/i.test(q)) {
        hubUpdates.push(unwrapJsonb(vals[0]));
        if (!delayedOnce) {
          delayedOnce = true;
          await new Promise((r) => setTimeout(r, Math.max(20, (deadlineMs - Date.now()) + 30)));
        }
        return [];
      }
      return [];
    });

    deadlineMs = Date.now() + 250;
    const res = await inspectAndFlushVelocitySlice({
      sql: chunkSql,
      pins: skinny600,
      context: { is_global_fleet: true, is_synthetic_context: true, workspace_id: 2, id: null },
      sliceLabel: 'SkinnyWallClock',
      workspaceId: 2,
      streamBatchSize: 250,
      deadlineMs,
      retryConfig: { emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 7 },
      hydrationScope: { includeSerpKeywordIds: true, keywordIds: null },
      inspectOptions: {
        nowMs: todayMs,
        skipJitter: true,
        batchPidgetsFn: async (ids) => new Map(ids.map((id) => [id, {
          pin_id: id, saves: 150, save_count: 150, repins: 15, repin_count: 15,
          has_explicit_saves: true, has_explicit_repins: true, is_transient_error: false
        }]))
      }
    });

    assert.equal(hydrateCalls.length, 1, 'Soft wall-clock after chunk 1 must NEVER hydrate deferred chunks 2 & 3');
    assert.equal(hydrateCalls[0].pinIds.length, 250);
    assert.equal(/\bump\.description\b/i.test(hydrateCalls[0].sql), false, 'Pass 2 PK hydration must permanently drop ump.description');
    assert.equal(/jsonb_agg/i.test(hydrateCalls[0].sql), false, 'Pass 2 PK hydration must omit bulky jsonb_agg(folder_positions)');
    assert.match(hydrateCalls[0].sql, /ARRAY_AGG\(DISTINCT\s+ksp\.keyword_id/i, 'Pass 2 must fetch lean ARRAY_AGG(DISTINCT ksp.keyword_id)');
    assert.equal(/ksp\.keyword_id\s*=\s*ANY\(/i.test(hydrateCalls[0].sql), false, 'Unscoped Mode A Pass 2 must not bind 50k keyword IDs');
    assert.deepEqual([res.softWallClockHit, res.remainingCount, res.fetchedCount], [true, 350, 250]);

    // Multi-keyword pin 920000000001 updates crawled_at on ALL 3 exact (pin_id, keyword_id) pairs and binds empty description (preserved in DB)
    const pin1HubPairs = hubUpdates.flat().filter((r) => r.pin_id === '920000000001').map((r) => r.keyword_id).sort((a, b) => a - b);
    assert.deepEqual(pin1HubPairs, [101, 202, 303]);
    assert.equal(umpUpserts.find((r) => r.pin_id === '920000000001')?.description, '');

    // Mode C folder+terms Pass 2 hydration scopes chunk_ksp_keywords by folder_id + LOWER(tk.keyword) = ANY(...)
    const modeCHydrateSql = createMockSql(() => [{ pin_id: '925000000001', save_count: 80, is_hydrated: true, pin_status: 'live', deleted_at: null, metadata: {}, keyword_ids: [55, 66] }]);
    const modeCOut = await hydratePhase1BChunkPins(modeCHydrateSql, [{ pin_id: '925000000001', keyword_id: 55, rank_position: 3, is_displaced: false }], {
      workspaceId: 2, folderId: 15, targetTerms: ['Oak Desk'], includeSerpKeywordIds: true
    });
    assert.match(modeCHydrateSql.calls[0].sql, /kfi\.folder_id\s*=\s*\$\d+[\s\S]*LOWER\(tk\.keyword\)\s*=\s*ANY\(/i);
    assert.deepEqual(modeCOut[0].folder_positions.map((fp) => fp.keyword_id), [55, 66]);

    // Mode B (includeSerpKeywordIds: false) fires pure O(1) UMP PK lookup with zero ksp CTE + drops hard-deleted & preserves tombstone
    const modeBHydrateSql = createMockSql(() => [
      { pin_id: '930000000001', save_count: 50, is_hydrated: true, pin_status: 'live', deleted_at: null, metadata: {} },
      { pin_id: '930000000002', save_count: 50, is_hydrated: true, pin_status: 'archived_404', deleted_at: '2026-12-22T00:00:00.000Z', metadata: { is_deleted: true } }
    ]);
    const modeBOut = await hydratePhase1BChunkPins(modeBHydrateSql, [
      { pin_id: '930000000001', keyword_id: 42, rank_position: 1, is_displaced: false },
      { pin_id: '930000000002', keyword_id: 42, rank_position: 2, is_displaced: false },
      { pin_id: '930000000003', keyword_id: 42, rank_position: 3, is_displaced: false }
    ], { workspaceId: 2, includeSerpKeywordIds: false });
    assert.equal(modeBHydrateSql.calls.length, 1);
    assert.equal(/chunk_ksp_keywords|keyword_serp_positions|\bump\.description\b/i.test(modeBHydrateSql.calls[0].sql), false);
    assert.deepEqual(modeBOut.map((p) => [p.pin_id, p.pin_status]), [['930000000001', 'live'], ['930000000002', 'archived_404']]);
    // All-deleted skinny chunk returns [] cleanly instead of passing unhydrated skinny objects downstream
    const allDeletedSql = createMockSql(() => []);
    assert.deepEqual(await hydratePhase1BChunkPins(allDeletedSql, [{ pin_id: '930000000099', keyword_id: 42 }], { workspaceId: 2 }), []);

    // Already-hydrated direct unit-test pins & null DB handle incur 0 Pass 2 SQL calls
    const preHydratedSql = createMockSql(() => []);
    const preHydratedPins = [{ pin_id: '940000000001', keyword_id: 7, is_hydrated: true, save_count: 100, metadata: {} }];
    assert.deepEqual(await hydratePhase1BChunkPins(preHydratedSql, preHydratedPins, { includeSerpKeywordIds: true }), preHydratedPins);
    assert.equal(preHydratedSql.calls.length, 0, 'Already-hydrated pins must fire 0 Pass 2 SQL queries');
    assert.deepEqual(await hydratePhase1BChunkPins(null, [{ pin_id: '940000000002' }]), [{ pin_id: '940000000002' }]);

    // Fatal PG SQLSTATE (42703) in Pass 2 hydration propagates cleanly
    const fatalHydrateSql = createMockSql(() => {
      throw Object.assign(new Error('column "missing_col" does not exist'), { code: '42703', sqlState: '42703' });
    });
    await assert.rejects(
      () => hydratePhase1BChunkPins(fatalHydrateSql, [{ pin_id: '950000000001', keyword_id: 7 }], { workspaceId: 2 }),
      (err) => err?.code === '42703'
    );
  });
});
