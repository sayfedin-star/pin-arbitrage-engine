/**
 * tests/271-pr16b-manual-run-guard-and-stage6-cache.test.mjs
 *
 * PR-16B Lane 2 Behavioral & Static Contract Suite (`<= 460/490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 * - 271.1 `overnight-run-guard.mjs` & `overnight-state-store.mjs` Contract C2: manual `all`-scope guard claim,
 *         cron suppression, emergency manual overtake (`running`/`completed`/`completed_with_errors`), completion & Gate G6.
 * - 271.2 `scripts/overnight-preflight.mjs`: `INPUT_CLAIM_DAILY_GUARD` default/true/false/invalid fail-closed,
 *         `WORKSPACE_ID`/`INPUT_WORKSPACE_ID`/`INPUT_WORKSPACE_SCOPE` scoping, exact 11 `$GITHUB_OUTPUT` keys.
 * - 271.3 `src/http/github-workflow-schemas.mjs` + `dispatchGitHubWorkflow` / `validateWorkflowChoiceInputs`.
 * - 271.4 `.github/workflows/overnight-orchestrator.yml`: `claim_daily_guard` wiring & C1 Stage 6 Step 5 truth table.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  OVERNIGHT_STATE_CACHE_KIND as RG_CACHE_KIND,
  claimOvernightDailyRunGuard as rgClaimGuard,
  markOvernightDailyRunCompleted as rgMarkCompleted
} from '../src/modules/overnight/overnight-run-guard.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND, claimOvernightDailyRunGuard, markOvernightDailyRunCompleted
} from '../src/modules/overnight/overnight-state-store.mjs';
import { resolvePreflightTriggerContext, runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import { DECLARED_WORKFLOW_INPUTS, BOOLEAN_WORKFLOW_INPUTS } from '../src/http/github-workflow-schemas.mjs';
import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../src/http/github-workflow.mjs';
import {
  splitWorkflowJobs, splitJobSteps, normalizeStepLines,
  scanYamlSectionEntries, collectMultilineKeyEntries
} from '../scripts/lib/workflow-hygiene-rules.mjs';
import {
  OID_3802_SYM, createMockSql, loadWorkflowText, readTempFileText,
  withMockedGlobalFetch, withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

const T0 = Date.parse('2026-12-30T01:17:00.000Z');
const T_CRON = Date.parse('2026-12-30T03:17:00.000Z');
const T_MANUAL_2 = Date.parse('2026-12-30T09:00:00.000Z');
const T_DONE = Date.parse('2026-12-30T10:30:00.000Z');
const EXACT_PREFLIGHT_OUTPUT_KEYS = Object.freeze([
  'run_stage2_creator_sync', 'run_stage3_taxonomy', 'run_stage4_creator_metrics', 'run_stage5_domain_intel',
  'run_started_at', 'scheduled_for_utc', 'should_run', 'skip_reason', 'stage2_has_due', 'trigger_origin', 'utc_date'
]);

const unwrapParam = (val) => {
  const raw = (val && typeof val === 'object' && (val[OID_3802_SYM] || val.__jsonb === true || 'value' in val)) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
};

const parseKvLines = (text) => Object.fromEntries(
  String(text || '').split('\n').map((l) => { const i = l.indexOf('='); return i > 0 ? [l.slice(0, i), l.slice(i + 1)] : null; }).filter(Boolean)
);

function createRunGuardStateSql() {
  const store = new Map();
  const jsonCalls = [];
  const keyOf = (k, c, f) => `${k}|${c}|${f}`;
  const sql = createMockSql((q, vals) => {
    const norm = q.replace(/\s+/g, ' ').trim();
    if (/INSERT INTO public\.trends_cache/i.test(norm) && vals[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const hasLiteralCountry = /,\s*'US'\s*,/i.test(norm);
      const [kind, country, fk, rawPay, expIso, updIso] = hasLiteralCountry
        ? [vals[0], 'US', vals[1], vals[2], vals[3], vals[4]]
        : vals;
      const k = keyOf(kind, country, fk);
      const incoming = unwrapParam(rawPay);
      const cur = store.get(k);
      if (/CASE\s+WHEN\s+public\.trends_cache\.expires_at\s*>/i.test(norm)) {
        const claimedAtIso = vals[6] || updIso;
        let nextPayload = incoming;
        if (cur && Date.parse(cur.expires_at) > Date.parse(claimedAtIso) && cur.payload && typeof cur.payload === 'object' && !Array.isArray(cur.payload)) {
          const base = structuredClone(cur.payload);
          delete base.completed_at;
          delete base.failed_at;
          nextPayload = {
            ...base,
            previous_github_run_id: String(cur.payload.github_run_id ?? ''),
            previous_trigger_origin: String(cur.payload.trigger_origin ?? ''),
            ...incoming
          };
        }
        store.set(k, { cache_kind: kind, country, filter_key: fk, payload: nextPayload, expires_at: expIso, updated_at: updIso });
        return [{ payload: structuredClone(nextPayload) }];
      }
      if (/ON CONFLICT .* DO UPDATE[\s\S]*WHERE\s+public\.trends_cache\.expires_at\s*<=/i.test(norm)) {
        if (cur && Date.parse(cur.expires_at) > Date.parse(vals[6] || updIso) && !['cancelled', 'preflight_failed'].includes(String(cur.payload?.status || ''))) {
          return [];
        }
        store.set(k, { cache_kind: kind, country, filter_key: fk, payload: incoming, expires_at: expIso, updated_at: updIso });
        return [{ payload: structuredClone(incoming) }];
      }
      store.set(k, { cache_kind: kind, country, filter_key: fk, payload: incoming, expires_at: expIso, updated_at: updIso });
      return [];
    }
    if (/UPDATE public\.trends_cache/i.test(norm) && /payload\s*=\s*payload\s*\|\|/i.test(norm)) {
      const [rawPatch, updIso, kind, country, fk, runFilter] = vals;
      const cur = store.get(keyOf(kind, country, fk));
      if (!cur) return [];
      const storedRun = String(cur.payload?.github_run_id || '').trim();
      if (runFilter && storedRun && storedRun !== String(runFilter)) return [];
      cur.payload = { ...cur.payload, ...unwrapParam(rawPatch) };
      cur.updated_at = updIso;
      return [{ payload: structuredClone(cur.payload) }];
    }
    if (/SELECT .* FROM public\.trends_cache/i.test(norm) && vals[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const cur = store.get(keyOf(vals[0], vals[1], String(vals[2])));
      if (!cur || (/expires_at >/i.test(norm) && vals.length >= 4 && Date.parse(cur.expires_at) <= Date.parse(vals[3]))) return [];
      return [structuredClone(cur)];
    }
    return [];
  });
  sql.json = (val) => { jsonCalls.push(val); return { __jsonb: true, value: val }; };
  sql._store = store;
  sql._jsonCalls = jsonCalls;
  return sql;
}

function evalGhaIf(expr, ctx) {
  const tokens = [];
  const s = String(expr || '').trim();
  for (let i = 0; i < s.length;) {
    if (/\s/.test(s[i])) { i++; continue; }
    if (['&&', '||', '==', '!='].includes(s.slice(i, i + 2))) { tokens.push({ t: s.slice(i, i + 2) }); i += 2; continue; }
    if ('()!'.includes(s[i])) { tokens.push({ t: s[i++] }); continue; }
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
  const lookup = (id) => (id === 'success()' ? (ctx.stepSuccess !== false && !ctx.cancelled) : (id === 'true' ? true : (id === 'false' ? false : (id.split('.').reduce((a, k) => (a && typeof a === 'object' ? a[k] : ''), ctx) ?? ''))));
  let parseOr;
  const parsePrimary = () => (peek().t === '(' ? (take('('), (() => { const v = parseOr(); take(')'); return v; })()) : (peek().t === 'STR' ? take('STR').v : lookup(take('IDENT').v)));
  const parseCmp = () => {
    const left = parsePrimary();
    if (peek()?.t === '==' || peek()?.t === '!=') {
      const op = take().t; const right = parsePrimary();
      return op === '==' ? String(left) === String(right) : String(left) !== String(right);
    }
    return left;
  };
  const parseUnary = () => (peek()?.t === '!' ? (take('!'), !parseUnary()) : parseCmp());
  const parseAnd = () => { let v = Boolean(parseUnary()); while (peek()?.t === '&&') { take('&&'); const r = Boolean(parseUnary()); v = v && r; } return v; };
  parseOr = () => { let v = parseAnd(); while (peek()?.t === '||') { take('||'); const r = parseAnd(); v = v || r; } return v; };
  return parseOr();
}

describe('271.1 Contract C2: overnight-run-guard.mjs Extraction, Manual Claim, Emergency Overtake & Gate G6', () => {
  it('re-exports run-guard symbols identically, keeps default claimDailyGuard=false, claims manual all-scope, blocks cron, and supports emergency overtake', async () => {
    assert.deepEqual([claimOvernightDailyRunGuard === rgClaimGuard, markOvernightDailyRunCompleted === rgMarkCompleted, OVERNIGHT_STATE_CACHE_KIND === RG_CACHE_KIND], [true, true, true]);

    const sql = createRunGuardStateSql();
    const guardKey = `${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-30`;

    // Default claimDailyGuard=false, scoped manual, and null sql preserve bypass with 0 SQL writes
    for (const [label, dbArg, opts] of [
      ['default', sql, { utcDate: '2026-12-30', githubRunId: 'man-def', triggerOrigin: 'manual', nowMs: T0 }],
      ['scoped', sql, { utcDate: '2026-12-30', githubRunId: 'man-ws2', triggerOrigin: 'manual', workspaceScope: '2', claimDailyGuard: true, nowMs: T0 }],
      ['nullSql', null, { utcDate: '2026-12-30', githubRunId: 'man-nosql', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: T0 }]
    ]) {
      const res = await claimOvernightDailyRunGuard(dbArg, opts);
      assert.deepEqual(res, { claimed: true, already_ran: false, bypass_reason: 'manual', utc_date: '2026-12-30', existing: null }, label);
    }
    assert.equal(sql.calls.length, 0);

    // Manual all-scope with claimDailyGuard=true claims run_guard:<UTC_DATE> via typed jsonbParam
    const manClaim = await claimOvernightDailyRunGuard(sql, {
      utcDate: '2026-12-30', githubRunId: 'man-all-1', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: T0
    });
    assert.deepEqual(manClaim, {
      claimed: true, already_ran: false, bypass_reason: 'manual_claimed_guard', guard_claimed: true, utc_date: '2026-12-30', existing: null
    });
    assert.equal(typeof sql._jsonCalls[0], 'object');
    const p0 = sql._store.get(guardKey)?.payload;
    assert.deepEqual([p0?.github_run_id, p0?.trigger_origin, p0?.workspace_scope, p0?.manual_override], ['man-all-1', 'manual', 'all', true]);

    // Subsequent wake_shield_cron AND github_schedule are blocked on the same UTC date
    const wsBlocked = await claimOvernightDailyRunGuard(sql, { utcDate: '2026-12-30', githubRunId: 'ws-1', triggerOrigin: 'wake_shield_cron', nowMs: T0 + 60_000 });
    assert.deepEqual([wsBlocked.claimed, wsBlocked.already_ran, wsBlocked.existing?.github_run_id, wsBlocked.existing?.trigger_origin], [false, true, 'man-all-1', 'manual']);
    const ghBlocked = await claimOvernightDailyRunGuard(sql, { utcDate: '2026-12-30', githubRunId: 'gh-2', triggerOrigin: 'github_schedule', nowMs: T_CRON });
    assert.deepEqual([ghBlocked.claimed, ghBlocked.already_ran, ghBlocked.existing?.github_run_id], [false, true, 'man-all-1']);

    // Emergency manual all-scope overtake works across running, completed, and completed_with_errors
    for (const [prevOrigin, prevRunId, prevStatus, nextRunId, ts] of [
      ['manual', 'man-all-1', 'running', 'man-over-1', T_MANUAL_2],
      ['wake_shield_cron', 'ws-prev-2', 'completed', 'man-over-2', T_MANUAL_2 + 60_000],
      ['github_schedule', 'gh-prev-3', 'completed_with_errors', 'man-over-3', T_MANUAL_2 + 120_000]
    ]) {
      if (prevStatus !== 'running') {
        sql._store.set(guardKey, {
          cache_kind: OVERNIGHT_STATE_CACHE_KIND, country: 'US', filter_key: 'run_guard:2026-12-30',
          payload: {
            utc_date: '2026-12-30', github_run_id: prevRunId, trigger_origin: prevOrigin, workspace_scope: 'all',
            status: prevStatus, claimed_at: new Date(T0).toISOString(), completed_at: new Date(T0 + 300_000).toISOString(),
            ...(prevStatus === 'completed_with_errors' ? { failed_at: new Date(T0 + 300_000).toISOString() } : {})
          },
          expires_at: new Date(T0 + 48 * 3_600_000).toISOString(), updated_at: new Date(T0 + 300_000).toISOString()
        });
      }
      const overtake = await claimOvernightDailyRunGuard(sql, {
        utcDate: '2026-12-30', githubRunId: nextRunId, triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: ts
      });
      const stored = sql._store.get(guardKey).payload;
      assert.deepEqual([overtake.claimed, overtake.bypass_reason, overtake.guard_claimed], [true, 'manual_claimed_guard', true]);
      assert.deepEqual(
        [stored.github_run_id, stored.trigger_origin, stored.status, stored.completed_at, stored.manual_override, stored.previous_github_run_id, stored.previous_trigger_origin, 'failed_at' in stored],
        [nextRunId, 'manual', 'running', null, true, prevRunId, prevOrigin, false]
      );
    }

    // Stale prior run cannot finalize overtaken guard; overtaking manual run finalizes cleanly; expired overtake drops stale previous_*
    assert.equal((await markOvernightDailyRunCompleted(sql, { utcDate: '2026-12-30', githubRunId: 'gh-prev-3', status: 'completed', nowMs: T_DONE })).updated, false);
    const finalized = await markOvernightDailyRunCompleted(sql, { utcDate: '2026-12-30', githubRunId: 'man-over-3', status: 'completed', nowMs: T_DONE });
    assert.deepEqual([finalized.updated, finalized.payload?.status, finalized.payload?.github_run_id, Boolean(finalized.payload?.completed_at)], [true, 'completed', 'man-over-3', true]);
    await claimOvernightDailyRunGuard(sql, {
      utcDate: '2026-12-30', githubRunId: 'man-after-exp', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: T_MANUAL_2 + 49 * 3_600_000
    });
    assert.equal('previous_github_run_id' in sql._store.get(guardKey).payload, false);

    // Lightweight mock returning [] NEVER blocks manual claim; Gate G6 rethrows 42P01 & degrades 08006
    const mockRes = await claimOvernightDailyRunGuard(createMockSql(() => []), {
      utcDate: '2026-12-30', githubRunId: 'man-empty', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: T0
    });
    assert.deepEqual(mockRes, { claimed: true, already_ran: false, bypass_reason: 'manual_claimed_guard', guard_claimed: true, utc_date: '2026-12-30', existing: null });

    const fatalSql = createMockSql(() => { throw Object.assign(new Error('relation missing'), { code: '42P01' }); });
    await assert.rejects(() => claimOvernightDailyRunGuard(fatalSql, { utcDate: '2026-12-30', githubRunId: 'man-f', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: T0 }), /42P01|relation missing/);
    const transRes = await claimOvernightDailyRunGuard(createMockSql(() => { throw Object.assign(new Error('conn dropped'), { code: '08006' }); }), {
      utcDate: '2026-12-30', githubRunId: 'man-t', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: T0
    });
    assert.deepEqual([transRes.claimed, transRes.already_ran, transRes.bypass_reason, transRes.guard_claimed], [true, false, 'guard_error', false]);
  });
});

describe('271.2 scripts/overnight-preflight.mjs: Manual Guard Claim, Scope Isolation, 11-Key Lock & Fail-Closed Input', () => {
  it('claims guard on default/true manual all-scope without adding a 12th GITHUB_OUTPUT key, respects false & scoped runs, and throws on invalid boolean', async () => {
    const sysFn = async () => ({ overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: true } });

    // 1. Manual all-scope with INPUT_CLAIM_DAILY_GUARD unset (default true) claims guard & blocks subsequent crons
    const db1 = createRunGuardStateSql();
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try {
      await withTempSyntheticRepo('pae-271-pre-', { 'out.txt': '', 'sum.md': '' }, async (dir) => {
        const [outPath, sumPath] = [path.join(dir, 'out.txt'), path.join(dir, 'sum.md')];
        const manRes = await runOvernightPreflight({
          sql: db1, nowMs: T0, getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => [],
          env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', WORKSPACE_ID: 'all', GITHUB_RUN_ID: 'man-pref-1', GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: sumPath }
        });
        assert.deepEqual([manRes.should_run, manRes.claim_daily_guard, manRes.claim?.guard_claimed, manRes.claim?.bypass_reason], [true, true, true, 'manual_claimed_guard']);
        const kv = parseKvLines(await readTempFileText(outPath));
        assert.deepEqual(Object.keys(kv).sort(), [...EXACT_PREFLIGHT_OUTPUT_KEYS], 'GITHUB_OUTPUT must remain locked to exact 11 keys');
        assert.equal('claim_daily_guard' in kv, false);
        assert.match(await readTempFileText(sumPath), /Claim Daily Guard.*true/);
        assert.ok(logs.some((l) => l.includes('claim_daily_guard=true')));

        const wsCron = await runOvernightPreflight({ sql: db1, nowMs: T0 + 120_000, getSystemSettingsFn: sysFn, env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', WORKSPACE_ID: 'all', GITHUB_RUN_ID: 'ws-skip-1' } });
        assert.deepEqual([wsCron.should_run, wsCron.skip_reason, wsCron.claim_daily_guard], [false, 'already_ran_today', false]);
        const ghCron = await runOvernightPreflight({ sql: db1, nowMs: T_CRON, getSystemSettingsFn: sysFn, env: { GITHUB_EVENT_NAME: 'schedule', WORKSPACE_ID: 'all', GITHUB_RUN_ID: 'gh-skip-2' } });
        assert.deepEqual([ghCron.should_run, ghCron.skip_reason, ghCron.claim_daily_guard], [false, 'already_ran_today', false]);
      });
    } finally {
      console.log = origLog;
    }

    // 2. Manual all-scope with INPUT_CLAIM_DAILY_GUARD='false' / '0' / 'no' leaves guard unclaimed
    for (const falseVal of ['false', '0', 'no']) {
      const dbFalse = createRunGuardStateSql();
      const optOut = await runOvernightPreflight({
        sql: dbFalse, nowMs: T0, getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => [],
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', WORKSPACE_ID: 'all', INPUT_CLAIM_DAILY_GUARD: falseVal, GITHUB_RUN_ID: `man-out-${falseVal}` }
      });
      assert.deepEqual([optOut.should_run, optOut.claim_daily_guard, optOut.claim?.bypass_reason], [true, false, 'manual']);
      assert.equal(dbFalse._store.has(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-30`), false);
      const cronRuns = await runOvernightPreflight({
        sql: dbFalse, nowMs: T_CRON, getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => [],
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', WORKSPACE_ID: 'all', GITHUB_RUN_ID: `ws-after-${falseVal}` }
      });
      assert.equal(cronRuns.should_run, true);
    }

    // 3. Manual single-workspace via WORKSPACE_ID='2', INPUT_WORKSPACE_SCOPE='2', and INPUT_WORKSPACE_ID='3' leaves global guard unclaimed
    for (const [label, scopeEnv, expScope] of [
      ['WORKSPACE_ID', { WORKSPACE_ID: '2' }, '2'],
      ['INPUT_WORKSPACE_SCOPE', { WORKSPACE_ID: '', INPUT_WORKSPACE_SCOPE: '2' }, '2'],
      ['INPUT_WORKSPACE_ID', { INPUT_WORKSPACE_ID: '3' }, '3']
    ]) {
      const dbScoped = createRunGuardStateSql();
      const scopedRes = await runOvernightPreflight({
        sql: dbScoped, nowMs: T0, getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => [],
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', INPUT_CLAIM_DAILY_GUARD: 'true', GITHUB_RUN_ID: `man-${label}`, ...scopeEnv }
      });
      assert.deepEqual([scopedRes.should_run, scopedRes.workspace_scope, scopedRes.claim_daily_guard, scopedRes.claim?.bypass_reason], [true, expScope, false, 'manual'], label);
      assert.equal(dbScoped._store.has(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-30`), false);
      const cronAfter = await runOvernightPreflight({
        sql: dbScoped, nowMs: T_CRON, getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => [],
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', WORKSPACE_ID: 'all', GITHUB_RUN_ID: `ws-after-${label}` }
      });
      assert.equal(cronAfter.should_run, true);
    }

    // 4. Truthy variants resolve true; invalid 'maybe' throws fail-closed
    for (const tVal of ['', 'true', '1', 'yes']) {
      assert.equal(resolvePreflightTriggerContext({ INPUT_CLAIM_DAILY_GUARD: tVal }, { nowMs: T0 }).claimDailyGuard, true);
    }
    assert.throws(() => resolvePreflightTriggerContext({ INPUT_CLAIM_DAILY_GUARD: 'maybe' }, { nowMs: T0 }), /Invalid INPUT_CLAIM_DAILY_GUARD boolean value: maybe/);
    await assert.rejects(() => runOvernightPreflight({ sql: createRunGuardStateSql(), nowMs: T0, env: { INPUT_CLAIM_DAILY_GUARD: 'maybe' } }), /Invalid INPUT_CLAIM_DAILY_GUARD boolean value: maybe/);
  });
});

describe('271.3 github-workflow-schemas.mjs & dispatchGitHubWorkflow Boolean Validation for claim_daily_guard', () => {
  it('declares claim_daily_guard as boolean on overnight-orchestrator.yml, normalizes valid booleans, and rejects invalid values with 400', async () => {
    assert.deepEqual([DECLARED_WORKFLOW_INPUTS['overnight-orchestrator.yml'].has('claim_daily_guard'), BOOLEAN_WORKFLOW_INPUTS['overnight-orchestrator.yml'].has('claim_daily_guard')], [true, true]);
    assert.deepEqual(validateWorkflowChoiceInputs('overnight-orchestrator.yml', { workspace_id: 'all', trigger_origin: 'manual', claim_daily_guard: true }), { ok: true });
    assert.equal(validateWorkflowChoiceInputs('overnight-orchestrator.yml', { trigger_origin: 'bogus', claim_daily_guard: true }).ok, false);

    const ghEnv = { GITHUB_TOKEN: 'ghp_271_test_token', GITHUB_REPOSITORY: 'owner/pae' };
    const sentBodies = [];
    await withMockedGlobalFetch(async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response(null, { status: 204 });
    }, async () => {
      for (const [rawVal, expNorm] of [[true, 'true'], [false, 'false'], ['true', 'true'], ['false', 'false'], [1, 'true'], [0, 'false']]) {
        const res = await dispatchGitHubWorkflow(ghEnv, { workflowFile: 'overnight-orchestrator.yml', inputs: { workspace_id: 'all', trigger_origin: 'manual', claim_daily_guard: rawVal } });
        assert.deepEqual([res.ok, res.status, sentBodies.at(-1)?.inputs?.claim_daily_guard], [true, 204, expNorm]);
      }
      const beforeRejects = sentBodies.length;
      for (const badVal of ['maybe', 'yes', 2]) {
        const bad = await dispatchGitHubWorkflow(ghEnv, { workflowFile: 'overnight-orchestrator.yml', inputs: { workspace_id: 'all', trigger_origin: 'manual', claim_daily_guard: badVal } });
        assert.deepEqual([bad.ok, bad.status, bad.code], [false, 400, 'BAD_REQUEST']);
        assert.match(bad.error, /Invalid boolean input "claim_daily_guard"/);
      }
      assert.equal(sentBodies.length, beforeRejects);
    });
  });
});

describe('271.4 overnight-orchestrator.yml Wiring & Contract C1 Stage 6 Step 5 Cache Invalidation Truth Table', () => {
  it('wires claim_daily_guard input/env and evaluates Stage 6 Step 5 across all 24 (success x rollup_refreshed x total_deleted) states', async () => {
    const ov = await loadWorkflowText('overnight-orchestrator.yml');
    assert.match(ov, /claim_daily_guard:\n\s+description:.*\n\s+required:\s*false\n\s+default:\s*true\n\s+type:\s*boolean/);

    const jobs = splitWorkflowJobs(ov);
    const preStep4 = splitJobSteps(jobs.get('preflight-guard')).steps.find((s) => s.join('\n').includes('scripts/overnight-preflight.mjs'));
    assert.ok(preStep4);
    const preEnv = new Map(scanYamlSectionEntries(normalizeStepLines(preStep4), (preStep4[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2, 'env'));
    assert.equal(preEnv.get('INPUT_CLAIM_DAILY_GUARD'), '${{ inputs.claim_daily_guard }}');

    const step5 = splitJobSteps(jobs.get('maintenance-retention')).steps.find((s) => /5\.\s*Invalidate VPS Domains Cache/.test(s[0] || ''));
    assert.ok(step5, 'Stage 6 Step 5 must preserve "5. Invalidate VPS Domains Cache" name prefix (tests/189 lock)');
    const s5Norm = normalizeStepLines(step5);
    const s5If = collectMultilineKeyEntries(s5Norm, new Set(['if']))[0]?.value || '';
    assert.equal(s5If, "success() && (steps.maint.outputs.rollup_refreshed == 'true' || (steps.maint.outputs.total_deleted != '' && steps.maint.outputs.total_deleted != '0'))");
    const s5With = new Map(scanYamlSectionEntries(s5Norm, (step5[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2, 'with'));
    assert.deepEqual([s5With.get('endpoint'), s5With.has('workspace-id')], ["'/api/cache/invalidate'", false]);
    for (const scope of ['domains', 'pins', 'folders', 'pulse']) assert.match(s5With.get('scopes') || '', new RegExp(`"${scope}"`));

    let casesChecked = 0;
    for (const stepSuccess of [true, false]) {
      for (const rollupRefreshed of ['true', 'false', '']) {
        for (const totalDeleted of ['', '0', '1', '42']) {
          casesChecked++;
          const expected = stepSuccess && (rollupRefreshed === 'true' || (totalDeleted !== '' && totalDeleted !== '0'));
          assert.equal(
            evalGhaIf(s5If, { stepSuccess, cancelled: false, steps: { maint: { outputs: { rollup_refreshed: rollupRefreshed, total_deleted: totalDeleted } } } }),
            expected,
            `Step 5 mismatch for success=${stepSuccess}, rollup=${rollupRefreshed}, deleted=${totalDeleted}`
          );
        }
      }
    }
    assert.equal(casesChecked, 24);
  });
});
