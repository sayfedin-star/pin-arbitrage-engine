/**
 * tests/282-phase1b-freshness-and-checkpointing.test.mjs
 *
 * PR-17A Wave 2 Contract #5 Offline Behavioral Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 * - 282.1 `enforceDailyFreshnessCap: false` + valid `runStartedAt` (intra-run checkpointing, zero Pass 2/3 loops)
 * - 282.2 `enforceDailyFreshnessCap: false` + `runStartedAt: null` / invalid (all live active pins outside 10m dedup due)
 * - 282.3 `enforceDailyFreshnessCap: true` (exact UTC-day enforcement & rollover + `--force` bypass)
 * - 282.4 `stampHydrationAttemptedUtcTx` dual-stamp (`attempted_utc` + `attempted_at`), ingest strip, same-day `IS DISTINCT FROM`
 * - 282.5 4-way phenotype parity (`buildPhase1BDuePinPredicateSql`, `countDueVelocityPins`, `evaluateHydrationGuard`, `isSameDayUnhydratableSkip`)
 * - 282.6 Crawler settings/CLI/env resolution, `runStartedAt` propagation & `TRENDS_CACHE_KINDS` wiring in `phase1b-work-batches-sql.mjs`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TRENDS_CACHE_KINDS } from '../src/lib/trends-cache-kinds.mjs';
import { readWorkerRuntimeConfig, runKeywordVelocityWorker } from '../scripts/keyword-velocity-crawler.mjs';
import { buildPhase1BDuePinPredicateSql, countDueVelocityPins } from '../scripts/lib/keyword-velocity-due-sql.mjs';
import { evaluateHydrationGuard, isSameDayUnhydratableSkip } from '../scripts/lib/keyword-velocity-guard.mjs';
import { phase1bDuePinPredicateSql } from '../scripts/lib/keyword-velocity-hydrate.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { buildInspectedPinRecord } from '../scripts/lib/keyword-velocity-inspect-record.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { ensurePhase1BWorkBatchesSeededForTest } from '../scripts/lib/phase1b-work-batches.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const ISO_TS_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const unwrapJson = (v) => {
  const inner = v && typeof v === 'object' && 'value' in v ? v.value : v;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
};

async function withEnvAndArgv(envPatch, extraArgv, fn) {
  const savedEnv = {};
  const savedArgv = process.argv.slice();
  for (const [k, v] of Object.entries(envPatch)) {
    savedEnv[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  if (Array.isArray(extraArgv)) process.argv = [...savedArgv, ...extraArgv];
  try {
    return await fn();
  } finally {
    process.argv = savedArgv;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function evalPhase1BKeep(row, { nowMs, runStartedAt = null, targetUtcDate = null, enforceDailyFreshnessCap = false, retryEnabled = true, retryDays = 7 } = {}) {
  const hasAnns = Array.isArray(row.visual_annotations) && row.visual_annotations.length > 0;
  const checked = String(row.metadata?.deep_dna_checked_at ?? '');
  const retried = String(row.metadata?.empty_annotation_retried_at ?? '');
  const checkedOk = ISO_TS_RE.test(checked);
  const retriedOk = ISO_TS_RE.test(retried);
  const checkedMs = checkedOk ? Date.parse(checked) : NaN;
  const inWin = checkedOk && checkedMs <= nowMs && checkedMs > nowMs - retryDays * 86_400_000;
  const annOk = retryEnabled ? (hasAnns || (checkedOk && (retriedOk || inWin))) : (hasAnns || checkedOk);
  const scrapedMs = row.last_scraped_at ? Date.parse(row.last_scraped_at) : NaN;
  const targetDay = targetUtcDate || new Date(nowMs).toISOString().slice(0, 10);
  if (enforceDailyFreshnessCap === true) {
    const c1 = Boolean(
      row.last_scraped_at != null && new Date(scrapedMs).toISOString().slice(0, 10) >= targetDay &&
      row.is_hydrated === true && row.save_count != null && row.created_at_pinterest != null &&
      String(row.creation_method ?? '') !== 'unhydrated_stub' && annOk
    );
    const c2 = Boolean(
      String(row.metadata?.hydration_attempted_utc ?? '') >= targetDay &&
      (row.save_count == null || row.is_hydrated === false)
    );
    return !(c1 || c2);
  }
  const runMs = runStartedAt ? Date.parse(runStartedAt) : NaN;
  if (!Number.isFinite(runMs)) return true;
  const rawAt = String(row.metadata?.hydration_attempted_at ?? '');
  const atOk = ISO_TS_RE.test(rawAt);
  const c1 = Boolean(
    row.last_scraped_at != null && scrapedMs >= runMs &&
    row.is_hydrated === true && row.save_count != null && row.created_at_pinterest != null &&
    String(row.creation_method ?? '') !== 'unhydrated_stub' && annOk
  );
  const c2 = Boolean(atOk && Date.parse(rawAt) >= runMs && (row.save_count == null || row.is_hydrated === false));
  return !(c1 || c2);
}

describe('282.1 enforceDailyFreshnessCap: false + valid runStartedAt (Intra-Run Checkpointing)', () => {
  it('re-crawls pins from earlier today (< runStartedAt), skips pins from current run (>= runStartedAt), and prevents Pass 2/3 loops', async () => {
    const runStartedAt = '2026-12-31T04:00:00.000Z';
    const pass1NowMs = Date.parse('2026-12-31T04:20:00.000Z');
    const pass2NowMs = Date.parse('2026-12-31T04:40:00.000Z');

    const earlierTodayPin = {
      pin_id: '820000000001', keyword_id: 5, is_hydrated: true, save_count: 100, repin_count: 10,
      created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource',
      visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-31T01:30:00.000Z', metadata: {}
    };
    const currentRunPin = {
      ...earlierTodayPin, pin_id: '820000000002', last_scraped_at: '2026-12-31T04:05:00.000Z'
    };
    const earlierStubPin = {
      pin_id: '820000000003', keyword_id: 5, is_hydrated: false, save_count: null, repin_count: null,
      created_at_pinterest: null, creation_method: 'unhydrated_stub', visual_annotations: [], last_scraped_at: null,
      metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T01:15:00.000Z' }
    };
    const currentRunStubPin = {
      ...earlierStubPin, pin_id: '820000000004',
      metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T04:10:00.000Z' }
    };

    // Guard & stub-skip decisions
    const gEarlier = evaluateHydrationGuard(earlierTodayPin, pass1NowMs, { enforceDailyFreshnessCap: false, runStartedAt });
    const gCurrent = evaluateHydrationGuard(currentRunPin, pass1NowMs, { enforceDailyFreshnessCap: false, runStartedAt });
    assert.deepEqual([gEarlier.shouldFetch, gEarlier.lane, gEarlier.sameDaySkipped], [true, 'pidgets', false]);
    assert.deepEqual([gCurrent.shouldFetch, gCurrent.lane, gCurrent.sameDaySkipped, gCurrent.reason], [false, 'cache', true, 'current_run_hydrated_skip']);
    assert.equal(isSameDayUnhydratableSkip(earlierStubPin, pass1NowMs, { enforceDailyFreshnessCap: false, runStartedAt }), false);
    assert.equal(isSameDayUnhydratableSkip(currentRunStubPin, pass1NowMs, { enforceDailyFreshnessCap: false, runStartedAt }), true);

    // End-to-end Pass 1 -> Pass 2 checkpoint loop prevention
    let pidgetsCalls = 0;
    let deepCalls = 0;
    const pass1Stats = {};
    const pass1Out = await inspectPinsConcurrently([earlierTodayPin, earlierStubPin], { id: 5 }, 'Pass1', {
      nowMs: pass1NowMs, targetUtcDate: '2026-12-31', enforceDailyFreshnessCap: false, runStartedAt, skipJitter: true, statsOut: pass1Stats,
      batchPidgetsFn: async (ids) => {
        pidgetsCalls += ids.length;
        return new Map(ids.map((id) => [id, { pin_id: id, saves: 120, save_count: 120, repins: 12, repin_count: 12, has_explicit_saves: true, has_explicit_repins: true }]));
      },
      fetchPinHybridFn: async (id) => {
        deepCalls += 1;
        return { ok: true, status: 200, pin: { pin_id: id, title: 'Stub Still Unhydratable' } };
      }
    });
    assert.deepEqual([pidgetsCalls, deepCalls, pass1Stats.stampedStubCount], [1, 1, 1]);
    const stubRec1 = pass1Out.find((r) => r.pin_id === '820000000003');
    assert.deepEqual([stubRec1.extra_meta.hydration_attempted_utc, stubRec1.extra_meta.hydration_attempted_at], ['2026-12-31', '2026-12-31T04:20:00.000Z']);

    // Simulate DB persistence into Pass 2 (20m later, outside 10m Pidgets dedup, same runStartedAt)
    const pass2Pins = [
      { ...earlierTodayPin, save_count: 120, last_scraped_at: '2026-12-31T04:20:00.000Z' },
      { ...earlierStubPin, metadata: { hydration_attempted_utc: stubRec1.extra_meta.hydration_attempted_utc, hydration_attempted_at: stubRec1.extra_meta.hydration_attempted_at } }
    ];
    const pass2Stats = {};
    let [p2Pidgets, p2Deep] = [0, 0];
    const pass2Out = await inspectPinsConcurrently(pass2Pins, { id: 5 }, 'Pass2', {
      nowMs: pass2NowMs, targetUtcDate: '2026-12-31', enforceDailyFreshnessCap: false, runStartedAt, skipJitter: true, statsOut: pass2Stats,
      batchPidgetsFn: async (ids) => { p2Pidgets += ids.length; return new Map(); },
      fetchPinHybridFn: async () => { p2Deep += 1; return { ok: true, status: 200, pin: {} }; }
    });
    assert.deepEqual([p2Pidgets, p2Deep, pass2Out.length, pass2Stats.sameDayAttemptSkippedCount, pass2Out.every((r) => r.skip_db_flush === true)], [0, 0, 2, 1, true]);
  });
});

describe('282.2 enforceDailyFreshnessCap: false + null/invalid runStartedAt & true UTC-day Enforcement', () => {
  it('treats all live active pins outside 10m Pidgets dedup as due when runStartedAt is null/invalid and enforces UTC day when cap=true', async () => {
    const nowMs = Date.parse('2026-12-31T06:00:00.000Z');
    const pin5mAgo = {
      pin_id: '821000000001', is_hydrated: true, save_count: 50, created_at_pinterest: '2026-10-01T00:00:00.000Z',
      creation_method: 'pin_resource', visual_annotations: ['Lamp'], last_scraped_at: '2026-12-31T05:55:00.000Z', metadata: {}
    };
    const pin2hAgo = { ...pin5mAgo, pin_id: '821000000002', last_scraped_at: '2026-12-31T04:00:00.000Z' };
    const stubToday = {
      pin_id: '821000000003', is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T05:00:00.000Z' }
    };

    for (const badRunStart of [null, undefined, '', 'not-a-timestamp', '2026-02-31T00:00:00Z']) {
      const mockSql = createMockSql(() => [{ remaining: 9 }]);
      assert.equal(buildPhase1BDuePinPredicateSql(mockSql, { alias: 'ump', runStartedAt: badRunStart }).text, '');
      assert.equal(phase1bDuePinPredicateSql(mockSql, { alias: 'ump', runStartedAt: badRunStart }).text, '');
      await countDueVelocityPins(mockSql, { todayUtcIso: '2026-12-31', velocityKeywordIds: [5], runStartedAt: badRunStart });
      const q = mockSql.calls[0].sql;
      assert.equal(/last_scraped_at|hydration_attempted_at|hydration_attempted_utc/i.test(q), false);
      assert.match(q, /ump\.pin_status\s*=\s*'live'/i);

      assert.deepEqual(
        evaluateHydrationGuard(pin5mAgo, nowMs, { runStartedAt: badRunStart }).reason,
        'pidgets_dedup_window_10m'
      );
      assert.deepEqual(
        [evaluateHydrationGuard(pin2hAgo, nowMs, { runStartedAt: badRunStart }).shouldFetch, evaluateHydrationGuard(pin2hAgo, nowMs, { runStartedAt: badRunStart }).lane],
        [true, 'pidgets']
      );
      assert.equal(isSameDayUnhydratableSkip(stubToday, nowMs, { runStartedAt: badRunStart }), false);
    }

    // enforceDailyFreshnessCap: true enforces exact UTC-day cap and targetUtcDate post-midnight rollover
    const sqlCap = createMockSql(() => [{ remaining: 1 }]);
    const predCap = phase1bDuePinPredicateSql(sqlCap, { alias: 'ump', enforceDailyFreshnessCap: true, targetUtcDate: '2026-12-30' }).text;
    assert.match(predCap, /\(ump\.last_scraped_at AT TIME ZONE 'UTC'\)::date >= '2026-12-30'::date/i);
    assert.match(predCap, /COALESCE\(ump\.metadata->>'hydration_attempted_utc', ''\) >= '2026-12-30'/i);
    await countDueVelocityPins(sqlCap, { todayUtcIso: '2026-12-30', velocityKeywordIds: [5], enforceDailyFreshnessCap: true });
    assert.match(sqlCap.calls[0].sql, /\(ump\.last_scraped_at AT TIME ZONE 'UTC'\)::date < \$\d+::date/i);
    assert.match(sqlCap.calls[0].sql, /COALESCE\(ump\.metadata->>'hydration_attempted_utc', ''\) < \$\d+/i);

    assert.equal(evaluateHydrationGuard(pin2hAgo, nowMs, { enforceDailyFreshnessCap: true }).reason, 'same_day_utc_hydrated_skip');
    assert.equal(evaluateHydrationGuard(pin2hAgo, nowMs, { enforceDailyFreshnessCap: true, force: true }).lane, 'pidgets');
    assert.equal(isSameDayUnhydratableSkip(stubToday, nowMs, { enforceDailyFreshnessCap: true }), true);
    assert.equal(isSameDayUnhydratableSkip(stubToday, nowMs, { enforceDailyFreshnessCap: true, skipSameDayUtc: false }), false);
    assert.equal(isSameDayUnhydratableSkip(stubToday, Date.parse('2026-12-31T00:05:00.000Z'), { enforceDailyFreshnessCap: true, targetUtcDate: '2026-12-30' }), true);
  });
});

describe('282.3 stampHydrationAttemptedUtcTx Dual-Stamp, Ingest Strip & Same-Day IS DISTINCT FROM Update', () => {
  it('writes both hydration_attempted_utc and hydration_attempted_at via guarded stamp tx, strips both from ingestPinsBatch, and updates on repeated same-day runs', async () => {
    const stubPin = { pin_id: '822000000001', keyword_id: 9, save_count: null, is_hydrated: false, metadata: {} };
    const t1 = Date.parse('2026-12-31T02:00:00.000Z');
    const t2 = Date.parse('2026-12-31T08:00:00.000Z');
    const rec1 = buildInspectedPinRecord(stubPin, { title: 'Stub' }, { fetchRes: { ok: true, status: 200 }, fetchError: null, isDead: false, pinResourceChecked: true, nonTransientDeepAttempt: true, nowMs: t1, targetUtcDate: '2026-12-31' }, { id: 9 });
    const rec2 = buildInspectedPinRecord(stubPin, { title: 'Stub' }, { fetchRes: { ok: true, status: 200 }, fetchError: null, isDead: false, pinResourceChecked: true, nonTransientDeepAttempt: true, nowMs: t2, targetUtcDate: '2026-12-31' }, { id: 9 });
    const hydratedRec = buildInspectedPinRecord({ ...stubPin, save_count: 42, is_hydrated: true }, { title: 'Ok', annotations: ['Lamp'] }, { fetchRes: { ok: true, status: 200 }, fetchError: null, isDead: false, pinResourceChecked: true, nonTransientDeepAttempt: true, nowMs: t2 }, { id: 9 });
    assert.deepEqual([rec1.extra_meta.hydration_attempted_utc, rec1.extra_meta.hydration_attempted_at], ['2026-12-31', '2026-12-31T02:00:00.000Z']);
    assert.deepEqual([rec2.extra_meta.hydration_attempted_utc, rec2.extra_meta.hydration_attempted_at], ['2026-12-31', '2026-12-31T08:00:00.000Z']);
    assert.deepEqual([hydratedRec.extra_meta.hydration_attempted_utc, hydratedRec.extra_meta.hydration_attempted_at], [undefined, undefined]);

    // Simulate in-memory UMP metadata row across two same-day flushes verifying IS DISTINCT FROM updates attempted_at
    const rowState = { pin_id: '822000000001', save_count: null, is_hydrated: false, metadata: {} };
    const capturedIngestMetas = [];
    const flushSql = createMockSql((q, vals) => {
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        for (const r of unwrapJson(vals[0])) capturedIngestMetas.push(r.metadata);
        return [];
      }
      if (/UPDATE universal_master_pins ump/i.test(q) && /jsonb_build_object\('hydration_attempted_utc'/i.test(q)) {
        assert.match(q, /COALESCE\(ump\.metadata->>'hydration_attempted_utc', ''\) IS DISTINCT FROM u\.attempted_utc\s+OR COALESCE\(ump\.metadata->>'hydration_attempted_at', ''\) IS DISTINCT FROM u\.attempted_at/i);
        const batch = unwrapJson(vals[0]);
        const updated = [];
        for (const u of batch) {
          if (rowState.save_count === null || rowState.is_hydrated === false) {
            const changed = (rowState.metadata.hydration_attempted_utc || '') !== u.attempted_utc || (rowState.metadata.hydration_attempted_at || '') !== u.attempted_at;
            if (changed) {
              rowState.metadata = { ...rowState.metadata, hydration_attempted_utc: u.attempted_utc, hydration_attempted_at: u.attempted_at };
              updated.push({ pin_id: u.pin_id });
            }
          }
        }
        return updated;
      }
      return [];
    });

    await flushToUnifiedPostgres([{ ...rec1 }], { id: 9, workspace_id: 1 }, null, { sql: flushSql, workspaceId: 1 });
    assert.deepEqual(rowState.metadata, { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T02:00:00.000Z' });
    await flushToUnifiedPostgres([{ ...rec2 }], { id: 9, workspace_id: 1 }, null, { sql: flushSql, workspaceId: 1 });
    assert.deepEqual(rowState.metadata, { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T08:00:00.000Z' });
    assert.equal(capturedIngestMetas.length, 2);
    for (const m of capturedIngestMetas) {
      assert.equal(m?.hydration_attempted_utc, undefined);
      assert.equal(m?.hydration_attempted_at, undefined);
    }
  });
});

describe('282.4 Four-Way Parity Across Phenotypes & SQL De Morgan Equivalence + Safe ISO Regex Guard', () => {
  it('matches buildPhase1BDuePinPredicateSql, countDueVelocityPins, evaluateHydrationGuard & isSameDayUnhydratableSkip across phenotypes', async () => {
    const runStartedAt = '2026-12-31T04:00:00.000Z';
    const nowMs = Date.parse('2026-12-31T06:00:00.000Z');
    const mockSql = createMockSql(() => [{ remaining: 0 }]);

    const pred = buildPhase1BDuePinPredicateSql(mockSql, { alias: 'ump', enforceDailyFreshnessCap: false, runStartedAt }).text;
    assert.match(pred, /COALESCE\(ump\.metadata->>'hydration_attempted_at', ''\) ~ '\^\[0-9\]\{4\}/i);
    assert.match(pred, /ump\.last_scraped_at >= '2026-12-31T04:00:00\.000Z'::timestamptz/i);
    assert.match(pred, /ELSE FALSE END/i);
    await countDueVelocityPins(mockSql, { todayUtcIso: '2026-12-31', velocityKeywordIds: [5], enforceDailyFreshnessCap: false, runStartedAt });
    const cntQ = mockSql.calls[0].sql;
    assert.match(cntQ, /ump\.last_scraped_at < \$\d+::timestamptz/i);
    assert.match(cntQ, /COALESCE\(ump\.metadata->>'hydration_attempted_at', ''\) ~ '\^\[0-9\]\{4\}/i);
    assert.match(cntQ, /ELSE TRUE END/i);

    const phenotypes = [
      { label: 'hydrated_before_run', wantKeep: true, pin: { pin_id: '823000000001', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: ['Rug'], last_scraped_at: '2026-12-31T03:59:59.000Z', metadata: {} } },
      { label: 'hydrated_at_run_start', wantKeep: false, pin: { pin_id: '823000000002', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: ['Rug'], last_scraped_at: '2026-12-31T04:00:00.000Z', metadata: {} } },
      { label: 'hydrated_after_run_tz_offset', wantKeep: false, pin: { pin_id: '823000000003', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: ['Rug'], last_scraped_at: '2026-12-31T06:30:00+02:00', metadata: {} } },
      { label: 'hydrated_missing_saves', wantKeep: true, pin: { pin_id: '823000000004', is_hydrated: true, save_count: null, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: ['Rug'], last_scraped_at: '2026-12-31T05:00:00.000Z', metadata: {} } },
      { label: 'hydrated_missing_created_at', wantKeep: true, pin: { pin_id: '823000000005', is_hydrated: true, save_count: 80, created_at_pinterest: null, creation_method: 'pin_resource', visual_annotations: ['Rug'], last_scraped_at: '2026-12-31T05:00:00.000Z', metadata: {} } },
      { label: 'hydrated_stub_method', wantKeep: true, pin: { pin_id: '823000000006', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'unhydrated_stub', visual_annotations: ['Rug'], last_scraped_at: '2026-12-31T05:00:00.000Z', metadata: {} } },
      { label: 'empty_anns_never_checked', wantKeep: true, pin: { pin_id: '823000000007', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-31T05:00:00.000Z', metadata: {} } },
      { label: 'empty_anns_within_window', wantKeep: false, pin: { pin_id: '823000000008', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-31T05:00:00.000Z', metadata: { deep_dna_checked_at: '2026-12-28T05:00:00.000Z' } } },
      { label: 'empty_anns_retry_due', wantKeep: true, pin: { pin_id: '823000000009', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-31T05:00:00.000Z', metadata: { deep_dna_checked_at: '2026-12-10T05:00:00.000Z' } } },
      { label: 'empty_anns_retry_disabled', wantKeep: false, opts: { retryEnabled: false }, pin: { pin_id: '823000000010', is_hydrated: true, save_count: 80, created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource', visual_annotations: [], last_scraped_at: '2026-12-31T05:00:00.000Z', metadata: { deep_dna_checked_at: '2026-12-10T05:00:00.000Z' } } },
      { label: 'stub_attempted_before_run', wantKeep: true, isStub: true, pin: { pin_id: '823000000011', is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T03:00:00.000Z' } } },
      { label: 'stub_attempted_this_run', wantKeep: false, isStub: true, pin: { pin_id: '823000000012', is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T04:00:00.000Z' } } },
      { label: 'stub_attempted_tz_offset_same_run', wantKeep: false, isStub: true, pin: { pin_id: '823000000013', is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T06:00:00+02:00' } } },
      { label: 'stub_attempted_tz_offset_before_run', wantKeep: true, isStub: true, pin: { pin_id: '823000000014', is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31T05:30:00+02:00' } } },
      { label: 'stub_malformed_attempted_at', wantKeep: true, isStub: true, pin: { pin_id: '823000000015', is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: 'not-a-timestamp' } } },
      { label: 'stub_date_only_attempted_at', wantKeep: true, isStub: true, pin: { pin_id: '823000000016', is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-31', hydration_attempted_at: '2026-12-31' } } }
    ];
    for (const tc of phenotypes) {
      const retryEnabled = tc.opts?.retryEnabled ?? true;
      const sqlKeep = evalPhase1BKeep(tc.pin, { nowMs, runStartedAt, enforceDailyFreshnessCap: false, retryEnabled });
      assert.equal(sqlKeep, tc.wantKeep, `${tc.label}: SQL keep`);
      if (tc.isStub) {
        const stubSkip = isSameDayUnhydratableSkip(tc.pin, nowMs, { enforceDailyFreshnessCap: false, runStartedAt });
        assert.equal(!stubSkip, tc.wantKeep, `${tc.label}: isSameDayUnhydratableSkip parity`);
      } else {
        const guard = evaluateHydrationGuard(tc.pin, nowMs, { enforceDailyFreshnessCap: false, runStartedAt, emptyAnnotationRetryEnabled: retryEnabled });
        assert.equal(guard.shouldFetch, tc.wantKeep, `${tc.label}: evaluateHydrationGuard parity`);
      }
    }
  });
});

describe('282.5 Crawler Settings/CLI/Env Wiring, Mode A Propagation & TRENDS_CACHE_KINDS SSOT', () => {
  it('resolves enforceDailyFreshnessCap and runStartedAt across system_settings/env/CLI/manifest and uses TRENDS_CACHE_KINDS in work-batches SQL', async () => {
    await withEnvAndArgv({ ENFORCE_DAILY_FRESHNESS_CAP: 'true', RUN_STARTED_AT: '2026-12-31T03:00:00Z' }, [], () => {
      const cfg = readWorkerRuntimeConfig();
      assert.deepEqual([cfg.enforceDailyFreshnessCap, cfg.runStartedAt], [true, '2026-12-31T03:00:00.000Z']);
    });
    await withEnvAndArgv({ ENFORCE_DAILY_FRESHNESS_CAP: 'true' }, ['--no-enforce-daily-freshness-cap'], () => {
      assert.equal(readWorkerRuntimeConfig().enforceDailyFreshnessCap, false);
    });
    await withEnvAndArgv({ ENFORCE_DAILY_FRESHNESS_CAP: 'false' }, ['--enforce-daily-freshness-cap'], () => {
      assert.equal(readWorkerRuntimeConfig().enforceDailyFreshnessCap, true);
    });

    // End-to-end runKeywordVelocityWorker reads system_settings.enforce_daily_freshness_cap & manifest run_started_at
    const mkCrawlerSql = (capBool, snapRunStartedAt) => createMockSql((q) => {
      if (/FROM system_settings/i.test(q)) return [{ overnight_stages: { enforce_daily_freshness_cap: capBool }, updated_at: '2026-12-31T00:00:00Z' }];
      if (/FROM trends_cache/i.test(q)) return [{ payload: { mode: 'keyword_sweep', target_utc_date: '2026-12-31', run_started_at: snapRunStartedAt, serp_keyword_ids: [], velocity_keyword_ids: [], expansion_keyword_ids: [] } }];
      return [];
    });
    await withEnvAndArgv({ FLEET_PHASE: 'phase1b', MODE: 'keyword_sweep', WORKSPACE_ID: '1', MANIFEST_KEY: 'daily-pulse:test:w1:1:282', ENABLE_SERP_HARVEST: 'false', ENFORCE_DAILY_FRESHNESS_CAP: undefined, RUN_STARTED_AT: '2026-12-31T04:15:00.000Z' }, [], async () => {
      const sqlFalse = mkCrawlerSql(false, '2026-12-31T04:15:00.000Z');
      await runKeywordVelocityWorker({ sql: sqlFalse });
      const serpFalse = sqlFalse.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
      assert.ok(serpFalse && /ump\.last_scraped_at >= '2026-12-31T04:15:00\.000Z'::timestamptz/i.test(serpFalse.sql));

      const sqlTrue = mkCrawlerSql(true, '2026-12-31T04:15:00.000Z');
      await runKeywordVelocityWorker({ sql: sqlTrue });
      const serpTrue = sqlTrue.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
      assert.ok(serpTrue && /'2026-12-31'::date/i.test(serpTrue.sql));
    });

    // Mode A propagates runStartedAt & enforceDailyFreshnessCap directly into Phase 1B seeding
    const modeASql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: modeASql,
      cfg: { fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1, rawTargetKeyword: 'all', targetKeyword: '', workspaceIdInput: 1, enableSerpHarvest: false, enforceDailyFreshnessCap: false, runStartedAt: '2026-12-31T05:30:00.000Z' }
    });
    const modeASerp = modeASql.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
    assert.ok(modeASerp && /ump\.last_scraped_at >= '2026-12-31T05:30:00\.000Z'::timestamptz/i.test(modeASerp.sql));

    // phase1b-work-batches-sql.mjs uses TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST
    const seedSql = createMockSql((q, vals) => {
      if (/batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return [];
      if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) return [{ batch_id: 1, lease_token: vals[5] }];
      if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) return [{ batch_id: 1 }];
      return [];
    });
    await ensurePhase1BWorkBatchesSeededForTest(seedSql, { runKey: 'daily-pulse:282', mode: 'keyword_sweep', workspaceId: 1, runStartedAt: '2026-12-31T05:00:00.000Z' });
    const cacheIns = seedSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql));
    assert.ok(cacheIns && cacheIns.values[0] === TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST);
  });
});
