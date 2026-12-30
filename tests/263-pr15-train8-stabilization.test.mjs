/**
 * tests/263-pr15-train8-stabilization.test.mjs
 *
 * PR-A (Pre-Train #9) Clean-Break SSOT Stabilization Offline Behavioral Suite (`<= 450 NL`,
 * LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  1. `42703` Fix, Campaign Filter SSOT (`activeSerpCampaignFilterSql`/`activeNewbornCampaignFilterSql`)
 *     & Iron Gate `G5` `keyword_folders.{is_paused,is_active}` direct + aliased guard (0 false positives, ReDoS-safe).
 *  2. Forensics Phase-1B Work-Batch Retention (`shouldRetainPhase1BWorkBatches`) & Single-SSOT Fail-Closed
 *     (`isTerminalPhase1BIncomplete`, `phase1b_incomplete_terminal` in consolidate + Step 6a/6b + Stage 3 `finalize-gate`).
 *  3. Orchestrator Single-Retry Pre-Output Crash Fallback (`phase1a-pass2` / `phase1b-pass2` truth tables)
 *     & Live Digest `remaining_due` via `countDueVelocityPins` (never coercing `"" -> 0`, fatal PG rethrow).
 *  4. Wake-Shield Unconditional Escalation (`armed=false` Night 2 `critical` via `INSERT ... ON CONFLICT DO UPDATE`),
 *     `isScheduledCronReady`, `x-pae-wake-shield-cron-ready` machine-only header isolation, and non-fatal Step 4 diagnostic.
 *  5. Stage-4 `finalize-and-notify` Workflow G4 Hygiene Locks (`--skip-autolink`, `--finalize`, 26 DB jobs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as acorn from 'acorn';

import { consolidateGlobalBroadcast } from '../scripts/lib/keyword-fleet-consolidate-modes.mjs';
import { preloadPhase1AShardData } from '../scripts/lib/keyword-velocity-db.mjs';
import { inspectFileRetiredSymbolsForTest } from '../scripts/lib/dag-retired-symbols.mjs';
import { inspectRegexPatternForTest } from '../scripts/lib/dag-regex-hygiene.mjs';
import { shouldRetainPhase1BWorkBatches, isTerminalPhase1BIncomplete } from '../scripts/lib/keyword-fleet-resume.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { collectPhase1BTelemetry, collectWakeShieldState } from '../scripts/lib/overnight-digest-queries.mjs';
import { evaluateOvernightAnomalies, shouldFailClosedOvernightDigest } from '../scripts/overnight-digest.mjs';
import { isScheduledCronReady } from '../workers/wake-shield/src/scheduled-cron.mjs';
import {
  WAKE_SHIELD_REV_HEADER,
  WAKE_SHIELD_CRON_READY_HEADER,
  WAKE_SHIELD_PROTOCOL_REV,
  withWakeShieldRevHeader,
  issueShieldCookieToken
} from '../workers/wake-shield/src/crypto-auth.mjs';
import wakeShieldWorker, { _resetWakeShieldState } from '../workers/wake-shield/src/index.mjs';
import { evaluateWakeShieldCronReadiness } from '../scripts/lib/verify-live-v6-evaluators.mjs';
import { fetchReadOnly } from '../scripts/lib/verify-live-evaluators.mjs';
import { runLiveReadOnlyVerification } from '../scripts/verify-live-readonly.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  EXPECTED_WORKFLOWS,
  NOTIFY_FANOUT_ACTION_RE,
  splitWorkflowJobs,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  collectMultilineKeyEntries
} from '../scripts/lib/workflow-hygiene-rules.mjs';
import {
  OID_3802_SYM,
  createMockSql,
  loadWorkflowText,
  readTempFileText,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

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

async function buildLiveWorkflowRepoMap() {
  const wfEntries = await Promise.all(EXPECTED_WORKFLOWS.map(async (n) => [`.github/workflows/${n}`, await loadWorkflowText(n)]));
  return {
    ...Object.fromEntries(wfEntries),
    '.github/actions/setup-db-bridge/action.yml': "inputs:\n  machine-id:\n    default: ''\n  db-hostname:\n    default: ''\n  shard-index:\n    default: ''\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n  post: 'post.mjs'\n  post-if: 'always()'\n",
    '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
    '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
    '.github/actions/setup-pae-node/action.yml': "runs:\n  using: 'composite'\n  steps:\n    - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444\n    - uses: actions/cache@caa296126883cff596d87d8935842f9db880ef25\n      with:\n        path: node_modules\n        key: ${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}\n    - shell: bash\n      run: npm ci --omit=dev\n",
    '.github/actions/notify-fanout/action.yml': "inputs:\n  app-public-url:\n    required: true\n  api-secret-key:\n    required: true\n  scopes:\n    required: true\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n",
    '.github/actions/notify-fanout/main.mjs': 'export {};\n'
  };
}

describe('263.1 42703 Fix, Campaign Filter SSOT & G5 keyword_folders Retired-Column Guard', () => {
  it('uses activeSerpCampaignFilterSql & activeNewbornCampaignFilterSql SSOT and enforces G5 SQL-only guard with 0 false positives', async () => {
    const bcSql = createMockSql(() => [{ id: 10, keyword: 'linen rug', category: 'Home', target_pin_count: 25, total_inspected_pins: 5 }]);
    await consolidateGlobalBroadcast(bcSql, {}, 2, 'linen rug', '');
    assert.match(bcSql.calls[0].sql, /\(COALESCE\(kf_a\.serp_crawl_enabled, TRUE\) = TRUE\)/i);
    assert.equal(/kf_a\.is_paused/i.test(bcSql.calls[0].sql), false);

    const preSql = createMockSql(() => []);
    await preloadPhase1AShardData(preSql, [10], { explicitWorkspaceId: 2, explicitMaxSerpPins: 25 });
    const ctxCall = preSql.calls.find((c) => /newborn_enabled_folder_id/i.test(c.sql));
    assert.ok(ctxCall);
    assert.match(ctxCall.sql, /AND \(COALESCE\(kf_n\.newborn_crawl_enabled, TRUE\) = TRUE\)/i);
    assert.equal(/AND kf_n\.newborn_crawl_enabled = TRUE/i.test(ctxCall.sql), false);

    // G5 catches direct table/conventional alias AND dynamic aliases across joined template quasis in SQL context
    const badSnippets = [
      'export async function f(sql) { return sql`SELECT 1 FROM keyword_folders WHERE keyword_folders.is_paused = FALSE`; }',
      'export async function f(sql) { return sql`SELECT 1 FROM keyword_folders kf WHERE kf."is_active" = TRUE`; }',
      'export async function f(sql) { return sql`SELECT 1 FROM keyword_folders kf_a WHERE kf_a.is_paused = FALSE`; }',
      'export async function f(sql) { return sql`SELECT 1 FROM keyword_folders kf2 WHERE kf2.is_active = TRUE`; }',
      'export async function f(sql) { return sql`SELECT 1 FROM keyword_folders nkf WHERE nkf.is_paused = FALSE`; }',
      'export async function f(sql, id) { return sql`SELECT 1 FROM public.keyword_folders AS camp WHERE camp.id = ${id} AND camp.is_paused = FALSE`; }',
      'export async function f(sql, x) { return sql`SELECT 1 FROM keyword_folders f JOIN workspace_keywords wk ON wk.id = ${x} WHERE f."is_active" = TRUE`; }',
      'export async function f(sql) { return sql.unsafe("SELECT 1 FROM keyword_folders f WHERE f.is_paused = FALSE"); }'
    ];
    for (const src of badSnippets) {
      const hits = inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/modules/bad.mjs');
      assert.ok(hits.some((m) => /retired column "keyword_folders\.(?:is_paused|is_active)"/.test(m)), `G5 must block: ${src}`);
    }

    // G5 allows 0 false positives on valid tables & non-SQL strings & SQL clause keywords after keyword_folders
    const okSnippets = [
      'export const msg = "kf_a.is_paused = FALSE and keyword_folders.is_active = TRUE";',
      'export async function f(sql, id) { return sql`SELECT 1 FROM keyword_folders f JOIN workspace_watchlist ww ON ww.workspace_id = f.workspace_id JOIN workspace_keywords wk ON wk.workspace_id = f.workspace_id JOIN keyword_folder_items kfi ON kfi.folder_id = f.id JOIN folder_competitor_items fci ON fci.folder_id = f.id JOIN workspace_creator_tracked_pins wctp ON wctp.workspace_id = f.workspace_id WHERE f.id = ${id} AND ww.is_paused = FALSE AND wk.is_active = TRUE AND kfi.is_active = TRUE AND fci.is_active = TRUE AND wctp.is_active = TRUE`; }',
      'export async function f(sql) { return sql`SELECT 1 FROM keyword_folders WHERE id = 1 UNION SELECT 1 FROM workspace_watchlist ww WHERE ww.is_paused = FALSE`; }'
    ];
    for (const src of okSnippets) {
      assert.deepEqual(inspectFileRetiredSymbolsForTest(parseMod(src), src, 'src/modules/ok.mjs'), [], `False positive on: ${src}`);
    }

    // ReDoS safety check on G5 regex patterns
    assert.deepEqual(inspectRegexPatternForTest('\\b(?:keyword_folders|n?kf(?:2|_[a-z0-9]+)?)\\s*\\.\\s*"?(is_paused|is_active)"?\\b', 'gi'), []);
    assert.deepEqual(inspectRegexPatternForTest('\\b(?:FROM|JOIN)\\s+(?:public\\.)?keyword_folders\\s+(?:AS\\s+)?([a-z_][a-z0-9_]*)\\b', 'gi'), []);
  });
});

describe('263.2 Forensics Phase-1B Batch Retention & Single-SSOT Fail-Closed Contract', () => {
  it('evaluates shouldRetainPhase1BWorkBatches & isTerminalPhase1BIncomplete and wires consolidate + workflow gates', async () => {
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, queueSummary: null }), false);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, stage1bResult: 'skipped', queueSummary: null }), false);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, stage1bResult: 'success', queueSummary: null }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, stage1bResult: 'failure', queueSummary: { unfinishedBatches: 0 } }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, stage1bResult: 'cancelled', queueSummary: { unfinishedBatches: 0 } }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, stage1bResult: 'success', queueSummary: { seedingIncomplete: false, unfinishedBatches: 0 } }), false);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: new Error('boom'), queueSummary: { unfinishedBatches: 0 } }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, queueSummary: { seedingIncomplete: true, unfinishedBatches: 0 } }), true);
    assert.equal(shouldRetainPhase1BWorkBatches({ primaryErr: null, queueSummary: { seedingIncomplete: false, unfinishedBatches: 2 } }), true);

    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: true, remaining_due: 500 }, phase1aResumeRes: {}, anyResumeDispatched: false, useInDagResume: true }), false);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: 500 }, phase1aResumeRes: { needs_phase1a_resume: true }, anyResumeDispatched: false, useInDagResume: true }), false);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: true, remaining_due: 500 }, phase1aResumeRes: {}, anyResumeDispatched: false, useInDagResume: false }), true);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: 0 }, phase1aResumeRes: { needs_phase1a_resume: true }, anyResumeDispatched: false, useInDagResume: false }), true);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: 500 }, phase1aResumeRes: {}, anyResumeDispatched: true }), false);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: 80, reason: 'phase1b_clean_no_wall_clock_hit', transient_deferred_count: 0 }, queueSummary: { unfinishedBatches: 0 } }), false);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: 25, transient_deferred_count: 0 }, queueSummary: { unfinishedBatches: 0 } }), false);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: 26, transient_deferred_count: 0 }, queueSummary: { unfinishedBatches: 0 } }), true);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: null, transient_deferred_count: 0 }, queueSummary: { unfinishedBatches: 1 } }), true);
    assert.equal(isTerminalPhase1BIncomplete({ resumeRes: { needs_resume: false, remaining_due: null, transient_deferred_count: 3 }, queueSummary: { unfinishedBatches: 0 } }), true);

    // End-to-end consolidate: clean deletes batches; incomplete retains batches & sets phase1b_incomplete_terminal=true; error retains batches
    await withTempSyntheticRepo('pae-263-cons-', { 'clean.out': '', 'inc.out': '' }, async (dir) => {
      const makeConsSql = ({ remaining, unfinishedBatches, throwOnGains = false }) => createMockSql((q, vals = []) => {
        if (/AS target_pin_count[\s\S]*FROM tracked_keywords tk/i.test(q)) return [{ id: 1, keyword: 'k1', category: 'Home', target_pin_count: 25, total_inspected_pins: 5 }];
        if (/FROM (?:public\.)?phase1b_work_batches/i.test(q) && /COUNT\(\*\)/i.test(q)) {
          return [{ has_seeded_sentinel: true, has_seeding_sentinel: false, total_batches: 3, completed_batches: 3 - unfinishedBatches, unfinished_batches: unfinishedBatches, unfinished_pins: unfinishedBatches * 10 }];
        }
        if (/AS remaining/i.test(q)) return [{ remaining }];
        if (/SELECT payload FROM trends_cache/i.test(q) && vals.includes('daily_pulse_resume_count')) {
          return [{ payload: { resume_count: 2, resume_count_by_scope: { 'w1:global': 2 }, last_remaining_by_scope: { 'w1:global': remaining } } }];
        }
        if (throwOnGains && /pins_daily_metrics/i.test(q)) throw Object.assign(new Error('42703 boom'), { code: '42703' });
        return [];
      });

      const cleanSql = makeConsSql({ remaining: 0, unfinishedBatches: 0 });
      const cleanOut = path.join(dir, 'clean.out');
      const cleanRes = await runKeywordFleetConsolidate({
        sql: cleanSql,
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'dp:clean', STAGE1B_RESULT: 'success', GITHUB_OUTPUT: cleanOut }
      });
      assert.equal(cleanRes.phase1b_incomplete_terminal, false);
      assert.match(await readTempFileText(cleanOut), /phase1b_incomplete_terminal=false/);
      assert.equal(cleanSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches/i.test(c.sql)), true);

      const incSql = makeConsSql({ remaining: 40, unfinishedBatches: 2 });
      const incOut = path.join(dir, 'inc.out');
      const incRes = await runKeywordFleetConsolidate({
        sql: incSql,
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'dp:inc', STAGE1B_RESULT: 'success', GITHUB_OUTPUT: incOut }
      });
      assert.equal(incRes.phase1b_incomplete_terminal, true);
      assert.match(await readTempFileText(incOut), /phase1b_incomplete_terminal=true/);
      assert.equal(incSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches/i.test(c.sql)), false, 'Must retain unfinished batches for forensics');

      const errSql = makeConsSql({ remaining: 0, unfinishedBatches: 0, throwOnGains: true });
      await assert.rejects(() => runKeywordFleetConsolidate({
        sql: errSql,
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'dp:err', STAGE1B_RESULT: 'success' }
      }), /42703 boom/);
      assert.equal(errSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches/i.test(c.sql)), false, 'Must retain batches on primaryErr');
    });

    // Live keyword-intelligence-velocity.yml Step 6a/6b & Stage 3 finalize-gate truth table
    const kwi = await loadWorkflowText('keyword-intelligence-velocity.yml');
    const jobs = splitWorkflowJobs(kwi);
    const gateIf = collectMultilineKeyEntries(splitJobSteps(jobs.get('finalize-gate')).headerLines, new Set(['if']))[0]?.value || '';
    const okNeeds = {
      dispatch: { result: 'success' }, 'phase1a-serp': { result: 'success' },
      'phase1b-velocity': { result: 'success' }, consolidate: { result: 'success', outputs: { phase1b_incomplete_terminal: 'true' } }
    };
    assert.equal(evalGhaIf(gateIf, { cancelled: false, inputs: { trigger_source: 'manual' }, needs: okNeeds }), true, 'Daytime incomplete terminal must fail-closed via Stage 3 gate');
    assert.equal(evalGhaIf(gateIf, { cancelled: false, inputs: { trigger_source: 'overnight' }, needs: okNeeds }), false, 'Overnight must defer fail-closed decision to Stage 8 digest');
    const okCleanNeeds = { ...okNeeds, consolidate: { result: 'success', outputs: { phase1b_incomplete_terminal: 'false' } } };
    assert.equal(evalGhaIf(gateIf, { cancelled: false, inputs: { trigger_source: 'manual' }, needs: okCleanNeeds }), false);
  });
});

describe('263.3 Orchestrator Single-Retry Pre-Output Crash Fallback & Live Digest remaining_due', () => {
  it('bounds pre-output crash retries strictly to <=1 pass and queries live countDueVelocityPins when outputs & cache are empty', async () => {
    const ov = await loadWorkflowText('overnight-orchestrator.yml');
    const ovJobs = splitWorkflowJobs(ov);
    const getIf = (j) => collectMultilineKeyEntries(splitJobSteps(ovJobs.get(j)).headerLines, new Set(['if']))[0]?.value || '';
    const p1a2If = getIf('phase1a-pass2');
    const p1a3If = getIf('phase1a-pass3');
    const p1b2If = getIf('phase1b-pass2');

    // Persistent crash in daily-pulse -> phase1a-pass2 retries ONCE -> if phase1a-pass2 also crashes, phase1a-pass3 & phase1b-pass2 BOTH skip!
    const crashCtx1 = {
      cancelled: false,
      needs: {
        'preflight-guard': { outputs: { should_run: 'true' } },
        'daily-pulse': { result: 'failure', outputs: { needs_phase1a_resume: '', needs_resume: '' } },
        'phase1a-pass2': { result: 'failure', outputs: { needs_phase1a_resume: '', needs_resume: '' } },
        'phase1a-pass3': { result: 'skipped', outputs: { needs_resume: '' } }
      }
    };
    assert.equal(evalGhaIf(p1a2If, crashCtx1), true, 'daily-pulse pre-output crash triggers phase1a-pass2 retry #1');
    assert.equal(evalGhaIf(p1a3If, crashCtx1), false, 'phase1a-pass2 crash must NOT cascade into phase1a-pass3');
    assert.equal(evalGhaIf(p1b2If, crashCtx1), false, 'daily-pulse + phase1a-pass2 double crash must NOT cascade into phase1b-pass2');

    // Single pre-output crash in phase1a-pass2 (after healthy daily-pulse) -> phase1b-pass2 retries ONCE
    const crashCtx2 = {
      cancelled: false,
      needs: {
        'preflight-guard': { outputs: { should_run: 'true' } },
        'daily-pulse': { result: 'success', outputs: { needs_phase1a_resume: 'true', needs_resume: 'false' } },
        'phase1a-pass2': { result: 'failure', outputs: { needs_phase1a_resume: '', needs_resume: '' } },
        'phase1a-pass3': { result: 'skipped', outputs: { needs_resume: '' } }
      }
    };
    assert.equal(evalGhaIf(p1b2If, crashCtx2), true);

    // Single pre-output crash in phase1a-pass3: finalize-gate failure on pass2 (valid outputs) STILL allows retry; prior daily-pulse pre-output crash suppresses cascade
    const crashCtx3 = {
      cancelled: false,
      needs: {
        'preflight-guard': { outputs: { should_run: 'true' } },
        'daily-pulse': { result: 'success', outputs: { needs_phase1a_resume: 'true', needs_resume: 'false' } },
        'phase1a-pass2': { result: 'failure', outputs: { needs_phase1a_resume: 'true', needs_resume: 'false' } },
        'phase1a-pass3': { result: 'failure', outputs: { needs_resume: '' } }
      }
    };
    assert.equal(evalGhaIf(p1b2If, crashCtx3), true, 'finalize-gate failure with valid outputs on pass2 must NOT block pass3 crash recovery');
    crashCtx3.needs['daily-pulse'] = { result: 'failure', outputs: { needs_phase1a_resume: '', needs_resume: '' } };
    assert.equal(evalGhaIf(p1b2If, crashCtx3), false, 'Prior daily-pulse pre-output crash already spent retry budget');

    // Live Digest remaining_due fallback via countDueVelocityPins
    let dueProbes = 0;
    const liveSql = createMockSql((q) => {
      if (/AS remaining/i.test(q)) { dueProbes += 1; return [{ remaining: 312 }]; }
      return [];
    });
    const crashedTel = await collectPhase1BTelemetry(liveSql, {
      utcDate: '2026-12-28', workspaceId: null, warnings: [],
      env: { STAGE0_RESULT: 'success', STAGE1_RESULT: 'failure', STAGE1_REMAINING_DUE: '' }
    });
    assert.deepEqual([crashedTel.remaining_due, dueProbes], [312, 1]);

    // Skipped Stage 1 or failed preflight must NOT run live countDueVelocityPins
    const skippedTel = await collectPhase1BTelemetry(liveSql, {
      utcDate: '2026-12-28', workspaceId: null, warnings: [],
      env: { STAGE0_RESULT: 'failure', STAGE1_RESULT: 'skipped', STAGE1_REMAINING_DUE: '' }
    });
    assert.deepEqual([skippedTel.remaining_due, dueProbes], [0, 1]);

    // Fatal PG error in live countDueVelocityPins rethrows cleanly
    const fatalErr = Object.assign(new Error('relation missing'), { code: '42P01' });
    const fatalSql = createMockSql((q) => { if (/AS remaining/i.test(q)) throw fatalErr; return []; });
    await assert.rejects(() => collectPhase1BTelemetry(fatalSql, {
      utcDate: '2026-12-28', workspaceId: null, warnings: [],
      env: { STAGE0_RESULT: 'success', STAGE1_RESULT: 'failure', STAGE1_REMAINING_DUE: '' }
    }), (e) => e === fatalErr);
  });
});

describe('263.4 Wake-Shield Unconditional Escalation, Cron-Readiness Header & Non-Fatal Step 4 Diagnostic', () => {
  it('escalates unarmed 2nd consecutive miss to critical via INSERT ON CONFLICT, gates cron-ready header strictly to machine auth & reports non-fatal Step 4 diagnostic', async () => {
    // 1. Unarmed Wake-Shield miss escalation via INSERT ... ON CONFLICT DO UPDATE
    let storedPayload = null;
    const wsSql = createMockSql((q, vals) => {
      if (/SELECT payload FROM public\.trends_cache/i.test(q)) return storedPayload ? [{ payload: structuredClone(storedPayload) }] : [];
      if (/INSERT INTO public\.trends_cache[\s\S]*ON CONFLICT \(cache_kind, country, filter_key\) DO UPDATE/i.test(q)) {
        storedPayload = unwrapParam(vals[2]);
        return [];
      }
      return [];
    });
    const n1 = await collectWakeShieldState(wsSql, { utcDate: '2026-12-27', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-27T03:20:00Z') });
    assert.deepEqual([n1.armed, n1.consecutive_misses, n1.last_miss_utc_date], [false, 1, '2026-12-27']);
    const n1Dup = await collectWakeShieldState(wsSql, { utcDate: '2026-12-27', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-27T03:25:00Z') });
    assert.equal(n1Dup.consecutive_misses, 1);
    const n2 = await collectWakeShieldState(wsSql, { utcDate: '2026-12-28', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-28T03:20:00Z') });
    assert.deepEqual([n2.armed, n2.consecutive_misses, n2.last_miss_utc_date], [false, 2, '2026-12-28']);

    const ev1 = evaluateOvernightAnomalies({ trigger_origin: 'github_schedule', wake_shield_state: n1, stages: [] });
    const ev2 = evaluateOvernightAnomalies({ trigger_origin: 'github_schedule', wake_shield_state: n2, stages: [] });
    assert.equal(ev1.severity, 'warning');
    assert.equal(ev2.severity, 'critical');
    assert.equal(shouldFailClosedOvernightDigest(ev2), true);
    assert.match(ev2.anomalies.find((a) => a.code === 'wake_shield_missed_rescue')?.message || '', /\(armed=false\)/);

    // 2. isScheduledCronReady + withWakeShieldRevHeader + Worker fetch isolation
    assert.equal(isScheduledCronReady({ GITHUB_TOKEN: 'ghp_valid_123' }), true);
    assert.equal(isScheduledCronReady({ GITHUB_PAT: 'github_pat_valid_456' }), true);
    assert.equal(isScheduledCronReady({}), false);
    assert.equal(isScheduledCronReady(null), false);
    assert.equal(isScheduledCronReady({ GITHUB_TOKEN: 'ghp_bad\r\n' }), false);
    assert.equal(isScheduledCronReady({ GITHUB_TOKEN: 'ghp_valid', GITHUB_REPOSITORY: 'bad-repo' }), false);

    const wsFake101 = { status: 101, webSocket: {}, headers: new Headers() };
    assert.strictEqual(withWakeShieldRevHeader(wsFake101, { cronReady: '1' }), wsFake101);
    const res204 = withWakeShieldRevHeader(new Response(null, { status: 204, headers: { [WAKE_SHIELD_REV_HEADER]: WAKE_SHIELD_PROTOCOL_REV } }), { cronReady: '0' });
    assert.deepEqual([res204.status, res204.body, res204.headers.get(WAKE_SHIELD_REV_HEADER), res204.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [204, null, WAKE_SHIELD_PROTOCOL_REV, '0']);
    const echoedStrip = withWakeShieldRevHeader(new Response('ok', { status: 200, headers: { [WAKE_SHIELD_REV_HEADER]: WAKE_SHIELD_PROTOCOL_REV, [WAKE_SHIELD_CRON_READY_HEADER]: '1' } }));
    assert.deepEqual([echoedStrip.headers.get(WAKE_SHIELD_REV_HEADER), echoedStrip.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [WAKE_SHIELD_PROTOCOL_REV, null]);

    _resetWakeShieldState();
    const baseEnv = { SHIELD_PIN: 'pin-263-safe', API_SECRET_KEY: 'api-263-secret' };
    const cookieTok = await issueShieldCookieToken(baseEnv.SHIELD_PIN);
    await withMockedGlobalFetch(async () => new Response('{"status":"healthy"}', { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
      // Unauthenticated 401 -> 0 header leak
      const unauth = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/health'), { ...baseEnv, GITHUB_TOKEN: 'ghp_ready' }, {});
      assert.deepEqual([unauth.status, unauth.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [401, null]);
      // Browser cookie -> 0 header leak
      const browser = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/health', { headers: { Cookie: `pae_shield_auth=${cookieTok}` } }), { ...baseEnv, GITHUB_TOKEN: 'ghp_ready' }, {});
      assert.deepEqual([browser.status, browser.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [200, null]);
      // Browser CSRF 403 -> 0 header leak
      const csrf403 = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/x', { method: 'POST', headers: { Cookie: `pae_shield_auth=${cookieTok}`, Origin: 'https://evil.example' } }), { ...baseEnv, GITHUB_TOKEN: 'ghp_ready' }, {});
      assert.deepEqual([csrf403.status, csrf403.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], [403, null]);
      // Machine header with GITHUB_TOKEN -> '1'; without -> '0'
      const machReady = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/health', { headers: { 'x-api-key': baseEnv.API_SECRET_KEY } }), { ...baseEnv, GITHUB_TOKEN: 'ghp_ready' }, {});
      const machMissing = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/health', { headers: { Authorization: `Bearer ${baseEnv.API_SECRET_KEY}` } }), baseEnv, {});
      assert.deepEqual([machReady.headers.get(WAKE_SHIELD_CRON_READY_HEADER), machMissing.headers.get(WAKE_SHIELD_CRON_READY_HEADER)], ['1', '0']);
    });

    // 3. fetchReadOnly + evaluateWakeShieldCronReadiness + runLiveReadOnlyVerification non-fatal check
    const ro = await fetchReadOnly('https://app.hymum.com', '/api/health', {
      apiKey: 'k', fetchImpl: async () => new Response('{"status":"healthy"}', { status: 200, headers: { 'cf-ray': '123-CDG', 'x-pae-wake-shield-rev': WAKE_SHIELD_PROTOCOL_REV, 'x-pae-wake-shield-cron-ready': '0' } })
    });
    assert.equal(ro.wakeShieldCronReady, '0');
    assert.deepEqual([evaluateWakeShieldCronReadiness({ cfRayHeader: '1-CDG', wakeShieldCronReadyHeader: '1' }).state, evaluateWakeShieldCronReadiness({ cfRayHeader: '1-CDG', wakeShieldCronReadyHeader: '0' }).state], ['ready', 'not_ready']);
    assert.deepEqual([evaluateWakeShieldCronReadiness({ cfRayHeader: '1-CDG', wakeShieldCronReadyHeader: '0' }).pass, evaluateWakeShieldCronReadiness({ cfRayHeader: '', wakeShieldCronReadyHeader: '' }).viaEdge], [true, false]);
    const liveZero = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'sec_263', EXPECTED_SHA: 'abcdef1' },
      {
        fetchImpl: async (url) => {
          const p = new URL(String(url)).pathname;
          if (p === '/api/health') return new Response(JSON.stringify({ status: 'healthy', commit: 'abcdef1' }), { status: 200, headers: { 'content-type': 'application/json', 'cf-ray': '99-CDG', 'x-pae-wake-shield-rev': WAKE_SHIELD_PROTOCOL_REV, 'x-pae-wake-shield-cron-ready': '0' } });
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
    );
    const cronDiag = liveZero.checks.find((c) => c.name === 'Cloudflare Wake-Shield Cron Readiness (Diagnostic Telemetry)');
    assert.deepEqual([cronDiag?.pass, cronDiag?.data?.state, cronDiag?.data?.warning], [true, 'not_ready', 'wake_shield_cron_secret_missing']);
  });
});

describe('263.5 Stage-4 finalize-and-notify & Stage-1 phase1b_incomplete_terminal G4 Hygiene Locks', () => {
  it('verifies live 10/27/27 hygiene and rejects Stage-4 & Stage-1 G4 regressions', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0]);

    const base = await buildLiveWorkflowRepoMap();
    const cpm = base['.github/workflows/creator-profile-metrics.yml'];
    const kwi = base['.github/workflows/keyword-intelligence-velocity.yml'];
    const cases = [
      ['missing --skip-autolink', '.github/workflows/creator-profile-metrics.yml', cpm.replace('--skip-autolink ', ''), /must pass --skip-autolink/i],
      ['missing --finalize', '.github/workflows/creator-profile-metrics.yml', cpm.replace('node scripts/creator-profile-metrics.mjs --finalize', 'echo noop'), /must invoke node scripts\/creator-profile-metrics\.mjs --finalize/i],
      ['hardcoded workspace-id on finalize-and-notify', '.github/workflows/creator-profile-metrics.yml', cpm.replace("workspace-id: ${{ inputs.workspace_id || 'all' }}", "workspace-id: '1'"), /must wire workspace-id:/i],
      ['workspace-id-mode raw on finalize-and-notify', '.github/workflows/creator-profile-metrics.yml', cpm.replace("event: 'creator_profile_metrics'", "event: 'creator_profile_metrics'\n          workspace-id-mode: 'raw'"), /must NOT set workspace-id-mode: raw/i],
      ['missing phase1b_incomplete_terminal in Step 6a', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace(" && steps.consolidate.outputs.phase1b_incomplete_terminal != 'true'", ''), /phase1b_incomplete_terminal != 'true'/i],
      ['missing phase1b_incomplete_terminal in finalize-gate', '.github/workflows/keyword-intelligence-velocity.yml', kwi.replace(" || (inputs.trigger_source != 'overnight' && needs.consolidate.outputs.phase1b_incomplete_terminal == 'true')", ''), /finalize-gate\]: must trip on daytime/i]
    ];
    for (const [label, rel, mutated, re] of cases) {
      await withTempSyntheticRepo('pae-263-g4-', { ...base, [rel]: mutated }, (dir) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), re, `Expected rejection for ${label}`);
      });
    }
    const cpmNotifyStep = splitJobSteps(splitWorkflowJobs(cpm).get('finalize-and-notify')).steps.find((st) => NOTIFY_FANOUT_ACTION_RE.test(st.join('\n')));
    assert.ok(cpmNotifyStep);
    const withEntries = new Map(scanYamlSectionEntries(normalizeStepLines(cpmNotifyStep), 8, 'with'));
    assert.equal(withEntries.get('workspace-id'), "${{ inputs.workspace_id || 'all' }}");
    assert.equal(withEntries.get('folder-id'), "${{ inputs.folder_id || '' }}");
    assert.equal(withEntries.has('workspace-id-mode'), false);
  });
});
