/**
 * tests/189-pr41-rollup-first-and-stage-toggles.test.mjs
 *
 * PR #41 Pillars 3 & 5 Behavioral & Static Hygiene Locks (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. True Rollup-First Stage 5 SQL CTE (`buildWorkspaceExternalDomainsCteSql` single-WS & global
 *     `useRollupSource: true`) + `runDomainEnrichPlan` (rollup-before-manifest, `--mode=rollup`,
 *     manual `checkPinBackedRollupDue`, folder fallback, advisory lock contention `rollup_ran=false`).
 *  2. Stage 6 Rollup Fallback (`scripts/maintenance-retention.mjs`): triggers on `STAGE5_RESULT=skipped`
 *     or `STAGE5_ENABLED=false` BEFORE `ANALYZE`, skips on Stage 5 success or `--dry-run`, handles lock
 *     contention honestly, emits `rollup_refreshed` to `$GITHUB_OUTPUT` & `$GITHUB_STEP_SUMMARY`.
 *  3. Stage 0 Preflight (`scripts/overnight-preflight.mjs`): emits all 4 `run_stage2..5_*` boolean
 *     outputs even when `should_run=false`, plus `Overnight Stages` row in `$GITHUB_STEP_SUMMARY`.
 *  4. Stage 8 Digest: `⏸️ skipped (disabled in /settings)` badges across Stages 2, 3, 3 (Pass 2), 4, 5
 *     with 0 false anomalies, preserving `⏭️ skipped (not needed)` when enabled Pass 2 is skipped.
 *  5. Live `9/25/25` workflow hygiene + negative synthetic regression locks for Stage 5 & Stage 0..8 toggles.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { buildWorkspaceExternalDomainsCteSql } from '../src/modules/domains/enrichment-scope-sql.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { parseDomainEnrichArgs, runDomainEnrichPlan } from '../scripts/domain-enrich.mjs';
import { runMaintenanceRetention } from '../scripts/maintenance-retention.mjs';
import { runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import { runOvernightDigest } from '../scripts/overnight-digest.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import {
  createMockSql,
  loadWorkflowText,
  readTempFileText,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

function flattenFrag(frag) {
  let sql = '';
  let values = [];
  execComposedSql((strings, ...vals) => {
    sql = strings.join('?');
    values = vals;
    return [];
  }, ['', ''], frag);
  return { sql, values };
}

function parseKvLines(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

function unwrapParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
}

async function buildLiveBaselineRepoMap() {
  const wfEntries = await Promise.all(
    EXPECTED_WORKFLOWS.map(async (n) => [`.github/workflows/${n}`, await loadWorkflowText(n)])
  );
  return {
    ...Object.fromEntries(wfEntries),
    '.github/actions/setup-db-bridge/action.yml': [
      'inputs:', '  machine-id:', "    default: ''", '  db-hostname:', "    default: ''",
      '  shard-index:', "    default: ''",
      'runs:', "  using: 'node24'", "  main: 'main.mjs'", "  post: 'post.mjs'", "  post-if: 'always()'"
    ].join('\n') + '\n',
    '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
    '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
    '.github/actions/setup-pae-node/action.yml': [
      'runs:', "  using: 'composite'", '  steps:',
      '    - uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444',
      '    - uses: actions/cache@caa296126883cff596d87d8935842f9db880ef25',
      '      with:', '        path: node_modules',
      "        key: ${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}",
      '    - shell: bash', '      run: npm ci --omit=dev'
    ].join('\n') + '\n',
    '.github/actions/notify-fanout/action.yml': [
      'inputs:', '  app-public-url:', '    required: true', '  api-secret-key:', '    required: true',
      '  scopes:', '    required: true', 'runs:', "  using: 'node24'", "  main: 'main.mjs'"
    ].join('\n') + '\n',
    '.github/actions/notify-fanout/main.mjs': 'export {};\n'
  };
}

describe('189.1 Pillar 3 — True Rollup-First Stage 5 CTE & Planner', () => {
  it('builds fast rollup-backed scoped_external_domains CTEs for single-WS & global while keeping folder & live fallbacks', () => {
    const wsRollup = flattenFrag(buildWorkspaceExternalDomainsCteSql(7, { useRollupSource: true }));
    assert.match(wsRollup.sql, /FROM public\.domain_intelligence_rollup/i);
    assert.match(wsRollup.sql, /WHERE workspace_id = \?/i);
    assert.ok(wsRollup.values.includes(7));
    assert.equal(/ws_pin_universe|keyword_serp_positions/i.test(wsRollup.sql), false);

    const globalRollup = flattenFrag(buildWorkspaceExternalDomainsCteSql(null, { useRollupSource: true }));
    assert.match(globalRollup.sql, /FROM public\.domain_intelligence_rollup/i);
    assert.match(globalRollup.sql, /SUM\(visibility_score\)\s*(?:,\s*0\s*\))?::bigint AS visibility_score/i);
    assert.match(globalRollup.sql, /SUM\(total_saves\)\s*(?:,\s*0\s*\))?::bigint AS total_saves/i);
    assert.match(globalRollup.sql, /GROUP BY domain/i);
    assert.equal(/global_pin_vis|keyword_serp_positions/i.test(globalRollup.sql), false);

    const folderScope = flattenFrag(buildWorkspaceExternalDomainsCteSql(7, { folderId: 12, useRollupSource: true }));
    assert.match(folderScope.sql, /folder_pin_universe/i);
    assert.equal(/FROM public\.domain_intelligence_rollup/i.test(folderScope.sql), false);

    const liveWs = flattenFrag(buildWorkspaceExternalDomainsCteSql(7, { useRollupSource: false }));
    assert.match(liveWs.sql, /ws_pin_universe/i);
  });

  it('executes Rollup-First in runDomainEnrichPlan across nightly, rollup-only, manual, folder, and lock-contention paths', async () => {
    await withTempSyntheticRepo('pae-189-plan-', {
      'ov.txt': '', 'roll.txt': '', 'lock.txt': '', 'man-due.txt': '', 'partial.txt': ''
    }, async (dir) => {
      // 1. Overnight mode=full single-WS: rollup runs FIRST, manifest scan reads public.domain_intelligence_rollup (0 ws_pin_universe)
      const ovOut = path.join(dir, 'ov.txt');
      const ovSql = createMockSql((q) => {
        if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: true }];
        if (/INSERT INTO domain_intelligence_rollup/i.test(q)) return [{ domain: 'fresh.com', pin_official_users: [], profile_verified_owners: [] }];
        if (/FROM scoped_external_domains sed/i.test(q)) return [{ domain: 'fresh.com', is_whois_due: true, is_ads_due: true }];
        return [];
      });
      const ovPlan = await runDomainEnrichPlan(
        ovSql,
        parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=4', '--trigger-source=overnight'], { GITHUB_OUTPUT: ovOut })
      );
      assert.deepEqual([ovPlan.rollupRan, ovPlan.useRollupSource, ovPlan.hasWork, ovPlan.dueCount], [true, true, true, 1]);
      const rollupIdx = ovSql.calls.findIndex((c) => /INSERT INTO domain_intelligence_rollup/i.test(c.sql));
      const scanIdx = ovSql.calls.findIndex((c) => /FROM scoped_external_domains sed/i.test(c.sql));
      assert.ok(rollupIdx >= 0 && scanIdx > rollupIdx, 'Rollup refresh must run strictly BEFORE manifest scan');
      assert.equal(ovSql.calls.some((c) => /AS needs_rollup/i.test(c.sql)), false, 'Nightly trigger must skip checkPinBackedRollupDue scan');
      assert.match(ovSql.calls[scanIdx].sql, /FROM public\.domain_intelligence_rollup/i);
      assert.equal(/ws_pin_universe/i.test(ovSql.calls[scanIdx].sql), false);
      const ovKv = parseKvLines(await readTempFileText(ovOut));
      assert.deepEqual([ovKv.rollup_ran, ovKv.rollup_mutated, ovKv.has_work, 'needs_rollup' in ovKv], ['true', 'true', 'true', false]);

      // 2. Global overnight mode=full: uses global GROUP BY domain rollup CTE
      const globalSql = createMockSql((q) => {
        if (/SELECT id FROM workspaces/i.test(q)) return [{ id: 1 }, { id: 2 }];
        if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: true }];
        if (/INSERT INTO domain_intelligence_rollup/i.test(q)) return [];
        if (/FROM scoped_external_domains sed/i.test(q)) return [{ domain: 'global-rollup.com', is_whois_due: true, is_ads_due: false }];
        return [];
      });
      const globalPlan = await runDomainEnrichPlan(
        globalSql,
        parseDomainEnrichArgs(['--plan', '--mode=full', '--trigger-source=overnight'], {})
      );
      const globalScan = globalSql.calls.find((c) => /FROM scoped_external_domains sed/i.test(c.sql));
      assert.deepEqual([globalPlan.rollupRan, globalPlan.useRollupSource, globalPlan.dueCount], [true, true, 1]);
      assert.match(globalScan.sql, /FROM public\.domain_intelligence_rollup[\s\S]*GROUP BY domain/i);

      // 3. mode=rollup runs refresh directly with 0 WHOIS/ads manifest scan
      const rollOut = path.join(dir, 'roll.txt');
      const rollSql = createMockSql((q) => {
        if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: true }];
        if (/INSERT INTO domain_intelligence_rollup/i.test(q)) return [];
        return [];
      });
      const rollPlan = await runDomainEnrichPlan(
        rollSql,
        parseDomainEnrichArgs(['--plan', '--mode=rollup', '--workspace-id=4'], { GITHUB_OUTPUT: rollOut })
      );
      assert.deepEqual([rollPlan.rollupRan, rollPlan.hasWork, rollPlan.dueCount], [true, false, 0]);
      assert.equal(rollSql.calls.some((c) => /FROM scoped_external_domains sed/i.test(c.sql)), false);
      assert.equal(parseKvLines(await readTempFileText(rollOut)).rollup_ran, 'true');

      // 4. Advisory lock contention -> rollupRan=false, emits rollup_ran=false, falls back to live pin scan CTE
      const lockOut = path.join(dir, 'lock.txt');
      const lockSql = createMockSql((q) => {
        if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: false }];
        if (/FROM scoped_external_domains sed/i.test(q)) return [];
        return [];
      });
      const lockPlan = await runDomainEnrichPlan(
        lockSql,
        parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=4', '--trigger-source=overnight'], { GITHUB_OUTPUT: lockOut })
      );
      const lockScan = lockSql.calls.find((c) => /FROM scoped_external_domains sed/i.test(c.sql));
      assert.deepEqual([lockPlan.rollupRan, lockPlan.rollupMutated, lockPlan.useRollupSource, lockPlan.hasWork], [false, false, false, false]);
      assert.match(lockScan.sql, /ws_pin_universe/i, 'Lock contention must fall back to live pin scan CTE');
      const lockKv = parseKvLines(await readTempFileText(lockOut));
      assert.deepEqual([lockKv.rollup_ran, lockKv.rollup_mutated], ['false', 'false']);

      // 4b. Partial multi-WS lock contention (WS1 refreshes, WS2 skipped): rollup_ran=false (Stage 6 catches up WS2), rollup_mutated=true (Stage 2 invalidates WS1)
      const partialOut = path.join(dir, 'partial.txt');
      let lockIdx = 0;
      const partialSql = createMockSql((q) => {
        if (/SELECT id FROM workspaces/i.test(q)) return [{ id: 1 }, { id: 2 }];
        if (/pg_try_advisory_xact_lock/i.test(q)) { lockIdx += 1; return [{ timeout_set: '120000', lock_acquired: lockIdx === 1 }]; }
        if (/pg_advisory_xact_lock/i.test(q)) return [{ lock_acquired: false }];
        if (/INSERT INTO domain_intelligence_rollup/i.test(q)) return [{ domain: 'ws1-fresh.com', pin_official_users: [], profile_verified_owners: [] }];
        if (/FROM scoped_external_domains sed/i.test(q)) return [];
        return [];
      });
      const partialPlan = await runDomainEnrichPlan(
        partialSql,
        parseDomainEnrichArgs(['--plan', '--mode=full', '--trigger-source=overnight'], { GITHUB_OUTPUT: partialOut })
      );
      const partialKv = parseKvLines(await readTempFileText(partialOut));
      assert.deepEqual([partialPlan.rollupRan, partialPlan.rollupMutated, partialPlan.useRollupSource, partialKv.rollup_ran, partialKv.rollup_mutated], [false, true, false, 'false', 'true']);

      // 5. Manual mode=full checks checkPinBackedRollupDue first; when true -> refreshes & reads rollup
      const manDueOut = path.join(dir, 'man-due.txt');
      const manDueSql = createMockSql((q) => {
        if (/AS needs_rollup/i.test(q)) return [{ needs_rollup: true }];
        if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: true }];
        if (/FROM scoped_external_domains sed/i.test(q)) return [{ domain: 'due-manual.com', is_whois_due: false, is_ads_due: true }];
        return [];
      });
      const manDuePlan = await runDomainEnrichPlan(
        manDueSql,
        parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=4', '--trigger-source=manual'], { GITHUB_OUTPUT: manDueOut })
      );
      assert.deepEqual([manDuePlan.rollupRan, manDuePlan.useRollupSource, manDuePlan.adsDue], [true, true, 1]);
      assert.equal(parseKvLines(await readTempFileText(manDueOut)).rollup_ran, 'true');

      // 6. Folder-scoped force refresh refreshes rollup (rollupRan=true) but uses folder_pin_universe (useRollupSource=false)
      const folderSql = createMockSql((q) => {
        if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: true }];
        return [];
      });
      const folderPlan = await runDomainEnrichPlan(
        folderSql,
        parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=4', '--folder-id=9', '--force-refresh'], {})
      );
      const folderScan = folderSql.calls.find((c) => /FROM scoped_external_domains sed/i.test(c.sql));
      assert.deepEqual([folderPlan.rollupRan, folderPlan.useRollupSource], [true, false]);
      assert.match(folderScan.sql, /folder_pin_universe/i);
    });
  });
});

describe('189.2 Pillar 5 — Stage 6 Rollup Fallback (maintenance-retention.mjs)', () => {
  it('runs rollup refresh BEFORE ANALYZE when Stage 5 skipped/disabled, respects lock contention, and skips on success or dryRun', async () => {
    await withTempSyntheticRepo('pae-189-s6-', {
      'skip.txt': '', 'skip.md': '', 'dis.txt': '', 'ok.txt': '', 'dry.txt': '', 'lock.txt': '', 'lock.md': '',
      's5lock.txt': '', 's5fail.txt': '', 's5fail-ok.txt': '', 's6part.txt': ''
    }, async (dir) => {
      // 1. STAGE5_RESULT=skipped -> runs rollup BEFORE ANALYZE, emits rollup_refreshed=true & summary row
      const order = [];
      const skipSql = createMockSql((q) => {
        if (/^\s*ANALYZE\b/i.test(q)) order.push('analyze');
        return [];
      });
      const skipOut = path.join(dir, 'skip.txt');
      const skipSum = path.join(dir, 'skip.md');
      const resSkip = await runMaintenanceRetention({
        sql: skipSql,
        argv: ['--workspace-id=3'],
        env: { STAGE5_RESULT: 'skipped', STAGE5_ENABLED: 'true', GITHUB_OUTPUT: skipOut, GITHUB_STEP_SUMMARY: skipSum },
        runRollupRefreshFn: async (_s, opts) => {
          order.push(`rollup:${opts.workspaceId}`);
          return { success: true, completed: true, count: 12 };
        }
      });
      assert.equal(resSkip.rollup_refreshed, true);
      assert.equal(order[0], 'rollup:3', 'Stage 6 rollup fallback must execute BEFORE ANALYZE');
      assert.equal(order.filter((x) => x === 'analyze').length, 3);
      assert.equal(parseKvLines(await readTempFileText(skipOut)).rollup_refreshed, 'true');
      assert.match(await readTempFileText(skipSum), /Domain Rollup Fallback.*Refreshed/);

      // 2. Lock contention -> rollup_refreshed=false (honest, no false cache invalidation)
      const lockOut = path.join(dir, 'lock.txt');
      const lockSum = path.join(dir, 'lock.md');
      const resLock = await runMaintenanceRetention({
        sql: createMockSql(() => []),
        env: { STAGE5_RESULT: 'skipped', GITHUB_OUTPUT: lockOut, GITHUB_STEP_SUMMARY: lockSum },
        runRollupRefreshFn: async () => ({ success: true, completed: false, skipped: true, skip_reason: 'lock_contention' })
      });
      assert.deepEqual([resLock.rollup_refreshed, parseKvLines(await readTempFileText(lockOut)).rollup_refreshed], [false, 'false']);
      assert.match(await readTempFileText(lockSum), /Skipped \(lock contention\)/);

      // 3. Matrix: disabled, success+ran, success+lock(false), failure pre/post-rollup, partial multi-WS, and dryRun
      const matrix = [
        ['dis.txt', [], { STAGE5_ENABLED: 'false' }, { success: true, completed: true }, true, 1],
        ['ok.txt', [], { STAGE5_RESULT: 'success', STAGE5_ENABLED: 'true', STAGE5_ROLLUP_RAN: 'true' }, { success: true, completed: true }, false, 0],
        ['s5lock.txt', [], { STAGE5_RESULT: 'success', STAGE5_ENABLED: 'true', STAGE5_ROLLUP_RAN: 'false' }, { success: true, completed: true }, true, 1],
        ['s5fail.txt', [], { STAGE5_RESULT: 'failure', STAGE5_ENABLED: 'true', STAGE5_ROLLUP_RAN: '' }, { success: true, completed: true }, true, 1],
        ['s5fail-ok.txt', [], { STAGE5_RESULT: 'failure', STAGE5_ENABLED: 'true', STAGE5_ROLLUP_RAN: 'true' }, { success: true, completed: true }, false, 0],
        ['s6part.txt', [], { STAGE5_ROLLUP_RAN: 'false' }, { success: true, completed: false, skipped: true, workspaces_refreshed: 1, workspaces_skipped: 1 }, true, 1],
        ['dry.txt', ['--dry-run'], { STAGE5_RESULT: 'skipped', STAGE5_ENABLED: 'false' }, { success: true, completed: true }, false, 0]
      ];
      for (const [file, argv, extraEnv, mockRes, expRefreshed, expCalls] of matrix) {
        const outPath = path.join(dir, file);
        let calls = 0;
        const r = await runMaintenanceRetention({
          sql: createMockSql(() => []),
          argv,
          env: { ...extraEnv, GITHUB_OUTPUT: outPath },
          runRollupRefreshFn: async () => { calls += 1; return mockRes; }
        });
        assert.deepEqual([r.rollup_refreshed, calls, parseKvLines(await readTempFileText(outPath)).rollup_refreshed], [expRefreshed, expCalls, String(expRefreshed)], `Stage 6 matrix failed for ${file}`);
      }
    });
  });
});

describe('189.3 Pillar 5 — Stage 0 Preflight 4 Boolean Outputs & Stage 8 Disabled Badges', () => {
  it('emits all 4 run_stage2..5_* outputs even when should_run=false and renders disabled badges (incl. Pass 2) with 0 anomalies', async () => {
    const store = new Map();
    const keyOf = (kind, country, fk) => `${kind}|${country}|${fk}`;
    const stateSql = createMockSql((q, vals) => {
      if (/INSERT INTO public\.trends_cache/i.test(q) && /ON CONFLICT[\s\S]*DO UPDATE[\s\S]*WHERE/i.test(q)) {
        const k = keyOf(vals[0], vals[1], vals[2]);
        if (store.has(k)) return [];
        const row = { cache_kind: vals[0], country: vals[1], filter_key: vals[2], payload: unwrapParam(vals[3]), expires_at: vals[4], updated_at: vals[5] };
        store.set(k, row);
        return [{ payload: structuredClone(row.payload) }];
      }
      if (/INSERT INTO public\.trends_cache/i.test(q)) {
        const k = keyOf(vals[0], vals[1], vals[2]);
        store.set(k, { cache_kind: vals[0], country: vals[1], filter_key: vals[2], payload: unwrapParam(vals[3]), expires_at: vals[4], updated_at: vals[5] });
        return [];
      }
      if (/FROM public\.workspace_cookie_pool/i.test(q)) {
        return [{ total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 50, max_cookie_daily_requests: 30 }];
      }
      if (/pg_database_size/i.test(q)) return [{ db_size_bytes: 100 * 1024 * 1024 }];
      return [];
    });

    await withTempSyntheticRepo('pae-189-p5-', { 'pre1.txt': '', 'pre1.md': '', 'pre2.txt': '', 'pre2.md': '' }, async (dir) => {
      const [o1, s1, o2, s2] = ['pre1.txt', 'pre1.md', 'pre2.txt', 'pre2.md'].map((f) => path.join(dir, f));
      const customSettings = async () => ({
        overnight_stages: {
          stage2_creator_sync: false,
          stage3_taxonomy: false,
          stage4_creator_metrics: true,
          stage5_domain_intel: false
        },
        updated_at: '2026-12-23T00:00:00.000Z'
      });

      const r1 = await runOvernightPreflight({
        sql: stateSql,
        nowMs: Date.parse('2026-12-23T01:17:00.000Z'),
        getSystemSettingsFn: customSettings,
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', GITHUB_RUN_ID: 'r1', GITHUB_OUTPUT: o1, GITHUB_STEP_SUMMARY: s1 }
      });
      const kv1 = parseKvLines(await readTempFileText(o1));
      assert.deepEqual([r1.should_run, kv1.run_stage2_creator_sync, kv1.run_stage3_taxonomy, kv1.run_stage4_creator_metrics, kv1.run_stage5_domain_intel], [true, 'false', 'false', 'true', 'false']);
      assert.match(await readTempFileText(s1), /Overnight Stages.*S2:OFF \| S3:OFF \| S4:ON \| S5:OFF/);

      // Duplicate backup run (should_run=false) MUST STILL emit all 4 boolean outputs!
      const r2 = await runOvernightPreflight({
        sql: stateSql,
        nowMs: Date.parse('2026-12-23T03:17:00.000Z'),
        getSystemSettingsFn: customSettings,
        env: { GITHUB_EVENT_NAME: 'schedule', GITHUB_RUN_ID: 'r2', GITHUB_OUTPUT: o2, GITHUB_STEP_SUMMARY: s2 }
      });
      const kv2 = parseKvLines(await readTempFileText(o2));
      assert.deepEqual([r2.should_run, kv2.should_run, kv2.run_stage2_creator_sync, kv2.run_stage3_taxonomy, kv2.run_stage4_creator_metrics, kv2.run_stage5_domain_intel], [false, 'false', 'false', 'false', 'true', 'false']);
      assert.match(await readTempFileText(s2), /Overnight Stages.*S2:OFF \| S3:OFF \| S4:ON \| S5:OFF/);
    });

    // Stage 8 Digest: disabled Stages 2, 3, 3 Pass 2, 4, 5 render disabled badge with 0 false anomalies
    let webhookHits = 0;
    const digDisabled = await runOvernightDigest({
      sql: stateSql,
      nowMs: Date.parse('2026-12-23T04:00:00.000Z'),
      logger: { log() {}, error() {} },
      fetchImpl: async () => { webhookHits += 1; return new Response('ok', { status: 200 }); },
      env: {
        GITHUB_RUN_ID: 'r1', PREFLIGHT_UTC_DATE: '2026-12-23', PREFLIGHT_TRIGGER_ORIGIN: 'wake_shield_cron',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'skipped',
        STAGE2_RESULT: 'skipped', STAGE2_ENABLED: 'false',
        STAGE3_RESULT: 'skipped', STAGE3_ENABLED: 'false', STAGE3P2_RESULT: 'skipped',
        STAGE4_RESULT: 'skipped', STAGE4_ENABLED: 'false',
        STAGE5_RESULT: 'skipped', STAGE5_ENABLED: 'false',
        STAGE6_RESULT: 'success', STAGE7_RESULT: 'success',
        STAGE7_HTTP_STATUS: '200', STAGE7_TAIL_STAGE: 'idle', STAGE7_OUTCOME_OK: 'true',
        OVERNIGHT_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T00/B00/NoAlertDisabled'
      }
    });
    assert.deepEqual([digDisabled.severity, digDisabled.anomalies.length, webhookHits], ['ok', 0, 0]);
    const byId = Object.fromEntries(digDisabled.stages.map((s) => [s.id, s]));
    for (const id of ['creator-sync', 'taxonomy-harvester', 'taxonomy-harvester-pass2', 'creator-profile-metrics', 'domain-intelligence']) {
      assert.equal(byId[id].disabled_by_setting, true, `${id} must have disabled_by_setting=true`);
    }
    assert.equal(byId['phase1b-pass2'].disabled_by_setting, false);
    assert.match(digDisabled.markdown, /Stage 1 \(Pass 2\) - Phase 1B Resume \| ⏭️ skipped \(not needed\)/);
    for (const label of [
      'Stage 2 - Creator Sync',
      'Stage 3 - Taxonomy Harvester',
      'Stage 3 \\(Pass 2\\) - Taxonomy Resume',
      'Stage 4 - Creator Profile Metrics',
      'Stage 5 - Domain Intelligence'
    ]) {
      assert.match(digDisabled.markdown, new RegExp(`${label} \\| ⏸️ skipped \\(disabled in /settings\\)`));
    }

    // When Stage 3 is ENABLED and Pass 2 is skipped -> renders normal optional Pass 2 badge
    const digEnabled = await runOvernightDigest({
      sql: stateSql,
      nowMs: Date.parse('2026-12-23T04:05:00.000Z'),
      logger: { log() {}, error() {} },
      env: {
        GITHUB_RUN_ID: 'r1b', PREFLIGHT_UTC_DATE: '2026-12-23',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'skipped',
        STAGE2_RESULT: 'success', STAGE2_ENABLED: 'true',
        STAGE3_RESULT: 'success', STAGE3_ENABLED: 'true', STAGE3P2_RESULT: 'skipped',
        STAGE4_RESULT: 'success', STAGE4_ENABLED: 'true',
        STAGE5_RESULT: 'success', STAGE5_ENABLED: 'true',
        STAGE6_RESULT: 'success', STAGE7_RESULT: 'success', STAGE7_OUTCOME_OK: 'true'
      }
    });
    assert.match(digEnabled.markdown, /Stage 3 \(Pass 2\) - Taxonomy Resume \| ⏭️ skipped \(not needed\)/);
  });
});

describe('189.4 Static Workflow Hygiene Locks (Stage 5 notify-cache 26->25 & Stage 0..8 Toggle Gates)', () => {
  it('passes live 9/25/25 hygiene and rejects synthetic regressions on domain-intelligence.yml & overnight-orchestrator.yml', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 9, 25, 25, 0]);
    assert.equal(live.dbJobs.includes('domain-intelligence.yml:notify-cache'), false);

    const base = await buildLiveBaselineRepoMap();
    const dom = base['.github/workflows/domain-intelligence.yml'];
    const ov = base['.github/workflows/overnight-orchestrator.yml'];

    const cases = [
      ['domain-intelligence stale needs_rollup output', '.github/workflows/domain-intelligence.yml', dom.replace('rollup_ran: ${{ steps.plan.outputs.rollup_ran }}', 'needs_rollup: ${{ steps.plan.outputs.needs_rollup }}'), /must expose rollup_ran output/],
      ['domain-intelligence missing workflow_call rollup_ran output', '.github/workflows/domain-intelligence.yml', dom.replace('value: ${{ jobs.plan-domains.outputs.rollup_ran }}', 'value: ""'), /workflow_call must expose rollup_ran output/],
      ['domain-intelligence missing rollup_mutated output', '.github/workflows/domain-intelligence.yml', dom.replace('      rollup_mutated: ${{ steps.plan.outputs.rollup_mutated }}\n', ''), /must expose rollup_mutated output/],
      ['domain-intelligence notify-cache ubuntu-latest', '.github/workflows/domain-intelligence.yml', dom.replace(/(notify-cache:[\s\S]*?)runs-on: ubuntu-slim/, '$1runs-on: ubuntu-latest'), /domain-intelligence\.yml \[job:notify-cache\]: must use runs-on: ubuntu-slim/],
      ['domain-intelligence notify-cache setup-db-bridge', '.github/workflows/domain-intelligence.yml', dom.replace('      - name: 2. Invalidate VPS Domains Cache', '      - uses: ./.github/actions/setup-db-bridge\n      - name: 2. Invalidate VPS Domains Cache'), /zero-DB notify job must not invoke setup-db-bridge/],
      ['overnight preflight missing run_stage5_domain_intel output', '.github/workflows/overnight-orchestrator.yml', ov.replace('      run_stage5_domain_intel: ${{ steps.preflight.outputs.run_stage5_domain_intel }}\n', ''), /preflight-guard\]: must expose run_stage5_domain_intel output/],
      ['overnight creator-sync missing stage2 toggle gate', '.github/workflows/overnight-orchestrator.yml', ov.replace(" && needs.preflight-guard.outputs.run_stage2_creator_sync == 'true'", ''), /creator-sync\]: if: must gate on needs\.preflight-guard\.outputs\.run_stage2_creator_sync == 'true'/],
      ['overnight taxonomy-pass2 missing stage3 toggle gate', '.github/workflows/overnight-orchestrator.yml', ov.replace("needs.taxonomy-harvester.outputs.needs_resume == 'true' && needs.preflight-guard.outputs.should_run == 'true' && needs.preflight-guard.outputs.run_stage3_taxonomy == 'true'", "needs.taxonomy-harvester.outputs.needs_resume == 'true' && needs.preflight-guard.outputs.should_run == 'true'"), /taxonomy-harvester-pass2\]: if: must gate on needs\.preflight-guard\.outputs\.run_stage3_taxonomy == 'true'/],
      ['overnight maintenance missing id: maint', '.github/workflows/overnight-orchestrator.yml', ov.replace('        id: maint\n', ''), /maintenance-retention step must declare id: maint/],
      ['overnight maintenance missing STAGE5_RESULT', '.github/workflows/overnight-orchestrator.yml', ov.replace('          STAGE5_RESULT: ${{ needs.domain-intelligence.result }}\n', ''), /must pass STAGE5_RESULT/],
      ['overnight maintenance missing STAGE5_ROLLUP_RAN', '.github/workflows/overnight-orchestrator.yml', ov.replace('          STAGE5_ROLLUP_RAN: ${{ needs.domain-intelligence.outputs.rollup_ran }}\n', ''), /must pass STAGE5_ROLLUP_RAN/],
      ['overnight maintenance missing Step 5 notify-fanout', '.github/workflows/overnight-orchestrator.yml', ov.replace(/\n      - name: 5\. Invalidate VPS Domains Cache[\s\S]*?(?=\n  # =+\n  # STAGE 7:)/, '\n'), /missing Step 5 global \/api\/cache\/invalidate fallback/],
      ['overnight digest missing STAGE4_ENABLED', '.github/workflows/overnight-orchestrator.yml', ov.replace('          STAGE4_ENABLED: ${{ needs.preflight-guard.outputs.run_stage4_creator_metrics }}\n', ''), /overnight-digest\]: must pass STAGE4_ENABLED/]
    ];

    for (const [label, rel, mutated, pattern] of cases) {
      await withTempSyntheticRepo('pae-189-neg-', { ...base, [rel]: mutated }, (rootDir) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(rootDir), pattern, `Expected failure matching ${pattern} for: ${label}`);
      });
    }
  });
});
