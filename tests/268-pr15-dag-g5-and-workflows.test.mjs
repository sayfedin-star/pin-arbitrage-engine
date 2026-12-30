/**
 * tests/268-pr15-dag-g5-and-workflows.test.mjs
 *
 * Front-1/Front-2 Lane-5 Remediation Behavioral & Exhaustive Permutation Suite (`<= 490 NL`,
 * LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  268.1 [AIS-RT-02A / AIS-RT-02B / RT-NEW-06] Terminal Phase-1B Gate & Forensics Batch Retention
 *  268.2 [AIS-RT-08 / RT-NEW-07] Scoped `trigger_source` + `scope_key` Manifest SSOT & Split `LIMIT 1` Cap
 *  268.3 [AIS-RT-03 / RT-NEW-16] Live `remaining_due` Priority, Counter Row Cleanup & Wake-Shield Same-Day Guard
 *  268.4 [RT-NEW-05 / RT-NEW-18] Exhaustive Workflow Permutation Harnesses (Stage-1 DAG & 13,824 Step 6a/6b Matrix)
 *  268.5 [AIS-RT-06 / RT-NEW-17] Hardened Gate G5 SQL Scanner (0 ReDoS, 0 Duplicates) & Wake-Shield Echo Strip
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as acorn from 'acorn';

import { isTerminalPhase1BIncomplete, shouldRetainPhase1BWorkBatches, resetDailyPulseScopeResumeBudget } from '../scripts/lib/keyword-fleet-resume.mjs';
import { clearScopeProgressLatchForKind } from '../scripts/lib/keyword-fleet-phase1a-resume.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { saveDailyPulseManifestSnapshot } from '../scripts/lib/keyword-fleet-manifest.mjs';
import { collectPhase1BTelemetry, collectWakeShieldState } from '../scripts/lib/overnight-digest-queries.mjs';
import { inspectFileRetiredSymbolsForTest } from '../scripts/lib/dag-retired-symbols.mjs';
import { maskSqlCommentsAndStringsForTest } from '../scripts/lib/dag-retired-kf-scanner.mjs';
import { WAKE_SHIELD_REV_HEADER, WAKE_SHIELD_CRON_READY_HEADER, WAKE_SHIELD_PROTOCOL_REV, withWakeShieldRevHeader, issueShieldCookieToken } from '../workers/wake-shield/src/crypto-auth.mjs';
import wakeShieldWorker, { _resetWakeShieldState } from '../workers/wake-shield/src/index.mjs';
import { splitWorkflowJobs, splitJobSteps, normalizeStepLines, collectMultilineKeyEntries } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { OID_3802_SYM, createMockSql, loadWorkflowText, readTempFileText, withMockedGlobalFetch, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const parseMod = (src) => acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
const unwrapParam = (v) => {
  const raw = (v && typeof v === 'object' && (v[OID_3802_SYM] || 'value' in v)) ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
};

function evalGhaIf(expr, ctx) {
  const tokens = [];
  const s = String(expr || '').trim();
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) { i++; continue; }
    if (['&&', '||', '==', '!='].includes(s.slice(i, i + 2))) { tokens.push({ t: s.slice(i, i + 2) }); i += 2; continue; }
    if ('()!'.includes(s[i])) { tokens.push({ t: s[i] }); i++; continue; }
    if (s[i] === "'" || s[i] === '"') {
      const q = s[i++]; let v = '';
      while (i < s.length && s[i] !== q) v += s[i++];
      i++; tokens.push({ t: 'STR', v }); continue;
    }
    const m = s.slice(i).match(/^[A-Za-z_][A-Za-z0-9_.-]*(?:\(\))?/);
    if (!m) throw new Error(`Unexpected token at ${i} in: ${expr}`);
    tokens.push({ t: 'IDENT', v: m[0] }); i += m[0].length;
  }
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (exp) => { const tok = tokens[pos++]; if (exp && tok?.t !== exp) throw new Error(`Expected ${exp}`); return tok; };
  const lookup = (id) => {
    if (id === 'always()') return true;
    if (id === 'cancelled()') return Boolean(ctx.cancelled);
    if (id === 'success()') return ctx.stepSuccess !== false && !ctx.cancelled;
    if (id === 'true') return true;
    if (id === 'false') return false;
    return id.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : ''), ctx) ?? '';
  };
  let parseOr;
  const parsePrimary = () => {
    const tok = peek();
    if (tok.t === '(') { take('('); const v = parseOr(); take(')'); return v; }
    if (tok.t === 'STR') return take('STR').v;
    return lookup(take('IDENT').v);
  };
  const parseCmp = () => {
    const left = parsePrimary();
    if (peek()?.t === '==' || peek()?.t === '!=') {
      const op = take().t; const right = parsePrimary();
      return op === '==' ? String(left) === String(right) : String(left) !== String(right);
    }
    return left;
  };
  const parseUnary = () => (peek()?.t === '!' ? (take('!'), !parseUnary()) : parseCmp());
  const parseAnd = () => { let v = parseUnary(); while (peek()?.t === '&&') { take('&&'); const r = parseUnary(); v = Boolean(v) && Boolean(r); } return v; };
  parseOr = () => { let v = parseAnd(); while (peek()?.t === '||') { take('||'); const r = parseAnd(); v = Boolean(v) || Boolean(r); } return v; };
  const res = Boolean(parseOr());
  assert.equal(pos, tokens.length);
  return res;
}

describe('268.1 [AIS-RT-02A / AIS-RT-02B / RT-NEW-06] Terminal Phase-1B Gate & Forensics Batch Retention', () => {
  it('catches daytime dispatch failures, suppresses clean mid-run due pins, handles null remaining_due, and retains batches on failure/unknown queue', async () => {
    // Direct SSOT checks
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: true, remaining_due: 5 }, useInDagResume: false, anyResumeDispatched: false }), true);
    assert.equal(isTerminalPhase1BIncomplete({ phase1aResumeRes: { needs_phase1a_resume: true }, useInDagResume: false, anyResumeDispatched: false }), true);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: true, remaining_due: 500 }, useInDagResume: true, anyResumeDispatched: false }), false);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: 99, reason: 'phase1b_clean_no_wall_clock_hit', transient_deferred_count: 0 }, queueSummary: { unfinishedBatches: 0 } }), false);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: null, transient_deferred_count: 4 }, queueSummary: null }), true);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: null, transient_deferred_count: 0 }, queueSummary: { seedingIncomplete: true, unfinishedBatches: 0 } }), true);

    assert.equal(shouldRetainPhase1BWorkBatches({ stage1bResult: 'failure', queueSummary: { unfinishedBatches: 0 } }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ stage1bResult: 'cancelled', queueSummary: { unfinishedBatches: 0 } }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ stage1bResult: 'success', queueSummary: null }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ stage1bResult: 'skipped', queueSummary: null }), false);
    assert.equal(shouldRetainPhase1BWorkBatches({ stage1bResult: '', queueSummary: null }), false);

    // End-to-end runKeywordFleetConsolidate: daytime Phase 1B dispatch failure + Phase 1A dispatch failure + clean mid-run >25 + stage1b failure retention + catch fallback
    await withTempSyntheticRepo('pae-268-cons-', { 'dayfail.out': '', 'p1afail.out': '', 'clean80.out': '', 'crash.out': '' }, async (dir) => {
      const mkSql = ({ remaining = 40, phase1aDue = 0, phase1aHit = false, unfinishedBatches = 0, throwQueue = false, throwFatalGains = false, throwResumeCounter = false } = {}) => createMockSql((q, vals = []) => {
        if (/AS target_pin_count[\s\S]*FROM tracked_keywords tk/i.test(q)) return [{ id: 1, keyword: 'k1', category: 'Home', target_pin_count: 25, total_inspected_pins: 5 }];
        if (/AS phase1a_due_count/i.test(q)) return [{ phase1a_due_count: phase1aDue }];
        if (/FROM (?:public\.)?phase1b_work_batches/i.test(q) && /COUNT\(\*\)/i.test(q)) {
          if (throwQueue) throw Object.assign(new Error('timeout'), { code: '57014' });
          return [{ has_seeded_sentinel: true, has_seeding_sentinel: false, total_batches: 2, completed_batches: 2 - unfinishedBatches, unfinished_batches: unfinishedBatches, unfinished_pins: unfinishedBatches * 10 }];
        }
        if (/AS remaining/i.test(q)) return [{ remaining }];
        if (/SELECT payload[\s\S]*FROM trends_cache/i.test(q) && vals.includes('daily_pulse_manifest')) {
          return [{ payload: { mode: 'keyword_sweep', velocity_keyword_ids: [1], soft_wall_clock_hit: unfinishedBatches > 0, phase1a_soft_wall_clock_hit: phase1aHit, transient_deferred_count: unfinishedBatches > 0 ? 10 : 0 } }];
        }
        if (throwResumeCounter && /SELECT payload FROM trends_cache/i.test(q) && vals.includes('daily_pulse_resume_count')) {
          throw Object.assign(new Error('ECONNRESET'), { code: '08006' });
        }
        if (throwFatalGains && /pins_daily_metrics/i.test(q)) throw Object.assign(new Error('boom_42703'), { code: '42703' });
        return [];
      });

      // 1. Daytime Phase 1B dispatch failure (missing APP_PUBLIC_URL) -> phase1b_incomplete_terminal=true
      const dayOut = path.join(dir, 'dayfail.out');
      const dayRes = await runKeywordFleetConsolidate({
        sql: mkSql({ remaining: 40, unfinishedBatches: 1 }),
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', TRIGGER_SOURCE: 'manual', STAGE1B_RESULT: 'success', MANIFEST_KEY: 'dp:dayfail', GITHUB_OUTPUT: dayOut }
      });
      assert.deepEqual([dayRes.needs_resume, dayRes.resume_dispatched, dayRes.phase1b_incomplete_terminal], [true, false, true]);
      assert.match(await readTempFileText(dayOut), /phase1b_incomplete_terminal=true/);

      // 2. Daytime Phase 1A dispatch failure -> phase1b_incomplete_terminal=true
      const p1aOut = path.join(dir, 'p1afail.out');
      const p1aRes = await runKeywordFleetConsolidate({
        sql: mkSql({ remaining: 0, phase1aDue: 12, phase1aHit: true, unfinishedBatches: 0 }),
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', TRIGGER_SOURCE: 'manual', STAGE1A_RESULT: 'success', STAGE1B_RESULT: 'success', MANIFEST_KEY: 'dp:p1afail', GITHUB_OUTPUT: p1aOut }
      });
      assert.deepEqual([p1aRes.needs_phase1a_resume, p1aRes.resume_dispatched, p1aRes.phase1b_incomplete_terminal], [true, false, true]);
      assert.match(await readTempFileText(p1aOut), /phase1b_incomplete_terminal=true/);

      // 3. AIS-RT-02B: clean completion with 80 new pins mid-run -> phase1b_incomplete_terminal=false
      const clean80Out = path.join(dir, 'clean80.out');
      const clean80Res = await runKeywordFleetConsolidate({
        sql: mkSql({ remaining: 80, unfinishedBatches: 0 }),
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', TRIGGER_SOURCE: 'manual', STAGE1B_RESULT: 'success', MANIFEST_KEY: 'dp:clean80', GITHUB_OUTPUT: clean80Out }
      });
      assert.deepEqual([clean80Res.resume.reason, clean80Res.phase1b_incomplete_terminal], ['phase1b_clean_no_wall_clock_hit', false]);
      assert.match(await readTempFileText(clean80Out), /phase1b_incomplete_terminal=false/);

      // 4. RT-NEW-06: stage1b=failure OR failed queueSummary probe retains batches (0 DELETEs)
      const failS1bSql = mkSql({ remaining: 0, unfinishedBatches: 0 });
      await runKeywordFleetConsolidate({
        sql: failS1bSql,
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', STAGE1B_RESULT: 'failure', MANIFEST_KEY: 'dp:s1bfail' }
      });
      assert.equal(failS1bSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches/i.test(c.sql)), false);

      const qFailSql = mkSql({ remaining: 0, throwQueue: true });
      await runKeywordFleetConsolidate({
        sql: qFailSql,
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', STAGE1B_RESULT: 'success', MANIFEST_KEY: 'dp:qfail' }
      });
      assert.equal(qFailSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches/i.test(c.sql)), false);

      // 5. Outer catch fallback emits phase1b_incomplete_terminal=true to GITHUB_OUTPUT
      const crashOut = path.join(dir, 'crash.out');
      await assert.rejects(() => runKeywordFleetConsolidate({
        sql: mkSql({ throwFatalGains: true }),
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', STAGE1B_RESULT: 'success', MANIFEST_KEY: 'dp:crash', GITHUB_OUTPUT: crashOut }
      }), /boom_42703/);
      assert.match(await readTempFileText(crashOut), /phase1b_incomplete_terminal=true/);
    });
  });
});

describe('268.2 [AIS-RT-08 / RT-NEW-07] Scoped Manifest SSOT & Split LIMIT 1 Deferred Cap', () => {
  it('tags manifests with trigger_source + scope_key, splits deferred-cap SQL into 2-branch UNION ALL, and isolates digest telemetry bidirectionally', async () => {
    const todayIso = new Date().toISOString().slice(0, 10);
    // 1. saveDailyPulseManifestSnapshot persists trigger_source + scope_key
    let savedSnap = null;
    const snapSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) savedSnap = unwrapParam(vals[2]);
      return [];
    });
    await saveDailyPulseManifestSnapshot(snapSql, {
      key: 'dp:scoped', workspaceId: 2, targetUtcDate: todayIso, triggerSource: 'Manual', scopeKey: 'w2:global'
    });
    assert.deepEqual([savedSnap.trigger_source, savedSnap.scope_key, savedSnap.target_utc_date], ['manual', 'w2:global', todayIso]);

    // 2. resolveOvernightPhase1BDeferredShardCap: UNION ALL LIMIT 1 SQL + strict JS filter ignores daytime & foreign scope
    const mkDispSql = (manifestRow, resumeCnt = 1) => createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q) && !/effective_serp_top_n/i.test(q)) return [{ id: 1 }, { id: 2 }];
      if (/AS remaining/i.test(q)) return [{ remaining: 5000 }];
      if (/SELECT cache_kind, payload FROM trends_cache/i.test(q)) {
        return [
          ...(manifestRow ? [{ cache_kind: 'daily_pulse_manifest', payload: manifestRow }] : []),
          { cache_kind: 'daily_pulse_resume_count', payload: { resume_count: resumeCnt, resume_count_by_scope: { 'wall:global': resumeCnt } } }
        ];
      }
      return [];
    });
    const ovOkSql = mkDispSql({ target_utc_date: todayIso, trigger_source: 'overnight', scope_key: 'wall:global', transient_deferred_count: 15 }, 1);
    const ovOk = await runKeywordFleetDispatch({ sql: ovOkSql, env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' } });
    const capQ = ovOkSql.calls.find((c) => /SELECT cache_kind, payload FROM trends_cache/i.test(c.sql))?.sql || '';
    assert.match(capQ, /UNION ALL/i);
    assert.match(capQ, /trigger_source/i);
    assert.match(capQ, /scope_key/i);
    assert.equal(ovOk.phase1bTaskCount, 10);

    const daytimeRejected = await runKeywordFleetDispatch({
      sql: mkDispSql({ target_utc_date: todayIso, trigger_source: 'manual', scope_key: 'wall:global', transient_deferred_count: 99 }, 2),
      env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' }
    });
    const foreignScopeRejected = await runKeywordFleetDispatch({
      sql: mkDispSql({ target_utc_date: todayIso, trigger_source: 'overnight', scope_key: 'w2:f9', transient_deferred_count: 99 }, 2),
      env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' }
    });
    assert.deepEqual([daytimeRejected.phase1bTaskCount, foreignScopeRejected.phase1bTaskCount], [12, 12]);

    // 3. collectPhase1BTelemetry: 2-branch UNION ALL SQL + bidirectional scope/workspace & trigger_source filtering
    const rows = [
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_manual', payload: { target_utc_date: '2026-12-28', trigger_source: 'manual', scope_key: 'wall:global', workspace_id: null, transient_deferred_count: 500 }, updated_at: '2026-12-28T10:00:00Z' },
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_ws2', payload: { target_utc_date: '2026-12-28', trigger_source: 'overnight', scope_key: 'w2:global', workspace_id: 2, transient_deferred_count: 44 }, updated_at: '2026-12-28T05:00:00Z' },
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_folder', payload: { target_utc_date: '2026-12-28', trigger_source: 'overnight', scope_key: 'w2:f9', workspace_id: 2, transient_deferred_count: 88 }, updated_at: '2026-12-28T04:00:00Z' },
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_untagged', payload: { phase1b_pin_count: 5, transient_deferred_count: 77 }, updated_at: '2026-12-28T03:30:00Z' },
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_global', payload: { target_utc_date: '2026-12-28', trigger_source: 'overnight', scope_key: 'wall:global', workspace_id: null, transient_deferred_count: 12 }, updated_at: '2026-12-28T03:00:00Z' }
    ];
    const digSql = createMockSql((q) => (/FROM public\.trends_cache/i.test(q) ? rows : []));
    const globTel = await collectPhase1BTelemetry(digSql, { utcDate: '2026-12-28', workspaceId: null, warnings: [], env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' } });
    const ws2Tel = await collectPhase1BTelemetry(digSql, { utcDate: '2026-12-28', workspaceId: 2, warnings: [], env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' } });
    assert.match(digSql.calls[0].sql, /UNION ALL/i);
    assert.match(digSql.calls[0].sql, /payload->>'workspace_id'/i);
    assert.deepEqual([globTel.manifest_count, globTel.pidgets_deferred], [2, 77]);
    assert.deepEqual([ws2Tel.manifest_count, ws2Tel.pidgets_deferred], [1, 44]);
  });
});

describe('268.3 [AIS-RT-03 / RT-NEW-16] Live remaining_due Priority, Counter DELETE & Wake-Shield Guard', () => {
  it('DELETEs empty resume counter rows, prioritizes live countDueVelocityPins over stale cache, and guards boolean coercion + same-day fire', async () => {
    // 1. resetDailyPulseScopeResumeBudget & clearScopeProgressLatchForKind DELETE empty row, UPDATE when sibling scope exists
    const cache = new Map([
      ['daily_pulse_resume_count:2026-12-28', { scope_key: 'w1:global', resume_count: 1, remaining_due: 20, last_remaining_due: 20, resume_count_by_scope: { 'w1:global': 1 }, last_remaining_by_scope: { 'w1:global': 20 } }],
      ['daily_pulse_phase1a_resume_count:2026-12-28', { scope_key: 'w1:global', resume_count: 1, remaining_due: 5, last_remaining_due: 5, resume_count_by_scope: { 'w1:global': 1, 'w2:global': 1 }, last_remaining_by_scope: { 'w1:global': 5, 'w2:global': 3 } }]
    ]);
    const deleted = [];
    const rcSql = createMockSql((q, vals) => {
      if (/SELECT payload FROM trends_cache/i.test(q)) { const hit = cache.get(vals[1]); return hit ? [{ payload: structuredClone(hit) }] : []; }
      if (/DELETE FROM trends_cache/i.test(q)) { deleted.push(vals[1]); cache.delete(vals[1]); return []; }
      if (/UPDATE trends_cache SET payload/i.test(q)) { cache.set(vals[2], unwrapParam(vals[0])); return []; }
      return [];
    });
    await resetDailyPulseScopeResumeBudget(rcSql, { todayUtcIso: '2026-12-28', workspaceId: 1 });
    assert.deepEqual(deleted, ['daily_pulse_resume_count:2026-12-28'], 'Sole scope reset must DELETE ghost row');
    assert.ok(cache.has('daily_pulse_phase1a_resume_count:2026-12-28'), 'Row with sibling w2:global must UPDATE, not DELETE');

    cache.set('daily_pulse_resume_count:2026-12-28', { scope_key: 'w1:global', resume_count: 0, remaining_due: 10, last_remaining_due: 10, resume_count_by_scope: {}, last_remaining_by_scope: { 'w1:global': 10 } });
    await clearScopeProgressLatchForKind(rcSql, 'daily_pulse_resume_count', 'daily_pulse_resume_count:2026-12-28', 'w1:global', Date.now());
    assert.equal(cache.has('daily_pulse_resume_count:2026-12-28'), false, 'Clearing last latch with 0 resume_count must DELETE ghost row');

    // 2. collectPhase1BTelemetry queries live countDueVelocityPins FIRST even when stale/zeroed resumePayload exists, falling back only on transient error
    let liveCalls = 0;
    const staleRow = [{ cache_kind: 'daily_pulse_resume_count', filter_key: 'daily_pulse_resume_count:2026-12-28', payload: { remaining_due: 0, last_remaining_due: 0, last_remaining_by_scope: {} }, updated_at: '2026-12-28T02:00:00Z' }];
    const livePrioritySql = createMockSql((q) => {
      if (/FROM public\.trends_cache/i.test(q)) return staleRow;
      if (/AS remaining/i.test(q)) { liveCalls += 1; return [{ remaining: 245 }]; }
      return [];
    });
    const prioTel = await collectPhase1BTelemetry(livePrioritySql, {
      utcDate: '2026-12-28', workspaceId: null, warnings: [],
      env: { STAGE0_RESULT: 'success', STAGE1_RESULT: 'failure', STAGE1_REMAINING_DUE: '' }
    });
    assert.deepEqual([prioTel.remaining_due, liveCalls], [245, 1]);

    const fallbackWarnings = [];
    const transientFallbackSql = createMockSql((q) => {
      if (/FROM public\.trends_cache/i.test(q)) {
        return [{ cache_kind: 'daily_pulse_resume_count', filter_key: 'daily_pulse_resume_count:2026-12-28', payload: { remaining_due: 77, last_remaining_due: 77, last_remaining_by_scope: { 'wall:global': 77 } }, updated_at: '2026-12-28T02:00:00Z' }];
      }
      if (/AS remaining/i.test(q)) throw Object.assign(new Error('statement timeout'), { code: '57014' });
      return [];
    });
    const fbTel = await collectPhase1BTelemetry(transientFallbackSql, {
      utcDate: '2026-12-28', workspaceId: null, warnings: fallbackWarnings,
      env: { STAGE0_RESULT: 'success', STAGE1_RESULT: 'failure', STAGE1_REMAINING_DUE: '' }
    });
    assert.deepEqual([fbTel.remaining_due, fallbackWarnings.length], [77, 1]);

    // 3. RT-NEW-16: boolean payload fields never coerce to 1, and same-day fired wake_shield_state never bumps misses
    let wroteMiss = false;
    const wsGuardSql = createMockSql((q) => {
      if (/SELECT payload FROM public\.trends_cache/i.test(q)) {
        return [{ payload: { armed: true, last_fired_utc_date: '2026-12-28', last_fired_at: '2026-12-28T01:17:00Z', consecutive_misses: true, last_miss_utc_date: null } }];
      }
      if (/INSERT INTO public\.trends_cache/i.test(q)) { wroteMiss = true; return []; }
      return [];
    });
    const wsRes = await collectWakeShieldState(wsGuardSql, { utcDate: '2026-12-28', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-28T03:20:00Z') });
    assert.deepEqual([wsRes.consecutive_misses, wsRes.last_miss_utc_date, wroteMiss], [0, null, false]);
  });
});

describe('268.4 [RT-NEW-05 / RT-NEW-18] Exhaustive Workflow Permutations (Stage-1 DAG & 13,824 Step 6a/6b Matrix)', () => {
  it('proves 0 cascade storms & 0 silent recovery skips across all Stage-1 DAG permutations and 0 bothRan / 0 neitherRan across all 13,824 Step 6a/6b permutations', async () => {
    // 1. Exhaustive Stage-1 overnight-orchestrator.yml DAG permutation matrix
    const ovJobs = splitWorkflowJobs(await loadWorkflowText('overnight-orchestrator.yml'));
    const getJobIf = (j) => collectMultilineKeyEntries(splitJobSteps(ovJobs.get(j)).headerLines, new Set(['if']))[0]?.value || '';
    const [p1a2If, p1a3If, p1b2If, p1b3If] = ['phase1a-pass2', 'phase1a-pass3', 'phase1b-pass2', 'phase1b-pass3'].map(getJobIf);

    const mkOut = (result, p1a, p1b, crash = false) => ({ result, outputs: { needs_phase1a_resume: p1a, needs_resume: p1b }, crash });
    const execOutcomes = [
      ...['success', 'failure'].flatMap((r) => ['false', 'true'].flatMap((a) => ['false', 'true'].map((b) => mkOut(r, a, b)))),
      mkOut('failure', '', '', true)
    ];
    const p1b2Outcomes = [
      ...['success', 'failure'].flatMap((r) => ['false', 'true'].map((b) => ({ result: r, outputs: { needs_resume: b }, crash: false }))),
      { result: 'failure', outputs: { needs_resume: '' }, crash: true }
    ];
    const skipped = { result: 'skipped', outputs: { needs_phase1a_resume: '', needs_resume: '' }, crash: false };
    let totalPaths = 0, cascadeStorms = 0, silentSkips = 0;

    for (const dp of execOutcomes) {
      const baseCtx = { cancelled: false, needs: { 'preflight-guard': { outputs: { should_run: 'true' } }, 'daily-pulse': dp, 'phase1a-pass2': skipped, 'phase1a-pass3': skipped, 'phase1b-pass2': skipped } };
      const run1a2 = evalGhaIf(p1a2If, baseCtx);
      for (const p2 of (run1a2 ? execOutcomes : [skipped])) {
        const ctx2 = { cancelled: false, needs: { ...baseCtx.needs, 'phase1a-pass2': p2 } };
        const run1a3 = evalGhaIf(p1a3If, ctx2);
        for (const p3 of (run1a3 ? execOutcomes : [skipped])) {
          const ctx3 = { cancelled: false, needs: { ...ctx2.needs, 'phase1a-pass3': p3 } };
          const run1b2 = evalGhaIf(p1b2If, ctx3);
          const lastExec = p3.result !== 'skipped' ? p3 : (p2.result !== 'skipped' ? p2 : dp);
          const crashRetries = (dp.crash && run1a2 ? 1 : 0) + (lastExec.crash && lastExec !== dp && run1b2 ? 1 : 0);
          if (crashRetries > 1) cascadeStorms++;
          const anyCrash = dp.crash || p2.crash || p3.crash;
          const hadRetry = (dp.crash && run1a2) || (lastExec.crash && run1b2);
          if (anyCrash && !hadRetry) silentSkips++;
          if (!lastExec.crash) {
            assert.equal(run1b2, lastExec.outputs.needs_resume === 'true', 'Non-crash terminal pass must gate phase1b-pass2 strictly on needs_resume == true');
          }
          for (const b2 of (run1b2 ? p1b2Outcomes : [skipped])) {
            totalPaths++;
            const run1b3 = evalGhaIf(p1b3If, { cancelled: false, needs: { ...ctx3.needs, 'phase1b-pass2': b2 } });
            assert.equal(run1b3, b2.outputs.needs_resume === 'true', 'phase1b-pass3 must never cascade on pre-output crash');
          }
        }
      }
    }
    assert.equal(totalPaths, 657);
    assert.deepEqual([cascadeStorms, silentSkips], [0, 0]);

    // 2. Exhaustive 13,824 non-cancelled Step 6a vs Step 6b matrix in keyword-intelligence-velocity.yml
    const kwiJobs = splitWorkflowJobs(await loadWorkflowText('keyword-intelligence-velocity.yml'));
    const consSteps = splitJobSteps(kwiJobs.get('consolidate')).steps;
    const findStepIf = (needle) => {
      const st = consSteps.find((lines) => lines.join('\n').includes(needle));
      assert.ok(st, `Missing step ${needle}`);
      return collectMultilineKeyEntries(normalizeStepLines(st), new Set(['if']))[0]?.value || '';
    };
    const [if6a, if6b] = [findStepIf('6a. Notify VPS Server Post-Crawl Fan-Out'), findStepIf('6b. Invalidate VPS Cache')];

    let permutations = 0, bothRan = 0, neitherRan = 0;
    for (const stepSuccess of [true, false]) {
      for (const triggerSource of ['manual', 'overnight', 'self_resume', 'fanout']) {
        for (const consOutcome of ['success', 'failure', 'skipped']) {
          for (const taskCount of ['0', '1']) {
            for (const intakeBatchId of ['', 'intake_ws_1_abc']) {
              for (const p1aRes of ['success', 'skipped', 'failure', 'cancelled']) {
                for (const p1bRes of ['success', 'skipped', 'failure', 'cancelled']) {
                  for (const resDisp of ['true', 'false', '']) {
                    for (const p1bInc of ['true', 'false', '']) {
                      permutations++;
                      const ctx = {
                        cancelled: false, stepSuccess,
                        inputs: { trigger_source: triggerSource, intake_batch_id: intakeBatchId },
                        needs: { dispatch: { outputs: { task_count: taskCount } }, 'phase1a-serp': { result: p1aRes }, 'phase1b-velocity': { result: p1bRes } },
                        steps: { consolidate: { outcome: consOutcome, outputs: { resume_dispatched: resDisp, phase1b_incomplete_terminal: p1bInc } } }
                      };
                      const r6a = evalGhaIf(if6a, ctx);
                      const r6b = evalGhaIf(if6b, ctx);
                      if (r6a && r6b) bothRan++;
                      if (!r6a && !r6b) neitherRan++;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    assert.deepEqual([permutations, bothRan, neitherRan], [13824, 0, 0]);
  });
});

describe('268.5 [AIS-RT-06 / RT-NEW-17] Hardened Gate G5 SQL Scanner & Wake-Shield Echo Strip', () => {
  it('catches all keyword_folders.{is_paused,is_active} bypasses with 0 cross-CTE false positives, 0 multi-quasi duplicates, and strips echoed cron-ready header', async () => {
    // 1. SQL comment/string mask preserves exact length & newlines
    const rawSql = "SELECT 1 /* nested /* inner */ \n comment */ -- line\nFROM keyword_folders WHERE note = 'is_paused'";
    const masked = maskSqlCommentsAndStringsForTest(rawSql);
    assert.equal(masked.length, rawSql.length);
    assert.equal(masked.split('\n').length, rawSql.split('\n').length);

    // 2. All AIS-RT-06 bypass vectors MUST be caught
    const badSqlSnippets = [
      'export const f = (sql) => sql`SELECT 1 FROM ONLY "public"."keyword_folders" AS "camp" WHERE "camp"."is_paused" = FALSE`;',
      'export const f = (sql, s) => sql`SELECT 1 FROM ${s}."keyword_folders" c WHERE c."is_active" = TRUE`;',
      'export const f = (sql) => sql`SELECT 1 FROM tracked_keywords tk, public.keyword_folders c WHERE c.is_paused = FALSE`;',
      'export const f = (sql) => sql`SELECT 1 FROM keyword_folders/*c*/./*c*/is_paused`;',
      'export const f = (sql) => sql`UPDATE ONLY public."keyword_folders" SET name = $1, "is_paused" = TRUE WHERE id = 1`;',
      'export const f = (sql) => sql`UPDATE keyword_folders SET is_active = FALSE FROM workspace_keywords wk WHERE wk.is_active = TRUE`;',
      'export const f = (sql) => sql`INSERT INTO public."keyword_folders" (workspace_id, name, "is_active") VALUES (1, $1, TRUE)`;',
      'export const f = (sql) => sql`INSERT INTO keyword_folders (workspace_id, name) VALUES (1, $1) RETURNING is_paused`;',
      'export const f = (sql) => sql`SELECT id, is_paused FROM keyword_folders WHERE workspace_id = 1`;',
      'export const f = (sql) => sql`SELECT id FROM keyword_folders WHERE (COALESCE(is_active, TRUE) = TRUE)`;',
      'export const f = (sql) => sql`DELETE FROM ONLY keyword_folders WHERE is_paused = TRUE`;',
      'export const f = (sql) => sql`DELETE FROM folder_competitor_items fci USING keyword_folders f WHERE fci.folder_id = f.id AND f.is_paused = TRUE`;',
      'export const f = (sql) => sql`DELETE FROM folder_competitor_items fci USING other_tbl a, ONLY public."keyword_folders" AS x WHERE x."is_active" = TRUE`;',
      'export const f = (sql) => sql.unsafe("DELETE FROM folder_competitor_items fci USING keyword_folders k WHERE fci.folder_id = k.id AND k.is_paused = TRUE");',
      'export const f = (sql) => sql`WITH p AS (SELECT id FROM keyword_folders WHERE is_paused = FALSE) SELECT * FROM p`;',
      'export const f = (sql) => sql`SELECT f.id FROM keyword_folders f WHERE EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.folder_id = f.id AND f.is_paused = FALSE)`;'
    ];
    for (const src of badSqlSnippets) {
      const hits = inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/modules/bad.mjs');
      assert.ok(hits.some((h) => /retired column "keyword_folders\.(?:is_paused|is_active)"/.test(h)), `G5 must block: ${src}`);
    }

    // 3. Cross-CTE alias rebinding, comments, string literals, subquery shadowing & column aliases -> 0 false positives
    const safeSqlSnippets = [
      'export const f = (sql) => sql`WITH a AS (SELECT id FROM keyword_folders f WHERE f.workspace_id = 1), b AS (SELECT id FROM workspace_keywords f WHERE f.is_active = TRUE) SELECT * FROM a JOIN b ON a.id = b.id`;',
      'export const f = (sql) => sql`WITH a AS NOT MATERIALIZED (SELECT f.is_paused FROM unrelated_tbl u) SELECT 1 FROM keyword_folders f`;',
      'export const f = (sql) => sql`WITH a AS MATERIALIZED (SELECT f.is_active FROM unrelated_tbl u) SELECT 1 FROM keyword_folders f`;',
      'export const f = (sql) => sql`SELECT f.id FROM keyword_folders f WHERE EXISTS (SELECT 1 FROM workspace_keywords f WHERE f.is_active = TRUE)`;',
      'export const f = (sql) => sql`SELECT id FROM keyword_folders WHERE id IN (SELECT folder_id FROM keyword_folder_items WHERE is_active = TRUE)`;',
      'export const f = (sql) => sql`SELECT id FROM keyword_folders -- WHERE is_paused = FALSE\nWHERE workspace_id = 1 /* AND is_active = TRUE */`;',
      'export const f = (sql) => sql`SELECT id, (serp_crawl_enabled = TRUE) AS is_active FROM keyword_folders WHERE metadata->>\'is_paused\' = \'false\'`;',
      'export const f = (sql) => sql`SELECT id FROM keyword_folders f UNION ALL SELECT id FROM workspace_keywords f WHERE f.is_active = TRUE`;'
    ];
    for (const src of safeSqlSnippets) {
      assert.deepEqual(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/modules/safe.mjs'), [], `False positive on: ${src}`);
    }

    // 4. Multi-quasi sql.unsafe produces EXACTLY 1 violation on exact line (0 duplicates)
    const multiQuasiUnsafe = [
      'export const f = (sql, id) => sql.unsafe(`SELECT 1',
      '  FROM keyword_folders f',
      '  WHERE f.id = ${id}',
      '    AND f.is_paused = FALSE`);'
    ].join('\n');
    const unsafeHits = inspectFileRetiredSymbolsForTest(parseMod(multiQuasiUnsafe), multiQuasiUnsafe, 'src/modules/u.mjs');
    assert.deepEqual(unsafeHits, ['src/modules/u.mjs:4 (retired column "keyword_folders.is_paused")']);

    // 5. RT-NEW-17: strip origin-echoed x-pae-wake-shield-cron-ready on browser cookie, 204, 302 redirect, while preserving machine auth & 101
    const r302 = withWakeShieldRevHeader(new Response(null, { status: 302, headers: { Location: '/home', [WAKE_SHIELD_REV_HEADER]: WAKE_SHIELD_PROTOCOL_REV, [WAKE_SHIELD_CRON_READY_HEADER]: '1' } }));
    assert.deepEqual([r302.status, r302.headers.get('location'), r302.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [302, '/home', null]);
    const r204 = withWakeShieldRevHeader(new Response(null, { status: 204, headers: { [WAKE_SHIELD_REV_HEADER]: WAKE_SHIELD_PROTOCOL_REV, [WAKE_SHIELD_CRON_READY_HEADER]: '1' } }));
    assert.deepEqual([r204.status, r204.body, r204.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [204, null, null]);

    _resetWakeShieldState();
    const env = { SHIELD_PIN: 'pin-268-safe', API_SECRET_KEY: 'api-268-secret', GITHUB_TOKEN: 'ghp_ready' };
    const tok = await issueShieldCookieToken(env.SHIELD_PIN);
    await withMockedGlobalFetch(async () => new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json', [WAKE_SHIELD_REV_HEADER]: WAKE_SHIELD_PROTOCOL_REV, [WAKE_SHIELD_CRON_READY_HEADER]: '1' }
    }), async () => {
      const browserRes = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/health', { headers: { Cookie: `pae_shield_auth=${tok}` } }), env, {});
      assert.deepEqual([browserRes.status, browserRes.headers.get(WAKE_SHIELD_REV_HEADER), browserRes.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [200, WAKE_SHIELD_PROTOCOL_REV, null]);
      const machineRes = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/health', { headers: { 'x-api-key': env.API_SECRET_KEY } }), env, {});
      assert.deepEqual([machineRes.status, machineRes.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [200, '1']);
    });
  });
});
